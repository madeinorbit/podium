import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { cidrContains } from '@podium/model'
import type { ServerMode } from './server-mode'

type Send = (url: string, init?: RequestInit) => Promise<Response>
type Resolve = (host: string) => Promise<string[]>

const resolveAll: Resolve = async (host) =>
  (await lookup(host, { all: true })).map(({ address }) => address)

// Include carrier NAT, cloud platform endpoints and transition mechanisms.
// cidrContains treats IPv4-mapped IPv6 as its embedded IPv4 address.
const blocked = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '168.63.129.16/32',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
]

function publicAddress(address: string): boolean {
  return (
    isIP(address) !== 0 &&
    (cidrContains('0.0.0.0/0', address) || cidrContains('2000::/3', address)) &&
    !blocked.some((range) => cidrContains(range, address))
  )
}

/**
 * For provider destinations selected by a workspace. Internal service discovery
 * and operator-configured transports have their own trust boundary. Pin the
 * checked address for the connection, retaining the hostname for HTTP and TLS.
 * Never let the transport follow a redirect to an unchecked destination.
 */
export function workspaceFetch(
  mode: ServerMode,
  send: Send = (url, init) => fetch(url, init),
  resolve: Resolve = resolveAll,
): Send {
  if (mode === 'self-hosted') return send
  return async (input, init) => {
    const url = new URL(input)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('Unsupported workspace URL')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = isIP(host) ? [host] : await resolve(host)
    const address = addresses[0]
    if (!address || !addresses.every(publicAddress))
      throw new Error('Workspace URL requires a public address')

    const headers = new Headers(init?.headers)
    headers.set('host', url.host)
    url.hostname = isIP(address) === 6 ? `[${address}]` : address
    const options = {
      ...init,
      headers,
      redirect: 'error' as const,
      // Do not share a connection between different names on the same IP.
      keepalive: false,
      tls: { serverName: host },
    }
    return await send(url.href, options)
  }
}
