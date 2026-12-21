import { anyRefMatcher, parseAnyRef, parsePodiumLink, soleRefToken } from '@podium/protocol'
import DOMPurify, { type UponSanitizeAttributeHook } from 'dompurify'
import { getKnownRefPrefixes, isKnownRefPrefix } from './markdown-references'
import { renderMarkdownUnsafe } from './markdown-renderer'
import { classifyPodiumLink, internalPodiumTarget, systemBrowserPodiumHref } from './podium-link'

/**
 * Decide, for every anchor in a rendered transcript, whether it leaves Podium.
 *
 * EXTERNAL links open in a new tab — clicking one must never navigate away from
 * the transcript the reader is in. INTERNAL links — an address on a Podium
 * server this client knows — are marked and receive an active-server absolute
 * href before the chat surface's click handler routes them in-app (POD-1606).
 * In a browser, the absolute href also answers middle-click and context-menu
 * actions, which do not dispatch an ordinary click. The desktop host owns its
 * narrower WebKit boundary. This pass used to have
 * NO origin test at all: every anchor with an href got `target="_blank"`, so a
 * link to the reader's own issue left the app for a browser tab.
 *
 * file-link anchors (internal file opens) carry data-path and no href, so keying
 * on href leaves them in-window. Runs on already-sanitized HTML: dangerous
 * schemes have been stripped, while validated `podium:` anchor hrefs survive
 * through the narrow hook below. This marks URL anchors and rewrites only
 * recognized internal hrefs to the active server origin.
 */
export function externalizeLinks(html: string): string {
  const template = document.createElement('template')
  template.innerHTML = html
  for (const anchor of template.content.querySelectorAll('a')) {
    // `data-*` survives DOMPurify. Remove every resolver-owned attribute before
    // stamping trusted values so raw Markdown HTML cannot substitute a target
    // that differs from its visible href.
    for (const attribute of Array.from(anchor.attributes)) {
      if (attribute.name.toLowerCase().startsWith('data-podium-link')) {
        anchor.removeAttribute(attribute.name)
      }
    }
    const href = anchor.getAttribute('href')
    if (href === null || anchor.classList.contains('ref-link')) continue
    const alreadyTargeted = anchor.hasAttribute('target')
    const link = classifyPodiumLink(href)
    const browserHref = link?.kind === 'internal' ? systemBrowserPodiumHref(href) : null
    if (browserHref) anchor.setAttribute('href', browserHref)
    anchor.setAttribute('data-podium-link-candidate', '')
    anchor.setAttribute('data-podium-link-source', href)
    if (link?.kind === 'internal') anchor.setAttribute('data-podium-link', '')
    if (internalPodiumTarget(href)) continue
    if (link?.kind === 'internal') {
      if (!alreadyTargeted) {
        anchor.setAttribute('target', '_blank')
        anchor.setAttribute('rel', 'noopener noreferrer')
      }
      continue
    }
    if (!alreadyTargeted) {
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noopener noreferrer')
    }
  }
  return template.innerHTML
}

// Inert file addresses DOMPurify reads as unknown schemes: `file://` URLs,
// drive paths (`C:/repo/a.md`) and a basename with a line (`README.md:12`).
// The transcript's click handler opens them in the file viewer.
const FILE_HREF =
  /^(?:file:\/\/[^\s]*|[A-Za-z]:[\\/][^\s:]*|[\w.@~-]+\.[A-Za-z\d]{1,10}:\d+(?::\d+)?)$/i

// Markdown may provide document structure, but cannot collect credentials or
// inject styles that affect the surrounding application.
const MARKDOWN_SANITIZE_CONFIG = {
  FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea', 'option', 'style', 'dialog'],
  FORBID_ATTR: ['style', 'action', 'formaction', 'method'],
}

/**
 * Give every code block (`<pre>` holding a `<code>`) its copy button. The button
 * is app chrome, not Markdown content, so it is added to ALREADY-SANITIZED HTML:
 * the sanitizer forbids `<button>` in authored Markdown, and a button emitted
 * before sanitizing is stripped with the rest. `handleCodeCopyClick` reads the
 * code text at click time; the hover styling is `.chat-md pre > .code-copy`.
 */
export function addCodeCopyButtons(html: string): string {
  if (!html.includes('<pre')) return html
  const template = document.createElement('template')
  template.innerHTML = html
  let added = false
  for (const pre of template.content.querySelectorAll('pre')) {
    if (!pre.querySelector(':scope > code') || pre.querySelector(':scope > .code-copy')) continue
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'code-copy'
    button.setAttribute('aria-label', 'Copy code')
    button.title = 'Copy'
    pre.append(button)
    added = true
  }
  return added ? template.innerHTML : html
}

/**
 * Keep validated `podium:` navigation hrefs and inert file hrefs through DOMPurify. A global
 * URI-regexp override would also allow the scheme in image/form attributes;
 * the hook is deliberately limited to an anchor href that the shared parser
 * accepts, and is removed immediately after the synchronous sanitize call.
 */
export function sanitizeMarkdownHtml(html: string): string {
  const keepPodiumHref: UponSanitizeAttributeHook = (node, event) => {
    if (node.localName !== 'a' || event.attrName !== 'href') return
    if (
      (/^podium:/i.test(event.attrValue) &&
        parsePodiumLink(event.attrValue)?.kind === 'internal') ||
      FILE_HREF.test(event.attrValue)
    ) {
      event.forceKeepAttr = true
    }
  }
  DOMPurify.addHook('uponSanitizeAttribute', keepPodiumHref)
  try {
    return DOMPurify.sanitize(html, MARKDOWN_SANITIZE_CONFIG)
  } finally {
    DOMPurify.removeHook('uponSanitizeAttribute', keepPodiumHref)
  }
}

// A token looks like a file path if it has a directory separator or a known
// code-file extension. Conservative on purpose — the backtick is the intent
// signal; this only filters out non-file code spans (commands, identifiers).
const PATHISH =
  /^[\w./@~-]+\/[\w./@~-]+$|^[\w.-]+\.(ts|tsx|js|jsx|mjs|cjs|json|md|py|css|scss|html|htm|rs|go|sh|yml|yaml|toml)$/
// Without a cwd, backslashes only have path meaning after an explicit Windows root.
const WINDOWS_PATHISH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])[\w./\\@~-]+$/

export function linkifyCodePaths(html: string): string {
  return html.replace(/<code>([^<]+)<\/code>/g, (full, inner: string) => {
    const token = inner.trim()
    if (!PATHISH.test(token) && !WINDOWS_PATHISH.test(token)) return full
    return `<code><a class="file-link" data-path="${token}">${inner}</a></code>`
  })
}

/**
 * Turn `PREFIX-N` / `PREFIX-N-LETTER` / `PREFIX-DRAFT-N` tokens into ref anchors
 * (#474), analogous to {@link linkifyCodePaths}. Runs on sanitized HTML and only
 * rewrites TEXT nodes — never inside an existing `<a>`, never inside a fenced
 * block, and never a tag's own attributes — so it can't double-link or corrupt
 * markup. Only tokens whose prefix is a registered repo prefix become links.
 *
 * An inline code span whose WHOLE content is a single ref is unwrapped into the
 * chip: `POD-13` in backticks is how the ref is written everywhere — the agent
 * instructions spell it that way — so treating the backticks as "leave this
 * literal" cost most refs in chat their stage colour and their popup. A ref
 * quoted inside a longer span (a command line, a path) stays literal: there the
 * backticks really are quoting text. Fenced blocks are never touched.
 *
 * Emits a real in-page anchor so keyboard activation and WebView hit testing use
 * native link behavior. The delegated click handler prevents the hash fallback
 * and reads data-ref; externalizeLinks keeps these in-window. The kind modifier
 * picks the chip icon (issue vs session).
 */
/** The chip anchor for one already-validated ref token, or null if the token is
 *  not a ref of a registered prefix. */
function refAnchor(tok: string): HTMLAnchorElement | null {
  const ref = parseAnyRef(tok)
  if (!ref || !isKnownRefPrefix(ref.prefix)) return null
  // NO LIVE STATE IN THE STRING (POD-1290 follow-up). Stage, availability and
  // the accessible label used to be baked in here — which made every row's
  // html a function of the issue store, so each of the fleet's deltas
  // rewrote referenced rows' innerHTML, destroying their subtrees: the
  // reader's text selection died on a 2-5s clock and the layout shifted
  // under the scroller. The alpha keeps the chip deliberately state-free;
  // liveness is not transcript content and may not rewrite this string.
  const anchor = document.createElement('a')
  anchor.className = `ref-link ref-link--${ref.kind}`
  anchor.setAttribute('href', `#${tok}`)
  anchor.setAttribute('data-ref', tok)
  anchor.textContent = tok
  return anchor
}

export function linkifyRefs(html: string): string {
  if (getKnownRefPrefixes().size === 0) return html
  const template = document.createElement('template')
  template.innerHTML = html
  // Never split serialized tags: older engines leave < and > inside quoted
  // attributes, where a regex can mistake attribute text for live markup.
  // Snapshot before replacing nodes so traversal cannot skip siblings or visit
  // the anchors this pass creates.
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text)
  for (const node of textNodes) {
    if (node.parentElement?.closest('a, pre')) continue
    const code = node.parentElement?.closest('code')
    if (code) {
      // Only a code span containing one plain ref becomes an unwrapped chip.
      const tok =
        code.childNodes.length === 1 && code.firstChild === node ? soleRefToken(node.data) : null
      const anchor = tok ? refAnchor(tok) : null
      if (anchor) code.replaceWith(anchor)
      continue
    }
    const fragment = document.createDocumentFragment()
    let offset = 0
    for (const match of node.data.matchAll(anyRefMatcher())) {
      const anchor = refAnchor(match[0])
      if (!anchor) continue
      fragment.append(node.data.slice(offset, match.index), anchor)
      offset = match.index + match[0].length
    }
    if (offset === 0) continue
    fragment.append(node.data.slice(offset))
    node.replaceWith(fragment)
  }
  return template.innerHTML
}

/** Markdown → sanitized HTML. The single render path for all chat surfaces. */
/**
 * Finish an unsafe worker result on the browser thread. This is the only
 * function allowed to cross from transcript compute into the DOM render path:
 * path/ref linkification and DOMPurify remain main-thread policy decisions.
 */
export function sanitizeRenderedMarkdown(unsafeHtml: string): string {
  const rendered = linkifyCodePaths(unsafeHtml)
  const sanitized = externalizeLinks(linkifyRefs(sanitizeMarkdownHtml(rendered)))
  return addCodeCopyButtons(sanitized)
}

export function renderMarkdown(text: string): string {
  return sanitizeRenderedMarkdown(renderMarkdownUnsafe(text))
}

/**
 * Markdown → sanitized HTML for a READOUT, not a document (POD-1455).
 *
 * A task's description is written the way everything else in this product is
 * written — a lead-in line, a blank line, a list of things to do — and until now
 * every surface printed that as one run of text with the hyphens still in it.
 * The structure is the meaning, so it gets rendered.
 *
 * WHAT IT DOES NOT RENDER IS THE POINT. `renderMarkdown` is the transcript's
 * path: ref chips, file links and external anchors, each of which only works
 * because the chat surface installs a click handler for it. A brief in the
 * flight deck's header sits INSIDE the mission's own click target, so an anchor
 * there is either dead or a second thing to hit by accident. Anchors and images
 * are dropped and their text kept, which leaves exactly the structure — breaks,
 * paragraphs, lists, emphasis, inline code — and nothing to click.
 */
export function renderReadoutMarkdown(text: string): string {
  return DOMPurify.sanitize(renderMarkdownUnsafe(text), {
    ...MARKDOWN_SANITIZE_CONFIG,
    FORBID_TAGS: [...MARKDOWN_SANITIZE_CONFIG.FORBID_TAGS, 'a', 'img', 'iframe'],
  })
}
