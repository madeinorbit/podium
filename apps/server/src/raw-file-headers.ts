// apps/server/src/raw-file-headers.ts
import { machinePathBasename, machinePathSeparator } from '@podium/model'
import { canonicalAssetType } from '@podium/protocol'

// Open-in-browser HTML mockups stay interactive in an opaque origin, without
// form submissions, script connections or popups on the trusted API hostname.
const HTML_SANDBOX =
  "sandbox allow-scripts allow-modals allow-downloads allow-top-navigation-by-user-activation; form-action 'none'; connect-src 'none'"

const INERT_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'text/plain; charset=utf-8',
  'application/octet-stream',
])

/** A type the browser only draws or plays: it runs nothing, and a sandbox breaks its viewer. */
export const isInertType = (type: string | undefined): boolean =>
  type !== undefined &&
  (INERT_TYPES.has(type) || type.startsWith('audio/') || type.startsWith('video/'))

/** Trusted pages that may embed files, including a separately hosted app. Never
 * infer this list from Origin, Referer, or fetch metadata on an untrusted request. */
export function fileFrameAncestors(allowedOrigins?: ReadonlySet<string>): string {
  const sources = new Set([
    "'self'",
    'tauri://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
  ])
  for (const origin of allowedOrigins ?? []) {
    const target = URL.parse(origin)
    if (
      target &&
      ['https:', 'http:'].includes(target.protocol) &&
      /^[\w.\-:[\]]+$/.test(target.host)
    ) {
      sources.add(target.origin)
    }
  }
  return `frame-ancestors ${[...sources].join(' ')}`
}

/**
 * Apply the same policy for frames, direct navigation, subresources and ranges.
 * Fetch metadata can be missing and cached responses can serve different uses.
 * Only canonical types from the closed asset list can skip the sandbox. SVG
 * remains usable as an image, but never gets script or same-origin privileges.
 */
export function rawFileHeaders(args: {
  contentType: string
  cacheControl: string
  download?: string | undefined
  allowedOrigins?: ReadonlySet<string> | undefined
}): Record<string, string> {
  const { cacheControl, download } = args
  const type = canonicalAssetType(args.contentType)
  const inert = isInertType(type)
  const interactive = !download && type === 'text/html; charset=utf-8'
  return {
    // The webview of the desktop app shows any type it can show, whatever the disposition says:
    // a downloaded page or note replaced Podium in its window (POD-9493). It saves this type.
    'content-type': download ? 'application/octet-stream' : (type ?? 'text/plain; charset=utf-8'),
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    'content-security-policy': [
      ...(inert ? [] : [interactive ? HTML_SANDBOX : 'sandbox']),
      fileFrameAncestors(args.allowedOrigins),
    ].join('; '),
    ...(download ? { 'content-disposition': attachmentDisposition(download) } : {}),
  }
}

/**
 * RFC 6266 attachment with both a quoted ASCII fallback and, when the name
 * carries anything beyond ASCII, the UTF-8 `filename*` form modern browsers
 * prefer. Control characters cannot ride a header line at all, so they go.
 */
function attachmentDisposition(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  const clean = name.replace(/[\x00-\x1f\x7f]/g, '')
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '\\$&')
  const disposition = `attachment; filename="${ascii}"`
  return /^[\x20-\x7e]*$/.test(clean)
    ? disposition
    : `${disposition}; filename*=UTF-8''${encodeURIComponent(clean)}`
}

/** The save-as name for a `?download=1` request, or undefined for an inline response. */
export function downloadName(query: string | undefined, path: string): string | undefined {
  if (!query || query === '0' || query === 'false') return undefined
  const base =
    path.endsWith('/') || path.endsWith(machinePathSeparator(path)) ? '' : machinePathBasename(path)
  return base || 'download'
}
