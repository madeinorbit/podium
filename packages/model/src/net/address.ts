/**
 * NETWORK ADDRESSES, WITHOUT A DEPENDENCY: how one is read, and THE KEY EVERY LIMIT
 * COUNTS A CALLER BY.
 *
 * This file imports nothing, so a worker outside this workspace can bundle it alone.
 */

export interface ParsedAddress {
  readonly family: 4 | 6
  readonly value: bigint
}

const DECIMAL_OCTET = /^(0|[1-9]\d{0,2})$/
const HEXTET = /^[0-9a-f]{1,4}$/i

export function parseIpv4(text: string): bigint | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  let value = 0n
  for (const part of parts) {
    if (!DECIMAL_OCTET.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = (value << 8n) | BigInt(octet)
  }
  return value
}

export function parseIpv6(text: string): bigint | null {
  let body = text
  // An embedded IPv4 tail (`::ffff:1.2.3.4`) stands for the last two hextets.
  let tail: bigint | null = null
  const lastColon = body.lastIndexOf(':')
  if (lastColon !== -1 && body.slice(lastColon + 1).includes('.')) {
    tail = parseIpv4(body.slice(lastColon + 1))
    if (tail === null) return null
    body = `${body.slice(0, lastColon + 1)}0:0`
  }
  const halves = body.split('::')
  if (halves.length > 2) return null
  const groups = (half: string): string[] | null => {
    if (half === '') return []
    const out = half.split(':')
    return out.every((group) => HEXTET.test(group)) ? out : null
  }
  const head = groups(halves[0] ?? '')
  const rest = halves.length === 2 ? groups(halves[1] ?? '') : []
  if (head === null || rest === null) return null
  const missing = 8 - head.length - rest.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest]
  let value = 0n
  for (const group of all) value = (value << 16n) | BigInt(Number.parseInt(group, 16))
  if (tail !== null) value = (value & ~0xffff_ffffn) | tail
  return value
}

const MAPPED_V4_PREFIX = 0xffffn << 32n

/** An address as a number, an IPv4-mapped IPv6 address read as IPv4. */
export function parseAddress(raw: string): ParsedAddress | null {
  const text = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
  if (text.includes(':')) {
    const value = parseIpv6(text)
    if (value === null) return null
    if (value >> 32n === MAPPED_V4_PREFIX >> 32n) return { family: 4, value: value & 0xffff_ffffn }
    return { family: 6, value }
  }
  const value = parseIpv4(text)
  return value === null ? null : { family: 4, value }
}

/** Callers whose address is not known, together. */
const UNKNOWN_ADDRESS_KEY = 'unknown'

/**
 * The key a limit counts a caller's address by. An IPv6 client is free to use any address in
 * its /64, so the /64 is the caller; IPv4 counts whole, and so does the IPv4 address a
 * dual-stack listener reports as IPv4-mapped IPv6. Callers without a known address share one
 * key. Text that is no address counts as itself, cut to a bounded length.
 *
 * Every limit keyed by an address uses this function, also the ones outside this repository:
 * a limit with a key of its own is one a caller can step around.
 */
export function addressLimitKey(address: string | null | undefined): string {
  const text = (address ?? '').trim().toLowerCase()
  if (text === '') return UNKNOWN_ADDRESS_KEY
  const parsed = parseAddress(text.replace(/%[^\]]*/, ''))
  if (parsed === null) return text.slice(0, 64)
  if (parsed.family === 4)
    return [24n, 16n, 8n, 0n].map((shift) => String((parsed.value >> shift) & 255n)).join('.')
  const network = [112n, 96n, 80n, 64n].map((shift) =>
    ((parsed.value >> shift) & 0xffffn).toString(16),
  )
  return `${network.join(':')}::/64`
}
