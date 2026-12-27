/**
 * Context Inspector & Steering Note routes (Slices 35 & 36).
 *
 * - `GET /api/conversations/:id/context/inspector` — visible conversation gate;
 *   returns latest snapshot, previous snapshot, diff, and steering note.
 * - `POST /api/conversations/:id/context/preview` — owner-only; runs the same
 *   `assemblePromptContext` on the draft text without saving or starting a run.
 * - `PUT /api/conversations/:id/steering-note` — owner-only; sets/clears the
 *   pinned end-of-prompt steering note and its token budget.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  STEERING_NOTE_DEFAULT_BUDGET_TOKENS,
  STEERING_NOTE_MAX_CHARS,
  assemblePromptContext,
  type ContextBlockEntry,
  type ContextBlockInput,
  type ContextSnapshot,
  type ContextSnapshotDiff,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { BadRequestError, NotFoundError, requireSession, sendError } from '../tenancy.js'
import { loadContextInspectorState, parseSteeringNoteInput } from '../context-blocks.js'
import { requireVisibleConversationRow } from './conversations.js'
import { buildCurrentTimeBlock } from '../current-time.js'
import { findProjectRow } from './projects.js'
import { findProjectAccess } from '../project-access.js'
import { MEMORY_AUTO_EXTRACT_GUIDANCE, buildMemoryPromptBlock, getMemorySettings } from '../memories.js'
import { buildUserInstructionsPromptBlock } from '../user-instructions.js'
import { buildOrgSkillsAndPluginsPromptBlock } from '../org-skills.js'
import { buildMandatoryOrgInstructionsBlock } from '../org-governance.js'
import { RICH_ARTIFACT_PROMPT_GUIDANCE } from './chat.js'
import { COMPUTER_USE_PROMPT_GUIDANCE } from '../computer-use.js'

function convIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: string }
  return typeof params.id === 'string' ? params.id : ''
}

async function requireCreatorConversation(db: Db, orgId: string, userId: string, id: string) {
  const row = await requireVisibleConversationRow(db, orgId, userId, id)
  if (row.user_id !== userId) throw new NotFoundError('conversation not found')
  return row
}

const UNCOUNTED_ATTACHMENTS_NOTE = 'attachment content tokens are not counted in this estimate'

function sanitizeBlocksForViewer(
  blocks: ContextBlockEntry[],
  isCreator: boolean,
  hideProject: boolean,
): ContextBlockEntry[] {
  const out: ContextBlockEntry[] = []
  for (const block of blocks) {
    if (hideProject && block.id.startsWith('project-')) continue
    if (!isCreator && (block.id === 'steering-note' || block.kind === 'steering')) {
      continue
    }
    if (!isCreator && (block.id === 'mcp-tools' || block.kind === 'tools')) {
      const { meta: _omittedMeta, ...rest } = block
      out.push(rest)
      continue
    }
    if (block.id === 'attachments' && !(block.meta ?? '').includes(UNCOUNTED_ATTACHMENTS_NOTE)) {
      const meta = block.meta
        ? `${block.meta} (${UNCOUNTED_ATTACHMENTS_NOTE})`
        : UNCOUNTED_ATTACHMENTS_NOTE
      out.push({ ...block, meta })
      continue
    }
    out.push(block)
  }
  return out
}

function sanitizeSnapshotForViewer(
  snapshot: ContextSnapshot | null,
  isCreator: boolean,
  hideProject: boolean,
): ContextSnapshot | null {
  if (!snapshot) return null
  const blocks = sanitizeBlocksForViewer(snapshot.blocks, isCreator, hideProject)
  const dropped = sanitizeBlocksForViewer(snapshot.dropped, isCreator, hideProject)
  return {
    ...snapshot,
    blocks,
    dropped,
    totalEstimatedTokens: isCreator && !hideProject
      ? snapshot.totalEstimatedTokens
      : blocks.reduce(
          (sum, block) => (block.status === 'dropped' ? sum : sum + (block.estimatedTokens ?? 0)),
          0,
        ),
  }
}

function sanitizeDiffForViewer(
  diff: ContextSnapshotDiff | null,
  isCreator: boolean,
  hideProject: boolean,
): ContextSnapshotDiff | null {
  if (!diff || (isCreator && !hideProject)) return diff
  const items = diff.items.filter(
    (item) =>
      (isCreator || item.id !== 'steering-note') &&
      !(hideProject && item.id.startsWith('project-')),
  )
  return {
    ...diff,
    items,
    totalDeltaTokens: items.reduce((sum, item) => sum + item.deltaTokens, 0),
  }
}

export function registerContextInspectorRoutes(app: FastifyInstance, db: Db): void {
  app.get(
    '/api/conversations/:id/context/inspector',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireVisibleConversationRow(
          db,
          session.org.id,
          session.user.id,
          convIdParam(request),
        )
        const state = await loadContextInspectorState(db, session.org.id, conversation.id)
        const isCreator = conversation.user_id === session.user.id
        // A shared chat does not share its project: block labels name it. The
        // blocks may come from an earlier project, so access now proves nothing.
        const hideProject =
          !isCreator ||
          (conversation.project_id !== null &&
            !(await findProjectAccess(db, session.user.id, conversation.project_id)))
        return reply.send({
          latest: sanitizeSnapshotForViewer(state.latest, isCreator, hideProject),
          previous: sanitizeSnapshotForViewer(state.previous, isCreator, hideProject),
          diff: sanitizeDiffForViewer(state.diff, isCreator, hideProject),
          steeringNote: isCreator ? (conversation.steering_note ?? null) : null,
          steeringNoteBudgetTokens: isCreator ? (conversation.steering_note_budget_tokens ?? null) : null,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/conversations/:id/context/preview',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireCreatorConversation(
          db,
          session.org.id,
          session.user.id,
          convIdParam(request),
        )
        const body =
          request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : {}
        const draftText = typeof body.text === 'string' ? body.text.trim() : ''
        const basePromptText =
          draftText.length > 0
            ? draftText
            : 'Please look at the attached file(s) and help with them.'
        let steeringOverride: string | null
        if ('steeringNote' in body) {
          if (typeof body.steeringNote === 'string') {
            const trimmedNote = body.steeringNote.trim()
            if (trimmedNote.length > STEERING_NOTE_MAX_CHARS) {
              throw new BadRequestError(
                `steeringNote must be at most ${STEERING_NOTE_MAX_CHARS} characters`,
              )
            }
            steeringOverride = trimmedNote.length > 0 ? trimmedNote : null
          } else {
            steeringOverride = null
          }
        } else {
          steeringOverride = conversation.steering_note ?? null
        }
        const promptBudgetTokens =
          typeof body.promptBudgetTokens === 'number' &&
          Number.isFinite(body.promptBudgetTokens) &&
          body.promptBudgetTokens > 0
            ? Math.floor(body.promptBudgetTokens)
            : null

        const project = conversation.project_id
          ? await findProjectRow(db, session.org.id, conversation.project_id, session.user.id)
          : undefined
        const [memorySettings, memoryBlock, userInstructionsBlock, orgSkillsBlock, orgPolicyBlock] =
          await Promise.all([
            getMemorySettings(db, session.org.id, session.user.id),
            buildMemoryPromptBlock(db, session.org.id, session.user.id),
            buildUserInstructionsPromptBlock(db, session.org.id, session.user.id),
            buildOrgSkillsAndPluginsPromptBlock(db, session.org.id, session.user.id),
            buildMandatoryOrgInstructionsBlock(db, session.org.id),
          ])

        const inputs: ContextBlockInput[] = [
          {
            id: 'rich-artifact-guidance',
            label: 'Rich artifact guidance',
            kind: 'guidance',
            placement: 'system',
            order: 10,
            content: RICH_ARTIFACT_PROMPT_GUIDANCE,
            required: true,
          },
          ...(orgPolicyBlock
            ? [{
                id: 'org-policy',
                label: 'Workspace policy instructions',
                kind: 'instructions' as const,
                placement: 'preamble' as const,
                order: 10,
                content: orgPolicyBlock,
                required: true,
              }]
            : []),
          ...(orgSkillsBlock
            ? [{
                id: 'org-skills',
                label: 'Workspace skills & plugins',
                kind: 'skills' as const,
                placement: 'preamble' as const,
                order: 20,
                content: orgSkillsBlock,
              }]
            : []),
          ...(userInstructionsBlock
            ? [{
                id: 'user-instructions',
                label: 'Your instructions',
                kind: 'instructions' as const,
                placement: 'preamble' as const,
                order: 30,
                content: userInstructionsBlock,
              }]
            : []),
          ...(memoryBlock
            ? [{
                id: 'memory',
                label: 'Saved memory',
                kind: 'memory' as const,
                placement: 'preamble' as const,
                order: 40,
                content: memoryBlock,
              }]
            : []),
          ...(memorySettings.enabled && memorySettings.autoExtract
            ? [{
                id: 'memory-auto-extract-guidance',
                label: 'Automatic memory guidance',
                kind: 'guidance' as const,
                placement: 'preamble' as const,
                order: 45,
                content: MEMORY_AUTO_EXTRACT_GUIDANCE,
              }]
            : []),
          ...(conversation.computer_use === 1
            ? [{
                id: 'computer-use-guidance',
                label: 'Desktop control guidance',
                kind: 'guidance' as const,
                placement: 'preamble' as const,
                order: 50,
                content: COMPUTER_USE_PROMPT_GUIDANCE,
              }]
            : []),
          {
            id: 'current-time',
            label: 'Current date and time',
            kind: 'guidance',
            placement: 'preamble',
            order: 60,
            content: buildCurrentTimeBlock(body.timeZone),
            required: true,
          },
          ...(project?.instructions
            ? [{
                id: 'project-instructions',
                label: `Project instructions (${project.name})`,
                kind: 'instructions' as const,
                placement: 'body' as const,
                order: 10,
                content:
                  `[Project instructions for "${project.name.replace(/\[End of project instructions\]/gi, '[End of project instructions (escaped)]')}" — follow these for every reply in this project:]\n` +
                  `${project.instructions.replace(/\[End of project instructions\]/gi, '[End of project instructions (escaped)]')}\n` +
                  `[End of project instructions]`,
              }]
            : []),
          {
            id: 'user-message',
            label: 'Message',
            kind: 'message',
            placement: 'body',
            order: 20,
            content: basePromptText,
            required: true,
          },
          ...(steeringOverride
            ? [{
                id: 'steering-note',
                label: 'Steering note',
                kind: 'steering' as const,
                placement: 'end' as const,
                order: 10,
                content: `[Steering note — keep this in focus for your reply:]\n${steeringOverride}\n[End of steering note]`,
                budgetTokens:
                  conversation.steering_note_budget_tokens ?? STEERING_NOTE_DEFAULT_BUDGET_TOKENS,
              }]
            : []),
        ]

        const assembled = assemblePromptContext(inputs, { promptBudgetTokens })
        return reply.send({
          blocks: assembled.blocks,
          dropped: assembled.dropped,
          totalEstimatedTokens: assembled.totalEstimatedTokens,
          promptBudgetTokens: assembled.promptBudgetTokens,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.put(
    '/api/conversations/:id/steering-note',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireCreatorConversation(
          db,
          session.org.id,
          session.user.id,
          convIdParam(request),
        )
        const { steeringNote, budgetTokens } = parseSteeringNoteInput(request.body)
        await db.run(
          `UPDATE conversations
              SET steering_note = $1,
                  steering_note_budget_tokens = $2
            WHERE org_id = $3 AND user_id = $4 AND id = $5`,
          [steeringNote, budgetTokens, session.org.id, session.user.id, conversation.id],
        )
        return reply.send({
          conversationId: conversation.id,
          steeringNote,
          steeringNoteBudgetTokens: budgetTokens,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
