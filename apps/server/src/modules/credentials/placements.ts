/**
 * WHAT PODIUM LEFT ON MACHINES, REMOVED (credential management §8 "cleanup";
 * epic Task 13; POD-8075).
 *
 * A placement is something Podium created on a machine for a credential: a home
 * it made for a login (`home`) or a login file it copied there by propagation
 * (`propagated-file`). Removing one is a machine command, created in the
 * transaction that sets the placement `removal-pending`
 * (`removal-commands.ts`): it waits for an offline machine however long it is
 * away, and its end writes the row. Nothing here asks a machine, reads a link
 * or waits: any server role may remove a placement.
 */

import type { SessionStore } from '../../store'
import type { PlacementRef } from '../../store/credentials'
import { type PlacementRemovalAsked, requestPlacementRemoval } from './removal-commands'

export interface PlacementsDeps {
  store: SessionStore
  now?: () => number
}

export class Placements {
  constructor(private readonly deps: PlacementsDeps) {}

  /**
   * Remove one placement from its machine: `removal-pending` with its command, or
   * `removal-failed` when no command could be made. A placement already pending or removed is
   * left (`unchanged`).
   */
  async removePlacement(placement: PlacementRef): Promise<PlacementRemovalAsked> {
    return await requestPlacementRemoval(
      this.deps.store,
      placement,
      this.deps.now ? { now: this.deps.now() } : {},
    )
  }
}
