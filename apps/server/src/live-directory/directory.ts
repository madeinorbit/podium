/**
 * WHERE IS A WORKSPACE LIVE (POD-9106; design "Direct machine connections", POD-9105, section 3).
 *
 * The api role's answer to `GET /live/where` (`route.ts`), in this order:
 *
 * 1. The lease row names a holder (`sync_feed.live_holder`, `live_address`): its slot, mapped
 *    from its address through the static slot list. No probe, no other statement.
 * 2. No holder: PLACE. Among the slots, drop the one the caller avoids and those at their live
 *    limit (counted from the lease rows in one statement), take the one with the fewest held
 *    workspaces, ties at random, and ask it once whether it is ready and takes new workspaces
 *    (its private ready route, 2 s). Not ready: the next. The directory writes nothing: the take
 *    on the dial stays the one compare-and-set that settles a race.
 * 3. A holder is named AND the caller avoids its slot (its dial there failed): ask the holder
 *    once whether it holds the workspace (`holds`, 2 s). It does: its slot again. Gone or
 *    silent: place as in 2. Safety does not depend on this step: the new process's own holder
 *    check and the owner fence decide whether it may take the workspace.
 *
 * Holds no state between requests.
 */
import type { LiveSlot, LiveSlots } from './slots'

/** What the lease row says, as `LiveHolderRepository.read` returns it. */
export interface LeaseRead {
  readonly holder: string | null
  readonly address: string | null
}

/** What the directory asks of the deployment. */
export interface DirectoryPorts {
  readonly slots: LiveSlots
  /** How many workspaces may be live on one machine process. */
  readonly liveLimit: number
  /** Held workspaces per live address: one statement. */
  heldPerAddress(): Promise<ReadonlyMap<string, number>>
  /** Whether the slot's process is ready and takes new workspaces; false on any failure. */
  ready(slot: LiveSlot): Promise<boolean>
  /** Whether the holder at `address` holds `workspaceId` live; false when gone or silent. */
  holds(address: string, workspaceId: string, holder: string): Promise<boolean>
  /** For ties; `Math.random` by default. */
  readonly random?: () => number
}

export type DirectoryAnswer =
  | { readonly kind: 'slot'; readonly slot: LiveSlot; readonly placed: boolean }
  | { readonly kind: 'none' }

/** Decide the slot of one workspace. */
export async function whereIsLive(
  ports: DirectoryPorts,
  workspaceId: string,
  lease: LeaseRead | undefined,
  avoid: string | undefined,
): Promise<DirectoryAnswer> {
  const holder = lease?.holder ?? null
  const address = lease?.address ?? null
  const held = holder !== null && address !== null ? ports.slots.byAddress(address) : undefined
  if (held !== undefined && holder !== null) {
    if (avoid !== held.slot) return { kind: 'slot', slot: held, placed: false }
    // Step 3: the caller's dial to the holder failed. Ask it once.
    if (await ports.holds(held.address, workspaceId, holder))
      return { kind: 'slot', slot: held, placed: false }
  }
  return await place(ports, avoid)
}

async function place(ports: DirectoryPorts, avoid: string | undefined): Promise<DirectoryAnswer> {
  const counts = await ports.heldPerAddress()
  const random = ports.random ?? Math.random
  const candidates = ports.slots.all
    .filter((slot) => slot.slot !== avoid)
    .map((slot) => ({ slot, held: counts.get(slot.address) ?? 0, tie: random() }))
    .filter((entry) => entry.held < ports.liveLimit)
    .sort((a, b) => a.held - b.held || a.tie - b.tie)
  for (const { slot } of candidates) {
    if (await ports.ready(slot)) return { kind: 'slot', slot, placed: true }
  }
  return { kind: 'none' }
}
