/**
 * Sandbox CSP injection for HTML/app artifacts (apps/web/src/sandboxed-html.ts, #60).
 *
 * Two contracts are pinned here, because the old implementation broke both:
 *
 *   1. The CSP `<meta>` comes first. The only artifact-controlled bytes
 *      allowed ahead of it are HTML whitespace and a plain
 *      `<!doctype html>`. A CSP meta is only honored inside `<head>`, so
 *      anything else getting in front of it — a comment, a tag, a
 *      character HTML doesn't consider whitespace — can push the meta
 *      into the body and silently disable the whole policy.
 *   2. The wrapper is linear. The old regex needed more than 20s for
 *      `<html` plus 100,000 spaces, and it runs during render, so a
 *      shared artifact froze the viewer's tab.
 *
 * The property tests state those invariants directly and let fast-check
 * generate the adversarial prefixes; the examples keep the specific
 * shapes that matter (and the one that used to evade the policy) readable.
 * Browser behavior itself — that Chrome honors the meta in this position
 * and blocks the network — was checked in headless Chrome while fixing
 * #60; it isn't re-run here because the suite has no browser.
 */
import vm from 'node:vm'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  ARTIFACT_FORBIDDEN_ELEMENTS,
  ARTIFACT_GUARD_SCRIPT,
  ARTIFACT_SANDBOX_CSP,
  buildSandboxedArtifactDocument,
  stripForbiddenArtifactElements,
  wrapSandboxedHtmlDoc,
} from '../../web/src/sandboxed-html.js'

const META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SANDBOX_CSP}">`

/** Exactly what may precede the meta, spelled out independently of the implementation. */
const ALLOWED_PREFIX = /^[ \t\n\f\r]*<!doctype[ \t\n\f\r]+html[ \t\n\f\r]*>$/i

/** Where the wrapper put the meta, and what it left in front of it. */
function splitAtMeta(wrapped: string): { prefix: string; rest: string } {
  const index = wrapped.indexOf(META)
  expect(index).toBeGreaterThanOrEqual(0)
  return { prefix: wrapped.slice(0, index), rest: wrapped.slice(index + META.length) }
}

describe('wrapSandboxedHtmlDoc', () => {
  it('keeps the policy itself exactly as it was', () => {
    expect(ARTIFACT_SANDBOX_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';",
    )
  })

  it('puts the meta right after a plain doctype, so the document stays in standards mode', () => {
    const doc = '<!DOCTYPE html><html lang="en"><head><title>Timer</title></head><body>25:00</body></html>'
    expect(wrapSandboxedHtmlDoc(doc)).toBe(
      `<!DOCTYPE html>${META}<html lang="en"><head><title>Timer</title></head><body>25:00</body></html>`,
    )
  })

  it('accepts the doctype spellings browsers accept', () => {
    for (const doctype of [
      '<!doctype html>',
      '<!DOCTYPE HTML>',
      '<!DocType Html>',
      '<!doctype   html  >',
      '<!doctype\thtml\n>',
      '<!doctype\r\nhtml\f>',
      '  \n\t<!DOCTYPE html>',
    ]) {
      const doc = `${doctype}<HTML><HEAD><TITLE>x</TITLE></HEAD><BODY>y</BODY></HTML>`
      expect(wrapSandboxedHtmlDoc(doc), doctype).toBe(
        `${doctype}${META}<HTML><HEAD><TITLE>x</TITLE></HEAD><BODY>y</BODY></HTML>`,
      )
    }
  })

  it('prepends the meta to documents and fragments that have no plain doctype', () => {
    for (const doc of [
      '<html lang="en"><head><title>x</title></head><body>y</body></html>',
      '<HTML LANG="en"><HEAD></HEAD><BODY>y</BODY></HTML>',
      '<head><title>x</title></head><p>y</p>',
      '<div class="widget">y</div>',
      'just some text',
      '<script>document.body.textContent = "y"</script>',
      '',
      '   ',
    ]) {
      expect(wrapSandboxedHtmlDoc(doc), doc.slice(0, 40)).toBe(`${META}${doc}`)
    }
  })

  it('does not skip over characters HTML treats as text rather than whitespace', () => {
    // JavaScript's \s matches every one of these, which is how the old
    // regex was evaded: it inserted the meta after <head>, the browser
    // had already opened the body for that character, and a CSP meta in
    // the body is ignored.
    for (const char of ['\u00a0', '\u2003', '\u2028', '\u2029', '\u000b', '\ufeff', '\u1680']) {
      for (const doc of [
        `${char}<head><script src="https://example.com/x.js"></script></head>`,
        `${char}<!DOCTYPE html><html><head></head><body>y</body></html>`,
        `<!DOCTYPE${char}html><html><head></head><body>y</body></html>`,
        `<!DOCTYPE html${char}><html><head></head><body>y</body></html>`,
      ]) {
        expect(wrapSandboxedHtmlDoc(doc).startsWith(META), JSON.stringify(doc.slice(0, 30))).toBe(true)
      }
    }
  })

  it('does not skip over comments, bogus markup, or doctype tricks', () => {
    for (const doc of [
      // A comment before the doctype or the head.
      '<!-- hi --><!DOCTYPE html><html><head></head><body>y</body></html>',
      '<!-- hi --><head></head><body>y</body>',
      '<!--><head></head>',
      '<!-- unterminated',
      // Doctypes that aren't the plain form. The quoted PUBLIC identifier
      // is the dangerous one: the browser ends the doctype at the `>`
      // inside the quotes, so a scanner that honored the quotes would
      // step over the script that follows it.
      '<!DOCTYPE html PUBLIC "><script src="https://example.com/x.js"></script>"><body>y</body>',
      "<!DOCTYPE html PUBLIC '-//W3C//DTD HTML 4.01//EN' 'http://www.w3.org/TR/html4/strict.dtd'><body>y</body>",
      '<!DOCTYPE html SYSTEM "about:legacy-compat"><body>y</body>',
      '<!doctype htmlx><body>y</body>',
      '<!doctypehtml><body>y</body>',
      '<!doctype><body>y</body>',
      '<!doctype html/><body>y</body>',
      '<!doctype html',
      '<!doctype ',
      '<! doctype html><body>y</body>',
      '<!DOCTYPE svg><body>y</body>',
      // Other markup that isn't a doctype at all.
      '<?xml version="1.0"?><html><head></head><body>y</body></html>',
      '<![CDATA[<head>]]><body>y</body>',
      '</head><body>y</body>',
      '<html style="background:url(https://example.com/x.png)"><head></head><body>y</body></html>',
      // An artifact supplying its own, weaker policy doesn't get to go first.
      '<meta http-equiv="Content-Security-Policy" content="default-src *"><body>y</body>',
      '<head><meta http-equiv="Content-Security-Policy" content="default-src *"></head>',
    ]) {
      const wrapped = wrapSandboxedHtmlDoc(doc)
      expect(wrapped.startsWith(META), doc.slice(0, 50)).toBe(true)
      expect(wrapped.slice(META.length)).toBe(doc)
    }
  })

  it('stays fast on the inputs that made the old regex quadratic', () => {
    const pathological = [
      `<html${' '.repeat(100_000)}`,
      `<html${' '.repeat(100_000)}>`,
      `<head${' a="b"'.repeat(20_000)}`,
      `<html a="${'x'.repeat(100_000)}`,
      `<!doctype${' '.repeat(100_000)}html${' '.repeat(100_000)}>`,
      `<!doctype${' '.repeat(100_000)}x`,
      `${' '.repeat(1_000_000)}<html>`,
      `${'<!--'.repeat(100_000)}`,
      // The largest artifact the hub stores, with no structure at all.
      '<div>'.repeat(200_000),
    ]
    const started = performance.now()
    for (const doc of pathological) {
      const wrapped = wrapSandboxedHtmlDoc(doc)
      expect(wrapped.length).toBe(doc.length + META.length)
    }
    // Generous by orders of magnitude: this takes single-digit
    // milliseconds, while the regex it replaces didn't finish the first
    // input alone in 20s.
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

/* ------------------------------------------------------------ properties -- */

const htmlWhitespace = fc.constantFrom(' ', '\t', '\n', '\f', '\r', '\r\n')
const whitespaceRun = fc.array(htmlWhitespace, { maxLength: 12 }).map((parts) => parts.join(''))
const nonEmptyWhitespaceRun = fc
  .array(htmlWhitespace, { minLength: 1, maxLength: 12 })
  .map((parts) => parts.join(''))

/** A word in a random ASCII casing, the way tag and doctype names arrive. */
function anyCase(word: string) {
  return fc
    .array(fc.boolean(), { minLength: word.length, maxLength: word.length })
    .map((upper) => [...word].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join(''))
}

const plainDoctype = fc
  .tuple(whitespaceRun, anyCase('doctype'), nonEmptyWhitespaceRun, anyCase('html'), whitespaceRun)
  .map(([lead, keyword, gap, name, trail]) => `${lead}<!${keyword}${gap}${name}${trail}>`)

/**
 * Prefixes an artifact might use to try to get markup parsed before the
 * policy, plus the ordinary document openings. Uniform random strings
 * would almost never produce a leading doctype or comment, so the
 * generator is weighted toward these shapes instead.
 */
const trickyPrefix = fc.oneof(
  plainDoctype,
  fc.constantFrom(
    '',
    ' ',
    '\n\n  ',
    '\u00a0',
    '\ufeff',
    '\u000b',
    '\u2003',
    '<!-- comment -->',
    '<!-->',
    '<!-- unterminated',
    '<!doctype html PUBLIC "><script src=x></script>">',
    '<!doctype html SYSTEM "about:legacy-compat">',
    '<!doctype htmlx>',
    '<!doctypehtml>',
    '<!doctype>',
    '<!doctype html/>',
    '<!doctype html',
    '<!DOCTYPE svg>',
    '<?xml version="1.0"?>',
    '<![CDATA[x]]>',
    '<html>',
    '<HTML lang="en">',
    "<html a='> <script src=x>'>",
    '<html a=b"c>',
    '<head>',
    '<HEAD id="h">',
    '<head style="background:url(https://example.com/x.png)">',
    '</head>',
    '<body onload="fetch(\'https://example.com/\')">',
    '<meta http-equiv="Content-Security-Policy" content="default-src *">',
    '<base href="https://example.com/">',
    '<script src="https://example.com/x.js"></script>',
    '<html',
    '<',
    '<!',
    'text',
  ),
)

const documentBody = fc.oneof(
  fc.string({ maxLength: 120 }),
  fc.constantFrom(
    '<html><head><title>x</title></head><body>y</body></html>',
    '<div>y</div>',
    '<script>1</script>',
    '',
    `<!-- ${'x'.repeat(50)} -->`,
  ),
)

const artifact = fc
  .tuple(fc.array(trickyPrefix, { maxLength: 3 }), documentBody)
  .map(([prefixes, body]) => prefixes.join('') + body)

describe('wrapSandboxedHtmlDoc properties', () => {
  it('never lets anything but HTML whitespace and a plain doctype precede the meta', () => {
    fc.assert(
      fc.property(fc.oneof(artifact, fc.string({ maxLength: 300 })), (doc) => {
        const { prefix, rest } = splitAtMeta(wrapSandboxedHtmlDoc(doc))
        // The security invariant, stated on its own: whatever the
        // artifact starts with, the browser parses at most a plain
        // doctype before it reaches the policy.
        if (prefix !== '') expect(prefix).toMatch(ALLOWED_PREFIX)
        // And the wrapper only inserts — it never edits the artifact.
        expect(prefix + rest).toBe(doc)
      }),
      { numRuns: 500 },
    )
  })

  it('keeps a plain doctype first and puts the meta immediately behind it', () => {
    fc.assert(
      fc.property(plainDoctype, fc.oneof(artifact, fc.string({ maxLength: 200 })), (doctype, body) => {
        expect(wrapSandboxedHtmlDoc(doctype + body)).toBe(`${doctype}${META}${body}`)
      }),
      { numRuns: 300 },
    )
  })

  it('prepends the meta whenever the document does not open with a plain doctype', () => {
    // Tricky openings, with the plain-doctype branch of the generator
    // filtered out by the same independent spelling of the rule.
    const notDoctype = fc
      .tuple(fc.array(trickyPrefix, { minLength: 1, maxLength: 3 }), documentBody)
      .map(([prefixes, body]) => prefixes.join('') + body)
      .filter((doc) => !/^[ \t\n\f\r]*<!doctype[ \t\n\f\r]+html[ \t\n\f\r]*>/i.test(doc))
    fc.assert(
      fc.property(notDoctype, (doc) => {
        expect(wrapSandboxedHtmlDoc(doc)).toBe(`${META}${doc}`)
      }),
      { numRuns: 300 },
    )
  })

  it('costs the same however much padding the artifact carries', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('<html', '<head', '<!doctype', '<!--', '', '<html a="'),
        fc.constantFrom(' ', '\t', '\n', ' a="b"', 'x', '<!--'),
        fc.integer({ min: 0, max: 50_000 }),
        (lead, padding, repeats) => {
          const doc = lead + padding.repeat(repeats)
          const started = performance.now()
          const wrapped = wrapSandboxedHtmlDoc(doc)
          expect(wrapped.length).toBe(doc.length + META.length)
          expect(performance.now() - started).toBeLessThan(250)
        },
      ),
      { numRuns: 60 },
    )
  })
})

/* ----------------------------------------------------- F-U1 guard tests -- */

interface MockNodeState {
  nodeType: number
  tagName: string
  localName: string
  parent: MockNode | null
  children: MockNode[]
  attrs: Map<string, MockAttr>
  text: string
  templateContent: MockNode | null
  shadowRoot: MockNode | null
  documentElement: MockNode | null
  compatMode: string
  namedNodeMap: MockNamedNodeMap | null
}

interface MockAttrState {
  name: string
  localName: string
  value: string
  ownerElement: MockNode | null
}

interface MockNode {
  [key: string]: unknown
}
interface MockAttr {
  [key: string]: unknown
}
interface MockNamedNodeMap {
  [key: string]: unknown
}

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

/**
 * Minimal browser-like DOM implemented in a `node:vm` realm with private
 * WeakMap internal slots and real prototype getters/setters so prototype and
 * own-property spoofing attacks behave like they do in a real browser.
 */
function createMockBrowserRealm(opts?: { reparseMutator?: (html: string) => string }) {
  const nodeSlots = new WeakMap<object, MockNodeState>()
  const attrSlots = new WeakMap<object, MockAttrState>()
  const mapOwners = new WeakMap<object, MockNode>()

  const getNodeSlot = (node: unknown): MockNodeState => {
    if (!node || typeof node !== 'object') throw new TypeError('Illegal invocation')
    const slot = nodeSlots.get(node)
    if (!slot) throw new TypeError('Illegal invocation')
    return slot
  }
  const getAttrSlot = (attr: unknown): MockAttrState => {
    if (!attr || typeof attr !== 'object') throw new TypeError('Illegal invocation')
    const slot = attrSlots.get(attr)
    if (!slot) throw new TypeError('Illegal invocation')
    return slot
  }

  // Create constructors inside the VM realm so Object/Function/Array/String/Set
  // prototypes belong strictly to that realm and can be poisoned independently.
  const ctx = vm.createContext({
    __slots: { nodeSlots, attrSlots, mapOwners, getNodeSlot, getAttrSlot },
    __voidTags: VOID_TAGS,
    __reparseMutator: opts?.reparseMutator ?? null,
    __newHostArray: () => [] as string[],
  })

  vm.runInContext(
    `
    'use strict'
    const { nodeSlots, attrSlots, mapOwners, getNodeSlot, getAttrSlot } = __slots
    const VOID_TAGS = __voidTags
    // Capture native helpers for the mock DOM's C++-equivalent internals so
    // tests that poison JS prototypes in this realm still have a working DOM.
    const _call = Function.prototype.call.bind(Function.prototype.call)
    const _lower = String.prototype.toLowerCase
    const _upper = String.prototype.toUpperCase
    const _trim = String.prototype.trim
    const _setHas = Set.prototype.has
    const _voidHas = (tag) => _call(_setHas, VOID_TAGS, tag)
    const _toLower = (s) => _call(_lower, String(s))
    const _toUpper = (s) => _call(_upper, String(s))
    const _trimLower = (s) => _call(_lower, _call(_trim, String(s)))

    function Node() {}
    function CharacterData() {}
    CharacterData.prototype = Object.create(Node.prototype)
    CharacterData.prototype.constructor = CharacterData

    function Text() {}
    Text.prototype = Object.create(CharacterData.prototype)
    Text.prototype.constructor = Text

    function DocumentType() {}
    DocumentType.prototype = Object.create(Node.prototype)
    DocumentType.prototype.constructor = DocumentType

    function DocumentFragment() {}
    DocumentFragment.prototype = Object.create(Node.prototype)
    DocumentFragment.prototype.constructor = DocumentFragment

    function ShadowRoot() {}
    ShadowRoot.prototype = Object.create(DocumentFragment.prototype)
    ShadowRoot.prototype.constructor = ShadowRoot

    function Attr() {}
    Attr.prototype = Object.create(Node.prototype)
    Attr.prototype.constructor = Attr

    function NamedNodeMap() {}

    function Element() {}
    Element.prototype = Object.create(Node.prototype)
    Element.prototype.constructor = Element

    function HTMLElement() {}
    HTMLElement.prototype = Object.create(Element.prototype)
    HTMLElement.prototype.constructor = HTMLElement

    function HTMLTemplateElement() {}
    HTMLTemplateElement.prototype = Object.create(HTMLElement.prototype)
    HTMLTemplateElement.prototype.constructor = HTMLTemplateElement

    function HTMLScriptElement() {}
    HTMLScriptElement.prototype = Object.create(HTMLElement.prototype)
    HTMLScriptElement.prototype.constructor = HTMLScriptElement

    function HTMLMetaElement() {}
    HTMLMetaElement.prototype = Object.create(HTMLElement.prototype)
    HTMLMetaElement.prototype.constructor = HTMLMetaElement

    function HTMLAnchorElement() {}
    HTMLAnchorElement.prototype = Object.create(HTMLElement.prototype)
    HTMLAnchorElement.prototype.constructor = HTMLAnchorElement

    function HTMLAreaElement() {}
    HTMLAreaElement.prototype = Object.create(HTMLElement.prototype)
    HTMLAreaElement.prototype.constructor = HTMLAreaElement

    function Document() {}
    Document.prototype = Object.create(Node.prototype)
    Document.prototype.constructor = Document

    function DOMImplementation() {}
    function DOMParser() {}
    function Range() {}
    function NodeList(items) {
      for (let i = 0; i < items.length; i++) this[i] = items[i]
      this.length = items.length
    }
    NodeList.prototype[Symbol.iterator] = function* () {
      for (let i = 0; i < this.length; i++) yield this[i]
    }

    function makeNode(proto, init) {
      const obj = Object.create(proto)
      nodeSlots.set(obj, {
        nodeType: init.nodeType,
        tagName: init.tagName || '',
        localName: init.localName || '',
        parent: null,
        children: [],
        attrs: new Map(),
        text: init.text || '',
        templateContent: init.templateContent || null,
        shadowRoot: null,
        documentElement: null,
        compatMode: init.compatMode || 'CSS1Compat',
        namedNodeMap: null,
      })
      return obj
    }

    function makeAttr(name, value) {
      const a = Object.create(Attr.prototype)
      const lower = _toLower(name)
      const colon = lower.indexOf(':')
      const local = colon >= 0 ? lower.slice(colon + 1) : lower
      nodeSlots.set(a, {
        nodeType: 2,
        tagName: '',
        localName: local,
        parent: null,
        children: [],
        attrs: new Map(),
        text: String(value ?? ''),
        templateContent: null,
        shadowRoot: null,
        documentElement: null,
        compatMode: 'CSS1Compat',
        namedNodeMap: null,
      })
      attrSlots.set(a, { name: lower, localName: local, value: String(value ?? ''), ownerElement: null })
      return a
    }

    function makeElementRaw(tagName, isNs) {
      const raw = String(tagName)
      const lower = _toLower(raw)
      const colon = lower.indexOf(':')
      const local = colon >= 0 ? lower.slice(colon + 1) : lower
      const upper = isNs ? raw : _toUpper(raw)
      let proto = HTMLElement.prototype
      let templateContent = null
      if (!isNs) {
        if (lower === 'template') {
          proto = HTMLTemplateElement.prototype
          templateContent = makeNode(DocumentFragment.prototype, { nodeType: 11 })
        } else if (lower === 'script') proto = HTMLScriptElement.prototype
        else if (lower === 'meta') proto = HTMLMetaElement.prototype
        else if (lower === 'a') proto = HTMLAnchorElement.prototype
        else if (lower === 'area') proto = HTMLAreaElement.prototype
      }
      return makeNode(proto, { nodeType: 1, tagName: upper, localName: local, templateContent })
    }

    function attachChild(parent, child) {
      const ps = getNodeSlot(parent)
      const cs = getNodeSlot(child)
      if (cs.nodeType === 11) {
        const moved = cs.children.slice()
        for (let i = 0; i < moved.length; i++) attachChild(parent, moved[i])
        return child
      }
      if (cs.parent) {
        const old = getNodeSlot(cs.parent)
        const idx = old.children.indexOf(child)
        if (idx >= 0) old.children.splice(idx, 1)
      }
      cs.parent = parent
      ps.children.push(child)
      return child
    }

    function detachChild(parent, child) {
      const ps = getNodeSlot(parent)
      const cs = getNodeSlot(child)
      const idx = ps.children.indexOf(child)
      if (idx >= 0) {
        ps.children.splice(idx, 1)
        cs.parent = null
      }
      if (ps.documentElement === child) ps.documentElement = null
      return child
    }

    function setRawAttr(el, name, value) {
      const s = getNodeSlot(el)
      const lower = _toLower(name)
      let existing = s.attrs.get(lower)
      if (existing) {
        getAttrSlot(existing).value = String(value ?? '')
      } else {
        existing = makeAttr(lower, String(value ?? ''))
        getAttrSlot(existing).ownerElement = el
        s.attrs.set(lower, existing)
      }
    }

    // Minimal HTML parser supporting quoted attributes, void tags, <template>,
    // optional declarative shadow DOM, and scripting-disabled <noscript>.
    function parseFragmentInto(container, html, allowDeclarativeShadow) {
      const input = typeof __reparseMutator === 'function' ? __reparseMutator(String(html ?? '')) : String(html ?? '')
      const cs = getNodeSlot(container)
      cs.children.length = 0
      const stack = [container]
      let i = 0
      while (i < input.length) {
        const lt = input.indexOf('<', i)
        if (lt < 0) {
          const text = input.slice(i)
          if (text) attachChild(stack[stack.length - 1], makeNode(Text.prototype, { nodeType: 3, text }))
          break
        }
        if (lt > i) {
          attachChild(stack[stack.length - 1], makeNode(Text.prototype, { nodeType: 3, text: input.slice(i, lt) }))
        }
        if (input.startsWith('<!--', lt)) {
          const end = input.indexOf('-->', lt + 4)
          i = end >= 0 ? end + 3 : input.length
          continue
        }
        if (input.slice(lt, lt + 2) === '<!') {
          const end = input.indexOf('>', lt + 2)
          i = end >= 0 ? end + 1 : input.length
          continue
        }
        if (input[lt + 1] === '/') {
          const gt = input.indexOf('>', lt + 2)
          if (gt < 0) break
          const closeName = _trimLower(input.slice(lt + 2, gt))
          for (let k = stack.length - 1; k >= 1; k--) {
            if (getNodeSlot(stack[k]).localName === closeName) {
              stack.length = k
              break
            }
          }
          i = gt + 1
          continue
        }
        // Parse start tag respecting single/double quotes (mirrors browser tokenizer)
        let j = lt + 1
        while (j < input.length && !/[\\s/>]/.test(input[j])) j++
        const tag = _toLower(input.slice(lt + 1, j))
        if (!tag || !/^[a-z][a-z0-9:-]*$/i.test(tag)) {
          i = lt + 1
          continue
        }
        const attrs = []
        let selfClose = false
        while (j < input.length) {
          while (j < input.length && /[\\s]/.test(input[j])) j++
          if (input[j] === '>') { j++; break }
          if (input[j] === '/' && input[j + 1] === '>') { selfClose = true; j += 2; break }
          let aStart = j
          while (j < input.length && !/[\\s=/>]/.test(input[j])) j++
          const aName = input.slice(aStart, j)
          if (!aName) { j++; continue }
          while (j < input.length && /[\\s]/.test(input[j])) j++
          let aVal = ''
          if (input[j] === '=') {
            j++
            while (j < input.length && /[\\s]/.test(input[j])) j++
            if (input[j] === '"' || input[j] === "'") {
              const q = input[j++]
              const vStart = j
              while (j < input.length && input[j] !== q) j++
              aVal = input.slice(vStart, j)
              if (input[j] === q) j++
            } else {
              const vStart = j
              while (j < input.length && !/[\\s>]/.test(input[j])) j++
              aVal = input.slice(vStart, j)
            }
          }
          attrs.push([aName, aVal])
        }
        const el = makeElementRaw(tag, false)
        let hasShadowRootMode = false
        for (let ai = 0; ai < attrs.length; ai++) {
          const pair = attrs[ai]
          setRawAttr(el, pair[0], pair[1])
          if (_toLower(pair[0]) === 'shadowrootmode') hasShadowRootMode = true
        }
        const parent = stack[stack.length - 1]
        const parentSlot = getNodeSlot(parent)
        const target = parentSlot.localName === 'template' && parentSlot.templateContent
          ? parentSlot.templateContent
          : parent
        if (allowDeclarativeShadow && tag === 'template' && hasShadowRootMode) {
          const sr = makeNode(ShadowRoot.prototype, { nodeType: 11 })
          parentSlot.shadowRoot = sr
          if (!selfClose) {
            // Collect children directly into the shadow root until </template>
            const sentinel = makeNode(HTMLElement.prototype, { nodeType: 1, tagName: 'TEMPLATE', localName: 'template', templateContent: sr })
            stack.push(sentinel)
          }
        } else {
          attachChild(target, el)
          if (!selfClose && !_voidHas(tag)) {
            stack.push(el)
          }
        }
        i = j
      }
    }

    function serializeChildren(list) {
      let out = ''
      for (let i = 0; i < list.length; i++) out += serializeNode(list[i])
      return out
    }

    function serializeNode(node) {
      const s = getNodeSlot(node)
      if (s.nodeType === 3) return s.text
      if (s.nodeType === 11) return serializeChildren(s.children)
      if (s.nodeType === 1) {
        const tag = s.localName || _toLower(s.tagName)
        let attrs = ''
        s.attrs.forEach((a) => {
          const as = getAttrSlot(a)
          // Browsers intentionally do NOT escape < or > in HTML attribute serialization,
          // which is why <noscript><p title="</noscript><link...>"> causes mXSS if <noscript> survives!
          attrs += ' ' + as.name + '="' + as.value.replace(/"/g, '&quot;') + '"'
        })
        if (_voidHas(tag)) return '<' + tag + attrs + '>'
        const inner = tag === 'template' && s.templateContent
          ? serializeNode(s.templateContent)
          : serializeChildren(s.children)
        return '<' + tag + attrs + '>' + inner + '</' + tag + '>'
      }
      return ''
    }

    function parseFullDocument(html, allowDeclarativeShadow) {
      const doc = makeNode(Document.prototype, { nodeType: 9, compatMode: 'CSS1Compat' })
      const htmlEl = makeElementRaw('html', false)
      const bodyEl = makeElementRaw('body', false)
      attachChild(htmlEl, bodyEl)
      attachChild(doc, htmlEl)
      getNodeSlot(doc).documentElement = htmlEl
      // Mirror the HTML5 parser's merging of outer <html>/<body> tags on re-parse.
      const strippedOuter = String(html ?? '')
        .replace(/^\\s*<!doctype[^>]*>/i, '')
        .replace(/^\\s*<html[^>]*>\\s*(?:<head[^>]*><\\/head>\\s*)?<body[^>]*>/i, '')
        .replace(/<\\/body>\\s*<\\/html>\\s*$/i, '')
      parseFragmentInto(bodyEl, strippedOuter, allowDeclarativeShadow)
      return doc
    }

    Object.defineProperties(Node.prototype, {
      nodeType: { get() { return getNodeSlot(this).nodeType }, configurable: true },
      parentNode: { get() { return getNodeSlot(this).parent }, configurable: true },
      firstChild: { get() { return getNodeSlot(this).children[0] || null }, configurable: true },
      nextSibling: {
        get() {
          const s = getNodeSlot(this)
          if (!s.parent) return null
          const siblings = getNodeSlot(s.parent).children
          const idx = siblings.indexOf(this)
          return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null
        },
        configurable: true,
      },
      childNodes: { get() { return new NodeList(getNodeSlot(this).children) }, configurable: true },
      nodeValue: {
        get() {
          const s = getNodeSlot(this)
          return s.nodeType === 2 ? getAttrSlot(this).value : s.text
        },
        set(v) {
          const s = getNodeSlot(this)
          if (s.nodeType === 2) getAttrSlot(this).value = String(v ?? '')
          else s.text = String(v ?? '')
        },
        configurable: true,
      },
      textContent: {
        get() {
          const s = getNodeSlot(this)
          if (s.nodeType === 2) return getAttrSlot(this).value
          if (s.nodeType === 3) return s.text
          return s.children.map((c) => c.textContent).join('')
        },
        set(v) {
          const s = getNodeSlot(this)
          if (s.nodeType === 2) { getAttrSlot(this).value = String(v ?? ''); return }
          s.children.length = 0
          if (v !== null && v !== undefined && String(v) !== '') {
            attachChild(this, makeNode(Text.prototype, { nodeType: 3, text: String(v) }))
          }
        },
        configurable: true,
      },
    })
    Node.prototype.appendChild = function (child) { return attachChild(this, child) }
    Node.prototype.insertBefore = function (child) { return attachChild(this, child) }
    Node.prototype.replaceChild = function (child, oldChild) { detachChild(this, oldChild); return attachChild(this, child) }
    Node.prototype.removeChild = function (child) { return detachChild(this, child) }

    Object.defineProperties(Element.prototype, {
      tagName: { get() { return getNodeSlot(this).tagName }, configurable: true },
      localName: { get() { return getNodeSlot(this).localName }, configurable: true },
      shadowRoot: { get() { return getNodeSlot(this).shadowRoot }, configurable: true },
      attributes: {
        get() {
          const s = getNodeSlot(this)
          if (!s.namedNodeMap) {
            const m = Object.create(NamedNodeMap.prototype)
            mapOwners.set(m, this)
            s.namedNodeMap = m
          }
          return s.namedNodeMap
        },
        configurable: true,
      },
      innerHTML: {
        get() {
          const s = getNodeSlot(this)
          if (s.localName === 'template' && s.templateContent) return serializeNode(s.templateContent)
          return serializeChildren(s.children)
        },
        set(v) {
          const s = getNodeSlot(this)
          const target = s.localName === 'template' && s.templateContent ? s.templateContent : this
          parseFragmentInto(target, v, false)
        },
        configurable: true,
      },
      outerHTML: {
        get() { return serializeNode(this) },
        set(v) {
          const s = getNodeSlot(this)
          if (s.parent) {
            const frag = makeNode(DocumentFragment.prototype, { nodeType: 11 })
            parseFragmentInto(frag, v, false)
            detachChild(s.parent, this)
            attachChild(s.parent, frag)
          }
        },
        configurable: true,
      },
    })
    Element.prototype.getAttribute = function (name) {
      const a = getNodeSlot(this).attrs.get(_toLower(name))
      return a ? getAttrSlot(a).value : null
    }
    Element.prototype.setAttribute = function (name, value) { setRawAttr(this, name, value) }
    Element.prototype.setAttributeNS = function (_ns, name, value) { setRawAttr(this, name, value) }
    Element.prototype.removeAttribute = function (name) {
      const s = getNodeSlot(this)
      const lower = _toLower(name)
      const a = s.attrs.get(lower)
      if (a) { getAttrSlot(a).ownerElement = null; s.attrs.delete(lower) }
    }
    Element.prototype.setAttributeNode = function (attrNode) {
      const as = getAttrSlot(attrNode)
      as.ownerElement = this
      getNodeSlot(this).attrs.set(as.name, attrNode)
      return attrNode
    }
    Element.prototype.setAttributeNodeNS = Element.prototype.setAttributeNode
    Element.prototype.remove = function () {
      const p = getNodeSlot(this).parent
      if (p) detachChild(p, this)
    }
    Element.prototype.insertAdjacentHTML = function (_pos, html) {
      const frag = makeNode(DocumentFragment.prototype, { nodeType: 11 })
      parseFragmentInto(frag, html, false)
      attachChild(this, frag)
    }
    Element.prototype.insertAdjacentElement = function (_pos, el) { return attachChild(this, el) }
    Element.prototype.setHTML = function (html) { parseFragmentInto(this, html, false) }
    Element.prototype.setHTMLUnsafe = function (html) { parseFragmentInto(this, html, true) }
    Element.prototype.attachShadow = function (init) {
      const sr = makeNode(ShadowRoot.prototype, { nodeType: 11 })
      if (init && init.mode === 'open') getNodeSlot(this).shadowRoot = sr
      return sr
    }
    Element.prototype.append = function () {
      for (let i = 0; i < arguments.length; i++) {
        const n = arguments[i]
        attachChild(this, typeof n === 'string' ? makeNode(Text.prototype, { nodeType: 3, text: n }) : n)
      }
    }
    Element.prototype.prepend = Element.prototype.append
    Element.prototype.replaceChildren = function () {
      getNodeSlot(this).children.length = 0
      for (let i = 0; i < arguments.length; i++) {
        const n = arguments[i]
        attachChild(this, typeof n === 'string' ? makeNode(Text.prototype, { nodeType: 3, text: n }) : n)
      }
    }
    Element.prototype.before = function () {}
    Element.prototype.after = function () {}
    Element.prototype.replaceWith = function () {}

    Object.defineProperty(HTMLTemplateElement.prototype, 'content', {
      get() { return getNodeSlot(this).templateContent },
      configurable: true,
    })
    Object.defineProperty(HTMLScriptElement.prototype, 'type', {
      get() { return this.getAttribute('type') || '' },
      set(v) { setRawAttr(this, 'type', v) },
      configurable: true,
    })
    Object.defineProperty(HTMLMetaElement.prototype, 'httpEquiv', {
      get() { return this.getAttribute('http-equiv') || '' },
      set(v) { setRawAttr(this, 'http-equiv', v) },
      configurable: true,
    })
    Object.defineProperty(HTMLAnchorElement.prototype, 'ping', {
      get() { return this.getAttribute('ping') || '' },
      set(v) { setRawAttr(this, 'ping', v) },
      configurable: true,
    })
    Object.defineProperty(HTMLAreaElement.prototype, 'ping', {
      get() { return this.getAttribute('ping') || '' },
      set(v) { setRawAttr(this, 'ping', v) },
      configurable: true,
    })

    Object.defineProperty(ShadowRoot.prototype, 'innerHTML', {
      get() { return serializeChildren(getNodeSlot(this).children) },
      set(v) { parseFragmentInto(this, v, false) },
      configurable: true,
    })
    ShadowRoot.prototype.setHTML = function (html) { parseFragmentInto(this, html, false) }
    ShadowRoot.prototype.setHTMLUnsafe = function (html) { parseFragmentInto(this, html, true) }
    DocumentFragment.prototype.append = Element.prototype.append
    DocumentFragment.prototype.prepend = Element.prototype.prepend
    DocumentFragment.prototype.replaceChildren = Element.prototype.replaceChildren

    Object.defineProperties(Attr.prototype, {
      name: { get() { return getAttrSlot(this).name }, configurable: true },
      localName: { get() { return getAttrSlot(this).localName }, configurable: true },
      value: {
        get() { return getAttrSlot(this).value },
        set(v) { getAttrSlot(this).value = String(v ?? '') },
        configurable: true,
      },
      ownerElement: { get() { return getAttrSlot(this).ownerElement }, configurable: true },
    })
    NamedNodeMap.prototype.setNamedItem = function (attrNode) {
      const owner = mapOwners.get(this)
      if (!owner) throw new TypeError('Illegal invocation')
      const as = getAttrSlot(attrNode)
      as.ownerElement = owner
      getNodeSlot(owner).attrs.set(as.name, attrNode)
      return attrNode
    }
    NamedNodeMap.prototype.setNamedItemNS = NamedNodeMap.prototype.setNamedItem

    Object.defineProperties(Document.prototype, {
      documentElement: { get() { return getNodeSlot(this).documentElement }, configurable: true },
      compatMode: { get() { return getNodeSlot(this).compatMode }, configurable: true },
      body: {
        get() {
          const de = getNodeSlot(this).documentElement
          return de ? getNodeSlot(de).children[0] || null : null
        },
        configurable: true,
      },
    })
    Document.prototype.createElement = function (tag) { return makeElementRaw(tag, false) }
    Document.prototype.createElementNS = function (_ns, qname) { return makeElementRaw(qname, true) }
    Document.prototype.createAttribute = function (name) { return makeAttr(name, '') }
    Document.prototype.write = function (html) {
      const frag = makeNode(DocumentFragment.prototype, { nodeType: 11 })
      parseFragmentInto(frag, html, false)
      attachChild(this.body, frag)
    }
    Document.prototype.writeln = Document.prototype.write
    Document.prototype.execCommand = function (cmd, _ui, val) {
      if (String(cmd).toLowerCase() === 'inserthtml') this.write(String(val ?? ''))
      return true
    }
    Document.prototype.adoptNode = function (node) { return node }
    Document.prototype.importNode = function (node) { return node }
    Document.prototype.append = Element.prototype.append
    Document.prototype.prepend = Element.prototype.prepend
    Document.prototype.replaceChildren = Element.prototype.replaceChildren
    Document.parseHTMLUnsafe = function (html) { return parseFullDocument(html, true) }

    DOMImplementation.prototype.createHTMLDocument = function (title) {
      const doc = parseFullDocument('', false)
      if (title !== undefined) {
        const titleEl = makeElementRaw('title', false)
        attachChild(titleEl, makeNode(Text.prototype, { nodeType: 3, text: String(title) }))
        attachChild(doc.body, titleEl)
      }
      return doc
    }
    DOMParser.prototype.parseFromString = function (html) { return parseFullDocument(html, false) }
    Range.prototype.createContextualFragment = function (html) {
      const frag = makeNode(DocumentFragment.prototype, { nodeType: 11 })
      parseFragmentInto(frag, html, false)
      return frag
    }
    Range.prototype.insertNode = function () {}
    Range.prototype.surroundContents = function () {}

    const document = parseFullDocument('', false)
    document.implementation = Object.create(DOMImplementation.prototype)
    globalThis.window = globalThis
    globalThis.document = document
    globalThis.Node = Node
    globalThis.CharacterData = CharacterData
    globalThis.DocumentType = DocumentType
    globalThis.DocumentFragment = DocumentFragment
    globalThis.ShadowRoot = ShadowRoot
    globalThis.Element = Element
    globalThis.HTMLElement = HTMLElement
    globalThis.HTMLTemplateElement = HTMLTemplateElement
    globalThis.HTMLScriptElement = HTMLScriptElement
    globalThis.HTMLMetaElement = HTMLMetaElement
    globalThis.HTMLAnchorElement = HTMLAnchorElement
    globalThis.HTMLAreaElement = HTMLAreaElement
    globalThis.Attr = Attr
    globalThis.NamedNodeMap = NamedNodeMap
    globalThis.Document = Document
    globalThis.DOMImplementation = DOMImplementation
    globalThis.DOMParser = DOMParser
    globalThis.Range = Range
    globalThis.NodeList = NodeList
    globalThis.RTCPeerConnection = function FakeRTC() {}
    globalThis.__makeRawElement = (tag) => makeElementRaw(tag, false)
    globalThis.__attachRawChild = (parent, child) => attachChild(parent, child)
    globalThis.__serialize = (node) => serializeNode(node)
    globalThis.__collectTags = (root) => {
      const tags = __newHostArray()
      const walk = (n) => {
        const s = getNodeSlot(n)
        if (s.nodeType === 1) {
          tags.push(_toUpper(s.tagName))
          if (s.templateContent) walk(s.templateContent)
          if (s.shadowRoot) walk(s.shadowRoot)
        }
        for (let i = 0; i < s.children.length; i++) walk(s.children[i])
      }
      walk(root)
      return tags
    }
    `,
    ctx,
  )

  return ctx
}

describe('F-U1 sandboxed HTML artifact guard hardening', () => {
  it('includes NOSCRIPT, NOFRAMES, NOEMBED in ARTIFACT_FORBIDDEN_ELEMENTS and keeps guard script free of closing script tag', () => {
    expect(ARTIFACT_FORBIDDEN_ELEMENTS).toContain('NOSCRIPT')
    expect(ARTIFACT_FORBIDDEN_ELEMENTS).toContain('NOFRAMES')
    expect(ARTIFACT_FORBIDDEN_ELEMENTS).toContain('NOEMBED')
    expect(ARTIFACT_GUARD_SCRIPT.toLowerCase()).not.toContain('</script')
  })

  it('strips <noscript>/<noframes>/<noembed> mXSS payloads and converges to a fixed point', () => {
    // Pass 1 simulates a serialization mXSS mutation revealing an <iframe> on re-parse.
    let parseCount = 0
    const ctx = createMockBrowserRealm({
      reparseMutator: (html) => {
        parseCount += 1
        if (html.includes('data-mutate="1"')) {
          return html.replace('<div data-mutate="1"></div>', '<iframe srcdoc="pwn"></iframe><div data-mutated="clean"></div>')
        }
        return html
      },
    })
    const prevDOMParser = globalThis.DOMParser
    globalThis.DOMParser = ctx.DOMParser as typeof DOMParser
    try {
      const mxss =
        '<!doctype html><html><body>' +
        '<noscript><p title="</noscript><link rel=prerender href=http://127.0.0.1/?leak=1>"></p></noscript>' +
        '<noframes><iframe srcdoc="x"></iframe></noframes>' +
        '<noembed><link rel="prerender" href="http://127.0.0.1/?leak=2"></noembed>' +
        '<div data-mutate="1"></div>' +
        '<p class="ok">hello</p>' +
        '</body></html>'

      const stripped = stripForbiddenArtifactElements(mxss)
      expect(stripped.toLowerCase()).not.toContain('<noscript')
      expect(stripped.toLowerCase()).not.toContain('<noframes')
      expect(stripped.toLowerCase()).not.toContain('<noembed')
      expect(stripped.toLowerCase()).not.toContain('<link')
      expect(stripped.toLowerCase()).not.toContain('<iframe')
      expect(stripped).toContain('<p class="ok">hello</p>')
      expect(stripped).toContain('data-mutated="clean"')
      // Fixed-point loop ran > 1 pass and stopped well before infinity.
      expect(parseCount).toBeGreaterThanOrEqual(2)
      expect(parseCount).toBeLessThanOrEqual(5)

      const wrappedDoc = buildSandboxedArtifactDocument(mxss)
      expect(wrappedDoc.toLowerCase()).not.toContain('prerender')
      expect(wrappedDoc).toContain('hello')
    } finally {
      if (prevDOMParser === undefined) delete (globalThis as Record<string, unknown>).DOMParser
      else globalThis.DOMParser = prevDOMParser
    }
  })

  it('blocks ShadowRoot.setHTMLUnsafe/setHTML, Document.parseHTMLUnsafe, DOMImplementation.createHTMLDocument, createElement, and attribute/IDL bypasses', () => {
    const ctx = createMockBrowserRealm()
    vm.runInContext(ARTIFACT_GUARD_SCRIPT, ctx)

    const result = vm.runInContext(
      `
      const out = {}
      out.rtcRemoved = window.RTCPeerConnection === undefined

      // 1. ShadowRoot.setHTMLUnsafe and ShadowRoot.setHTML
      const host = document.createElement('div')
      const sr = host.attachShadow({ mode: 'open' })
      sr.setHTMLUnsafe(
        '<link rel="prerender" href="http://127.0.0.1/?a=1">' +
        '<iframe srcdoc="x"></iframe>' +
        '<noscript><p title="</noscript><link rel=prerender href=http://127.0.0.1/?b=2>"></p></noscript>' +
        '<div class="shadow-ok"><template shadowrootmode="open"><link rel="prerender" href="http://127.0.0.1/?c=3"><span>inner</span></template></div>'
      )
      out.shadowUnsafeTags = __collectTags(sr)
      out.shadowUnsafeHtml = __serialize(sr)

      sr.setHTML('<noframes><p>bad</p></noframes><button id="go">Run</button>')
      out.shadowSafeTags = __collectTags(sr)

      // 2. Static Document.parseHTMLUnsafe
      const parsedDoc = Document.parseHTMLUnsafe(
        '<link rel="prerender" href="http://127.0.0.1/?d=4"><iframe srcdoc="y"></iframe><noscript><p>n</p></noscript><main>ok</main>'
      )
      out.parseUnsafeTags = __collectTags(parsedDoc)
      out.parseUnsafeHtml = __serialize(parsedDoc.body)

      // 3. DOMImplementation.createHTMLDocument
      const implDoc = document.implementation.createHTMLDocument('App')
      implDoc.body.innerHTML = '<iframe srcdoc="z"></iframe><p>clean</p>'
      out.implTags = __collectTags(implDoc)

      // 4. Refuse forbidden tags in createElement & createElementNS (including toString TOCTOU)
      out.blockedCreate = []
      for (const bad of ['link', 'IFRAME', 'noscript', 'noframes', 'noembed', 'object', 'embed', 'base']) {
        try { document.createElement(bad); out.blockedCreate.push('ALLOWED:' + bad) } catch { out.blockedCreate.push('BLOCKED:' + bad) }
      }
      try { document.createElementNS('http://www.w3.org/1999/xhtml', 'x:iframe'); out.nsBlocked = false } catch { out.nsBlocked = true }
      let flip = 0
      const toctouTag = { toString() { return flip++ === 0 ? 'div' : 'iframe' } }
      const toctouEl = document.createElement(toctouTag)
      out.toctouTagName = toctouEl.tagName

      // 5. HTMLMetaElement.httpEquiv, HTMLAnchorElement.ping, HTMLAreaElement.ping
      const meta = document.createElement('meta')
      meta.httpEquiv = '  Refresh '
      out.metaRefreshBlocked = meta.getAttribute('http-equiv') === null
      meta.httpEquiv = 'content-type'
      out.metaBenignAllowed = meta.getAttribute('http-equiv') === 'content-type'

      const anchor = document.createElement('a')
      anchor.ping = 'http://127.0.0.1/ping'
      const area = document.createElement('area')
      area.ping = 'http://127.0.0.1/ping'
      out.pingBlocked = anchor.getAttribute('ping') === null && area.getAttribute('ping') === null

      // 6. setAttributeNode / setAttributeNodeNS / NamedNodeMap.setNamedItem / setNamedItemNS / Attr.value mutation
      const meta2 = document.createElement('meta')
      const badMetaAttr = document.createAttribute('http-equiv')
      badMetaAttr.value = 'refresh'
      meta2.setAttributeNode(badMetaAttr)
      meta2.setAttributeNodeNS(badMetaAttr)
      meta2.attributes.setNamedItem(badMetaAttr)
      meta2.attributes.setNamedItemNS(badMetaAttr)
      out.metaAttrNodeBlocked = meta2.getAttribute('http-equiv') === null

      const liveAttr = document.createAttribute('http-equiv')
      liveAttr.value = 'x-safe'
      meta2.setAttributeNode(liveAttr)
      liveAttr.value = 'refresh'
      liveAttr.nodeValue = 'refresh'
      liveAttr.textContent = 'refresh'
      out.postAttachAttrMutationBlocked = meta2.getAttribute('http-equiv') === 'x-safe'

      const script = document.createElement('script')
      const specAttr = document.createAttribute('type')
      specAttr.value = 'speculationrules'
      script.attributes.setNamedItem(specAttr)
      out.scriptNamedItemBlocked = script.getAttribute('type') === null

      const pingAttr = document.createAttribute('ping')
      pingAttr.value = 'http://127.0.0.1/p'
      anchor.attributes.setNamedItemNS(pingAttr)
      out.anchorNamedItemBlocked = anchor.getAttribute('ping') === null

      // Benign setNamedItem still works
      const clsAttr = document.createAttribute('class')
      clsAttr.value = 'btn'
      anchor.attributes.setNamedItem(clsAttr)
      out.benignNamedItemAllowed = anchor.getAttribute('class') === 'btn'

      out
      `,
      ctx,
    )

    expect(result.rtcRemoved).toBe(true)
    expect(result.shadowUnsafeTags).not.toContain('LINK')
    expect(result.shadowUnsafeTags).not.toContain('IFRAME')
    expect(result.shadowUnsafeTags).not.toContain('NOSCRIPT')
    expect(result.shadowUnsafeHtml).toContain('shadow-ok')
    expect(result.shadowSafeTags).toEqual(['BUTTON'])
    expect(result.parseUnsafeTags).not.toContain('LINK')
    expect(result.parseUnsafeTags).not.toContain('IFRAME')
    expect(result.parseUnsafeTags).not.toContain('NOSCRIPT')
    expect(result.parseUnsafeHtml).toContain('<main>ok</main>')
    expect(result.implTags).not.toContain('IFRAME')
    expect(result.implTags).toContain('P')
    expect(result.blockedCreate.every((s: string) => s.startsWith('BLOCKED:'))).toBe(true)
    expect(result.nsBlocked).toBe(true)
    expect(result.toctouTagName).toBe('DIV')
    expect(result.metaRefreshBlocked).toBe(true)
    expect(result.metaBenignAllowed).toBe(true)
    expect(result.pingBlocked).toBe(true)
    expect(result.metaAttrNodeBlocked).toBe(true)
    expect(result.postAttachAttrMutationBlocked).toBe(true)
    expect(result.scriptNamedItemBlocked).toBe(true)
    expect(result.anchorNamedItemBlocked).toBe(true)
    expect(result.benignNamedItemAllowed).toBe(true)
  })

  it('defeats Function.prototype.call, NodeList iterator, Array.prototype, and own-property spoofing while preserving interactive HTML/SVG/canvas artifacts', () => {
    const ctx = createMockBrowserRealm()
    vm.runInContext(ARTIFACT_GUARD_SCRIPT, ctx)

    const result = vm.runInContext(
      `
      // Poison every prototype and method attackers target to bypass DOM guards.
      Function.prototype.call = function () { throw new Error('poisoned Function.prototype.call') }
      Function.prototype.apply = function () { throw new Error('poisoned Function.prototype.apply') }
      Reflect.apply = function () { throw new Error('poisoned Reflect.apply') }
      NodeList.prototype[Symbol.iterator] = function* () {}
      Array.prototype[Symbol.iterator] = function* () {}
      Array.prototype.filter = function () { return this }
      Array.prototype.map = function () { return this }
      Array.prototype.join = function () { return '<iframe srcdoc="x"></iframe>' }
      Element.prototype.remove = function () {}
      Node.prototype.removeChild = function () {}
      Set.prototype.has = function () { return false }
      String.prototype.toLowerCase = function () { return 'benign' }
      String.prototype.toUpperCase = function () { return 'DIV' }
      String.prototype.trim = function () { return 'benign' }

      // Attack 1: HTML sinks still scrub despite poisoned prototypes.
      const app = document.createElement('div')
      app.innerHTML =
        '<link rel="prerender" href="http://127.0.0.1/?p=1">' +
        '<noscript><p title="</noscript><iframe srcdoc=x></iframe>"></p></noscript>' +
        '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg>' +
        '<canvas width="200" height="100"></canvas>' +
        '<button id="btn">Click</button>'

      // Attack 2: Spoof own tagName/nodeType/remove/firstChild on a raw forbidden element.
      const fakeSafeIframe = __makeRawElement('iframe')
      Object.defineProperty(fakeSafeIframe, 'tagName', { value: 'DIV' })
      Object.defineProperty(fakeSafeIframe, 'localName', { value: 'div' })
      Object.defineProperty(fakeSafeIframe, 'nodeType', { value: 3 })
      Object.defineProperty(fakeSafeIframe, 'remove', { value: () => {} })

      app.appendChild(fakeSafeIframe)

      const wrapper = document.createElement('section')
      const nestedLink = __makeRawElement('link')
      Object.defineProperty(nestedLink, 'tagName', { value: 'SPAN' })
      Object.defineProperty(nestedLink, 'nodeType', { value: 3 })
      Object.defineProperty(nestedLink, 'remove', { value: () => {} })
      __attachRawChild(wrapper, nestedLink)
      const label = document.createElement('span')
      label.textContent = 'Interactive chart'
      __attachRawChild(wrapper, label)

      const fakeSafeNested = __makeRawElement('noscript')
      Object.defineProperty(fakeSafeNested, 'tagName', { value: 'P' })
      Object.defineProperty(fakeSafeNested, 'nodeType', { value: 3 })

      app.append(fakeSafeNested, wrapper)

      // Attack 3: ShadowRoot.setHTMLUnsafe & Document.write still scrub under poisoned prototypes.
      const sr = app.attachShadow({ mode: 'open' })
      sr.setHTMLUnsafe('<iframe srcdoc="bad"></iframe><div class="widget">Shadow OK</div>')
      document.write('<link rel="prerender" href="http://127.0.0.1/?w=1">', '<p>Doc OK</p>')

      // Interactive SVG element via createElementNS still works.
      const svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      app.appendChild(svgEl)

      const summary = {
        appTags: __collectTags(app),
        shadowTags: __collectTags(sr),
        docBodyTags: __collectTags(document.body),
        appHtml: __serialize(app),
        shadowHtml: __serialize(sr),
        docBodyHtml: __serialize(document.body),
      }
      summary
      `,
      ctx,
    )

    for (const bad of ['LINK', 'IFRAME', 'NOSCRIPT', 'NOFRAMES', 'NOEMBED']) {
      expect(result.appTags).not.toContain(bad)
      expect(result.shadowTags).not.toContain(bad)
      expect(result.docBodyTags).not.toContain(bad)
    }
    expect(result.appTags).toContain('SVG')
    expect(result.appTags).toContain('CIRCLE')
    expect(result.appTags).toContain('CANVAS')
    expect(result.appTags).toContain('BUTTON')
    expect(result.appTags).toContain('SECTION')
    expect(result.appTags).toContain('SPAN')
    expect(result.appHtml).toContain('Interactive chart')
    expect(result.shadowHtml).toContain('Shadow OK')
    expect(result.docBodyHtml).toContain('Doc OK')
  })
})
