/**
 * THE BRAND OF A LIVE PART (POD-8167; design "API without session objects", POD-8105, task 15 D).
 *
 * A live part is an object only a process with the `machine` role holds for a workspace: a
 * resident session, a daemon link, a gateway, the bus (`live/live-services.ts`). Every member of
 * `LiveServices` carries this brand, and every member of `ApiServices` refuses it (`NotLive`), so
 * handing a live object to the api services is a compile error, not a review finding.
 *
 * Declared outside `live/`: the api services name the brand to refuse it, and a file a request
 * reaches may not import `live/` (`scripts/api-boundary.ts`). The symbol exists only in types.
 */
declare const LIVE_PART: unique symbol

/** Carried by every live part. */
export interface LivePart {
  readonly [LIVE_PART]: true
}

/** A type that refuses a live part: what every api service member is. */
export type NotLive<T> = T & { readonly [LIVE_PART]?: never }
