/**
 * THE STATIC SLOT LIST (POD-9106; design "Direct machine connections", POD-9105, sections 2 and 3).
 *
 * A slot is the fixed public name of one machine process of a hosted deployment, e.g. `m1`. The
 * list is ONE setting, {@link LIVE_SLOTS_ENV}, generated with the front's (Caddy's) config from
 * the same process set, and set on every api and machine process:
 *
 *     [{ "slot": "m1", "address": "http://machine.example:18790", "base": "https://<host>/live/m1" }, …]
 *
 * - `address`: the process's private address, exactly as it advertises its pipe between
 *   processes (`PODIUM_INTERNAL_URL`), which is what the lease row stores in `live_address`. The
 *   directory maps a holder to its slot by it, and asks a slot's readiness there.
 * - `base`: the public URL prefix of the slot's live paths. Opaque to client apps and daemons.
 *
 * A machine process finds its own slot by its own advertised address. No table of processes, no
 * heartbeat, no cache: the list is read once at start.
 */
import { LIVE_SLOT_PATTERN } from '@podium/protocol'

/** The setting that holds the slot list (JSON). */
export const LIVE_SLOTS_ENV = 'PODIUM_LIVE_SLOTS'

export interface LiveSlot {
  readonly slot: string
  /** The private address, as `live_address` names it (no trailing slash). */
  readonly address: string
  /** The public live base (no trailing slash). */
  readonly base: string
}

/** The parsed list, with lookups. */
export interface LiveSlots {
  readonly all: readonly LiveSlot[]
  bySlot(slot: string): LiveSlot | undefined
  byAddress(address: string): LiveSlot | undefined
}

const trimSlash = (value: string): string => value.replace(/\/+$/, '')

function httpUrl(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`${LIVE_SLOTS_ENV}: ${what} must be a URL`)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${LIVE_SLOTS_ENV}: ${what} must be a URL, got ${JSON.stringify(value)}`)
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  )
    throw new Error(
      `${LIVE_SLOTS_ENV}: ${what} must be an http(s) URL with no credentials, query or fragment`,
    )
  return trimSlash(value)
}

/** Build the lookups over a list (also for tests). Duplicates refuse. */
export function liveSlots(list: readonly LiveSlot[]): LiveSlots {
  const bySlot = new Map<string, LiveSlot>()
  const byAddress = new Map<string, LiveSlot>()
  for (const entry of list) {
    if (!LIVE_SLOT_PATTERN.test(entry.slot))
      throw new Error(`${LIVE_SLOTS_ENV}: slot ${JSON.stringify(entry.slot)} is not a slot name`)
    const address = trimSlash(entry.address)
    if (bySlot.has(entry.slot) || byAddress.has(address))
      throw new Error(`${LIVE_SLOTS_ENV}: slot ${entry.slot} or its address is named twice`)
    const slot = { slot: entry.slot, address, base: trimSlash(entry.base) }
    bySlot.set(slot.slot, slot)
    byAddress.set(address, slot)
  }
  const all = [...bySlot.values()]
  return {
    all,
    bySlot: (slot) => bySlot.get(slot),
    byAddress: (address) => byAddress.get(trimSlash(address)),
  }
}

/** The list from the environment, or undefined when it is not set. Malformed: throws. */
export function liveSlotsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): LiveSlots | undefined {
  const raw = env[LIVE_SLOTS_ENV]?.trim()
  if (!raw) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error(`${LIVE_SLOTS_ENV} must be a JSON array of { slot, address, base }`)
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > 256)
    throw new Error(`${LIVE_SLOTS_ENV} must be a JSON array of 1 to 256 { slot, address, base }`)
  return liveSlots(
    value.map((entry, index) => {
      if (!entry || typeof entry !== 'object')
        throw new Error(`${LIVE_SLOTS_ENV}[${index}] must be { slot, address, base }`)
      const { slot, address, base } = entry as Record<string, unknown>
      if (typeof slot !== 'string')
        throw new Error(`${LIVE_SLOTS_ENV}[${index}].slot must be a slot name`)
      return {
        slot,
        address: httpUrl(address, `[${index}].address`),
        base: httpUrl(base, `[${index}].base`),
      }
    }),
  )
}
