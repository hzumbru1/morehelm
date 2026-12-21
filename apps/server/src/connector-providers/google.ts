/**
 * Native first-party Google Workspace OAuth 2.1 hub connector (`google`).
 *
 * Exposes Gmail, Google Drive, and Google Calendar tools proxied strictly
 * through the hub so the member's Google OAuth tokens never leave the hub.
 */
import {
  clampLimit,
  connectorFetchJson,
  hasControlChars,
  isSafeEmailAddress,
  type NativeConnectorCallContext,
  type NativeConnectorProviderModule,
  type NativeConnectorToolDefinition,
} from './types.js'

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1'
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3'
const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3'

const GMAIL_MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const CALENDAR_ID_RE = /^[A-Za-z0-9._@+-]{1,256}$/
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/

export const GOOGLE_WORKSPACE_TOOLS: readonly NativeConnectorToolDefinition[] = [
  {
    name: 'gws_list_messages',
    description:
      'List recent messages from the signed-in user\'s Gmail mailbox (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'Maximum number of messages to return (1-25, default 10).',
        },
        query: {
          type: 'string',
          description: 'Optional Gmail search query (e.g. "from:alerts is:unread").',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gws_read_message',
    description: 'Read one Gmail message by its Gmail message ID (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'Gmail message ID.' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'gws_send_mail',
    description:
      'Send an email from the signed-in user\'s Gmail account (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient email address.' },
        subject: { type: 'string', description: 'Email subject line (max 250 chars).' },
        body: { type: 'string', description: 'Plain-text email body (max 8000 chars).' },
      },
      required: ['to', 'subject', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'gws_list_drive_files',
    description: 'List or search files in the signed-in user\'s Google Drive (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional filename substring filter; omit to list recently modified files.',
        },
        pageSize: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'Maximum files to return (1-25, default 15).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gws_list_calendar_events',
    description: 'List upcoming events from a Google Calendar (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: {
          type: 'string',
          description: 'Google Calendar ID (defaults to "primary").',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'Maximum events to return (1-25, default 10).',
        },
        timeMin: {
          type: 'string',
          description: 'Optional ISO-8601 start bound (defaults to current time).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gws_create_calendar_event',
    description:
      'Create a new event on the signed-in user\'s Google Calendar (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: {
          type: 'string',
          description: 'Google Calendar ID (defaults to "primary").',
        },
        summary: { type: 'string', description: 'Event title (1-250 chars).' },
        start: { type: 'string', description: 'Start ISO-8601 timestamp (e.g. 2026-05-01T14:00:00Z).' },
        end: { type: 'string', description: 'End ISO-8601 timestamp (e.g. 2026-05-01T15:00:00Z).' },
        description: { type: 'string', description: 'Optional event description (max 4000 chars).' },
        location: { type: 'string', description: 'Optional event location (max 250 chars).' },
        attendees: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of attendee email addresses (max 25).',
        },
      },
      required: ['summary', 'start', 'end'],
      additionalProperties: false,
    },
  },
]

function encodeRawGmailMessage(to: string, subject: string, body: string): string {
  const mime = [
    `To: ${to}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    body,
  ].join('\r\n')
  return Buffer.from(mime, 'utf8').toString('base64url')
}

function validateIsoTimestamp(raw: unknown, field: string): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value || !ISO_DATETIME_RE.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${field} must be a valid ISO-8601 date/time string`)
  }
  return value
}

export async function callGoogleWorkspaceTool(
  ctx: NativeConnectorCallContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `${ctx.tokenType} ${ctx.accessToken}`,
    accept: 'application/json',
  }

  switch (toolName) {
    case 'gws_list_messages': {
      const maxResults = clampLimit(args.maxResults, 10, 25)
      const query = typeof args.query === 'string' ? args.query.trim().slice(0, 200) : ''
      const params = new URLSearchParams({ maxResults: String(maxResults) })
      if (query) params.set('q', query)
      const res = await connectorFetchJson(
        `${GMAIL_API_BASE}/users/me/messages?${params.toString()}`,
        { method: 'GET', headers, label: 'Google Gmail API' },
        ctx,
      )
      if (!res.ok) throw new Error(`Google Gmail API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gws_read_message': {
      const messageId = typeof args.messageId === 'string' ? args.messageId.trim() : ''
      if (!messageId || !GMAIL_MESSAGE_ID_RE.test(messageId)) {
        throw new Error('messageId must be a valid Gmail message ID')
      }
      const res = await connectorFetchJson(
        `${GMAIL_API_BASE}/users/me/messages/${encodeURIComponent(messageId)}?format=full`,
        { method: 'GET', headers, label: 'Google Gmail API' },
        ctx,
      )
      if (!res.ok) throw new Error(`Google Gmail API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gws_send_mail': {
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const subject = typeof args.subject === 'string' ? args.subject.trim() : ''
      const body = typeof args.body === 'string' ? args.body : ''
      if (!isSafeEmailAddress(to)) {
        throw new Error('to must be a valid recipient email address')
      }
      if (!subject || subject.length > 250 || hasControlChars(subject)) {
        throw new Error('subject must be 1-250 characters without control characters')
      }
      if (!body.trim() || body.length > 8_000 || body.includes('\0')) {
        throw new Error('body must be 1-8000 characters')
      }
      const raw = encodeRawGmailMessage(to, subject, body)
      const res = await connectorFetchJson(
        `${GMAIL_API_BASE}/users/me/messages/send`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ raw }),
          label: 'Google Gmail API',
        },
        ctx,
      )
      if (!res.ok) throw new Error(`Google Gmail send returned HTTP ${res.status}`)
      const payload = res.json && typeof res.json === 'object' ? (res.json as Record<string, unknown>) : {}
      return {
        sent: true,
        id: typeof payload.id === 'string' ? payload.id : undefined,
        to,
        subject,
      }
    }

    case 'gws_list_drive_files': {
      const pageSize = clampLimit(args.pageSize, 15, 25)
      const query = typeof args.query === 'string' ? args.query.trim().slice(0, 120) : ''
      const params = new URLSearchParams({
        pageSize: String(pageSize),
        fields: 'files(id,name,mimeType,modifiedTime,size,webViewLink)',
        orderBy: 'modifiedTime desc',
      })
      if (query) {
        const escaped = query.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
        params.set('q', `name contains '${escaped}' and trashed = false`)
      } else {
        params.set('q', 'trashed = false')
      }
      const res = await connectorFetchJson(
        `${DRIVE_API_BASE}/files?${params.toString()}`,
        { method: 'GET', headers, label: 'Google Drive API' },
        ctx,
      )
      if (!res.ok) throw new Error(`Google Drive API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gws_list_calendar_events': {
      const calendarId =
        typeof args.calendarId === 'string' && args.calendarId.trim().length > 0
          ? args.calendarId.trim()
          : 'primary'
      if (!CALENDAR_ID_RE.test(calendarId)) {
        throw new Error('calendarId must be a valid Google Calendar ID')
      }
      const maxResults = clampLimit(args.maxResults, 10, 25)
      const timeMin =
        typeof args.timeMin === 'string' && args.timeMin.trim().length > 0
          ? validateIsoTimestamp(args.timeMin, 'timeMin')
          : new Date().toISOString()
      const params = new URLSearchParams({
        maxResults: String(maxResults),
        singleEvents: 'true',
        orderBy: 'startTime',
        timeMin,
      })
      const res = await connectorFetchJson(
        `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
        { method: 'GET', headers, label: 'Google Calendar API' },
        ctx,
      )
      if (!res.ok) throw new Error(`Google Calendar API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gws_create_calendar_event': {
      const calendarId =
        typeof args.calendarId === 'string' && args.calendarId.trim().length > 0
          ? args.calendarId.trim()
          : 'primary'
      if (!CALENDAR_ID_RE.test(calendarId)) {
        throw new Error('calendarId must be a valid Google Calendar ID')
      }
      const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
      if (!summary || summary.length > 250 || hasControlChars(summary)) {
        throw new Error('summary must be 1-250 characters without control characters')
      }
      const start = validateIsoTimestamp(args.start, 'start')
      const end = validateIsoTimestamp(args.end, 'end')
      if (Date.parse(end) <= Date.parse(start)) {
        throw new Error('end must be after start')
      }
      const description =
        typeof args.description === 'string' ? args.description.slice(0, 4_000) : undefined
      const location =
        typeof args.location === 'string' ? args.location.trim().slice(0, 250) : undefined
      let attendees: Array<{ email: string }> | undefined
      if (Array.isArray(args.attendees)) {
        attendees = []
        for (const item of args.attendees.slice(0, 25)) {
          const email = typeof item === 'string' ? item.trim() : ''
          if (!isSafeEmailAddress(email)) {
            throw new Error('attendees must contain valid email addresses')
          }
          attendees.push({ email })
        }
      }
      const startObj = start.includes('T') ? { dateTime: start } : { date: start }
      const endObj = end.includes('T') ? { dateTime: end } : { date: end }
      const bodyPayload: Record<string, unknown> = {
        summary,
        start: startObj,
        end: endObj,
        ...(description ? { description } : {}),
        ...(location ? { location } : {}),
        ...(attendees && attendees.length > 0 ? { attendees } : {}),
      }
      const res = await connectorFetchJson(
        `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(bodyPayload),
          label: 'Google Calendar API',
        },
        ctx,
      )
      if (!res.ok) throw new Error(`Google Calendar create event returned HTTP ${res.status}`)
      return res.json
    }

    default:
      throw new Error(`Unknown Google Workspace tool: ${toolName}`)
  }
}

export const googleWorkspaceProvider: NativeConnectorProviderModule = {
  provider: 'google',
  label: 'Google Workspace',
  tools: GOOGLE_WORKSPACE_TOOLS,
  callTool: callGoogleWorkspaceTool,
}
