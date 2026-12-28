/**
 * NETWORK RANGES (CIDR), IPv4 AND IPv6.
 *
 * Used by the instance setting `daemonLink.trustedNetworks` (credential
 * management §8): the model validates what an admin writes, and the server asks
 * whether a daemon's address lies inside one of the ranges. Pure and
 * browser-safe, so the settings form and the server read one parser.
 *
 * An IPv4-mapped IPv6 address (`::ffff:192.168.1.5`, what a dual-stack listener
 * reports for an IPv4 peer) is read as the IPv4 address it carries, so an
 * IPv4 range matches it.
 */

import { z } from 'zod'
import { parseAddress, parseIpv4, parseIpv6 } from './address'

export interface ParsedCidr {
  readonly family: 4 | 6
  /** The range's network, host bits cleared. */
  readonly network: bigint
  readonly prefix: number
}

const bitsOf = (family: 4 | 6): number => (family === 4 ? 32 : 128)

function maskOf(family: 4 | 6, prefix: number): bigint {
  const bits = BigInt(bitsOf(family))
  const all = (1n << bits) - 1n
  return (all >> BigInt(prefix)) ^ all
}

/** `address/prefix`, or null when it is not one. Host bits are allowed and cleared. */
export function parseCidr(text: string): ParsedCidr | null {
  const slash = text.indexOf('/')
  if (slash === -1) return null
  const prefixText = text.slice(slash + 1)
  if (!/^(0|[1-9]\d{0,2})$/.test(prefixText)) return null
  const prefix = Number(prefixText)
  const addressText = text.slice(0, slash)
  // A range is written plainly: a mapped IPv6 spelling of an IPv4 range is not
  // accepted, so the prefix always counts the bits of the family as written.
  const family = addressText.includes(':') ? 6 : 4
  const value = family === 6 ? parseIpv6(addressText) : parseIpv4(addressText)
  if (value === null || prefix > bitsOf(family)) return null
  return { family, network: value & maskOf(family, prefix), prefix }
}

/** Whether `address` lies inside `range`. False for anything malformed. */
export function cidrContains(range: string, address: string): boolean {
  const parsed = parseCidr(range)
  const at = parseAddress(address)
  if (parsed === null || at === null || parsed.family !== at.family) return false
  return (at.value & maskOf(parsed.family, parsed.prefix)) === parsed.network
}

/** What a value that is not a range is refused with, on the server and in the form. */
export const CIDR_RANGE_MESSAGE = 'Not a network range. Write it like 192.168.1.0/24 or fd00::/8.'

/** One network range as an admin writes it. */
export const CidrRange = z
  .string()
  .max(128)
  .refine((text) => parseCidr(text) !== null, {
    message: CIDR_RANGE_MESSAGE,
  })
