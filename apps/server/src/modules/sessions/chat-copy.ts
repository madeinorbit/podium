/**
 * COPYING THE FINISHED ITEMS STILL ONLY IN THE EVENT LOG INTO `chat_items` (POD-9054).
 *
 * Before the conversation item store (POD-9053), a session's finished items were kept only as
 * `podium_events` rows of kind `session.runtime` (a complete `item`, or a `transcript-reset`
 * with its items). Every server reader now reads `chat_items`, so the job
 * `chat.copy-runtime-items`, scheduled once per workspace by the migration marked
 * `-- podium:backfill-job`, copies those items in, a bounded batch per run (`chat-copy-job.ts`).
 *
 * WHERE THEY GO. Below every row the gate wrote: the gate's first item of a session takes seq 1,
 * so the copy gives the session's items the seqs up to 0, `1 - total` .. `0`, one per item its
 * events carry, in event order. A session with no row yet gets its items in event order; one
 * the gate already wrote to gets its older items below its lowest row, with new revs. By key,
 * the place of the first occurrence and the body of the last complete item (a reset's copy only
 * when there is no other); a key the gate stored is left as the gate wrote it, since the gate's
 * body is newer.
 *
 * SAFE TO RUN TWICE. The cursor (`workspace_meta`, `CHAT_COPY_PROGRESS_KEY`) is written in the
 * commit of the batch it follows, so a batch that did not commit is planned again the same way;
 * and the copy only inserts: a key already stored is never written again.
 *
 * A leaf module: the migration and the package importer name the kind without its handler.
 */
import { NO_PAYLOAD } from '../jobs/kinds'

export const CHAT_COPY_RUNTIME_ITEMS = {
  kind: 'chat.copy-runtime-items',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const
