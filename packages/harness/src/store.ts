/**
 * `@podium/harness/store` — THE TRANSCRIPT STORE ENTRY (POD-4469, POD-4471).
 *
 * The transcript reader surface both sides share: the bounded slice reader,
 * cursor codec, stream identity, file-chain ids, in-memory slicing and the
 * live tailer, plus the grammar-parameterized Store constructor. Per-harness
 * record grammars live in `adapters/<h>/transcript.ts` and are NEVER
 * re-exported here: the lake and the indexer take the grammar as a value and
 * read through the Store, so this entry parses every harness without naming
 * one.
 *
 * This entry is OPEN (the server builds its memory lake over it, the daemon
 * its transcript plane), so there is no `export *` here and there may never
 * be one: `manifest-open-entrypoint` holds the surface enumerable, exactly as
 * for `@podium/harness/driver`. The sqlite-backed source stays host-only
 * behind `@podium/harness` (the daemon barrel), never here.
 */

export type {
  TranscriptAnnotation,
  TranscriptAnnotationStore,
} from './store/annotations.js'
export {
  toolSummaryAnnotation,
  transcriptAnnotationStore,
  weaveAnnotations,
  withTranscriptAnnotations,
} from './store/annotations.js'
export type { ByteSource } from './store/byte-source.js'
export { fileByteSource } from './store/byte-source.js'
export type { CursorParts } from './store/cursor-codec.js'
export {
  decodeCursor,
  encodeCursor,
  recordUuid,
  SYNTHESIZED_ITEM_ID_PREFIX,
  stampCursors,
} from './store/cursor-codec.js'
export type { ChainEntry } from './store/file-chain.js'
export { fileIdFor } from './store/file-chain.js'
export type { ReadBackWindow } from './store/read-back.js'
export { READ_BACK_WINDOW_BYTES, readChainNewestFirst, SourceShort } from './store/read-back.js'
export type {
  HarnessRuntimeObservation,
  TranscriptRuntimeReader,
} from './store/runtime.js'
export type {
  IndexWindowResult,
  SliceOptions,
  SliceResult,
} from './store/slice.js'
export {
  readFileItems,
  readIndexWindow,
  readTranscriptSlice,
  readTranscriptSliceCached,
  resetSliceCache,
  sliceCacheStats,
} from './store/slice.js'
export type {
  TranscriptRecordMapper,
  TranscriptSource,
} from './store/source.js'
export {
  fileChainSource,
  sliceItemsByAnchor,
} from './store/source.js'
export type {
  SharedStatTick,
  StatTick,
} from './store/stat-tick.js'
export {
  createSharedStatTick,
  scheduleStatPoll,
} from './store/stat-tick.js'
export {
  transcriptChainPathsFromGrammar,
  transcriptSourceFromGrammar,
} from './store/store.js'
export {
  streamIdOfCursor,
  streamItemIdOf,
} from './store/stream-identity.js'
export type {
  TranscriptColorReader,
  TranscriptTailer,
  TranscriptTailMeta,
  TranscriptTailOptions,
  TranscriptTailStatus,
} from './store/tailer.js'
export { tailTranscript } from './store/tailer.js'
