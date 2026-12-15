import { createHash } from 'node:crypto'

export interface ShellPolicy {
  hosted?: boolean
  allowedOrigins?: ReadonlySet<string>
}

function digest(text: string): string {
  return `'sha256-${createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('base64')}'`
}

/** Only trusted build artifacts reach this function. Hash the inline startup
 * blocks from the same bytes we serve, including after a dist is replaced. */
export function shellHeaders(
  html: string,
  url: string,
  policy: ShellPolicy,
): Record<string, string> {
  const scriptHashes: string[] = []
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (body && !/\bsrc\s*=/i.test(attributes!)) scriptHashes.push(digest(body))
  }
  const connect = new Set(["'self'"])
  const frames = new Set(["'self'", 'blob:'])
  for (const origin of [url, ...(policy.hosted ? (policy.allowedOrigins ?? []) : [])]) {
    const target = URL.parse(origin)
    if (
      !target ||
      !['https:', 'http:'].includes(target.protocol) ||
      !/^[\w.\-:[\]]+$/.test(target.host)
    )
      continue
    if (origin !== url) {
      connect.add(target.origin)
      frames.add(target.origin)
    }
    if (target.protocol === 'http:') connect.add(`ws://${target.host}`)
    connect.add(`wss://${target.host}`)
  }
  return {
    'content-security-policy': [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'self'",
      "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost",
      `connect-src ${[...connect].join(' ')}`,
      `frame-src ${[...frames].join(' ')}`,
      // SQLite workers compile wasm. The startup fallback has one Reload handler.
      ["script-src 'self' 'wasm-unsafe-eval'", ...scriptHashes].join(' '),
      `script-src-attr 'unsafe-hashes' ${digest('window.location.reload()')}`,
      // The terminal and the mobile client create runtime styles.
      "style-src 'self' 'unsafe-inline'",
      "worker-src 'self' blob:",
      "img-src 'self' data: blob:",
      "media-src 'self' data: blob:",
      "font-src 'self' data:",
    ].join('; '),
    ...(policy.hosted
      ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' }
      : {}),
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  }
}
