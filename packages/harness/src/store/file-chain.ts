import { createHash } from 'node:crypto'
import type { ResumeRef, SessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import type { ByteSource } from './byte-source'
import { decodeCursor } from './cursor-codec'

/** One segment of a session's transcript chain: its bytes and its cursor namespace. */
export interface ChainEntry {
  source: ByteSource
  fileId: string
}

/** Storage-independent cursor namespace. Archives are prior session generations. */
export function fileIdFor(sessionIdentity: string, archivedSequence?: number): string {
  const identity =
    archivedSequence === undefined ? sessionIdentity : `${sessionIdentity}\0${archivedSequence}`
  return createHash('sha1').update(identity).digest('hex').slice(0, 12)
}

/**
 * Does a relocated file belong to the conversation that was transferred? Never
 * derive identity from the path. Older terminal drivers name it in Claude's
 * segment or in a finished item's file namespace. Codex rollout segments by
 * themselves name only the device and inode. Structured drivers can use the
 * native thread id directly.
 */
export function matchesRelocatedConversation(
  sessionId: SessionId,
  previousSegment: string,
  resume: ResumeRef,
  event: RuntimeEvent,
): boolean {
  const { segmentId, providerSessionId } = event.cursor
  if (providerSessionId !== undefined && providerSessionId !== resume.value) return false
  if (
    event.t === 'binding' &&
    (event.confidence !== 'exact' ||
      event.resume.kind !== resume.kind ||
      event.resume.value !== resume.value)
  )
    return false
  // A headless driver's durable label stays the same on both machines.
  if (
    segmentId.startsWith('driver:') &&
    segmentId !== `driver:${sessionId}` &&
    segmentId !== previousSegment
  )
    return false
  const claude = segmentId.startsWith('claude:')
  if (
    claude &&
    (resume.kind !== 'claude-session' || !segmentId.startsWith(`claude:${resume.value}:`))
  )
    return false
  if (segmentId.startsWith('codex-rollout:') && resume.kind !== 'codex-thread') return false
  if (event.t === 'item' && event.item.kind === 'complete' && event.item.item.cursor) {
    const item = decodeCursor(event.item.item.cursor)
    if (item) return item.fileId === fileIdFor(resume.value)
  }
  return (
    claude ||
    event.t === 'binding' ||
    providerSessionId === resume.value ||
    segmentId === resume.value
  )
}
