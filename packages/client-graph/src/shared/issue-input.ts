/** Normalized replica facts joined at the row-source boundary (ADR 4 D7.3). */
import type { SliceDepEdge, SliceIssue } from './slice-types'

type Input = Readonly<Record<string, unknown>>
const NONE = Object.freeze({})
interface Memo {
  next: WeakMap<object, Memo>
  value?: SliceIssue
}
const composed: Memo = { next: new WeakMap() }

export function issueInput(
  projection: Input | undefined,
  userState: Input | undefined,
  gitState: Input | undefined,
  deps: readonly SliceDepEdge[],
  blocked: boolean,
): SliceIssue | undefined {
  if (!projection) return undefined
  let memo = composed
  for (const key of [projection, userState ?? NONE, gitState ?? NONE, deps]) {
    let next = memo.next.get(key)
    if (!next) {
      next = { next: new WeakMap() }
      memo.next.set(key, next)
    }
    memo = next
  }
  if (memo.value && memo.value.blocked === blocked) return memo.value
  // The git kind's identity is an issue id; its updatedAt is a probe timestamp.
  // Neither is the issue's durable identity or activity timestamp.
  const git = gitState && (({ id: _id, ...observation }) => observation)(gitState)
  // `revision` stays on the row (POD-7556): a title or description edit names
  // the revision it was cut from, so another writer's newer text is refused
  // instead of replaced. It moves only when the stored issue changes.
  const { repoPath: _repoPath, prefix: _prefix, displayRef: _displayRef, ...own } = projection
  memo.value = {
    ...own,
    readAt: userState?.readAt ?? null,
    tuckedAt: userState?.tuckedAt ?? null,
    // The viewer's personal records (POD-6290); absent = none.
    joinedAt: userState?.joinedAt ?? null,
    joinedVia: userState?.joinedVia ?? null,
    assignedAt: userState?.assignedAt ?? null,
    assignedBy: userState?.assignedBy ?? null,
    lastSentAt: userState?.lastSentAt ?? null,
    gitState: git,
    deps,
    blocked,
  } as unknown as SliceIssue
  return memo.value
}
