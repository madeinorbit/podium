/**
 * WHAT AN ARTIFACT PAGE NEEDS TO JUST WORK (POD-9493).
 *
 * Agents write pages for an ordinary web server: they keep state in localStorage, load a chart
 * library from a CDN, split scripts and styles into sibling files, link to other pages of the
 * bundle, and attach a build whose files are addressed from the site root. The artifact runs in
 * a sandbox with an opaque origin at `/files/view/workspace/<workspace>/<token>/<path>`; this file closes
 * the gaps between the two:
 *
 *  - {@link ARTIFACT_PAGE_RUNTIME} runs first in every page and replaces what the sandbox makes
 *    THROW (storage, cookies, service workers) with something that works for the visit.
 *  - {@link artifactPage} and {@link artifactStylesheet} point root-absolute addresses
 *    (`/assets/app.js`) into the bundle, at `_root/-<folder of the page>/…`, which
 *    {@link rootCandidates} resolves from that folder upwards.
 */
import { ARTIFACT_PAGE_RUNTIME } from '@podium/protocol'

/** Bun's streaming HTML rewriter, as far as this file uses it: the server has no Bun types. */
declare const HTMLRewriter: new () => HtmlRewriter
interface HtmlRewriter {
  on(selector: string, handlers: { element(element: HtmlElement): void }): HtmlRewriter
  on(selector: string, handlers: { text(chunk: HtmlText): void }): HtmlRewriter
  transform(page: Response): Response
}
interface HtmlElement {
  readonly tagName: string
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  prepend(content: string, options: { html: true }): void
  before(content: string, options: { html: true }): void
}
interface HtmlText {
  readonly text: string
  readonly lastInTextNode: boolean
  replace(content: string, options: { html: true }): void
  remove(): void
}

/** The path segment of a root-absolute address, before the referring page's folder. */
export const ARTIFACT_ROOT_SEGMENT = '_root'

/** Script libraries, their data and web fonts: where pages of agents load code from. */
const LIBRARY_HOSTS = [
  'https://cdn.jsdelivr.net',
  'https://unpkg.com',
  'https://cdnjs.cloudflare.com',
  'https://esm.sh',
  'https://ga.jspm.io',
  'https://cdn.skypack.dev',
  'https://cdn.tailwindcss.com',
  'https://cdn.plot.ly',
  'https://d3js.org',
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
]

/**
 * The artifact's own files as policy sources. Both schemes: a proxy in front ends TLS, and WebKit
 * matches a source without a scheme to nothing in a sandboxed page. Undefined for a Host header
 * that is no host: it must not write into the policy.
 */
export function artifactOwnSource(host: string | undefined, basePath: string): string | undefined {
  if (!host || !/^(?:[\w.-]+|\[[\da-f:]+\])(?::\d+)?$/i.test(host)) return undefined
  return `https://${host}${basePath} http://${host}${basePath}`
}

/**
 * The policy of every file of an artifact page. The opaque origin is the boundary: no Podium
 * page, cookie or storage is in reach, whichever way the file is opened. Scripts, styles, images
 * and fonts load from anywhere, as they always could in a browser tab; a script connects only to
 * the artifact's own files and the library hosts, and no form is sent.
 */
export function artifactPagePolicy(own: string | undefined): string {
  return [
    // allow-forms only lets a page handle its own submit event: form-action still refuses to send.
    'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups allow-popups-to-escape-sandbox',
    "form-action 'none'",
    `connect-src ${[...(own ? [own] : []), 'data:', 'blob:', ...LIBRARY_HOSTS].join(' ')}`,
  ].join('; ')
}

const RUNTIME_TAG = `<script>${ARTIFACT_PAGE_RUNTIME}</script>`

/** `/x` into the bundle, from a page in `folder`; any other address stays as it is. */
function intoBundle(value: string, base: string, folder: string): string {
  const address = value.trimStart()
  if (!address.startsWith('/') || address.startsWith('//')) return value
  return `${base}${ARTIFACT_ROOT_SEGMENT}/-${encodeURIComponent(folder)}${address}`
}

const srcsetIntoBundle = (value: string, base: string, folder: string): string =>
  value.replace(
    /(^|,)(\s*)(\/[^\s,]*)/g,
    (_all, comma: string, space: string, address: string) =>
      `${comma}${space}${intoBundle(address, base, folder)}`,
  )

/** A stylesheet's root-absolute addresses, pointed into the bundle. */
export function artifactStylesheet(css: string, base: string, folder: string): string {
  return css
    .replace(
      /url\(\s*(['"]?)(\/[^'")]*)/gi,
      (_all, quote: string, address: string) => `url(${quote}${intoBundle(address, base, folder)}`,
    )
    .replace(
      /(@import\s+)(['"])(\/[^'"]*)/gi,
      (_all, rule: string, quote: string, address: string) =>
        `${rule}${quote}${intoBundle(address, base, folder)}`,
    )
}

const ADDRESS_ATTRIBUTES = ['src', 'href', 'poster', 'data', 'xlink:href'] as const

/**
 * The page with the runtime in front of its first script and its root-absolute addresses in the
 * bundle. Streamed: a page of many megabytes is never held whole.
 */
export function artifactPage(
  body: ReadableStream<Uint8Array>,
  base: string,
  folder: string,
  own?: string,
): ReadableStream<Uint8Array> {
  let placed: 'no' | 'in-html' | 'yes' = 'no'
  let style = ''
  const page = new HTMLRewriter()
    .on('*', {
      element(element) {
        // As early as possible, yet after the doctype: text before it would switch the page to
        // quirks mode.
        if (placed !== 'yes') {
          const tag = element.tagName.toLowerCase()
          if (tag === 'html' && placed === 'no') placed = 'in-html'
          else {
            if (tag === 'head') element.prepend(RUNTIME_TAG, { html: true })
            else element.before(RUNTIME_TAG, { html: true })
            placed = 'yes'
          }
        }
        // A page's own policy says 'self' for its files; WebKit matches that against the opaque
        // origin and refuses them all.
        if (
          own &&
          element.tagName.toLowerCase() === 'meta' &&
          element.getAttribute('http-equiv')?.toLowerCase() === 'content-security-policy'
        )
          element.setAttribute(
            'content',
            (element.getAttribute('content') ?? '').replaceAll("'self'", `'self' ${own}`),
          )
        for (const name of ADDRESS_ATTRIBUTES) {
          const value = element.getAttribute(name)
          if (value === null) continue
          const next = intoBundle(value, base, folder)
          if (next !== value) element.setAttribute(name, next)
        }
        const srcset = element.getAttribute('srcset')
        if (srcset?.includes('/'))
          element.setAttribute('srcset', srcsetIntoBundle(srcset, base, folder))
        const inline = element.getAttribute('style')
        if (inline && /url\(\s*['"]?\//i.test(inline))
          element.setAttribute('style', artifactStylesheet(inline, base, folder))
      },
    })
    .on('style', {
      text(chunk) {
        // A chunk may end inside an address; the rewritten sheet goes out with the last one.
        style += chunk.text
        if (chunk.lastInTextNode) {
          chunk.replace(artifactStylesheet(style, base, folder), { html: true })
          style = ''
        } else chunk.remove()
      },
    })
    .transform(new Response(body))
  if (!page.body) throw new Error('an artifact page lost its body')
  return page.body
}

/**
 * The members a root-absolute address may mean, best first. The site root of an attached build is
 * the folder its page is in; a bundle with pages in subfolders has it further up.
 */
export function rootCandidates(folder: string, path: string): string[] {
  const parts = folder.split('/').filter(Boolean)
  const out: string[] = []
  for (let depth = parts.length; depth >= 0; depth--)
    out.push([...parts.slice(0, depth), path].join('/'))
  return out
}

/** The answer for an address that opens nothing, as a page a person reads. */
export function artifactViewProblem(reason: 'expired' | 'missing'): string {
  const [title, text] =
    reason === 'expired'
      ? ['This link has expired', 'Open the artifact again from Podium to get a new one.']
      : ['File not found', 'This artifact does not contain the file this address names.']
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 4px}p{margin:0;opacity:.7}</style><main><h1>${title}</h1><p>${text}</p></main></html>`
}
