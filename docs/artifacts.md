# Artifacts preview

A side panel in the chat view that renders artifact-worthy assistant
output — self-contained HTML, Markdown, SVG, and code — next to the
transcript, instead of leaving it as raw fenced text in a bubble.

Five further kinds — **documents**, **sheets**, **slides**, interactive
**apps**, and **3D models** (`model3d`) — are *rich* artifacts: stored
server-side (versioned, editable, exportable, and optionally publishable via
org-internal share links `GET /api/artifacts/shared/:token`) and listed in the
**Artifacts library** (left sidebar → **Artifacts**). Documents, sheets, slides,
and apps are materialized from fenced assistant output; `model3d` artifacts are
created by the sandboxed `morehelm-cad` MCP tools (`cad_run_build123d`,
`cad_ingest_model`) or direct 3D model upload (`POST /api/artifacts/import-3d`).
See "Stored rich artifacts" and "3D CAD & Model Artifacts (`model3d`)" below.

Open the in-chat preview from the top-right **Workspace Panel** toggle (the icon
shows the artifact count) and select the **Artifacts** tab. The panel lists every artifact in the
current conversation, in message order, and stays in sync while a reply
streams in: the in-flight streaming text is fed through the same
detection, so an artifact appears (and grows) as its fence arrives.
Selecting an entry renders it in the lower half of the panel; the
selection defaults to the newest artifact.

## Detection

Detection is a pure function in `packages/shared/src/artifacts.ts`
(`extractArtifacts` / `extractArtifactsFromMessages`), unit-tested in
`apps/server/test/artifacts.test.ts`. No server surface was added.

Rules:

- Only **assistant** messages produce artifacts.
- A fenced code block (``` or ~~~, at most 3 spaces of indent) becomes
  an artifact when the first word of its info string — lower-cased,
  attributes like `{1,2}` ignored — is in the documented language set:
  `html`, `markdown`/`md`, `svg`, `xml`, `css`, `javascript`/`js`,
  `typescript`/`ts`, `jsx`, `tsx`, `json`, `python`/`py`,
  `bash`/`sh`/`shell`/`zsh`, `sql`, `yaml`/`yml`, `toml`, `go`,
  `rust`/`rs`, `java`, `c`, `cpp`/`c++`, `csharp`/`cs`, `ruby`/`rb`,
  `php`, `swift`, `kotlin`, `diff`, `text`/`txt`, plus the rich kinds
  `document`, `sheet` (aliases `csv`, `tsv`) and `slides`. Aliases
  normalise to the canonical language shown in the list.
- A fence with **no language** or an unlisted language (e.g. `mermaid`)
  is not an artifact. Indented code blocks and inline code never are.
- An **unterminated fence** (a reply still streaming) still yields an
  artifact with the content seen so far.
- If an artifact's content itself contains triple-backtick fences,
  wrap it in a longer fence (four or more backticks): the extractor
  follows standard fence-length rules, so an equal-length inner fence
  ends the artifact early. The hub prepends a short version of this
  guidance to every run prompt.
- Each artifact gets a stable id `<messageId>#artifact-<n>` and a
  title:
  - markdown: first ATX heading, else first non-empty line;
  - html: `<title>` text, else first `<h1>` text;
  - svg: inner `<title>` text;
  - code: first non-empty line;
  - fallback: `<Language> <n>` (1-based within the message).
  Titles are capped at 200 characters — the same cap the
  stored-artifact API enforces, so a derived title is the title a
  stored artifact gets; the panel and library truncate visually.

## Rendering per kind

| Kind | Languages | Renderer |
| --- | --- | --- |
| `html` | html | Sandboxed iframe (`srcDoc`) |
| `markdown` | markdown, md | Built-in safe markdown renderer (below) |
| `document` | document | The markdown renderer in a document reading view |
| `sheet` | sheet, csv, tsv | A grid: header row, numeric cells right-aligned |
| `slides` | slides | A deck: one slide at a time, prev/next + arrow keys |
| `app` | app, interactive | Sandboxed iframe (`allow-scripts` only) with reload & `.html` export |
| `model3d` | model3d | Offline bundled Three.js viewport (orbit, section, explode, parameter sliders, 3D surface pin comments, STEP/STL/3MF/GLB/PY exports) |
| `svg` | svg | Sandboxed iframe (`srcDoc`), no scripts |
| `code` | everything else | Plain `<pre>` text |

The web app has no external markdown renderer, sanitizer, or syntax
highlighter dependency: code is shown as clean
monospaced text rather than highlighted markup. The built-in renderer
(`MarkdownView` in `apps/web/src/components/MarkdownView.tsx`) also
renders pipe tables, which documents rely on.

Every artifact view offers **Copy** (clipboard) and **Download**
(a Blob download named from the slugified title plus the language
extension; file artifacts keep their original basename).

The markdown renderer (`MarkdownView` in
`apps/web/src/components/MarkdownView.tsx`) is deliberately small:
headings, paragraphs, bullet/numbered lists, blockquotes, fenced code,
horizontal rules, pipe tables, and inline code/bold/italic/links. It
builds React elements from the source text — there is no HTML parsing
step at all.
Links render only for `http(s)://` and `mailto:` hrefs (opened with
`rel="noreferrer noopener"`); other hrefs degrade to plain text.
Images are not loaded (their alt text is not rendered either way the
source is just literal text unless it matches the constructs above).

## File artifacts

On open-terminal devices the panel also lists **Changed files**: the
files `GET /api/devices/:id/git` reports as changed in the
conversation's working directory (the same git report the Files pane
shows), refreshed after every run. Deleted files are skipped.
Selecting one loads its text through the existing
`GET /api/devices/:id/files/content` endpoint and renders it with the
same renderers, keyed by extension (`.md` → markdown, `.html` → html,
`.svg` → svg, known code extensions → code; known binary extensions
and extensionless files are not offered a preview). This reuses the
device files machinery as-is — no new routes, and the device/org
scoping of those endpoints is unchanged.

## Security model

Assistant output is untrusted content (it can quote arbitrary web
pages, files, and tool output), so artifact rendering is built so that
content can never execute in, or reach into, the hub origin:

- **HTML** renders only inside `<iframe sandbox="allow-scripts">` with
  `srcDoc`. `allow-same-origin` is **never** granted: the document runs
  on an opaque origin, so even scripted artifacts cannot read the hub's
  DOM, `localStorage`, or cookies, and cannot make credentialed
  requests as the hub. `allow-top-navigation` and `allow-forms` are
  also not granted. Two policies bound the network side, because
  neither one covers the other's half. A CSP injected as the first
  thing in the artifact (`apps/web/src/sandboxed-html.ts`) blocks
  every resource it could load — scripts, images, `fetch`, sockets,
  nested frames, form posts. CSP doesn't govern where a document
  navigates itself, though, so the artifact sits inside a small
  hub-owned wrapper document whose only directive is
  `frame-src 'none'`. That directive restricts the URLs an embedding
  document may load into nested frames, and a frame navigating itself
  counts, so `location=`, a meta refresh, a scripted link click and
  the rest are refused while `srcdoc` still renders. Hash routing
  inside the artifact keeps working. Two channels neither policy
  governs get their own answer. Chrome treats `<link rel="prerender">`
  as a speculative top-level navigation, so it carries a real GET —
  query string and all — through both policies, static or scripted;
  no CSP directive, Permissions-Policy feature, `allow` attribute or
  `credentialless` frame stopped it when that was measured in headless
  Chrome. The hub therefore strips links, frames, objects, speculation
  rules and refresh metas out of the artifact's markup with the
  browser's own parser before the frame sees it, and a guard script
  that runs first inside the frame refuses the same elements at every
  DOM door, so a link never connects and a later `rel`/`href` change
  has nothing to arm. The guard also removes `RTCPeerConnection`,
  which finally means something once nested `srcdoc` frames can't
  supply a fresh realm: WebRTC isn't just a STUN packet, its ICE
  gathering resolves whatever hostnames the artifact names, so typed
  data in a subdomain would otherwise leave through DNS even when
  nothing answers. Honesty matters here, though. The sandbox and the
  two CSPs are browser boundaries; the guard is a patched realm, and a
  DOM door a browser adds tomorrow could reopen a channel. The
  preview copy says what the hub blocks and tells viewers not to type
  secrets into an artifact they don't trust, instead of claiming the
  frame has no network access. Nested previews inside an artifact are
  the visible cost, which the CSP already claimed to refuse.
- **SVG** renders only inside `<iframe sandbox="">` with `srcDoc` —
  no scripts at all. Raw SVG is never injected into the hub DOM (SVG
  can carry `<script>` and event-handler attributes).
- **Markdown** never becomes HTML markup: the renderer constructs
  React elements and React escapes all text, so `<script>` in a
  markdown artifact is displayed, not executed. Href allow-listing
  blocks `javascript:`/`data:` links.
- **Code** is text in a `<pre>`.
- There is **no `dangerouslySetInnerHTML`** in the artifacts code, no
  new dependency, and no change to how the hub serves the web app (no
  CSP weakening — the iframes' `sandbox` attribute is the isolation
  boundary, independent of page CSP).
- Downloads are same-page Blob URLs created from the artifact text;
  filenames are slugified (message artifacts) or the file's basename.

## Limitations

- Detection is fence-based only: HTML the assistant writes without a
  fence, or in a tool result, is not an artifact.
- The markdown renderer is a subset (no nested lists, no images, no
  reference-style links) — enough to read a generated document, not a
  full CommonMark engine.
- Code is not syntax-highlighted (no highlighter dependency exists in
  the web app yet).

## Stored rich artifacts

The rich kinds (`document`, `sheet`, `slides`, `app`, `model3d`) additionally
live server-side, so they can be versioned, edited, exported and browsed
across conversations. Everything else about detection is unchanged:
the chat panel still derives and renders every kind ephemerally,
including rich kinds whose stored form was rejected (see below).

### Data model

Schema version 22 introduced rich artifacts, and schema version 57
(`apps/server/src/db.ts`) extended them with binary CAD blobs and 3D point
comment anchors (`model3d_point`):

- `rich_artifacts(id, org_id, conversation_id, project_id,
  source_message_id, source_ref, kind, title, origin, created_by,
  current_version, created_at, updated_at)` — one row per artifact.
  `origin` is `run` (materialized from a reply or CAD MCP tool) or `user`
  (created or imported through the API).
- `rich_artifact_versions(id, artifact_id, version, content,
  created_by, created_at)` — append-only: version 1 is the original
  content and every edit or parametric rebuild inserts the next version. Rows
  are never rewritten, so history cannot be silently overwritten.
- `artifact_blobs(id, org_id, sha256, mime_type, filename, byte_length, data,
  created_by, created_at)` — org-scoped immutable binary payloads (`.glb`,
  `.step`, `.stl`, `.3mf`, preview `.png`, capped at 25 MiB per blob) referenced
  by compact `morehelm.model3d.v1` JSON manifests so binary payloads never
  bloat `rich_artifact_versions.content`.

Caps: content ≤ 1,000,000 characters per version; title ≤ 200
characters; sheets ≤ 10,000 rows × 100 columns. Deleting a
conversation or project does not delete its artifacts — they outlive
the chat (the conversation/project link simply stops resolving).

### Creation

Two paths, one store:

- **From a run.** `insertMessage` (the single message-persistence
  path) materializes rich fences from every finished assistant
  message via `materializeRichArtifacts`
  (`apps/server/src/rich-artifacts.ts`). The extractor's stable id
  (`<messageId>#artifact-<n>`) is stored as `source_ref` under a
  unique index, so materialization is idempotent per message. The
  artifact inherits the conversation's org and project. Content the
  API would reject (a malformed sheet, an over-cap body) is *not*
  stored — the fence still renders in the chat panel — and when the
  rejection is a size cap, the panel flags the artifact as too large
  to save to the library rather than letting it look stored (a
  malformed sheet shows its parse error instead) — because storing
  it would split the run path from the API path. Materialization is
  best-effort with failures logged: it never blocks the chat message.
- **Through the API.** `POST /api/artifacts {kind, title?, content,
  conversationId?, projectId?}` creates one directly (the library's
  "New artifact" form uses it). A conversation link derives the
  project from the conversation.

### API

`apps/server/src/routes/artifacts.ts`:

- `GET /api/artifacts?kind=&q=&conversationId=&projectId=` — the
  library list (org-scoped, newest-updated first), with the
  conversation title and project name joined in.
- `POST /api/artifacts` — create (above).
- `GET /api/artifacts/:id` — detail: current content + version list.
- `PATCH /api/artifacts/:id {title}` — rename.
- `DELETE /api/artifacts/:id` — delete the artifact and its versions.
- `POST /api/artifacts/:id/versions {content}` — append an edit as a
  new version (validated exactly like creation).
- `GET /api/artifacts/:id/versions/:version` — one version's content.
- `GET /api/artifacts/:id/blobs/:blobId` — download an org-scoped binary CAD
  blob belonging to a `model3d` artifact (verifies `org_id`, parent artifact
  visibility, and manifest membership via `collectModel3dBlobIds`; returns `404`
  on any cross-org or cross-artifact lookup and serves `X-Content-Type-Options: nosniff`
  with a `sandbox` CSP and `Cache-Control: no-store`).
- `GET /api/artifacts/shared/:token/blobs/:blobId` — download a binary CAD blob
  for an org-shared `model3d` link (`/#artifact=<token>`) with authenticated org
  session checks, `requireSharedArtifactRow`, manifest blob membership
  verification (optional `?version=`), and the same `nosniff` / `sandbox` CSP /
  `no-store` headers.
- `POST /api/artifacts/:id/rebuild {parameters, edits?}` — re-run a `model3d`
  artifact's stored parametric `build123d` script with updated numeric parameter
  values in the sandboxed CAD runner, store fresh blobs transactionally, and
  append a new artifact version (rate-limited per user).
- `POST /api/artifacts/import-3d` — directly upload a `.glb`, `.step`, `.stp`,
  `.stl`, or `.3mf` file (rate-limited per user; validated for magic bytes,
  GLB v2 JSON URI allowlist, 3MF ZIP EOCD/zip-bomb checks, and the 25 MiB cap;
  converted to `.glb` when needed) as a new `model3d` artifact.
- `GET /api/artifacts/:id/export?format=&version=` — download one
  version (below).

Tenancy follows conversations and projects. The creator sees an artifact,
and so do the people its chat is shared with. An artifact made directly in a
project is visible to the people who can use that project. Everyone in the
workspace can see and edit one whose creator allowed workspace editing. For
anyone else, and in another org, it is a 404. Audit:
`artifact.create` / `artifact.update` / `artifact.delete` (kind,
title and version numbers only — never content).

### Content forms

- **Document**: markdown source, rendered by `MarkdownView` in a
  reading view.
- **Sheet**: CSV text is the stored form — it is what the agent
  emits, what the editor shows, and what the CSV export returns
  byte-for-byte. Parsing/validation is one shared implementation
  (`parseCsv` / `validateSheetContent` in
  `packages/shared/src/artifacts.ts`): RFC-4180-style quoting; an
  unterminated quoted field is malformed and rejected. Ragged rows
  are accepted; the grid pads short rows. The grid renders at most
  500 rows × 50 columns and says so when it caps — the download is
  always complete.
- **Slides**: markdown source; a line containing only `---` starts a
  new slide (`splitSlides` in the shared module). A `---` inside a
  fenced code block does not split — a YAML front-matter example
  shown in a code fence stays on its slide, in the deck view and the
  PDF export alike. A `---` directly
  under a heading is a separator here, not a setext underline — that
  is the convention, in the deck view and the PDF export alike.

### Editing

Source-level only (no WYSIWYG): the library detail offers the raw
source with a live preview (Source / Split / Preview), and saving
appends a new version through the same validation as creation.
Earlier versions stay readable, and "Restore as new version" copies
an old version's content into a fresh version — history is never
rewritten.

### Exports

Generated server-side from the stored content of the requested
version (`apps/server/src/artifact-export.ts`):

- document → source (`.md`), **PDF**, **DOCX**;
- slides → source (`.md`), **PDF** (one page per slide);
- sheet → **CSV** (the stored form, byte-identical to the source);
- app → self-contained **HTML** (`.html`);
- model3d → **GLB** (`.glb`), **STEP** (`.step`), **STL** (`.stl`), **3MF**
  (`.3mf`), and **Python** (`.py` parametric source script) — only available
  formats for that version are offered.

A format a kind does not support is a 400 listing the supported
formats — never a silent fallback. PDF is generated with `pdfkit` and DOCX with `docx` (small, maintained,
single-purpose server dependencies). **XLSX is deliberately
not offered**: the maintained spreadsheet writers are either heavy
(exceljs) or no longer published to npm from their canonical source
(SheetJS), and a hand-rolled XLSX would be a zip/XML subsystem of
its own. CSV is the honest spreadsheet export; it opens in Excel
and Sheets unchanged.

### Library

The sidebar's **Artifacts** library view (`components/ArtifactLibrary.tsx`)
lists every stored artifact in the org: filter chips by kind (including
**3D Models**), title search, direct **Import 3D model** upload, and
per-artifact conversation/project context with a link back to the conversation.
Opening one shows the same renderers as the chat panel, plus version history,
editing, `@ai` comments, and exports. Together with Projects as the grouping
layer, the Artifacts library organizes shared org output.

## 3D CAD & Model Artifacts (`model3d`)

MoreHelm provides native Tier 2 3D design and CAD inspection without relying
on external CDNs or bare host Python execution.

### Offline bundled Three.js viewport

`apps/web/src/components/Model3dViewer.tsx` is lazy-loaded via `React.lazy`,
splitting `three` into an on-demand offline Vite chunk (zero external network
requests). The viewer fetches `.glb` geometry from same-origin
`GET /api/artifacts/:id/blobs/:blobId` (or
`GET /api/artifacts/shared/:token/blobs/:blobId` when opened from an org share
link), configures a `THREE.LoadingManager` URL guard blocking any non-`blob:` /
non-`data:` URI, and provides:

- **Camera & render controls:** orbit/pan/zoom (`OrbitControls`), camera presets
  (`Iso`, `Front`, `Top`, `Right`, `Fit`), and render modes (`Shaded`,
  `Wireframe`, `X-Ray`).
- **Cross-section clipping plane:** toggle clipping axis (`Off`, `X`, `Y`, `Z`)
  and slide the section plane across the part (`renderer.localClippingEnabled`)
  to inspect internal bores, ribs, and clearances.
- **Exploded assembly view:** drag the explode slider (`0%`–`100%`) to separate
  multi-part assemblies radially from their centroid.
- **Dimensions & metadata readout:** displays bounding-box dimensions
  (`X × Y × Z mm`), source engine badge (`build123d`, `solidworks`, `autodesk`,
  `external`), and triangle count.
- **Live parametric sliders:** when a `build123d` artifact manifest declares
  numeric `parameters`, labeled sliders let users adjust dimensions and click
  **Rebuild** (`POST /api/artifacts/:id/rebuild`) to generate a new immutable
  version.
- **Click-to-annotate 3D pin comments:** enable **Pin** mode and click any mesh
  face to drop a 3D marker and create a `model3d_point` comment anchor
  (`part:<partName>@x,y,z` rounded to `0.1 mm`) directly in the artifact comments
  panel (clicking an anchor focuses the camera on that point). Pinned 3D
  comments are for review and collaboration; inline `@ai` text patching is
  disabled for `model3d` manifests — update geometry instead via the parametric
  sliders (`POST /api/artifacts/:id/rebuild`) or by iterating in chat with
  `morehelm-cad`.
- **1-click CAD exports:** download `.step`, `.stl`, `.3mf`, `.glb`, or `.py`
  for any version from the viewer toolbar or `GET /api/artifacts/:id/export`.
- **Graceful WebGL fallback:** if WebGL cannot initialize (headless CI, older
  GPUs) or emits `webglcontextlost`, the viewer renders a clean summary card
  with dimensions, parts list, preview PNG (when available), and export buttons
  instead of crashing.

### Full-screen 3D workspace

A model in a chat shows as a card (name, version, size, number of parts).
**Open 3D** on the card, **Full screen** in the Artifacts panel, or **Open
full screen** in the library shows the model full screen with the chat beside
it. From the library this opens the chat the model was made in; a model with no
chat of yours gets a new one, with the same starting message as **Edit with
AI** (this needs a connected computer). On a phone, **Chat** and **Model**
switch between the two.

- **Parts:** show, hide and highlight each part. Tap a part in the view to
  select it and see its size. Parts that have no colour of their own get one
  each, in the view only; exported files are not changed.
- **Measure:** tap two points to get the straight distance and the difference
  along X, Y and Z, in millimetres. The points are picked on the surface; they
  do not snap to corners or edges. Exploding the view does not change the
  result.
- **Compare:** draws an earlier version see-through over the current one and
  lists what changed in overall size, part sizes, parts added or removed, and
  parameter values. A change that keeps every size the same is visible only in
  the drawing.
- **Rebuild:** a new version keeps the camera and the hidden parts as you
  left them.

### Changing a model by hand

In the full-screen view, **Edit** moves, turns and resizes a part, adds a box or
a cylinder, and drills a round hole, all by typing millimetres and degrees in
the model's own X, Y and Z (Z is up). Changes show on screen first. **Undo
last** and **Discard** drop them; **Save as new version** builds them. Closing
the view with unsaved changes asks first. While changes are unsaved, a model the
AI has just made, or another model's card, does not take this view's place.

- A saved change is added to the end of the model's build123d script, under a
  "Hand edits" heading. Parameter sliders keep working, and the AI reads the
  changes with `cad_get_model` and keeps them.
- **Turn** and **Resize** work about the middle of the part. **Resize** sets the
  part's overall size along X, Y and Z and stretches everything in it, so round
  holes can become oval.
- A hole goes right through unless you give a depth, which is measured from the
  part's + side on that axis. On screen it is a see-through rod until you save.
- Only models built from a build123d script can be edited this way. Uploaded
  STEP, STL, 3MF and GLB files cannot. There are no drag handles, and a part
  cannot be deleted by hand (ask the AI).

### Movement (hinges and slides)

When the model's script lists its moving parts in `JOINTS`, the full-screen view
gets a **Movement** button with a slider and **Play** for each one. Ask the AI
in chat, for example "give the lid a hinge at the back". A hinge limit is in
degrees and a slide limit in mm; `0` is the pose as modelled.

```python
JOINTS = [{"name": "Lid", "type": "hinge", "parts": ["lid", "knob"],
           "origin": (0, 20, 10), "axis": (-1, 0, 0), "max": 110}]
```

The view only shows the movement. It does not check whether parts collide on the
way, whether the hinge can be printed or built, or how strong it is. Moving,
turning or resizing the first part of a joint by hand takes the joint with it.
This needs a CAD runner image built from this version of `deploy/cad-runner`;
with an older image the model builds but has no **Movement** button.

### 3D printing checks

In the full-screen view, **3D print** checks the saved model and marks on it
what it found. Type your printer's width, depth and height and the thinnest
wall you accept (0.8 mm to start); they are remembered in this browser. **Add to
message** puts the findings into the chat box.

- **Fit:** the whole model as modelled, also turned 90° on the bed. When it is
  too big, parts that are too big even alone are named. Diagonal placing and
  tipping a part over are not tried.
- **Not on the bed:** each separate solid whose lowest point is more than 0.1 mm
  above the lowest point of the model, and how much flat area touches the bed.
- **Overhang:** faces that look down more than 45° from upright, with their
  area. Faces on the bed do not count. Short bridges do count, and so does a
  face that rests on another part.
- **Thin walls:** from points spread over the surface (closer on small models),
  a line is drawn straight into the part; it is a thin wall when it comes out of
  a face turned the other way (within 30°) before the limit. A thin spot smaller
  than the space between points can be missed. Wedges blunter than 30° are not
  called thin.

Not checked: strength, clearance between moving parts, warping, small holes
closing up, or anything a slicer decides. STL and 3MF downloads are the build's
own files. A model uploaded as GLB has neither, and one uploaded as STEP has no
STL or 3MF.

### Woodworking

**Woodwork** gives a cut list, build steps and a sheet layout.

- **Cut list:** every separate solid, as the smallest rectangular box around it
  at any angle, with equal sizes counted together. A piece with holes, notches,
  angles or curves is marked as a blank; the cuts themselves are not listed.
- **Sheet stock** is a piece up to 40 mm thick and at least four times as wide
  as thick; everything else is listed as a board.
- **Sheet layout:** sheet stock of each thickness on sheets of the size you
  give, with the blade width between pieces and only straight cuts right across.
  Pieces keep their length along the sheet's length unless **Pieces may turn**
  is on. It is a simple layout: nothing is trimmed off the sheet edges and it
  may not use the fewest sheets.
- **Build steps:** **Start** and **Next** show the model step by step, with the
  new parts highlighted. The steps come from `STEPS` in the model's script:

  ```python
  STEPS = [{"name": "Stand the legs", "parts": ["leg_1", "leg_2"]},
           {"name": "Fix the top", "parts": ["top"]}]
  ```

  Without them the view guesses (lowest parts first) and says so. `STEPS` needs
  a CAD runner image built from this version of `deploy/cad-runner`; an older
  image ignores them.

The checks and the cut list are worked out from the triangles of the stored
GLB, so they work on older and uploaded models. Flat faces are exact; curves
are flat facets (about 0.1 mm). Models over 150,000 triangles are not checked.
The AI gets the same findings and cut list after each build, and from
`cad_get_model` (which also takes the printer size).

### Why there are no strength estimates

MoreHelm does not show strength or load numbers. It knows a model's shape, but
not what would decide its strength: the material, wood grain or print layer
direction, print infill and walls, how joints are glued or screwed, and how the
load is applied. The runner has no stress solver. A number without these would
look exact and be wrong, so none is given, and the AI is told not to present one
as measured.

### Hardened `--network=none` parametric `build123d` runner

Parametric CAD generation and `.step`/`.stp`/`.stl`/`.3mf`/`.glb` normalization
run strictly inside an isolated container (`deploy/cad-runner/Dockerfile` +
`deploy/cad-runner/runner.py`, orchestrated by `apps/server/src/cad-runner.ts`):

- **Default image:** `ghcr.io/hzumbru1/morehelm-cad-runner:latest`
  (multi-arch `linux/amd64` + `linux/arm64`, Python 3.12 + `build123d` +
  `trimesh` + `numpy`, non-root UID `1000` `caduser`), overridable via
  `MOREHELM_CAD_RUNNER_IMAGE`.
- **Fail-closed sandbox flags & `--stdio` tar streaming (zero host bind mounts):**
  every invocation passes `--rm -i --network=none`, `--cap-drop=ALL`,
  `--security-opt=no-new-privileges`, `--read-only`,
  `--tmpfs /tmp:rw,noexec,nosuid,size=256m`,
  `--tmpfs /work:rw,nosuid,size=512m,uid=1000,gid=1000`, `--pids-limit 64`,
  `--memory 2g`, `--cpus 2`, `--user 1000:1000`, `<image> <command> --stdio`,
  a bounded concurrency semaphore (default 2 active / 8 queued, returning 503 on
  saturation), and a hard kill timeout (default 60 s). Inputs and `/work/out/*`
  outputs stream over container `stdin`/`stdout` as bounded POSIX USTAR/PAX tar
  archives (capped at 102 MiB; script/library stdout redirected to stderr) with
  zero `-v` host bind mounts — working identically across macOS Colima/Lima,
  non-UID-1000 Linux hosts, Windows Docker Desktop, and Dockerized hubs. Bare
  host `python3` or shell interpreters are never executed.
- **Input & output hardening:** validates magic bytes and binary structure for
  every format (GLB v2 header, exact declared length, `0x4E4F534A` JSON chunk,
  and a strict `data:`-only URI allowlist for `buffers[i].uri` and
  `images[i].uri` so Three.js `GLTFLoader` can never fetch external or
  same-origin URLs; `ISO-10303-21;` within first 512 bytes for `.step`/`.stp`
  including non-UTF8 headers; ASCII/binary structure for `.stl`; and ZIP local
  header + mandatory EOCD `PK\x05\x06` + entry-count / uncompressed-size /
  zip-slip checks for `.3mf`), caps every blob at 25 MiB, exports GLB directly
  from `trimesh.Scene` in millimeters (1 mesh per named part), keeps Python
  builtins (`id`, `min`, `max`, `round`, etc.) unshadowed in `runner.py`,
  rejects tar symlinks/hardlinks/traversal, and strips host paths from
  stderr/errors.

### Run-scoped `morehelm-cad` MCP bridge & SolidWorks / Autodesk interoperability

During eligible chat runs, the hub mints a short-lived SHA-256-hashed bearer
grant for the run-scoped MCP endpoint `POST /api/cad/mcp` (`morehelm-cad`,
revoked automatically when the run finishes or cancels) exposing three tools:

- `cad_run_build123d({ title, script, parameters?, artifactId? })` — runs a
  parametric `build123d` script in the `--network=none` CAD container, stores
  `.glb`, `.step`, `.stl`, and `.3mf` in `artifact_blobs`, and creates or
  updates a live `model3d` artifact in the conversation.
- `cad_ingest_model({ devicePath, title?, engine?, artifactId? })` — ingests a
  `.step`, `.stp`, `.stl`, `.3mf`, or `.glb` file exported on the run's paired
  Open Terminal workstation into the unified 3D viewer.
- `cad_get_model({ artifactId })` — reads a model's current script, settings and
  part sizes and movements, so the agent changes what you have now, including
  sizes you moved yourself and changes you made by hand.

**What the agent gets back after a build.** The size of the model and of each
part, where each part sits, the parts that share volume (worked out exactly from
the solids), and one picture with four views (isometric, front, top, right).
Mesh imports (STL, 3MF) get the picture but no overlap check, and a GLB file
added as it is gets neither; the agent is told "not checked" or "none". At most
300 part pairs, or about 10 seconds of checking, are done per build; the rest
are counted as not checked. Very heavy models (over 1,000,000 triangles) get no
picture. Both need a CAD runner image built from this version of
`deploy/cad-runner`; older images still build models and simply report neither.

**Pointing at a part.** Select a part in the full-screen view and the message
box says your message is about it. The part's name, size, model and version are
sent with your message, so you can write "make this thicker". Choose **Remove**
to send a message without it.

**Connecting SolidWorks and Autodesk (Fusion / Inventor / AutoCAD) MCP servers:**

1. Pair the Windows or macOS workstation running SolidWorks or Autodesk CAD as
   a MoreHelm device. Because desktop CAD COM/IPC automation talks directly
   to the local CAD application, configure that workstation's sandbox mode as
   `none` (**Whole computer** in Devices) — see
   [`docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md`](AGENT-SETUP-SECURITY-TROUBLESHOOT.md).
2. Configure your SolidWorks MCP or Autodesk Fusion / Inventor / AutoCAD MCP
   server in MoreHelm so your AI agent can drive native CAD modeling and
   export a `.step` / `.stp` / `.stl` / `.3mf` / `.glb` file on that machine.
3. After exporting, the agent invokes `cad_ingest_model` with the exported
   `devicePath` (for example `C:\Users\demo\Exports\Main Bracket.step`) and
   `engine: 'solidworks'` or `'autodesk'`.
4. The hub fetches the raw binary bytes over the authenticated Open Terminal
   endpoint `GET /files/view?path=...&preview=false` (falling back to
   `GET /files/read` only on HTTP 404 for legacy servers, handling Windows
   backslashes, spaces, binary `.glb`/`.3mf`/`.stl`, and non-UTF8 Latin-1 STEP
   headers without shell interpolation), converts the model to normalized `.glb`
   inside the `--network=none` CAD runner container via `--stdio` tar streaming,
   and opens the interactive `model3d` artifact right in chat — giving users
   orbit, cross-section, exploded view, 3D pin comments, version history,
   and 1-click downloads on any browser or mobile device.
5. Teams can also upload local `.step`, `.stp`, `.stl`, `.3mf`, or `.glb` files
   directly from **Artifacts → Import 3D model** (`POST /api/artifacts/import-3d`).
