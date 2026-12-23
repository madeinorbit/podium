import type { ChatBlock, ChatRow } from '@podium/client-core/values'
import {
  isInteractiveTool,
  isInterviewQuestion,
  isOperatorQuestion,
  isThoughtBlock,
  messageContextOf,
  toolExecutionView,
  transcriptActivityFacts,
} from '@podium/client-core/values'
import type { RowEdge } from './TranscriptWindow'
import { isReplyRow, type TurnFolds } from './turn-fold'

export const NO_FACE: RowEdge = { workLine: false, quietAsk: false }
const WORK: RowEdge = { workLine: true, quietAsk: false }
const ASK: RowEdge = { workLine: false, quietAsk: true }
const BOTH: RowEdge = { workLine: true, quietAsk: true }

/** The fold placement TurnFeedRow reads for a row. */
export interface FoldShape {
  readonly hidden: ReadonlySet<number>
  readonly lines: ReadonlyMap<number, unknown>
}

/**
 * WHAT A ROW SHOWS ITS NEIGHBOUR ABOVE (POD-9198). Two runs of work lines meet
 * without air between them, and a work line sits close over a quiet ask (the
 * work-line seams in styles.css). Those rules used to look ahead with
 * `:has(+ [data-transcript-row] …)`, which WebKit re-evaluates for the whole
 * list on every commit that adds or removes rows: about a second per commit at
 * a deep window. The feed now says it from the row model instead, as
 * attributes on the row above, set in the render that changes this row: so
 * the seam also holds while this row is a shell or is measured off-screen.
 *
 * Mirrors what TurnFeedRow, TranscriptRow and ChatBlockRow render: `workLine`
 * is a work line as a direct row's body (`.transcript-row > .transcript-body >
 * .work-line`), `quietAsk` is a quiet ask anywhere in the row.
 */
export function rowFace(
  row: ChatRow,
  index: number,
  shape: FoldShape,
  folds: TurnFolds,
  block: (id: string) => ChatBlock | undefined = () => undefined,
): RowEdge {
  if (shape.hidden.has(index)) return NO_FACE
  // A fold line is a work-line row of its own; the row it starts draws only as
  // a prefix of calls (a work line again) or as an answer's stand-in.
  const line = shape.lines.has(index)
  const standIn = folds.standIns.has(index)
  // A question a fold holds out draws inside a contents wrapper: its ask
  // counts, but no `.transcript-row` of its own is the wrapper's child.
  const externalAsk = folds.byMember.get(index)?.asks.has(index) === true
  const quietAsk = (!line || standIn) && rowAsks(row)
  const workLine = line || (!standIn && !externalAsk && rowWorkLine(row, block))
  return workLine ? (quietAsk ? BOTH : WORK) : quietAsk ? ASK : NO_FACE
}

/** Only a delivered question to the operator draws a quiet ask: a stretch
 * never holds one, and a fold's own list shows its asks as ordinary notes. */
function rowAsks(row: ChatRow): boolean {
  return row.kind === 'block' && !isThoughtBlock(row.block) && isReplyRow(row)
}

function rowWorkLine(row: ChatRow, presented: (id: string) => ChatBlock | undefined): boolean {
  // A run of calls is always one work line.
  if (row.kind === 'tools') return true
  const block = presented(row.block.item.id) ?? row.block
  // An answer draws inside its reveal wrapper.
  if (block.item.answer) return false
  let known = workLines.get(block)
  if (known === undefined) {
    known = blockWorkLine(block)
    workLines.set(block, known)
  }
  return known
}

/** Per block object: the feed asks for every row on each render. */
const workLines = new WeakMap<ChatBlock, boolean>()

/** ChatBlockView's branches, in its order. */
function blockWorkLine(block: ChatBlock): boolean {
  if (isThoughtBlock(block)) return false
  const split = messageContextOf(block.item)
  const item = split?.body.trim() ? { ...block.item, text: split.body } : block.item
  if (item.role === 'system') return item.systemKind === 'file-changed'
  const contextOnly = messageContextOf(item)
  if (contextOnly && !contextOnly.body.trim()) return false
  if (isInterviewQuestion(item)) return false
  if (item.role === 'tool' && item.toolName === 'SendUserFile') return false
  if (item.role === 'tool' && isInteractiveTool(item)) return false
  // The agent's own mail: a sent note or an inbox read is one quiet line.
  if (block.mail?.op === 'note' || block.mail?.op === 'inbox') return true
  // A stray call: a work line, unless it is a command's execution block.
  if (item.role === 'tool') return !(block.execution ?? toolExecutionView(block))
  if (item.event === 'interrupt') return false
  // Delivered notes fold into a work line; questions draw as asks.
  return (
    transcriptActivityFacts(item).envelopes?.envelopes.some((e) => !isOperatorQuestion(e)) === true
  )
}
