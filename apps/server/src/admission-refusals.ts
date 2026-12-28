/**
 * FAILED-ADMISSION COUNTS (POD-8093; design POD-8084 section 5a, point 3).
 *
 * A caller without a valid credential must not be able to fill a process with loads, and must
 * not be able to lock anybody else out of a workspace. So the process counts the admissions it
 * refused (a wrong credential, an unknown pairing code or machine, a non-member) keyed by the
 * CALLER'S SOURCE (IPv4 address or IPv6 /64), and keyed by (workspace, caller's source).
 * IPv4-mapped IPv6 counts as its IPv4 address. NO COUNT IS KEYED BY THE
 * WORKSPACE ALONE: a workspace id is in URLs and is no secret, and such a count would let
 * anybody lock the workspace out. A caller with a valid credential from another source is
 * never refused for somebody else's failures.
 *
 * Ten refusals inside one window of a minute for one key, and every new dial with that key is
 * refused for a minute (`429 admission_refused`), BEFORE its workspace's data is loaded. Such a
 * refusal is not counted again, so it does not extend itself. No timer: a key's window and its
 * block are compared with the clock when the key is next used. Both maps are bounded (least
 * recently used, 10,000 entries each): an entry pushed out forgets its count.
 *
 * Hosted only. A self-hosted server's callers often share one address (its own computer, a
 * reverse proxy in front of it): a revoked daemon redialling there would lock out the person's
 * own browser. THE CALLER'S ADDRESS: when the socket's peer matches the front's (Caddy's)
 * addresses or CIDR prefixes (`PODIUM_ROUTER_ADDRESSES`, now the front's addresses), the last
 * `x-forwarded-for` entry, the one the front wrote (the front overwrites the header, never
 * appends to one it was sent); otherwise the socket's peer, whatever the request carries, so a
 * caller that reaches the process directly cannot choose its own key.
 */
import { BlockList, isIP } from 'node:net'
import { parseCidr, type WorkspaceId } from '@podium/model'
import { RecentMap } from './recent-map'
import { clientAddressForRequest } from './request-scheme'

/** Refusals of one key inside one window that block it. */
export const ADMISSION_REFUSALS_BEFORE_BLOCK = 10
/** The window the refusals are counted in, and how long a key stays blocked. */
export const ADMISSION_REFUSAL_WINDOW_MS = 60_000
/** Entries each map keeps. */
export const ADMISSION_REFUSAL_ENTRIES = 10_000
/** The answer a blocked dial gets, and how long it should wait, in seconds. */
export const ADMISSION_REFUSED = {
  status: 429,
  error: 'admission_refused',
  retryAfter: 60,
} as const

interface KeyCount {
  windowStart: number
  count: number
  blockedUntil: number
}

export interface AdmissionRefusalTotals {
  /** Refused admissions recorded since start. */
  readonly recorded: number
  /** Dials refused `429 admission_refused` since start. */
  readonly blocked: number
}

export interface AdmissionRefusalsOptions {
  readonly now?: () => number
  readonly entries?: number
  readonly refusalsBeforeBlock?: number
  readonly windowMs?: number
}

export class AdmissionRefusals {
  private readonly now: () => number
  private readonly limit: number
  private readonly windowMs: number
  /** By caller source: IPv4 address or IPv6 /64. */
  readonly byAddress: RecentMap<string, KeyCount>
  /** By (workspace id, caller source). */
  readonly byWorkspaceAndAddress: RecentMap<string, KeyCount>
  private recorded = 0
  private blockedDials = 0

  constructor(options: AdmissionRefusalsOptions = {}) {
    this.now = options.now ?? Date.now
    this.limit = options.refusalsBeforeBlock ?? ADMISSION_REFUSALS_BEFORE_BLOCK
    this.windowMs = options.windowMs ?? ADMISSION_REFUSAL_WINDOW_MS
    const entries = options.entries ?? ADMISSION_REFUSAL_ENTRIES
    this.byAddress = new RecentMap(entries)
    this.byWorkspaceAndAddress = new RecentMap(entries)
  }

  /**
   * Whether a dial from `address` to `workspaceId` is refused now. A refused dial is counted
   * in {@link totals}, not as a refusal of its key.
   */
  blocked(address: string, workspaceId: WorkspaceId): boolean {
    const now = this.now()
    const key = addressKey(address)
    const refused =
      this.isBlocked(this.byAddress.get(key), now) ||
      this.isBlocked(this.byWorkspaceAndAddress.get(pairKey(workspaceId, key)), now)
    if (refused) this.blockedDials += 1
    return refused
  }

  /** An admission of a dial from `address` to `workspaceId` was refused. */
  record(address: string, workspaceId: WorkspaceId): void {
    const now = this.now()
    const key = addressKey(address)
    this.recorded += 1
    this.count(this.byAddress, key, now)
    this.count(this.byWorkspaceAndAddress, pairKey(workspaceId, key), now)
  }

  totals(): AdmissionRefusalTotals {
    return { recorded: this.recorded, blocked: this.blockedDials }
  }

  private isBlocked(entry: KeyCount | undefined, now: number): boolean {
    return entry !== undefined && entry.blockedUntil > now
  }

  private count(map: RecentMap<string, KeyCount>, key: string, now: number): void {
    const entry = map.get(key)
    if (entry === undefined || now - entry.windowStart >= this.windowMs) {
      map.set(key, {
        windowStart: now,
        count: 1,
        blockedUntil: entry && entry.blockedUntil > now ? entry.blockedUntil : 0,
      })
      return
    }
    entry.count += 1
    if (entry.count >= this.limit) entry.blockedUntil = now + this.windowMs
  }
}

/** Rotating an IPv6 host part or spelling must not buy another refusal budget. */
export function addressKey(address: string): string {
  const parsed = parseCidr(`${address}/128`)
  if (parsed?.family !== 6) return address
  // Dual-stack listeners report IPv4 peers as mapped IPv6; keep each IPv4 caller separate.
  if (parsed.network >> 32n === 0xffffn)
    return [24n, 16n, 8n, 0n].map((shift) => String((parsed.network >> shift) & 255n)).join('.')
  return `ipv6:${(parsed.network >> 64n).toString(16)}/64`
}

const pairKey = (workspaceId: WorkspaceId, address: string): string =>
  `${workspaceId.length}:${workspaceId}|${address}`

/** What the edges ask about a request: its caller's key. */
export interface AdmissionGuard {
  /** The trusted caller key, also used to bound sockets still proving a credential. */
  addressOf(request: Request): string
  /** Whether the request's caller is refused for `workspaceId` now (before any load). */
  blocked(request: Request, workspaceId: WorkspaceId): boolean
  /** The request's admission was refused. */
  record(request: Request, workspaceId: WorkspaceId): void
  readonly refusals: AdmissionRefusals
}

/** The setting naming the front's (Caddy's) IP addresses or CIDR prefixes, comma-separated. */
export const ROUTER_ADDRESSES_ENV = 'PODIUM_ROUTER_ADDRESSES'

export interface TrustedRouterAddresses {
  has(address: string): boolean
}

/** The front's addresses, parsed once at boot; a malformed entry fails the start. */
export function resolveRouterAddresses(
  env: NodeJS.ProcessEnv,
  override?: readonly string[],
): TrustedRouterAddresses {
  const named = override ?? (env[ROUTER_ADDRESSES_ENV] ?? '').split(',')
  const addresses = new BlockList()
  for (const raw of named) {
    const value = raw.trim()
    if (!value) continue
    const slash = value.indexOf('/')
    const address = slash < 0 ? value : value.slice(0, slash)
    const prefix = slash < 0 ? undefined : value.slice(slash + 1)
    const version = isIP(address)
    if (
      version === 0 ||
      address.includes('%') ||
      (prefix !== undefined &&
        (!/^\d+$/.test(prefix) || Number(prefix) > (version === 4 ? 32 : 128)))
    ) {
      throw new Error(
        `${ROUTER_ADDRESSES_ENV} must contain IP addresses or CIDR prefixes (IPv4 /0 to /32, IPv6 /0 to /128), got ${JSON.stringify(raw)}`,
      )
    }
    const family = version === 4 ? 'ipv4' : 'ipv6'
    if (prefix === undefined) addresses.addAddress(address, family)
    else addresses.addSubnet(address, Number(prefix), family)
  }
  return {
    has: (peer) => {
      const address = peer.trim()
      const version = isIP(address)
      return version !== 0 && addresses.check(address, version === 4 ? 'ipv4' : 'ipv6')
    },
  }
}

/**
 * The address a hosted process keys a caller by: the front's `x-forwarded-for` entry when the
 * peer is the front, else the peer; `unknown` when it has neither.
 */
export function hostedCallerAddress(
  request: Request,
  peer: string | undefined,
  routers: TrustedRouterAddresses,
): string {
  if (peer !== undefined && routers.has(peer))
    return clientAddressForRequest(request, peer, 1) ?? peer
  return peer ?? 'unknown'
}

export interface AdmissionGuardOptions {
  /** The front's addresses ({@link resolveRouterAddresses}). */
  readonly routers: TrustedRouterAddresses
  /** A workspace held permanently is never loaded for a caller: neither counted nor refused. */
  readonly exempt?: (workspaceId: WorkspaceId) => boolean
}

/**
 * The guard of a process. `peerOf` is the socket peer the native server reported for the
 * request (or the copy of it the edge binds).
 */
export function admissionGuard(
  refusals: AdmissionRefusals,
  peerOf: (request: Request) => string | undefined,
  options: AdmissionGuardOptions,
): AdmissionGuard {
  const exempt = options.exempt ?? (() => false)
  const addressOf = (request: Request): string =>
    hostedCallerAddress(request, peerOf(request), options.routers)
  return {
    refusals,
    addressOf,
    blocked: (request, workspaceId) =>
      !exempt(workspaceId) && refusals.blocked(addressOf(request), workspaceId),
    record: (request, workspaceId) => {
      if (!exempt(workspaceId)) refusals.record(addressOf(request), workspaceId)
    },
  }
}
