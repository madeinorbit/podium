/**
 * WHAT NEVER LEAVES THE PROCESS THAT READ A TRANSCRIPT: where an adapter found an item's whole
 * output (`fullOutput`, POD-9059) and its images' bytes (`imageSources`, POD-9064). An item read
 * for a page, the fine plane or a history pack keeps its preview and its tags only.
 */
import type { TranscriptItem } from './transcript'
import type { ImageSourceCarrier } from './transcript-image'
import type { FullOutputCarrier } from './transcript-output'

/** `item` without its images' sources. */
export function withoutImageSources(item: TranscriptItem): TranscriptItem {
  if (!('imageSources' in item)) return item
  const { imageSources: _sources, ...rest } = item as TranscriptItem & ImageSourceCarrier
  return rest
}

/** `item` without its whole output's source. */
export function withoutFullOutput(item: TranscriptItem): TranscriptItem {
  if (!('fullOutput' in item)) return item
  const { fullOutput: _source, ...rest } = item as TranscriptItem & FullOutputCarrier
  return rest
}

/** `item` without either source: what a history pack, a page or a fine-plane frame carries. */
export function withoutLocalSources(item: TranscriptItem): TranscriptItem {
  return withoutImageSources(withoutFullOutput(item))
}
