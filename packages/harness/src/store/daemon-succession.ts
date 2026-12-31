/**
 * WHERE A NEW DAEMON PROCESS GOES ON, COMPARED WITH THE ONE BEFORE IT (POD-9567).
 *
 * Inside one process a cursor is a vector whose every component only grows
 * (`compareProviderCursor`). Between two processes only what the AGENT wrote can be compared. A
 * process that kept nothing of the one before it counts hooks from one again, and names the
 * agent's file without the suffix that process had given it. So the file is known by its device
 * and inode (the agent moved it), or by its path, which holds the conversation's own id (a disk
 * was restored, a container rebuilt); the place in it by its byte offset. Nothing else is evidence.
 *
 * Until 0.5.0 a daemon kept its counts in memory only, so the first one after an update counted
 * lower than the server's checkpoint and every event of a working session was refused.
 */
import type { ProviderCursor } from '@podium/protocol'
import { parseClaudeTranscriptSegmentId } from '../adapters/claude-code/state-provider'
import { compareProviderCursor } from '../observer'

/**
 * The components that are byte offsets in the agent's own file: Claude's, Codex's and Grok's.
 * Every other one (`seq`, `hook`, `transition`, `event`) counts what one daemon process saw.
 */
const FILE_OFFSETS = ['transcript', 'file', 'updates'] as const

/** What the capture writes for a file it could not read. */
const NO_FILE = 'missing'

/** The file a cursor points into, or undefined when it names none that could be read. */
function fileOf(cursor: ProviderCursor): { id: string; path: string | undefined } | undefined {
  const claude = parseClaudeTranscriptSegmentId(cursor.segmentId)
  const { device, inode } = claude ?? cursor
  if (!device || !inode || inode === NO_FILE) return undefined
  return { id: `${device}:${inode}`, path: claude?.path ?? cursor.pathHint }
}

function sameFile(before: ProviderCursor, after: ProviderCursor): boolean {
  const was = fileOf(before)
  const is = fileOf(after)
  if (!was || !is) return false
  return was.id === is.id || (was.path !== undefined && was.path === is.path)
}

/**
 * - `goes-on`: the same source, not behind the offset the process before had reached, or a
 *   source that names the one before as its predecessor;
 * - `went-back`: the same source, at an earlier offset;
 * - `unproven`: another source, with no link to the one before.
 */
export function compareAcrossDaemons(
  before: ProviderCursor,
  after: ProviderCursor,
): 'goes-on' | 'went-back' | 'unproven' {
  if (before.segmentId !== after.segmentId && after.predecessorSegmentId === before.segmentId)
    return 'goes-on'
  if (
    !sameFile(before, after) &&
    compareProviderCursor({ ...before, components: {} }, { ...after, components: {} }) ===
      'incomparable'
  )
    return 'unproven'
  // An offset only one of the two names says nothing about the other.
  return FILE_OFFSETS.some((key) => {
    const was = before.components[key]
    const is = after.components[key]
    return was !== undefined && is !== undefined && is < was
  })
    ? 'went-back'
    : 'goes-on'
}

/**
 * Whether `before` was taken before the agent's file existed, and `after` is a place in that
 * conversation's file. Claude writes its file at the first prompt, so the first event of a new
 * session can name a file nobody could read: it holds no position a later one could contradict.
 */
export function leavesFileNotYetWritten(
  before: Pick<ProviderCursor, 'segmentId'>,
  after: Pick<ProviderCursor, 'segmentId'>,
): boolean {
  if (parseClaudeTranscriptSegmentId(before.segmentId)?.inode !== NO_FILE) return false
  // `claude:<native id>:<file>`: the same conversation.
  const conversation = before.segmentId.split(':', 2).join(':')
  return after.segmentId.startsWith(`${conversation}:`)
}
