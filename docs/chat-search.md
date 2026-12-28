# Chat search

Full-text search across conversations, messages and projects, for every
workspace the signed-in user belongs to.

- **Endpoint:** `GET /api/search?q=<query>&limit=<n>` →
  `{ query, hits, total }`. Each hit carries its kind (`message`,
  `conversation`, `project`), a `ts_rank` score, a highlighted snippet,
  and the identifiers a client needs to deep-link: `conversationId` for
  conversation/message hits, plus `messageId` (the message anchor) for
  message hits, and `projectId` for project hits. `limit` defaults to 30
  and is clamped to 1–50; hits of all kinds are merged and re-sorted by
  rank before the limit is applied, and `total` is the number of hits
  returned. The web UI groups the flat list by conversation (projects
  form their own group), renders snippets, and navigates to the
  conversation — scrolling to and flashing the matched message — on
  click.

## FTS approach

Schema v16 adds a **stored generated `search_vector` column** to
`conversations` (title), `messages` (content) and `projects`
(`setweight(name, 'A') || setweight(description, 'B') ||
setweight(instructions, 'C')`, so a name match outranks an instructions
mention), each with a GIN index.

Generated columns were chosen over triggers and expression indexes:

- Postgres maintains a generated column on every insert/update — there
  is no trigger body or application write path to forget, so the vector
  can never go stale.
- One named column keeps the route SQL (filter, `ts_rank`,
  `ts_headline`) short and lets the GIN index be a plain column index.
- The identical DDL runs on production Postgres (`pg`) and on the
  embedded PGlite used in development and tests, because PGlite *is*
  Postgres; the migration is the usual idempotent schema script
  (`CREATE TABLE` for fresh databases, `ADD COLUMN IF NOT EXISTS` +
  `CREATE INDEX IF NOT EXISTS` for existing ones), so pre-v16 databases
  gain backfilled vectors automatically (a generated column is computed
  for existing rows when it is added).

## Query handling

User input is parsed **only** with `websearch_to_tsquery('english', …)`:
it accepts web-style syntax (quoted phrases, `-exclude`, `or`), never
raises a syntax error on arbitrary text, and parses punctuation-only
input to an empty tsquery that matches nothing. Raw `to_tsquery` is
never applied to user input. Queries are trimmed, capped at 200
characters, and queries shorter than 2 characters return
`{ query, hits: [], total: 0 }` with 200 rather than an error.

Snippets come from `ts_headline` with matches wrapped in
`<mark>…</mark>`. The snippet is data, not HTML: the web client splits
on the markers and renders text nodes, so stored message content can
never inject markup into the page.

Conversation titles also match on any part of a word (`ILIKE`, with the
person's wildcards escaped), so half-typed words find a chat. Message
text matches whole words and their stems only.

Within an org, a person finds only chats they created or that were shared
with them.

## Tenancy

Every search query filters on `org_id = ANY($orgIds)`, where `$orgIds`
is **every** org the caller belongs to (queried from `memberships`, the
Mission Control model — search spans the user's workspaces, not just
the session's primary org). Messages are reached through a join on
their conversation's `org_id`. Snippets and the total come from the
same filtered queries, so another org's content cannot leak through a
headline, a conversation title, or a count. There is no org parameter:
the caller's memberships are the only scope.
