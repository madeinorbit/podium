/**
 * THE OUTBOUND FETCH OF THE OAUTH AUTHORIZATION SERVER: SSRF-SAFE (POD-6318).
 *
 * oidc-provider fetches two kinds of URL that a stranger chooses: a CIMD
 * client's metadata document (the `client_id` itself is the URL) and that
 * client's `jwks_uri` (for `private_key_jwt`). Under Node it guards those
 * fetches by hooking undici's global dispatcher; under Bun that hook does not
 * exist and the provider logs `failed to setup SSRF protection` and fetches
 * anything (POD-6312 spike). So the provider's `fetch` option is this function:
 *
 *  - https only;
 *  - the host name is resolved ONCE, and the request is refused if any
 *    resolved address is special-use (loopback, private, link-local, CGNAT,
 *    unspecified, multicast, unique-local, IPv4-mapped forms of those);
 *  - the connection goes to the address that was checked: the socket's
 *    `lookup` answers with it, so a second DNS answer cannot swap in another
 *    (DNS rebinding);
 *  - TLS still verifies the certificate against the host NAME (`servername`);
 *  - redirects are never followed: a 3xx comes back as it is and the provider
 *    refuses any status but 200;
 *  - the provider's own 2.5 s timeout (`signal`) and body-size limit (it reads
 *    `response.body` and stops past the limit) are kept.
 */

import type { LookupAddress } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns/promises'
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

/** The special-use ranges refused, as `[address, prefix length]`. */
const REFUSED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata lives here)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and broadcast
]

const REFUSED_V6: ReadonlyArray<readonly [string, number]> = [
  ['::', 96], // unspecified, loopback (::1) and the deprecated IPv4-compatible form
  ['64:ff9b::', 96], // NAT64 (embeds an IPv4 address)
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
]

function v4Bytes(address: string): number[] {
  return address.split('.').map((part) => Number(part))
}

function v6Bytes(address: string): number[] {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  // A trailing dotted IPv4 (`::ffff:1.2.3.4`) becomes two hex groups.
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const [a, b, c, d] = v4Bytes(tail)
    text = `${text.slice(0, lastColon + 1)}${((a! << 8) | b!).toString(16)}:${((c! << 8) | d!).toString(16)}`
  }
  const [head, rest] = text.includes('::') ? text.split('::') : [text, undefined]
  const left = head ? head.split(':') : []
  const right = rest !== undefined && rest !== '' ? rest.split(':') : []
  const groups =
    rest === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  const bytes: number[] = []
  for (const group of groups) {
    const value = Number.parseInt(group || '0', 16)
    bytes.push((value >> 8) & 0xff, value & 0xff)
  }
  return bytes
}

function inPrefix(bytes: number[], base: number[], bits: number): boolean {
  for (let i = 0; i < base.length && bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff
    if ((bytes[i]! & mask) !== (base[i]! & mask)) return false
  }
  return true
}

/**
 * True when `address` (an IP literal) is special-use and must not be fetched.
 * An IPv4-mapped or IPv4-compatible IPv6 address is judged by its IPv4 part.
 * Anything that is not an IP literal is refused too: fail closed.
 */
export function isRefusedAddress(address: string): boolean {
  const family = isIP(address.split('%')[0] ?? '')
  if (family === 4) {
    const bytes = v4Bytes(address)
    return REFUSED_V4.some(([base, bits]) => inPrefix(bytes, v4Bytes(base), bits))
  }
  if (family === 6) {
    const bytes = v6Bytes(address)
    const mapped =
      bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff
    if (mapped) return isRefusedAddress(bytes.slice(12).join('.'))
    return REFUSED_V6.some(([base, bits]) => inPrefix(bytes, v6Bytes(base), bits))
  }
  return true
}

export class RefusedFetchError extends Error {
  override readonly name = 'RefusedFetchError'
}

/** How the fetch resolves a host name: every address, as `dns.lookup(all)` answers. */
export type ResolveHost = (hostname: string) => Promise<LookupAddress[]>

/** The request primitive, injectable so a test can observe where it connects. */
export type HttpsRequest = typeof httpsRequest

export interface PinnedFetchOptions {
  resolve?: ResolveHost
  request?: HttpsRequest
}

const defaultResolve: ResolveHost = async (hostname) =>
  await dnsLookup(hostname, { all: true, verbatim: true })

/**
 * Build the provider's `fetch`. The signature is the subset of `fetch` the
 * provider calls: `(url, { method, headers, signal, redirect, body? })`.
 */
export function createPinnedFetch(opts: PinnedFetchOptions = {}) {
  const resolve = opts.resolve ?? defaultResolve
  const request = opts.request ?? httpsRequest
  return async function pinnedFetch(
    input: string | URL,
    init: RequestInit = {},
  ): Promise<Response> {
    const url = new URL(String(input))
    if (url.protocol !== 'https:')
      throw new RefusedFetchError(`refused: ${url.protocol} is not https`)
    if (url.username || url.password) throw new RefusedFetchError('refused: credentials in URL')
    const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
    const literal = isIP(hostname) !== 0
    const addresses: LookupAddress[] = literal
      ? [{ address: hostname, family: isIP(hostname) }]
      : await resolve(hostname)
    if (addresses.length === 0) throw new RefusedFetchError(`refused: ${hostname} did not resolve`)
    const refused = addresses.find((a) => isRefusedAddress(a.address))
    if (refused) {
      throw new RefusedFetchError(`refused: ${hostname} resolves to special-use ${refused.address}`)
    }
    const pinned = addresses[0]!
    const signal = init.signal ?? undefined
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value
    })

    return await new Promise<Response>((resolveResponse, reject) => {
      const req = request(
        {
          protocol: 'https:',
          hostname,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: init.method ?? 'GET',
          headers,
          // TLS checks the certificate against the NAME; the socket goes to the
          // address checked above, whatever DNS says now.
          servername: literal ? undefined : hostname,
          lookup: ((
            _host: string,
            options: { all?: boolean },
            callback: (...args: unknown[]) => void,
          ) => {
            if (options?.all) callback(null, [pinned])
            else callback(null, pinned.address, pinned.family)
          }) as never,
          signal,
        },
        (res: IncomingMessage) => {
          const responseHeaders = new Headers()
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue
            for (const v of Array.isArray(value) ? value : [value]) responseHeaders.append(key, v)
          }
          const status = res.statusCode ?? 502
          const body =
            status === 204 || status === 304 || init.method === 'HEAD'
              ? null
              : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>)
          if (body === null) res.resume()
          resolveResponse(new Response(body, { status, headers: responseHeaders }))
        },
      )
      req.on('error', reject)
      signal?.addEventListener('abort', () => req.destroy(signal.reason ?? new Error('aborted')), {
        once: true,
      })
      if (init.body !== undefined && init.body !== null) req.write(String(init.body))
      req.end()
    })
  }
}
