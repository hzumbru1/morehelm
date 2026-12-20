/**
 * Research mode core (schema v29).
 *
 * A research run creates a dedicated conversation, runs through the chat /
 * Mission Control `startRun` plumbing with a structured multi-source research
 * prompt, and on completion ensures the synthesized report is persisted as a
 * versioned `document` rich artifact in the caller's Artifact Library.
 */
import {
  MAX_RICH_ARTIFACT_CONTENT_LENGTH,
  MAX_RICH_ARTIFACT_TITLE_LENGTH,
  RESEARCH_DEPTHS,
  truncateToUtf16Length,
  type ResearchDepth,
  type ResearchRun,
  type ResearchRunStatus,
} from '@overseeker/shared'
import { nowIso, type Db } from './db.js'
import { createRichArtifact } from './rich-artifacts.js'
import type { RunRegistry } from './runs.js'
import { BadRequestError } from './tenancy.js'
import { thawConversation } from './conversation-cold-archive.js'
export const DB_NOW_SQL = `to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
export async function dbNowMs(db: Db): Promise<number> { const r=await db.get<{n:string}>(`SELECT ${DB_NOW_SQL} AS n`); const t=Date.parse(r?.n??''); return Number.isFinite(t)?t:Date.now() }

export const MAX_RESEARCH_TOPIC_LENGTH = 500
export const MAX_RESEARCH_SOURCES = 20
export const MAX_RESEARCH_SOURCE_LENGTH = 500
/** Grace window before an unstarted/missing research run is treated as a hub-restart orphan. */
export const RESEARCH_RECONCILE_GRACE_MS = 120_000
/** How often the owning process proves a research run is still alive (#63). */
export const RESEARCH_HEARTBEAT_MS = 5_000
/**
 * How old a heartbeat may get before another process may call the run
 * orphaned. Twelve missed beats: long enough that a garbage-collection
 * pause, a slow query or a few seconds of clock skew between hosts
 * can't fail a healthy run, short enough that a crashed owner doesn't
 * leave the row "running" for the rest of the afternoon.
 */
export const RESEARCH_HEARTBEAT_STALE_MS = 60_000

export interface ResearchRunRow {
  id: string
  org_id: string
  user_id: string
  device_id: string
  device_name?: string | null
  conversation_id: string
  project_id: string | null
  topic: string
  depth: string
  sources_json: string | null
  status: string
  report_artifact_id: string | null
  /** Identity of the chat run this research started (#73); null on pre-v41 rows. */
  run_id?: string | null
  /** Hub process running the turn (#63); null on pre-v42 rows. */
  owner_process_id?: string | null
  /** When that process last proved it was alive; null on pre-v42 rows. */
  heartbeat_at?: string | null
  /** A cancel recorded by a process that doesn't hold the run. */
  cancel_requested_at?: string | null
  error: string | null
  created_at: string
  finished_at: string | null
}

export function parseResearchDepth(value: unknown): ResearchDepth {
  if (value === undefined || value === null || value === '') return 'standard'
  if (typeof value === 'string' && (RESEARCH_DEPTHS as readonly string[]).includes(value)) {
    return value as ResearchDepth
  }
  throw new BadRequestError(`depth must be one of: ${RESEARCH_DEPTHS.join(', ')}`)
}

export function parseResearchTopic(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestError('topic is required')
  const trimmed = value.replace(/\s+/g, ' ').trim()
  if (!trimmed) throw new BadRequestError('topic is required')
  if (trimmed.length > MAX_RESEARCH_TOPIC_LENGTH) {
    throw new BadRequestError(`topic must be ${MAX_RESEARCH_TOPIC_LENGTH} characters or fewer`)
  }
  return trimmed
}

export function parseResearchSources(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new BadRequestError('sources must be an array of strings')
  if (value.length > MAX_RESEARCH_SOURCES) {
    throw new BadRequestError(`at most ${MAX_RESEARCH_SOURCES} sources are allowed`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new BadRequestError('each source must be a string')
    const trimmed = item.trim()
    if (!trimmed) continue
    if (trimmed.length > MAX_RESEARCH_SOURCE_LENGTH) {
      throw new BadRequestError(`each source must be ${MAX_RESEARCH_SOURCE_LENGTH} characters or fewer`)
    }
    out.push(trimmed)
  }
  return out
}

function decodeSources(json: string | null): string[] {
  if (!json) return []
  try {
    const parsed = JSON.parse(json) as unknown
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : []
  } catch {
    return []
  }
}

export function rowToResearchRun(row: ResearchRunRow): ResearchRun {
  const depth: ResearchDepth = (RESEARCH_DEPTHS as readonly string[]).includes(row.depth)
    ? (row.depth as ResearchDepth)
    : 'standard'
  const status: ResearchRunStatus =
    row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled'
      ? row.status
      : 'running'
  return {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    deviceId: row.device_id,
    ...(row.device_name ? { deviceName: row.device_name } : {}),
    conversationId: row.conversation_id,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    topic: row.topic,
    depth,
    sources: decodeSources(row.sources_json),
    status,
    ...(row.report_artifact_id ? { reportArtifactId: row.report_artifact_id } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.created_at,
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
  }
}

export function buildResearchPrompt(input: {
  topic: string
  depth: ResearchDepth
  sources: string[]
}): string {
  const depthGuidance =
    input.depth === 'quick'
      ? 'Keep the investigation focused and concise (key findings, trade-offs, and citations).'
      : input.depth === 'deep'
        ? 'Conduct an exhaustive multi-angle investigation: decompose into sub-questions, verify claims across multiple sources, surface contradictions and edge cases, and include concrete evidence and citations.'
        : 'Investigate thoroughly across multiple sources, synthesize key findings, compare alternatives, and cite every claim.'
  const sourceBlock =
    input.sources.length > 0
      ? `\nSeed sources to examine first:\n${input.sources.map((s) => `- ${s}`).join('\n')}\n`
      : ''
  return (
    `[Research Mode — ${input.depth}]\n` +
    `Topic: ${input.topic}\n` +
    sourceBlock +
    `\nInstructions: ${depthGuidance}\n` +
    `Deliver the final synthesis as a well-structured markdown report inside a \`\`\`document fence ` +
    `(starting with an H1 title, executive summary, detailed findings, trade-offs/risks, and a Sources section).`
  )
}

/**
 * A fallback report title that the artifact store — and therefore a
 * backup restore — will accept (#73). Topics run to
 * {@link MAX_RESEARCH_TOPIC_LENGTH} characters while artifact titles
 * cap at 200, and `createRichArtifact` doesn't re-validate titles its
 * callers built, so an untrimmed `Research: <topic>` used to store a
 * report that made the hub's own backup reject on restore.
 */
export function researchReportTitle(topic: string): string {
  const full = `Research: ${topic.trim()}`
  if (full.length <= MAX_RICH_ARTIFACT_TITLE_LENGTH) return full
  return `${truncateToUtf16Length(full, MAX_RICH_ARTIFACT_TITLE_LENGTH - 1).trimEnd()}…`
}

/**
 * Fallback report content capped at what the artifact store accepts,
 * with the truncation said out loud rather than silent. The full turn
 * stays in the conversation either way.
 */
export function researchReportContent(topic: string, turnText: string): string {
  const full = `# Research Report: ${topic}\n\n${turnText.trim()}`
  if (full.length <= MAX_RICH_ARTIFACT_CONTENT_LENGTH) return full
  const note =
    '\n\n---\n\n*This report was truncated to fit the artifact size limit. The full research turn is in the conversation.*'
  return truncateToUtf16Length(full, MAX_RICH_ARTIFACT_CONTENT_LENGTH - note.length) + note
}

/** True while a research row's owner has beaten recently enough to trust. */
export function researchHeartbeatFresh(
  row: Pick<ResearchRunRow, 'heartbeat_at'>,
  nowMs: number = Date.now(),
): boolean {
  const beatMs = Date.parse(row.heartbeat_at ?? '')
  if (!Number.isFinite(beatMs)) return false
  // A heartbeat from the future is clock skew between hosts, not
  // evidence of death, so it counts as fresh rather than stale.
  return nowMs - beatMs <= RESEARCH_HEARTBEAT_STALE_MS
}

/**
 * Keep a research row's heartbeat current while this process holds
 * the run, and honour a cancel another process recorded (#63).
 *
 * The beat only ever touches a row that's still running and still
 * ours, so it can't resurrect a settled run or steal one. It stops
 * on its own in every ending: the run leaves the local registry (it
 * finished, and its finished_runs row is the record now), the row
 * stops being running, or setup never produced a run at all. That
 * last case needs its own bound because "not local yet" and "never
 * coming" look the same from here — the starter reserves the
 * conversation synchronously, so a run that hasn't appeared within
 * minutes isn't setting up, it's gone, and letting the heartbeat go
 * stale is what lets reconciliation say so.
 *
 * Returns a stop function for the starter's failure path.
 */
export function startResearchHeartbeat(
  db: Db,
  input: {
    researchId: string
    conversationId: string
    runId: string
    runs: RunRegistry
    intervalMs?: number
  },
): () => void {
  const owner = input.runs.processId
  const startedMs = Date.now()
  let seenLocal = false
  let stopped = false
  const stop = () => {
    stopped = true
    clearInterval(timer)
  }
  const tick = async () => {
    if (stopped) return
    const active = input.runs.get(input.conversationId)
    const oursLive = active?.runId === input.runId
    const oursStarting = input.runs.startReservationRunId(input.conversationId) === input.runId
    if (oursLive || oursStarting) seenLocal = true
    else if (seenLocal || Date.now() - startedMs > RESEARCH_RECONCILE_GRACE_MS * 2) {
      stop()
      return
    }
    const row = await db.get<{ cancel_requested_at: string | null }>(
      `UPDATE research_runs SET heartbeat_at = ${DB_NOW_SQL}
        WHERE id = $1 AND status = 'running' AND owner_process_id = $2
        RETURNING cancel_requested_at`,
      [input.researchId, owner],
    )
    if (!row) {
      stop()
      return
    }
    if (row.cancel_requested_at) {
      // The cancel arrived on another process, which had no run to
      // cancel and said so in the row instead of stamping it. This
      // process holds the run, so it does the cancelling — through
      // the same identity checks the cancel route uses, because a
      // follow-up holding the conversation now isn't ours to kill.
      if (oursLive && active) active.cancel()
      else if (oursStarting) input.runs.cancelStart(input.conversationId, input.runId)
    }
  }
  const timer = setInterval(() => {
    void tick().catch(() => undefined)
  }, input.intervalMs ?? RESEARCH_HEARTBEAT_MS)
  timer.unref?.()
  return stop
}

export interface ReconcileResearchRunsOptions {
  orgId: string
  userId?: string
  runId?: string
  conversationId?: string
  runs?: RunRegistry
}

/**
 * Reconcile running research rows against `finished_runs` and the live run
 * registry (#16, #17, #31, NEW-28).
 *
 * - Correlates to the research run's own turn by stored identity
 *   (`research_runs.run_id` = the run's id from start, reused as its
 *   `finished_runs` row id, #73) BEFORE checking whether a newer
 *   follow-up run is currently active. Rows written before v41 have no
 *   run_id and keep the old timestamp correlation
 *   (`started_at >= created_at - 5s`, oldest first) — a fallback for
 *   legacy rows only, never for new ones.
 * - Resolves the report strictly from that turn's `assistant_message_id` and creates
 *   fallback reports with an idempotent `sourceRef` so concurrent polls cannot duplicate.
 * - Downgrades `completed` runs with no report to `failed` with an explicit `error`,
 *   and persists `finished_runs.error` on failed runs.
 * - Marks runs orphaned by a hub restart (`!finished`, not live/reserved, and older
 *   than boot or grace) as `failed` with `"interrupted by hub restart"`.
 */
export async function reconcileResearchRuns(
  db: Db,
  optsOrOrgId: ReconcileResearchRunsOptions | string,
  extra?: Omit<ReconcileResearchRunsOptions, 'orgId'>,
): Promise<void> {
  const opts: ReconcileResearchRunsOptions =
    typeof optsOrOrgId === 'string' ? { orgId: optsOrOrgId, ...extra } : optsOrOrgId

  const clauses = ["(status = 'running' OR (status='failed' AND error='interrupted by hub restart'))", 'org_id = $1'] // late finished row repairs our own interrupted stamp
  const params: unknown[] = [opts.orgId]
  if (opts.userId) {
    params.push(opts.userId)
    clauses.push(`user_id = $${params.length}`)
  }
  if (opts.runId) {
    params.push(opts.runId)
    clauses.push(`id = $${params.length}`)
  }
  if (opts.conversationId) {
    params.push(opts.conversationId)
    clauses.push(`conversation_id = $${params.length}`)
  }

  const rows = await db.all<ResearchRunRow>(
    `SELECT * FROM research_runs WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC`,
    params,
  )

  const judgedNowMs = await dbNowMs(db)
  for (const row of rows) {
    const createdMs = Date.parse(row.created_at)
    const earliestStart = Number.isFinite(createdMs)
      ? new Date(createdMs - 5_000).toISOString()
      : row.created_at

    // Match the research run's own turn. With a stored run_id that is
    // an identity lookup, immune to follow-ups, clock skew and runs
    // that started within the old five-second lookback; without one
    // (pre-v41 rows) it falls back to the earliest finished run at or
    // after research_runs.created_at, NOT the latest in the conversation.
    let finished = row.run_id
      ? await db.get<{
          outcome: string
          finished_at: string
          error: string | null
          assistant_message_id: string | null
        }>(
          `SELECT outcome, finished_at, error, assistant_message_id
             FROM finished_runs
            WHERE id = $1 AND conversation_id = $2 AND org_id = $3`,
          [row.run_id, row.conversation_id, row.org_id],
        )
      : await db.get<{
          outcome: string
          finished_at: string
          error: string | null
          assistant_message_id: string | null
        }>(
          `SELECT outcome, finished_at, error, assistant_message_id
             FROM finished_runs
            WHERE conversation_id = $1 AND org_id = $2 AND started_at >= $3
            ORDER BY started_at ASC LIMIT 1`,
          [row.conversation_id, row.org_id, earliestStart],
        )

    if (!finished) {
      const cold = await db.get<{cold_archived_at:string|null}>('SELECT cold_archived_at FROM conversations WHERE id=$1 AND org_id=$2',[row.conversation_id,row.org_id])
      if (cold?.cold_archived_at) {
        await thawConversation(db,row.org_id,row.conversation_id).catch(()=>false)
        finished = await db.get(`SELECT outcome, finished_at, error, assistant_message_id FROM finished_runs WHERE conversation_id=$1 AND org_id=$2 AND ($3::text IS NULL OR id=$3) ORDER BY started_at ASC LIMIT 1`,[row.conversation_id,row.org_id,row.run_id??null])
      }
    }
    if (!finished) {
      if (row.status !== 'running') continue
      // Is OUR run the live one? Only identity can say so: a follow-up
      // holding the conversation doesn't count — our run ended (its
      // finished row may still be landing, which the orphan grace
      // below covers) or never started. A pre-v41 row has no identity,
      // and it cannot own a live run in this process anyway: runs do
      // not survive the restart that upgraded the hub past v41, so
      // whoever holds its conversation now is somebody else's
      // follow-up by construction. Treating that follow-up as ours
      // kept the legacy row "running" forever and let a stale cancel
      // kill the follow-up. A start reservation for our own run_id
      // still defers judgement; an unattributable one (no identity
      // stored on it) defers too, because setup spans are short and
      // the grace below decides on the next poll.
      const active = opts.runs?.get(row.conversation_id)
      const oursIsLive = row.run_id !== null && row.run_id !== undefined && active?.runId === row.run_id
      const reservedRunId = opts.runs?.startReservationRunId(row.conversation_id) ?? null
      const oursIsStarting =
        Boolean(opts.runs?.isStartReserved(row.conversation_id)) &&
        (reservedRunId === null || reservedRunId === row.run_id)
      if (oursIsLive || oursIsStarting) {
        continue
      }
      if (opts.runs) {
        // "Not in my registry" only ever meant "not mine" (#63). On a
        // multi-process Postgres hub the old rule failed healthy runs
        // whenever a poll landed on a sibling, and completion never
        // repaired the row, because reconciliation only moves rows
        // still marked running. The heartbeat is the shared fact, so
        // it decides whenever there is one: fresh means somebody is
        // running this turn, whoever's registry we're looking at, and
        // stale means the owner stopped beating without leaving a
        // finished row.
        //
        // Rows with no heartbeat predate v42. They can't be running in
        // this process, but a rolling upgrade can leave one running
        // in a sibling that hasn't restarted yet, and nothing in the
        // row tells those apart. The restart rule stays for them
        // because it's the only signal there is; the window closes as
        // soon as every process runs code that beats.
        const orphanedByRestart = row.heartbeat_at
          ? !researchHeartbeatFresh(row, judgedNowMs)
          : Number.isFinite(createdMs) &&
            (createdMs < opts.runs.startedAtMs - 5_000 ||
              createdMs <= Date.now() - RESEARCH_RECONCILE_GRACE_MS)
        if (orphanedByRestart) {
          await db.run(
            // The heartbeat we judged is part of the predicate, so an
            // owner that was merely slow and beat between the read and
            // this write keeps its run.
            `UPDATE research_runs
                SET status = 'failed', error = $1, finished_at = $2
              WHERE id = $3 AND status = 'running'
                AND heartbeat_at IS NOT DISTINCT FROM $4`,
            ['interrupted by hub restart', nowIso(), row.id, row.heartbeat_at ?? null],
          )
        }
      }
      continue
    }

    let nextStatus: ResearchRunStatus =
      finished.outcome === 'completed'
        ? 'completed'
        : finished.outcome === 'cancelled'
          ? 'cancelled'
          : 'failed'
    let nextError: string | null =
      nextStatus === 'failed'
        ? (finished.error?.trim() || 'research run failed')
        : null

    let reportArtifactId = row.report_artifact_id
    if (nextStatus === 'completed' && !reportArtifactId) {
      // Strictly attribute report content to THIS research turn's assistant message.
      let turnMsg: { id: string; content: string } | undefined
      if (finished.assistant_message_id) {
        turnMsg = await db.get<{ id: string; content: string }>(
          `SELECT id, content FROM messages
            WHERE id = $1 AND conversation_id = $2 AND role = 'assistant'`,
          [finished.assistant_message_id, row.conversation_id],
        )
      } else {
        // Legacy pre-v40 finished_runs fallback: earliest assistant message
        // created between research start and this run's finish.
        const finishedMs = Date.parse(finished.finished_at)
        const latestEnd = Number.isFinite(finishedMs)
          ? new Date(finishedMs + 5_000).toISOString()
          : nowIso()
        turnMsg = await db.get<{ id: string; content: string }>(
          `SELECT id, content FROM messages
            WHERE conversation_id = $1 AND role = 'assistant'
              AND created_at >= $2 AND created_at <= $3
            ORDER BY created_at ASC LIMIT 1`,
          [row.conversation_id, earliestStart, latestEnd],
        )
      }

      if (turnMsg) {
        const existing = await db.get<{ id: string }>(
          `SELECT id FROM rich_artifacts
            WHERE org_id = $1 AND conversation_id = $2 AND source_message_id = $3 AND kind = 'document'
            ORDER BY created_at ASC LIMIT 1`,
          [row.org_id, row.conversation_id, turnMsg.id],
        )
        if (existing) {
          reportArtifactId = existing.id
        } else if (turnMsg.content.trim()) {
          const sourceRef = `research-report:${row.id}`
          const created = await createRichArtifact(db, {
            orgId: row.org_id,
            kind: 'document',
            title: researchReportTitle(row.topic),
            content: researchReportContent(row.topic, turnMsg.content),
            origin: 'run',
            createdBy: row.user_id,
            conversationId: row.conversation_id,
            projectId: row.project_id,
            sourceMessageId: turnMsg.id,
            sourceRef,
          })
          if (created) {
            reportArtifactId = created.id
          } else {
            // Concurrent poll inserted the idempotent source_ref first.
            const raced = await db.get<{ id: string }>(
              `SELECT id FROM rich_artifacts WHERE org_id = $1 AND source_ref = $2`,
              [row.org_id, sourceRef],
            )
            if (raced) reportArtifactId = raced.id
          }
        }
      }

      if (!reportArtifactId) {
        nextStatus = 'failed'
        nextError = 'research run completed without producing a report'
      }
    }

    await db.run(
      `UPDATE research_runs
          SET status = $1, report_artifact_id = $2, error = $3, finished_at = $4
        WHERE id = $5 AND (status = 'running' OR (status='failed' AND error='interrupted by hub restart'))`,
      [nextStatus, reportArtifactId, nextError, finished.finished_at || nowIso(), row.id],
    )
  }
}
