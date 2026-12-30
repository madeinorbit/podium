/**
 * THE ACTIVITY FEED (POD-8049; design "Records and realtime", POD-7368, part B).
 *
 * One feed per connection's workspace: the activity time, busy flag and agent state of EVERY
 * running session (`starting` or `live`, not deleted) the connection may see, so a list can
 * order and mark sessions that are not on screen. It is no topic kind: a topic is one value per
 * key shared by every holder, and this map differs per viewer, needs entries to leave, and needs
 * a position so a short reconnect does not resend the whole map.
 *
 * - client → server: `activityFeedSubscribe { from? }` (one subscription per connection; a
 *   repeated subscribe starts it over), `activityFeedUnsubscribe {}`.
 * - server → client: `activityFeedSnapshot` replaces the map; `activityFeedUpdate` sets the
 *   `changed` entries and deletes the `removed` ids; `activityFeedClosed` ends the subscription.
 *
 * Positions are the server process's: `epoch` changes when the process restarts or its feed
 * starts over, `seq` counts its batches. An update applies when its epoch is the held one and
 * its seq is larger (a subscriber with nothing to learn in a batch gets no frame, so seqs skip).
 * A subscribe `from` a position the server still has answers with one update of what changed
 * since; anything else is answered with a snapshot.
 */
import { SessionAgentStateLive } from '@podium/model'
import { z } from 'zod'
import { TopicPosition } from './topics'

/** Where an activity feed stands: the server process's epoch and its batch count. */
export const ActivityFeedPosition = TopicPosition
export type ActivityFeedPosition = z.infer<typeof ActivityFeedPosition>

/**
 * One running session's entry. `activityAt` is the saved fine activity time (ISO 8601, the
 * reporting machine's clock) or null before the first. `live` requires a link to the current
 * machine and at least one reading from it.
 */
export const ActivityFeedEntry = z.object({
  id: z.string().min(1).max(128),
  activityAt: z.string().nullable(),
  busy: z.boolean(),
  live: z.boolean(),
  /** Null without an agent row (including shells). Request content stays off the feed. */
  agent: SessionAgentStateLive.nullable(),
})
export type ActivityFeedEntry = z.infer<typeof ActivityFeedEntry>

// ---- client → server (stream · live) ----

export const ActivityFeedSubscribeMessage = z.object({
  type: z.literal('activityFeedSubscribe'),
  /** The last position this client applied: resume from it when the server still can. */
  from: ActivityFeedPosition.optional(),
})

export const ActivityFeedUnsubscribeMessage = z.object({
  type: z.literal('activityFeedUnsubscribe'),
})

// ---- server → client (stream · live) ----

/** The whole map. `cut`: more sessions run than one snapshot carries; the rest are left out. */
export const ActivityFeedSnapshotMessage = z.object({
  type: z.literal('activityFeedSnapshot'),
  position: ActivityFeedPosition,
  entries: z.array(ActivityFeedEntry),
  cut: z.literal(true).optional(),
})

/** One batch: these entries are new or changed, these ids left the map. */
export const ActivityFeedUpdateMessage = z.object({
  type: z.literal('activityFeedUpdate'),
  position: ActivityFeedPosition,
  changed: z.array(ActivityFeedEntry),
  removed: z.array(z.string().min(1).max(128)),
})

/**
 * The subscription ended. `overflow`: the socket refused too many frames in a row; the client
 * subscribes again. `revoked`: the connection may no longer hold the feed; asked again only when
 * its access moves.
 */
export const ACTIVITY_FEED_CLOSED_REASONS = ['revoked', 'overflow'] as const
export type ActivityFeedClosedReason = (typeof ACTIVITY_FEED_CLOSED_REASONS)[number]

export const ActivityFeedClosedMessage = z.object({
  type: z.literal('activityFeedClosed'),
  reason: z.enum(ACTIVITY_FEED_CLOSED_REASONS),
})

export const ActivityFeedClientMessage = z.discriminatedUnion('type', [
  ActivityFeedSubscribeMessage,
  ActivityFeedUnsubscribeMessage,
])
export type ActivityFeedClientMessage = z.infer<typeof ActivityFeedClientMessage>

export const ActivityFeedServerMessage = z.discriminatedUnion('type', [
  ActivityFeedSnapshotMessage,
  ActivityFeedUpdateMessage,
  ActivityFeedClosedMessage,
])
export type ActivityFeedServerMessage = z.infer<typeof ActivityFeedServerMessage>
