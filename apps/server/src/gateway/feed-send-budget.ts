/**
 * The bound D9 holds the authority's memory to, per connection.
 *
 * Sized in serialized bytes and generous on purpose: overflow DEMOTES a
 * connection to a re-bootstrap, which is correct under real backpressure and
 * merely expensive under a burst. 8 MiB is well above the largest observed
 * full-list rebuild on this server and well below anything that threatens the
 * process with a hundred connections.
 *
 * A module of its own so the main process's `/feed` relay (`sync-pipe.ts`) holds the same bound
 * without importing the serving edge, which only a Sync process builds (POD-7769).
 */
export const FEED_SEND_QUEUE_MAX_BYTES = 8 * 1024 * 1024
