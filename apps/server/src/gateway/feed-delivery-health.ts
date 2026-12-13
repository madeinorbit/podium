/** Diagnostic metadata follows a delivery through coalescing, framing and the send pump. */
import { runtimeCounters } from '../runtime-health'

export interface FeedDeliveryTiming {
  readonly committedAt: number
  readonly pollHealed: boolean
}

/** Weak keys: metadata lives only as long as an already queued delivery/frame/message. */
const timings = new WeakMap<object, FeedDeliveryTiming>()

export function timeFeedDelivery(delivery: object, timing: FeedDeliveryTiming): void {
  timings.set(delivery, timing)
}

export function feedDeliveryTiming(delivery: object): FeedDeliveryTiming | undefined {
  return timings.get(delivery)
}

export function carryFeedDeliveryTiming(target: object, ...sources: readonly object[]): void {
  const found = sources.flatMap((source) => timings.get(source) ?? [])
  if (found.length === 0) return
  timings.set(target, {
    committedAt: Math.min(...found.map((timing) => timing.committedAt)),
    pollHealed: found.some((timing) => timing.pollHealed),
  })
}

/** Only called after native send accepted the frame (positive or buffered, never zero). */
export function recordFeedDelivery(timing: FeedDeliveryTiming): void {
  runtimeCounters.delivered(timing.committedAt, timing.pollHealed)
}
