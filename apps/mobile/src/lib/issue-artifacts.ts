import type { IssueViewModel } from '@podium/client-core/replica'
import { artifactKind, artifactUrl, basename } from '@podium/client-core/values'
import type { IssuePanelArtifact } from '@podium/model'

export type IssueArtifactPreview = 'image' | 'video' | 'html' | 'pdf' | 'markdown' | 'text' | 'file'

const TEXT_EXTS = new Set(['txt', 'json', 'ts', 'tsx', 'js', 'jsx', 'css', 'svg', 'log', 'csv'])

export function issueArtifactHref(
  issue: IssueViewModel,
  artifact: IssuePanelArtifact,
  httpOrigin: string,
  workspace?: string,
): string | null {
  const root = issue.worktreePath ?? issue.repoPath
  return artifactUrl({
    httpOrigin,
    issueId: issue.id,
    artifact,
    ...(root ? { root } : {}),
    ...(issue.machineId ? { machineId: issue.machineId } : {}),
    ...(workspace ? { workspace } : {}),
  })
}

export function issueArtifactPreview(path: string): IssueArtifactPreview {
  const kind = artifactKind(path)
  if (kind === 'image' || kind === 'video') return kind
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'pdf') return 'pdf'
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (TEXT_EXTS.has(ext)) return 'text'
  return 'file'
}

export function issueArtifactLabel(artifact: IssuePanelArtifact): string {
  return artifact.title ?? basename(artifact.entry ?? artifact.path)
}

/**
 * Anchor fetched artifact HTML before it renders from a `data:` document.
 *
 * The native app authenticates /files/* with a bearer header, and a WebView's
 * own document request cannot carry one — so the HTML is fetched through the
 * authenticated fetch path and handed to the WebView inline. A data: document
 * has no base URL, which would silently break every relative src/href in an
 * artifact bundle, so the artifact's own URL is injected as `<base>` unless the
 * document already declares one. Insertion respects the parser: after `<head>`
 * when present, after the doctype otherwise — prepending before `<!doctype>`
 * would drop the page into quirks mode.
 */
export function htmlWithBase(html: string, baseUrl: string): string {
  if (/<base[\s/>]/i.test(html)) return html
  return insertInHead(html, `<base href="${baseUrl.replace(/"/g, '&quot;')}">`)
}

/** After `<head>` when present, after the doctype otherwise, else first. */
function insertInHead(html: string, tag: string): string {
  const insertAfter = (m: RegExpMatchArray | null): string | null => {
    if (!m || m.index === undefined) return null
    const at = m.index + m[0].length
    return html.slice(0, at) + tag + html.slice(at)
  }
  return (
    insertAfter(html.match(/<head(?:\s[^>]*)?>/i)) ??
    insertAfter(html.match(/^\s*<!doctype[^>]*>/i)) ??
    tag + html
  )
}

/**
 * Give an artifact page that declares no viewport the phone-width one, so it
 * lays out for the screen and stays pinch-zoomable. Only `width=device-width,
 * initial-scale=1`: a page that sets its own viewport keeps it untouched, even
 * one whose author turned zoom off, and nothing here ever adds maximum-scale or
 * user-scalable=no (the app's own web export pins those; artifact documents
 * are separate data: pages and never inherit them). Without a viewport WebKit
 * would lay the page out 980px wide and shrink it to fit. Insertion follows
 * {@link htmlWithBase}.
 */
export function htmlWithViewport(html: string): string {
  if (/<meta[^>]+name\s*=\s*["']?viewport/i.test(html)) return html
  return insertInHead(html, '<meta name="viewport" content="width=device-width, initial-scale=1">')
}

/** Pulling an unzoomed document past its top asks the viewer to close. */
export const HTML_PULL_CLOSE = 72

/** Runs inside the artifact and, when injected natively, its trusted wrapper.
 * Android injects only into the main document; the srcdoc copy reports through
 * postMessage. iOS injects in every frame, so each document installs only once. */
export const HTML_ZOOM_REPORTER = `(function () {
  if (window.__podiumArtifactReporter) return;
  window.__podiumArtifactReporter = true;
  var bridge = window.ReactNativeWebView;
  var frame = document.getElementById('podium-artifact-frame');
  if (frame) {
    window.addEventListener('message', function (event) {
      if (event.source === frame.contentWindow && bridge &&
          (event.data === 'podium-zoom:1' || event.data === 'podium-zoom:0' ||
           event.data === 'podium-pull-close')) bridge.postMessage(event.data);
    });
  }
  var v = window.visualViewport;
  if (!v) return;
  function post(data) {
    if (bridge) bridge.postMessage(data);
    else if (window.parent !== window) window.parent.postMessage(data, '*');
  }
  var fit = v.scale, zoomed = false;
  v.addEventListener('resize', function () {
    if (v.scale < fit) fit = v.scale;
    var now = v.scale > fit * 1.01;
    if (now === zoomed) return;
    zoomed = now;
    post(now ? 'podium-zoom:1' : 'podium-zoom:0');
  });
  window.addEventListener('touchend', function () {
    if (!zoomed && window.scrollY < -${HTML_PULL_CLOSE}) post('podium-pull-close');
  }, { passive: true });
})();
true;`

/** The page can post to the same bridge; only these viewer actions are admitted. */
export function readPageMessage(data: unknown): { zoomed: boolean } | { pullClose: true } | null {
  if (data === 'podium-zoom:1') return { zoomed: true }
  if (data === 'podium-zoom:0') return { zoomed: false }
  if (data === 'podium-pull-close') return { pullClose: true }
  return null
}

const htmlAttribute = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Interactive HTML gets an opaque origin, no native capabilities and no egress.
 * The immutable parent CSP also limits frame navigation to about: pages: a
 * sandbox alone still lets its child replace itself with an arbitrary URL.
 * The child inherits this policy even when malformed markup hides its own meta.
 * Bundle images/media/fonts may load only from the artifact's server origin. */
export function sandboxedArtifactHtml(html: string, url: string): string {
  const parsed = new URL(url)
  const origin =
    /^https?:$/.test(parsed.protocol) && !/[\s;'"<>]/.test(parsed.origin) ? parsed.origin : ''
  const subresources = [origin, 'data:', 'blob:'].filter(Boolean).join(' ')
  const policy = [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval'",
    "style-src 'unsafe-inline'",
    `img-src ${subresources}`,
    `media-src ${subresources}`,
    `font-src ${[origin, 'data:'].filter(Boolean).join(' ')}`,
    "connect-src 'none'",
    "form-action 'none'",
    // srcdoc is about:srcdoc. No network, data: or blob: navigation is admitted.
    'frame-src about:',
    `base-uri ${origin || "'none'"}`,
  ].join('; ')
  const meta = `<meta http-equiv="Content-Security-Policy" content="${htmlAttribute(policy)}">`
  const page = insertInHead(
    htmlWithViewport(htmlWithBase(html, url)),
    `${meta}<script>${HTML_ZOOM_REPORTER}</script>`,
  )
  return `<!doctype html><html><head>${meta}<meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0;background:#fff}</style></head><body><iframe id="podium-artifact-frame" title="HTML artifact" sandbox="allow-scripts" srcdoc="${htmlAttribute(page)}"></iframe></body></html>`
}

/** What the page of an artifact may do in its frame; the server's header says the same. */
export const ARTIFACT_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups allow-popups-to-escape-sandbox'

/** An artifact's own address, which the server can answer with one that opens without a login. */
export const isStoredArtifactUrl = (url: string): boolean => {
  try {
    return new URL(url).pathname.startsWith('/files/artifact/')
  } catch {
    return false
  }
}

/** The address the artifact is opened at (POD-9493): its credential is in the path, so the
 *  page's own scripts, pictures and links load without the bearer header a WebView cannot send. */
export async function artifactViewUrl(
  url: string,
  fetchAsset: (url: string) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>,
): Promise<string> {
  const response = await fetchAsset(`${url}?view=link`)
  if (!response.ok) throw new Error(`Could not load (${response.status})`)
  const { path } = (await response.json()) as { path: string }
  return `${new URL(url).origin}${path}`
}

/** The trusted wrapper around an artifact at its view address. The native bridge exists in the
 *  main document, so the artifact is never that document. */
export function artifactFrameHtml(viewUrl: string): string {
  const { origin } = new URL(viewUrl)
  const policy = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${origin}`
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${htmlAttribute(policy)}"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0;background:#fff}</style></head><body><iframe id="podium-artifact-frame" title="HTML artifact" sandbox="${ARTIFACT_SANDBOX}" src="${htmlAttribute(viewUrl)}"></iframe></body></html>`
}

/**
 * Drop a trailing half-written tag from a document that was cut at a byte cap.
 *
 * A cap slices wherever the byte count runs out — including in the middle of
 * `<div class="`. HTML has no error for that: the parser keeps consuming the
 * rest of the document as attribute text, and since there is no rest, the
 * markup after the cut simply never becomes elements. On a page whose visible
 * content happens to live past the cut that renders as a WHITE, EMPTY frame —
 * indistinguishable from "the artifact did not open". Ending on the last
 * complete tag keeps the prefix a real document that shows what it has.
 */
export function endAtTagBoundary(html: string): string {
  const lastOpen = html.lastIndexOf('<')
  const lastClose = html.lastIndexOf('>')
  return lastOpen > lastClose ? html.slice(0, lastOpen) : html
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** UTF-8 → base64 `data:text/html` URI. Hermes has neither Buffer nor btoa,
 *  hence the hand-rolled (and hermetically testable) encoder. */
export function htmlDataUri(html: string): string {
  const bytes = new TextEncoder().encode(html)
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0
    const b = bytes[i + 1] ?? 0
    const c = bytes[i + 2] ?? 0
    out += B64.charAt(a >> 2) + B64.charAt(((a & 3) << 4) | (b >> 4))
    out += i + 1 < bytes.length ? B64.charAt(((b & 15) << 2) | (c >> 6)) : '='
    out += i + 2 < bytes.length ? B64.charAt(c & 63) : '='
  }
  return `data:text/html;charset=utf-8;base64,${out}`
}
