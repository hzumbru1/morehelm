/**
 * Content-Security-Policy injection for sandboxed HTML/app artifacts (#60).
 *
 * This is a security boundary, so the placement rule is deliberately the
 * simplest one that can be proved safe: the CSP `<meta>` is the FIRST thing
 * in the document, preceded only by HTML whitespace and a plain
 * `<!doctype html>` when the artifact starts with exactly that. Nothing
 * else the artifact controls — no comment, tag, attribute, or character —
 * is ever skipped over, so nothing can be parsed (let alone fetch or run)
 * before the policy is in place.
 *
 * Why not find `<head>` and insert there, as the old regex did?
 *
 *   - The regex was quadratic: ambiguous whitespace repetition meant
 *     `<html` plus 100,000 spaces didn't finish in 20s, and the wrapper
 *     runs during render, so a shared artifact froze the viewer's tab
 *     before they ever clicked "run". The scan below touches only the
 *     leading whitespace and the doctype itself; the rest of the document
 *     is never looked at, so the cost is linear in that prefix.
 *   - It could be evaded. A CSP `<meta>` is only honored inside `<head>`,
 *     and the regex used JavaScript `\s`, which matches characters HTML
 *     doesn't treat as whitespace (U+00A0, U+2003, U+000B, …). An artifact
 *     starting with U+00A0 before `<head>` got its meta inserted after the
 *     `<head>` tag, but the browser treats U+00A0 as body text, so the
 *     head tag is dropped, the meta lands in the body, and the policy is
 *     ignored entirely. That was confirmed in headless Chrome: the old
 *     placement let an image, a script, and a `fetch` all reach a loopback
 *     server, while the placement below blocked every one.
 *   - Quoted attribute values have the same shape of trap. Deciding where
 *     a tag ends means reimplementing the HTML tokenizer exactly, and any
 *     disagreement with the browser about that boundary puts
 *     artifact-controlled markup ahead of the policy.
 *
 * Putting the meta first costs almost nothing in rendering, because the
 * HTML parser is built for exactly this: it creates the `<html>` and
 * `<head>` elements around the meta, merges the attributes of a later
 * `<html lang="en" class="app">` onto the element it created, and keeps
 * the title, styles, and scripts that follow in the head. The one real
 * loss is attributes on the `<head>` tag itself, since that tag is now
 * redundant and the parser drops it. Documents whose doctype isn't the
 * plain form — `PUBLIC`/`SYSTEM` doctypes, a comment or anything else
 * before the doctype — get the meta prepended ahead of everything, so the
 * browser ignores that doctype and renders in quirks mode. The old regex
 * already behaved that way for those documents, so this isn't a change.
 */

/**
 * Strict CSP injected into sandboxed HTML/app `srcDoc` iframes so untrusted
 * interactive apps cannot load external scripts, issue `fetch`/`WebSocket`
 * requests to localhost/LAN/external hosts, embed nested frames, or submit
 * forms. Combined with `<iframe sandbox="allow-scripts">` (opaque origin).
 */
export const ARTIFACT_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';"

const ARTIFACT_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}">`

/**
 * HTML's own whitespace: tab, line feed, form feed, carriage return, and
 * space. This must not widen to JavaScript's `\s` — the extra characters
 * `\s` accepts are ordinary text to an HTML parser, and skipping over one
 * would move the meta into the body, where browsers ignore it.
 */
function isHtmlWhitespace(char: string | undefined): boolean {
  return char === '\t' || char === '\n' || char === '\f' || char === '\r' || char === ' '
}

/** Does `word` (lowercase ASCII) occur at `index`, ignoring ASCII case? */
function matchesAsciiWord(content: string, index: number, word: string): boolean {
  if (index + word.length > content.length) return false
  for (let i = 0; i < word.length; i++) {
    const code = content.charCodeAt(index + i)
    // Fold A-Z onto a-z; every other character keeps its own code, so a
    // lookalike like U+212A (Kelvin sign) never passes for an ASCII letter.
    const folded = code >= 65 && code <= 90 ? code + 32 : code
    if (folded !== word.charCodeAt(i)) return false
  }
  return true
}

/**
 * End index of a plain `<!doctype html>` starting at `start`, or `null`
 * when the document doesn't begin with exactly that. The doctype is the
 * only artifact-controlled markup the meta may sit behind, because it's
 * the only thing that has to come first for standards-mode rendering, and
 * this restricted form can't hide anything: it allows no quotes, no
 * `PUBLIC`/`SYSTEM` identifiers, and no stray characters, so the `>` this
 * scan stops at is the same `>` the browser's tokenizer stops at.
 */
function scanPlainDoctype(content: string, start: number): number | null {
  let i = start
  if (content[i] !== '<' || content[i + 1] !== '!') return null
  i += 2
  if (!matchesAsciiWord(content, i, 'doctype')) return null
  i += 'doctype'.length

  // `<!doctypehtml>` is a bogus comment, not a doctype, so the keyword
  // has to be followed by real HTML whitespace.
  if (!isHtmlWhitespace(content[i])) return null
  while (isHtmlWhitespace(content[i])) i++

  if (!matchesAsciiWord(content, i, 'html')) return null
  i += 'html'.length

  // Only whitespace may separate the name from the closing `>`. Anything
  // else — `htmlx`, `html/`, `html PUBLIC "…"`, or running off the end of
  // an unterminated doctype — isn't a form we can safely step over.
  while (isHtmlWhitespace(content[i])) i++
  if (content[i] !== '>') return null
  return i + 1
}

/**
 * Return `content` with the sandbox CSP `<meta>` inserted ahead of
 * everything except an optional leading run of HTML whitespace and a
 * plain `<!doctype html>`. The artifact's own bytes are otherwise
 * untouched: removing the inserted meta gives back the original string.
 */
export function wrapSandboxedHtmlDoc(content: string): string {
  return insertAfterPlainDoctype(content, ARTIFACT_CSP_META)
}

/** Put `prefix` ahead of everything except a plain doctype (see above). */
function insertAfterPlainDoctype(content: string, prefix: string): string {
  let start = 0
  while (isHtmlWhitespace(content[start])) start++

  const doctypeEnd = scanPlainDoctype(content, start)
  if (doctypeEnd === null) return `${prefix}${content}`
  return `${content.slice(0, doctypeEnd)}${prefix}${content.slice(doctypeEnd)}`
}


/* ------------------------------------------------- speculative loads -- */

/**
 * Elements an artifact may not have at all, because each one is a way
 * to make the viewer's browser talk to an address the artifact chose
 * that neither policy above governs.
 *
 * `<link rel="prerender">` is the one that forced this (#61, found in
 * adversarial review after the wrapper shipped). Chrome treats it as a
 * speculative top-level navigation rather than a subresource, so it
 * carries a real GET — query string and all — straight through the
 * artifact's `default-src 'none'` and the wrapper's `frame-src 'none'`,
 * from inside a sandboxed opaque-origin frame. Nothing declarative
 * stops it, and that was measured rather than assumed (headless Chrome
 * 159 against a loopback collector, one fresh profile per case):
 * `prefetch-src` and `navigate-to` changed nothing, there is no
 * prerender or speculation-rules feature in Permissions-Policy to
 * switch off (`document.featurePolicy.features()` doesn't list one, and
 * sending the header or an iframe `allow="prerender 'none'"` anyway
 * left the request untouched), `credentialless` on either frame didn't
 * help, and a MutationObserver that removed the link the moment it
 * appeared was simply too late — the browser had already queued the
 * fetch. Static markup, `createElement`, `innerHTML`, `document.write`,
 * shadow DOM, template clones, `DOMParser` adoption, range fragments,
 * declarative shadow DOM, and a nested `srcdoc` frame all delivered the
 * secret in the query string. Speculation rules, `rel=prefetch`, and
 * anchor `ping` did not fire in the sandbox, but they're refused too,
 * because "this Chrome didn't" isn't a boundary.
 *
 * Frames are on the list for the same reason they were always meant to
 * be off: `frame-src 'none'` doesn't cover `srcdoc`, so a nested frame
 * was a fresh realm with unpatched prototypes and its own
 * `RTCPeerConnection`. Removing them costs an artifact nested previews,
 * which the policy already claimed to refuse, and it's what makes the
 * guard below worth having at all. Links cost nothing real: the CSP
 * already blocks every stylesheet, font and icon a link could load.
 */
export const ARTIFACT_FORBIDDEN_ELEMENTS = [
  'LINK',
  'IFRAME',
  'FRAME',
  'FRAMESET',
  'OBJECT',
  'EMBED',
  'BASE',
  'PORTAL',
  'FENCEDFRAME',
  'WEBVIEW',
  'NOSCRIPT',
  'NOFRAMES',
  'NOEMBED',
] as const

const MAX_ARTIFACT_CLEAN_PASSES = 5

function isForbiddenArtifactElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase()
  const local = (el.localName ?? '').toUpperCase()
  const forbidden = ARTIFACT_FORBIDDEN_ELEMENTS as readonly string[]
  if (forbidden.includes(tag) || (local.length > 0 && forbidden.includes(local))) return true
  const attr = (name: string) => (el.getAttribute(name) ?? '').trim().toLowerCase()
  if ((tag === 'SCRIPT' || local === 'SCRIPT') && attr('type') === 'speculationrules') return true
  if ((tag === 'META' || local === 'META') && attr('http-equiv') === 'refresh') return true
  return false
}

function stripForbiddenChildren(node: Node): void {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 1 && isForbiddenArtifactElement(child as Element)) {
      child.remove()
      continue
    }
    if (child.nodeType === 1) {
      const el = child as Element
      const tag = el.tagName.toUpperCase()
      const local = (el.localName ?? '').toUpperCase()
      if (tag === 'A' || tag === 'AREA' || local === 'A' || local === 'AREA') {
        el.removeAttribute('ping')
      }
      // Template content isn't in childNodes, and a declarative shadow
      // root is a template until the parser attaches it, so both shapes
      // hide a link from a plain tree walk.
      if ((tag === 'TEMPLATE' || local === 'TEMPLATE') && 'content' in el) {
        const content = (el as HTMLTemplateElement).content
        if (content) stripForbiddenChildren(content)
      }
      if (el.shadowRoot) stripForbiddenChildren(el.shadowRoot)
    }
    stripForbiddenChildren(child)
  }
}

/**
 * Remove the forbidden elements from an artifact's own markup, in the
 * hub page, before the frame ever parses it.
 *
 * This has to happen out here. A static `<link rel="prerender">` fires
 * as the parser reaches it, which is before any script inside the frame
 * could object and, measured, before a MutationObserver the guard
 * installed first could take it back. `DOMParser` is the safe place to
 * do it: the document it builds has no browsing context, so nothing in
 * the artifact loads, runs, or prerenders while we walk it, and the
 * browser's own parser decides where the tags are instead of a regex
 * that would have to agree with it about every quoted attribute and
 * bogus comment.
 *
 * Runs to a fixed point (bounded at 5 passes) so markup that mutates on
 * re-parse (mXSS) stabilizes with zero forbidden elements remaining.
 * `<noscript>`, `<noframes>`, and `<noembed>` are stripped outright
 * because `DOMParser` parses with scripting disabled while the sandboxed
 * iframe parses with scripting enabled.
 *
 * The cost is that the artifact comes back serialized rather than
 * byte-identical. Attributes, scripts, styles and text survive, and the
 * doctype is restored from the parsed compat mode so a standards-mode
 * app stays in standards mode; comments
 * outside the root element don't survive, and markup the parser had to
 * repair stays repaired. Where `DOMParser` doesn't exist — the Node
 * test suite, never a browser — the content passes through, because
 * nothing renders it there.
 */
export function stripForbiddenArtifactElements(content: string): string {
  if (typeof DOMParser === 'undefined') return content
  const parser = new DOMParser()
  let current = content
  for (let pass = 0; pass < MAX_ARTIFACT_CLEAN_PASSES; pass++) {
    const doc = parser.parseFromString(current, 'text/html')
    if (!doc.documentElement) return current
    stripForbiddenChildren(doc.documentElement)
    const doctype = doc.compatMode === 'CSS1Compat' ? '<!doctype html>' : ''
    const next = `${doctype}${doc.documentElement.outerHTML}`
    if (next === current) return next
    current = next
  }
  return current
}

/**
 * The guard that runs first inside the artifact, before any of its own
 * markup is parsed beyond the CSP meta.
 *
 * Stripping the static document only covers what the artifact arrived
 * with. Its scripts can build the same link a dozen ways, so the guard
 * takes the DOM's doors away rather than watching them: every HTML
 * string sink cleans its input in an inert template (the parser inserts
 * without asking any JS method, so `innerHTML` needs the string fixed,
 * not the insertion), and every node-insertion method drops forbidden
 * elements and scrubs their trees, connected or not. A link therefore
 * never enters a tree, which is why a later `rel` or `href` change has
 * nothing to arm. The two transitions that don't need a new element —
 * retyping a script into speculation rules, turning a meta into a
 * refresh — are refused at `setAttribute` and at the IDL setter. The
 * replacements are non-writable and non-configurable, and `eval` is
 * already out of reach (`script-src 'unsafe-inline'` without
 * `'unsafe-eval'`), so an artifact can't hand itself the originals back.
 * Nested frames are among the forbidden elements, so there's no fresh
 * realm to borrow them from either.
 *
 * It also removes `RTCPeerConnection`. WebRTC was the channel the copy
 * used to concede, and the concession understated it: ICE gathering
 * doesn't just send a STUN packet, it resolves whatever hostnames the
 * artifact names, so typed data encoded in a subdomain leaves through
 * DNS even when nothing ever answers. With nested frames gone, deleting
 * the constructor finally means something.
 *
 * Verified in headless Chrome 159 against a loopback collector, through
 * the real `buildSandboxedArtifactDocument` output rather than a copy of
 * it: the whole battery above, plus attribute mutation, `execCommand`,
 * `setHTML`, `outerHTML`, `replaceChildren`, `insertAdjacentElement`,
 * range insertion, custom elements, and WebRTC construction, delivered
 * nothing, while an ordinary app — styles, a table built with
 * `innerHTML`, event listeners, hash routing, canvas, a shadow root —
 * still ran.
 *
 * What no in-page guard can promise is total network isolation, and the
 * copy doesn't claim it. This is a patched realm, not a browser
 * boundary: a DOM door Chrome adds tomorrow, a speculative load the
 * browser decides to make on its own for a link the viewer hovers, or a
 * bug in the list above would reopen a channel. The sandbox and the two
 * CSPs are the boundaries; this closes the known ways around them.
 */
export const ARTIFACT_GUARD_SCRIPT = `(() => {
  'use strict'
  // Capture native intrinsics and DOM getters/methods upfront so untrusted
  // artifact scripts cannot defeat checks by mutating Function.prototype.call,
  // Array.prototype, NodeList.prototype[Symbol.iterator], or element properties.
  const call = Function.prototype.call.bind(Function.prototype.call)
  const apply = Reflect.apply
  const Str = String
  const Err = Error
  const objCreate = Object.create
  const getProto = Object.getPrototypeOf
  const getOwnDesc = Object.getOwnPropertyDescriptor
  const defProp = Object.defineProperty
  const hasOwn = Object.prototype.hasOwnProperty
  const strTrim = String.prototype.trim
  const strLower = String.prototype.toLowerCase
  const strUpper = String.prototype.toUpperCase
  const strIndexOf = String.prototype.indexOf
  const strSlice = String.prototype.slice
  const setHas = Set.prototype.has
  const weakGet = WeakMap.prototype.get
  const weakSet = WeakMap.prototype.set
  const origDoc = document
  const BAD = new Set(['LINK','IFRAME','FRAME','FRAMESET','OBJECT','EMBED','BASE','PORTAL','FENCEDFRAME','WEBVIEW','NOSCRIPT','NOFRAMES','NOEMBED'])
  const norm = (v) => call(strLower, call(strTrim, Str(v ?? '')))
  const upper = (v) => call(strUpper, Str(v ?? ''))
  const findDesc = (obj, key) => {
    for (let cur = obj; cur; cur = getProto(cur)) {
      const d = getOwnDesc(cur, key)
      if (d) return d
    }
    return null
  }
  const getNodeType = findDesc(Node.prototype, 'nodeType')?.get
  const getFirstChild = findDesc(Node.prototype, 'firstChild')?.get
  const getNextSibling = findDesc(Node.prototype, 'nextSibling')?.get
  const getParentNode = findDesc(Node.prototype, 'parentNode')?.get
  const getTagName = findDesc(Element.prototype, 'tagName')?.get
  const getLocalName = findDesc(Element.prototype, 'localName')?.get
  const getShadowRoot = findDesc(Element.prototype, 'shadowRoot')?.get
  const getTemplateContent = typeof HTMLTemplateElement !== 'undefined' ? findDesc(HTMLTemplateElement.prototype, 'content')?.get : null
  const getDocElement = findDesc(Document.prototype, 'documentElement')?.get
  const getAttrName = typeof Attr !== 'undefined' ? findDesc(Attr.prototype, 'name')?.get : null
  const getAttrLocalName = typeof Attr !== 'undefined' ? findDesc(Attr.prototype, 'localName')?.get : null
  const getAttrValue = typeof Attr !== 'undefined' ? findDesc(Attr.prototype, 'value')?.get : null
  const getAttrOwner = typeof Attr !== 'undefined' ? findDesc(Attr.prototype, 'ownerElement')?.get : null
  const origGetAttribute = Element.prototype.getAttribute
  const origRemoveAttribute = Element.prototype.removeAttribute
  const origRemoveChild = Node.prototype.removeChild
  const origCreateElement = Document.prototype.createElement
  const origCreateElementNS = Document.prototype.createElementNS
  const innerDesc = findDesc(Element.prototype, 'innerHTML')
  const outerDesc = findDesc(Element.prototype, 'outerHTML')
  const shadowInnerDesc = typeof ShadowRoot !== 'undefined' ? findDesc(ShadowRoot.prototype, 'innerHTML') : null

  const getType = (node) => {
    if (!node || typeof node !== 'object' || !getNodeType) return 0
    try { return call(getNodeType, node) } catch { return 0 }
  }
  const getTag = (el) => {
    if (!getTagName) return ''
    try { return upper(call(getTagName, el)) } catch { return '' }
  }
  const getLocal = (el) => {
    if (!getLocalName) return ''
    try { return upper(call(getLocalName, el)) } catch { return '' }
  }
  const getAttr = (el, name) => {
    try { return norm(call(origGetAttribute, el, name)) } catch { return '' }
  }
  const isBadTagName = (raw) => {
    const s = Str(raw ?? '')
    if (call(setHas, BAD, upper(s))) return true
    const colon = call(strIndexOf, s, ':')
    if (colon >= 0 && call(setHas, BAD, upper(call(strSlice, s, colon + 1)))) return true
    return false
  }
  const isBad = (node) => {
    if (getType(node) !== 1) return false
    const tag = getTag(node)
    const local = getLocal(node)
    if (call(setHas, BAD, tag) || (local && call(setHas, BAD, local))) return true
    if ((tag === 'SCRIPT' || local === 'SCRIPT') && getAttr(node, 'type') === 'speculationrules') return true
    if ((tag === 'META' || local === 'META') && getAttr(node, 'http-equiv') === 'refresh') return true
    return false
  }
  const scrubChildren = (node) => {
    if (!node || !getFirstChild || !getNextSibling) return
    let child
    try { child = call(getFirstChild, node) } catch { return }
    while (child) {
      let next = null
      try { next = call(getNextSibling, child) } catch {}
      if (isBad(child)) {
        try { call(origRemoveChild, node, child) } catch {}
      } else {
        scrubTree(child)
      }
      child = next
    }
  }
  const scrubTree = (node) => {
    if (!node || typeof node !== 'object') return node
    const t = getType(node)
    if (t === 1) {
      const tag = getTag(node)
      const local = getLocal(node)
      if (tag === 'A' || tag === 'AREA' || local === 'A' || local === 'AREA') {
        try { call(origRemoveAttribute, node, 'ping') } catch {}
      }
      if ((tag === 'TEMPLATE' || local === 'TEMPLATE') && getTemplateContent) {
        try {
          const content = call(getTemplateContent, node)
          if (content) scrubChildren(content)
        } catch {}
      }
      if (getShadowRoot) {
        try {
          const sr = call(getShadowRoot, node)
          if (sr) scrubChildren(sr)
        } catch {}
      }
    } else if (t === 9) {
      if (getDocElement) {
        try {
          const root = call(getDocElement, node)
          if (root) {
            if (isBad(root)) { try { call(origRemoveChild, node, root) } catch {} }
            else scrubTree(root)
          }
        } catch {}
      }
      return node
    }
    scrubChildren(node)
    return node
  }
  const cleanHTML = (html) => {
    let current = Str(html ?? '')
    for (let pass = 0; pass < 5; pass++) {
      const template = call(origCreateElement, origDoc, 'template')
      call(innerDesc.set, template, current)
      const content = getTemplateContent ? call(getTemplateContent, template) : null
      if (content) scrubChildren(content)
      const next = Str(call(innerDesc.get, template) ?? '')
      if (next === current) return next
      current = next
    }
    return current
  }
  const define = (obj, key, value) => {
    try { defProp(obj, key, { value, writable: false, configurable: false }) } catch {}
  }
  const defineAccessor = (obj, key, get, set) => {
    try { defProp(obj, key, { get, set, configurable: false }) } catch {}
  }
  // Refuse constructing forbidden elements directly.
  define(Document.prototype, 'createElement', function (tagName) {
    const t = Str(tagName ?? '')
    if (isBadTagName(t)) throw new Err('Forbidden element')
    const args = objCreate(null)
    args[0] = t
    for (let i = 1; i < arguments.length; i++) args[i] = arguments[i]
    args.length = arguments.length > 0 ? arguments.length : 1
    return apply(origCreateElement, this, args)
  })
  if (typeof origCreateElementNS === 'function') {
    define(Document.prototype, 'createElementNS', function (ns, qualifiedName) {
      const q = Str(qualifiedName ?? '')
      if (isBadTagName(q)) throw new Err('Forbidden element')
      const args = objCreate(null)
      args[0] = ns
      args[1] = q
      for (let i = 2; i < arguments.length; i++) args[i] = arguments[i]
      args.length = arguments.length >= 2 ? arguments.length : 2
      return apply(origCreateElementNS, this, args)
    })
  }
  // HTML string sinks: the parser inserts without asking any JS
  // insertion method, so the string itself is cleaned in an inert
  // template first (to a fixed point).
  if (innerDesc && innerDesc.set) {
    defineAccessor(Element.prototype, 'innerHTML', innerDesc.get, function (v) { call(innerDesc.set, this, cleanHTML(v)) })
  }
  if (outerDesc && outerDesc.set) {
    defineAccessor(Element.prototype, 'outerHTML', outerDesc.get, function (v) { call(outerDesc.set, this, cleanHTML(v)) })
  }
  if (typeof ShadowRoot !== 'undefined') {
    if (shadowInnerDesc && shadowInnerDesc.set) {
      defineAccessor(ShadowRoot.prototype, 'innerHTML', shadowInnerDesc.get, function (v) { call(shadowInnerDesc.set, this, cleanHTML(v)) })
    }
    for (const key of ['setHTML', 'setHTMLUnsafe']) {
      if (typeof ShadowRoot.prototype[key] === 'function') {
        const orig = ShadowRoot.prototype[key]
        define(ShadowRoot.prototype, key, function (html) {
          const args = objCreate(null)
          args[0] = cleanHTML(html)
          for (let i = 1; i < arguments.length; i++) args[i] = arguments[i]
          args.length = arguments.length > 0 ? arguments.length : 1
          return apply(orig, this, args)
        })
      }
    }
  }
  const origInsertAdjacentHTML = Element.prototype.insertAdjacentHTML
  if (typeof origInsertAdjacentHTML === 'function') {
    define(Element.prototype, 'insertAdjacentHTML', function (position, html) {
      return call(origInsertAdjacentHTML, this, Str(position), cleanHTML(html))
    })
  }
  for (const key of ['setHTML', 'setHTMLUnsafe']) {
    if (typeof Element.prototype[key] === 'function') {
      const orig = Element.prototype[key]
      define(Element.prototype, key, function (html) {
        const args = objCreate(null)
        args[0] = cleanHTML(html)
        for (let i = 1; i < arguments.length; i++) args[i] = arguments[i]
        args.length = arguments.length > 0 ? arguments.length : 1
        return apply(orig, this, args)
      })
    }
  }
  const origWrite = Document.prototype.write
  const origWriteln = Document.prototype.writeln
  if (typeof origWrite === 'function') {
    define(Document.prototype, 'write', function () {
      let joined = ''
      for (let i = 0; i < arguments.length; i++) joined += Str(arguments[i])
      return call(origWrite, this, cleanHTML(joined))
    })
  }
  if (typeof origWriteln === 'function') {
    define(Document.prototype, 'writeln', function () {
      let joined = ''
      for (let i = 0; i < arguments.length; i++) joined += Str(arguments[i])
      return call(origWriteln, this, cleanHTML(joined))
    })
  }
  if (typeof Document.prototype.execCommand === 'function') {
    const origExec = Document.prototype.execCommand
    define(Document.prototype, 'execCommand', function (command, showUI, value) {
      const cmd = Str(command)
      const val = norm(cmd) === 'inserthtml' && value !== undefined && value !== null ? cleanHTML(value) : value
      return call(origExec, this, cmd, showUI, val)
    })
  }
  if (typeof Document.parseHTMLUnsafe === 'function') {
    const origParseHTMLUnsafe = Document.parseHTMLUnsafe
    define(Document, 'parseHTMLUnsafe', function (html) {
      const args = objCreate(null)
      args[0] = cleanHTML(html)
      for (let i = 1; i < arguments.length; i++) args[i] = arguments[i]
      args.length = arguments.length > 0 ? arguments.length : 1
      const doc = apply(origParseHTMLUnsafe, this, args)
      try { scrubTree(doc) } catch {}
      return doc
    })
  }
  if (typeof DOMParser !== 'undefined' && typeof DOMParser.prototype.parseFromString === 'function') {
    const origParse = DOMParser.prototype.parseFromString
    define(DOMParser.prototype, 'parseFromString', function (str, type) {
      const s = Str(str ?? '')
      const t = Str(type ?? '')
      const args = objCreate(null)
      args[0] = norm(t) === 'text/html' ? cleanHTML(s) : s
      args[1] = t
      for (let i = 2; i < arguments.length; i++) args[i] = arguments[i]
      args.length = arguments.length >= 2 ? arguments.length : 2
      const doc = apply(origParse, this, args)
      try { scrubTree(doc) } catch {}
      return doc
    })
  }
  if (typeof DOMImplementation !== 'undefined' && typeof DOMImplementation.prototype.createHTMLDocument === 'function') {
    const origCreateHTMLDocument = DOMImplementation.prototype.createHTMLDocument
    define(DOMImplementation.prototype, 'createHTMLDocument', function () {
      const args = objCreate(null)
      for (let i = 0; i < arguments.length; i++) {
        args[i] = i === 0 && arguments[i] !== undefined ? Str(arguments[i]) : arguments[i]
      }
      args.length = arguments.length
      const doc = apply(origCreateHTMLDocument, this, args)
      try { scrubTree(doc) } catch {}
      return doc
    })
  }
  // Node insertion: a link or frame never enters any tree, connected
  // or not, so there is no connected element for a later attribute
  // change to arm.
  const keep = (rawArgs) => {
    const out = objCreate(null)
    let j = 0
    for (let i = 0; i < rawArgs.length; i++) {
      const n = rawArgs[i]
      if (typeof n === 'string') { out[j++] = n; continue }
      if (isBad(n)) continue
      out[j++] = scrubTree(n)
    }
    out.length = j
    return out
  }
  const origAppendChild = Node.prototype.appendChild
  const origInsertBefore = Node.prototype.insertBefore
  const origReplaceChild = Node.prototype.replaceChild
  define(Node.prototype, 'appendChild', function (node) {
    if (isBad(node)) return node
    return call(origAppendChild, this, scrubTree(node))
  })
  define(Node.prototype, 'insertBefore', function (node, child) {
    if (isBad(node)) return node
    return call(origInsertBefore, this, scrubTree(node), child)
  })
  define(Node.prototype, 'replaceChild', function (node, child) {
    if (isBad(node)) return child
    return call(origReplaceChild, this, scrubTree(node), child)
  })
  for (const proto of [Element.prototype, Document.prototype, DocumentFragment.prototype]) {
    for (const key of ['append', 'prepend', 'replaceChildren']) {
      if (typeof proto[key] !== 'function' || !call(hasOwn, proto, key)) continue
      const orig = proto[key]
      define(proto, key, function () { return apply(orig, this, keep(arguments)) })
    }
  }
  for (const proto of [Element.prototype, CharacterData.prototype, DocumentType.prototype]) {
    for (const key of ['before', 'after', 'replaceWith']) {
      if (typeof proto[key] !== 'function' || !call(hasOwn, proto, key)) continue
      const orig = proto[key]
      define(proto, key, function () {
        const kept = keep(arguments)
        // replaceWith() with nothing left would delete the element a
        // link was meant to replace; leaving it is the smaller lie.
        if (key === 'replaceWith' && kept.length === 0 && arguments.length > 0) return
        return apply(orig, this, kept)
      })
    }
  }
  const origInsertAdjacentElement = Element.prototype.insertAdjacentElement
  if (typeof origInsertAdjacentElement === 'function') {
    define(Element.prototype, 'insertAdjacentElement', function (position, el) {
      if (isBad(el)) return null
      return call(origInsertAdjacentElement, this, Str(position), scrubTree(el))
    })
  }
  if (typeof Range !== 'undefined') {
    const origFragment = Range.prototype.createContextualFragment
    if (typeof origFragment === 'function') {
      define(Range.prototype, 'createContextualFragment', function (html) {
        const frag = call(origFragment, this, cleanHTML(html))
        return scrubTree(frag)
      })
    }
    const origInsertNode = Range.prototype.insertNode
    if (typeof origInsertNode === 'function') {
      define(Range.prototype, 'insertNode', function (node) { if (!isBad(node)) return call(origInsertNode, this, scrubTree(node)) })
    }
    const origSurround = Range.prototype.surroundContents
    if (typeof origSurround === 'function') {
      define(Range.prototype, 'surroundContents', function (node) { if (!isBad(node)) return call(origSurround, this, scrubTree(node)) })
    }
  }
  for (const key of ['adoptNode', 'importNode']) {
    const orig = Document.prototype[key]
    if (typeof orig === 'function') {
      define(Document.prototype, key, function () {
        const res = apply(orig, this, arguments)
        if (isBad(res)) {
          try {
            const p = getParentNode ? call(getParentNode, res) : null
            if (p) call(origRemoveChild, p, res)
          } catch {}
          throw new Err('Forbidden element')
        }
        return scrubTree(res)
      })
    }
  }
  // Attribute changes can't arm a link that never connected, but a
  // script can still be retyped into speculation rules, a meta into a
  // refresh, and an anchor/area given a ping — refuse via all attribute
  // sinks (setAttribute*, setAttributeNode*, NamedNodeMap.setNamedItem*,
  // Attr.value, and IDL setters).
  const dangerousAttrNameVal = (el, name, value) => {
    const key = norm(name)
    const val = norm(value)
    if (!el) {
      return (key === 'type' && val === 'speculationrules') || (key === 'http-equiv' && val === 'refresh') || key === 'ping'
    }
    const tag = getTag(el)
    const local = getLocal(el)
    if ((tag === 'SCRIPT' || local === 'SCRIPT') && key === 'type' && val === 'speculationrules') return true
    if ((tag === 'META' || local === 'META') && key === 'http-equiv' && val === 'refresh') return true
    if ((tag === 'A' || tag === 'AREA' || local === 'A' || local === 'AREA') && key === 'ping') return true
    return false
  }
  const dangerousAttrQualified = (el, name, value) => {
    const s = Str(name ?? '')
    if (dangerousAttrNameVal(el, s, value)) return true
    const colon = call(strIndexOf, s, ':')
    if (colon >= 0 && dangerousAttrNameVal(el, call(strSlice, s, colon + 1), value)) return true
    return false
  }
  const readAttrMeta = (attrNode) => {
    let name = ''
    let local = ''
    let value = ''
    if (getAttrName) { try { name = Str(call(getAttrName, attrNode) ?? '') } catch {} }
    if (getAttrLocalName) { try { local = Str(call(getAttrLocalName, attrNode) ?? '') } catch {} }
    if (getAttrValue) { try { value = Str(call(getAttrValue, attrNode) ?? '') } catch {} }
    return { name, local, value }
  }
  const isDangerousAttrNode = (el, attrNode, overrideVal) => {
    if (!attrNode || typeof attrNode !== 'object') return false
    const meta = readAttrMeta(attrNode)
    const val = overrideVal !== undefined ? overrideVal : meta.value
    return dangerousAttrQualified(el, meta.name, val) || (meta.local && dangerousAttrQualified(el, meta.local, val))
  }
  const origSetAttribute = Element.prototype.setAttribute
  define(Element.prototype, 'setAttribute', function (name, value) {
    const n = Str(name)
    const v = Str(value ?? '')
    if (!dangerousAttrQualified(this, n, v)) return call(origSetAttribute, this, n, v)
  })
  const origSetAttributeNS = Element.prototype.setAttributeNS
  if (typeof origSetAttributeNS === 'function') {
    define(Element.prototype, 'setAttributeNS', function (ns, name, value) {
      const n = Str(name)
      const v = Str(value ?? '')
      if (!dangerousAttrQualified(this, n, v)) return call(origSetAttributeNS, this, ns, n, v)
    })
  }
  for (const key of ['setAttributeNode', 'setAttributeNodeNS']) {
    const orig = Element.prototype[key]
    if (typeof orig === 'function') {
      define(Element.prototype, key, function (attrNode) {
        if (isDangerousAttrNode(this, attrNode)) return null
        return call(orig, this, attrNode)
      })
    }
  }
  const mapOwners = new WeakMap()
  const attrsDesc = findDesc(Element.prototype, 'attributes')
  if (attrsDesc && attrsDesc.get) {
    defineAccessor(Element.prototype, 'attributes', function () {
      const map = call(attrsDesc.get, this)
      if (map && typeof map === 'object') { try { call(weakSet, mapOwners, map, this) } catch {} }
      return map
    }, attrsDesc.set)
  }
  if (typeof NamedNodeMap !== 'undefined') {
    for (const key of ['setNamedItem', 'setNamedItemNS']) {
      const orig = NamedNodeMap.prototype[key]
      if (typeof orig === 'function') {
        define(NamedNodeMap.prototype, key, function (attrNode) {
          let owner = null
          try { owner = call(weakGet, mapOwners, this) || null } catch {}
          if (isDangerousAttrNode(owner, attrNode)) return null
          return call(orig, this, attrNode)
        })
      }
    }
  }
  if (typeof Attr !== 'undefined') {
    const attrValDesc = findDesc(Attr.prototype, 'value')
    if (attrValDesc && attrValDesc.set) {
      defineAccessor(Attr.prototype, 'value', attrValDesc.get, function (v) {
        const str = Str(v ?? '')
        let owner = null
        if (getAttrOwner) { try { owner = call(getAttrOwner, this) || null } catch {} }
        if (owner && isDangerousAttrNode(owner, this, str)) return
        call(attrValDesc.set, this, str)
      })
    }
  }
  for (const key of ['nodeValue', 'textContent']) {
    const d = findDesc(Node.prototype, key)
    if (d && d.set) {
      defineAccessor(Node.prototype, key, d.get, function (v) {
        if (getType(this) === 2) {
          const str = Str(v ?? '')
          let owner = null
          if (getAttrOwner) { try { owner = call(getAttrOwner, this) || null } catch {} }
          if (owner && isDangerousAttrNode(owner, this, str)) return
          call(d.set, this, str)
          return
        }
        call(d.set, this, v)
      })
    }
  }
  if (typeof HTMLScriptElement !== 'undefined') {
    const typeDesc = findDesc(HTMLScriptElement.prototype, 'type')
    if (typeDesc && typeDesc.set) {
      defineAccessor(HTMLScriptElement.prototype, 'type', typeDesc.get, function (v) {
        const str = Str(v ?? '')
        if (norm(str) !== 'speculationrules') call(typeDesc.set, this, str)
      })
    }
  }
  if (typeof HTMLMetaElement !== 'undefined') {
    const httpEquivDesc = findDesc(HTMLMetaElement.prototype, 'httpEquiv')
    if (httpEquivDesc && httpEquivDesc.set) {
      defineAccessor(HTMLMetaElement.prototype, 'httpEquiv', httpEquivDesc.get, function (v) {
        const str = Str(v ?? '')
        if (norm(str) !== 'refresh') call(httpEquivDesc.set, this, str)
      })
    }
  }
  for (const Ctor of [
    typeof HTMLAnchorElement !== 'undefined' ? HTMLAnchorElement : null,
    typeof HTMLAreaElement !== 'undefined' ? HTMLAreaElement : null,
  ]) {
    if (!Ctor) continue
    const pingDesc = findDesc(Ctor.prototype, 'ping')
    if (pingDesc && pingDesc.set) {
      defineAccessor(Ctor.prototype, 'ping', pingDesc.get, function () {})
    }
  }
  // WebRTC answers to neither CSP nor sandbox, and its ICE gathering
  // resolves whatever hostnames the artifact names, which is a DNS
  // channel for typed data even when no packet reaches a STUN server.
  // Nested frames are gone above, so there is no fresh realm to fetch
  // a new constructor from.
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate']) {
    try { defProp(window, key, { value: undefined, writable: false, configurable: false }) } catch {}
  }
})()`

/**
 * The only directive the wrapper document carries, and it has to stay
 * the only one. A `srcdoc` child inherits its embedding document's
 * policies, so a `script-src 'none'` or `default-src 'none'` here
 * would follow the artifact into its own frame and stop it running at
 * all — that was confirmed while testing this, not guessed.
 */
export const ARTIFACT_WRAPPER_CSP = "frame-src 'none'"

/**
 * Escape a document for a double-quoted `srcdoc` attribute. `&` first,
 * then the quote: those are the only two characters that can end the
 * attribute or start a character reference inside it, and the parser
 * hands the original bytes back exactly.
 */
function escapeSrcdocAttribute(document: string): string {
  return document.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
}

/**
 * Wrap an artifact in a second, hub-owned document so it can't
 * navigate its own frame away (#61).
 *
 * The artifact's own CSP can't do this. CSP governs what a document
 * loads, not where the document itself goes, and `sandbox` only stops
 * it navigating its ancestors or opening popups. So a shared artifact
 * could `location = 'http://192.168.1.1/?' + typed` or use a meta
 * refresh and fire a real GET at the viewer's local network, under
 * copy that promised no network access. The obvious in-page fixes
 * don't hold either: `window.location` is unforgeable, a `navigate`
 * listener can't cancel a cross-origin navigation, and `beforeunload`
 * needs a prompt the sandbox suppresses. All three were tried against
 * a loopback server and all three let the request through.
 *
 * What does govern a frame's navigation is the embedding document's
 * `frame-src`. It restricts the URLs that may be loaded into nested
 * browsing contexts, and a frame navigating itself is such a load, so
 * `frame-src 'none'` on the wrapper refuses every destination while
 * the artifact still renders — `srcdoc` isn't a URL load, so the
 * directive doesn't block the document we're putting there. Putting
 * the directive on the hub page itself wasn't an option: the browser
 * pane frames a device's view URL cross-origin, and one page-wide
 * policy can't tell that frame from this one. The wrapper gives the
 * artifact an embedding document of its own to be governed by.
 *
 * Verified in headless Chrome 159, Firefox 158, and an offscreen
 * WKWebView (the desktop app's engine), each against a loopback
 * server that recorded what reached it: `location=`,
 * `location.assign`, meta refresh, a scripted anchor click,
 * `window.open(..., '_self')`, a same-origin destination, `data:` and
 * `blob:` hops, and `target=_parent`/`_blank` all reached nothing,
 * while the artifact loaded and ran its scripts. Same-document
 * navigation still works, so an app that routes on `location.hash`
 * keeps working.
 *
 * Two channels neither policy governs needed their own answer, and
 * they live above: Chrome's speculative prerender, which is a
 * navigation the artifact asks for without navigating, and WebRTC,
 * whose ICE gathering resolves attacker-chosen hostnames as well as
 * sending STUN packets. The static strip and the in-frame guard close
 * the known forms of both, measured in Chrome, but a patched realm
 * isn't a browser boundary. That's why the copy beside the preview
 * says what the hub enforces and warns against typing secrets into an
 * artifact you don't trust, rather than claiming the frame is off the
 * network.
 *
 * The wrapper holds no script and nothing the artifact controls
 * beyond the escaped attribute, and the outer frame keeps
 * `sandbox="allow-scripts"` in the component, so the opaque origin is
 * unchanged. Sizing is the only visible job: the inner frame fills
 * the wrapper, which fills the pane.
 */
export interface SandboxedArtifactDocumentOptions {
  /**
   * Optional validated per-run nonce token (`[a-zA-Z0-9_-]{8,64}`) enabling
   * rate-limited runtime error forwarding (`window.onerror`, `unhandledrejection`,
   * `console.error`) back to the host frame via `postMessage`. Omitting or
   * supplying an invalid token leaves the wrapped document byte-identical to
   * the zero-telemetry baseline.
   */
  errorChannelToken?: string
}

const SANDBOX_ERROR_TOKEN_RE = /^[a-zA-Z0-9_-]{8,64}$/

function buildInlineErrorBridge(token: string): string {
  if (!SANDBOX_ERROR_TOKEN_RE.test(token)) return ''
  return (
    `;(() => {` +
    `'use strict';` +
    `const TOKEN=${JSON.stringify(token)};` +
    `let sent=0;const MAX=25;` +
    `const trim=(v,n)=>{try{const s=typeof v==='string'?v:(v&&typeof v.message==='string'?v.message:String(v));return s.slice(0,n)}catch{return ''}};` +
    `const emit=(source,message,line,col,stack)=>{` +
    `if(sent>=MAX)return;` +
    `const msg=trim(message,400).trim();if(!msg)return;` +
    `sent+=1;` +
    `try{` +
    `const host=(window.parent&&window.parent.parent&&window.parent.parent!==window)?window.parent.parent:window.parent;` +
    `if(host&&host!==window&&typeof host.postMessage==='function'){` +
    `host.postMessage({type:'morehelm:artifact-error',token:TOKEN,source,message:msg,line:typeof line==='number'&&line>0?line:undefined,col:typeof col==='number'&&col>0?col:undefined,stack:stack?trim(stack,800):undefined},'*');` +
    `}` +
    `}catch{}` +
    `};` +
    `window.addEventListener('error',(ev)=>{` +
    `const err=ev&&ev.error;` +
    `emit('error',(err&&err.message)||ev.message||'Runtime error',ev.lineno,ev.colno,err&&err.stack);` +
    `});` +
    `window.addEventListener('unhandledrejection',(ev)=>{` +
    `const reason=ev&&ev.reason;` +
    `emit('unhandledrejection',(reason&&reason.message)||reason||'Unhandled promise rejection',undefined,undefined,reason&&reason.stack);` +
    `});` +
    `if(typeof console!=='undefined'&&typeof console.error==='function'){` +
    `const orig=console.error.bind(console);` +
    `console.error=(...args)=>{` +
    `try{` +
    `const msg=args.map((a)=>{if(a instanceof Error)return a.message;if(typeof a==='string')return a;try{return JSON.stringify(a)}catch{return String(a)}}).join(' ');` +
    `const firstErr=args.find((a)=>a instanceof Error);` +
    `emit('console',msg,undefined,undefined,firstErr&&firstErr.stack);` +
    `}catch{}` +
    `return orig(...args);` +
    `};` +
    `}` +
    `})();`
  )
}

export function buildSandboxedArtifactDocument(
  content: string,
  options?: SandboxedArtifactDocumentOptions,
): string {
  // Strip first, in this page, then put the policy and the guard ahead
  // of everything the artifact controls: the meta has to be parsed
  // before any markup, and the guard has to run before any script.
  const stripped = stripForbiddenArtifactElements(content)
  const errorBridge = options?.errorChannelToken
    ? buildInlineErrorBridge(options.errorChannelToken)
    : ''
  const guardScript = errorBridge
    ? `${ARTIFACT_GUARD_SCRIPT}${errorBridge}`
    : ARTIFACT_GUARD_SCRIPT
  const artifact = escapeSrcdocAttribute(
    insertAfterPlainDoctype(stripped, `${ARTIFACT_CSP_META}<script>${guardScript}</script>`),
  )
  return (
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_WRAPPER_CSP}">` +
    `<style>html,body{margin:0;padding:0;height:100%;overflow:hidden}` +
    `iframe{display:block;border:0;width:100%;height:100%}</style>` +
    `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${artifact}"></iframe>`
  )
}
