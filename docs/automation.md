# Outside automation

Two ways for something outside MoreHelm to start work. Both are off until a
user creates one.

## Personal API tokens and the hub MCP endpoint

**Account → Outside agents (API tokens)**. Creating one asks for your password
(and two-factor code); SSO-only accounts need a sign-in from the last 10
minutes. The token is shown once; the hub stores only its hash. It expires
after 1 to 365 days (30 by default) and can be revoked at any time.

The endpoint is `https://<your hub>/api/hub-mcp` (MCP over streamable HTTP).
For Claude Code:

```sh
claude mcp add --transport http morehelm https://<your hub>/api/hub-mcp \
  --header "Authorization: Bearer <token>"
```

| Scope | Tools |
| --- | --- |
| `chats:read` | `list_chats`, `read_chat` |
| `chats:write` | `list_computers`, `start_chat`, `send_message` |

What a token can and cannot do:

- It works on this endpoint only. No other route accepts it, so it has no
  admin, settings or saved-key access.
- It sees only your own chats (not ones shared with you) and computers you may
  already use. `read_chat` returns message text, not tool inputs or results.
- `send_message` refuses a chat that approves actions automatically. New chats
  ask before acting.
- A run it starts is treated as unattended, like a scheduled one: no desktop,
  browser, web search or connector tools, and no project instructions.
- **`chats:write` is powerful.** An agent on your computer may read files
  without asking, and a token with both scopes can read the answer. Give it
  only to an agent you would let use your chats.
- Tokens die with a password change or reset, a two-factor change, an email
  change, leaving the workspace, or (for password sign-ins) the workspace
  requiring SSO. "Sign out other sessions" does not revoke them.
- Limits: 60 requests a minute per token, 10 runs a minute per user, 20 live
  tokens. Each tool use is in the audit log, without message text.

## Task webhooks

On a scheduled task, **Webhook → Create webhook** gives a URL
(`/api/hooks/tasks/<id>`) and a secret, shown once. It needs
`INSTANCE_SECRET_KEY`. Pick **No schedule (webhook only)** for a task that has
no timetable.

Send a `POST` with either:

- `Authorization: Bearer <secret>`, or
- `X-Hub-Signature-256: sha256=<HMAC-SHA256 of the raw body>` (GitHub webhooks
  do this when you enter the secret as theirs).

```sh
curl -X POST https://<your hub>/api/hooks/tasks/<id> \
  -H "Authorization: Bearer <secret>" --data '{"build":123,"status":"failed"}'
```

- The body is added after the task's prompt, between tags marked as outside
  data. The computer, folder, model, plan mode and approval mode come from the
  task (or its chat) and nothing in the body can change them. A task bound to a
  chat that approves actions automatically refuses webhooks. Fencing is not a
  guarantee against prompt injection: keep such tasks' prompts narrow and read
  approval cards.
- The same body is accepted once in 30 days (`409` after that). Put a delivery
  id or time in the body if two events can look identical.
- Bodies are limited to 32 KiB; each task accepts 10 calls a minute.
- `202` started. `401` unknown task, no webhook or wrong secret. `409` paused,
  already received, or the previous run is still starting or running. `502`
  the run could not start (the reason is in the task's history).

## Run once

**Once, at a set time** runs a task one time, within the next year, then turns
it off.

Tokens and webhook secrets are not included in backups: create them again after
a restore.
