/**
 * ONE DEVICE'S CHAIN OF EDITS ON ONE RECORD (POD-6403).
 *
 * An edit of an `exp-rev` field names the revision it was made against, and the
 * server refuses it as `conflict` when the record has moved since. Two such
 * edits queued on one device for one record (a stop, then a resume, offline)
 * were both made against the same revision: the first one's write moves the
 * revision, and the second would be refused for a change this device made
 * itself.
 *
 * THE RULE. When an own edit made against revision B is applied and its reply
 * says the record is now at R, a later own edit of the same record that was
 * ALSO made against B is sent against R. Only that: an edit made against any
 * other revision is sent as made, and another writer's change still conflicts,
 * because R is the revision after THIS device's write and nobody else's.
 *
 * Only edits that name a revision take part. A plain-field edit (`field-LWW`)
 * names none, so it neither starts nor extends a chain.
 *
 * In memory, per queue: a reload between the reply and the next send forgets
 * the chain, and that next edit is refused `conflict` and offered for retry on
 * fresh truth (ADR 3 D13.3), as any stale edit is.
 */

import {
  isRecordOutboxKind,
  loadedRecordDeclarations,
  loadRecordDeclarations,
  RECORD_HOMES,
  recordDeclaration,
  recordDeclarationsLoaded,
} from './records'
import type { Replica } from './replica/contract'

interface Link {
  /** The revision the chained edits were made against. */
  readonly base: number
  /** The record's revision after this device's latest applied edit of them. */
  readonly revision: number
}

type RecordInput = {
  readonly kind?: unknown
  readonly id?: unknown
  readonly expectedRevision?: unknown
}

function keyOf(input: RecordInput): string | undefined {
  return typeof input.kind === 'string' && typeof input.id === 'string'
    ? `${input.kind}\u0000${input.id}`
    : undefined
}

export class RecordRevisionChain {
  private readonly links = new Map<string, Link>()

  /** The revision to send a queued record write against: its own, or the
   *  revision its own applied predecessor made against the same base wrote. */
  sendAgainst(kind: string, input: RecordInput): number | undefined {
    const made = input.expectedRevision
    if (!isRecordOutboxKind(kind) || typeof made !== 'number') return undefined
    const key = keyOf(input)
    const link = key === undefined ? undefined : this.links.get(key)
    return link !== undefined && link.base === made ? link.revision : made
  }

  /** An own record write was applied; `result` is its reply. */
  applied(kind: string, input: RecordInput, result: unknown): void {
    const made = input.expectedRevision
    const revision = (result as { revision?: unknown } | null | undefined)?.revision
    if (!isRecordOutboxKind(kind) || typeof made !== 'number' || typeof revision !== 'number') {
      return
    }
    const key = keyOf(input)
    if (key !== undefined) this.links.set(key, { base: made, revision })
  }
}

const chains = new WeakMap<object, RecordRevisionChain>()

/** The chain of the queue that sends through `owner` (its API client). */
export function recordRevisionChainFor(owner: object): RecordRevisionChain {
  let chain = chains.get(owner)
  if (chain === undefined) {
    chain = new RecordRevisionChain()
    chains.set(owner, chain)
  }
  return chain
}

type RecordEditInput = RecordInput & {
  readonly patch?: Readonly<Record<string, unknown>>
  readonly unset?: readonly string[]
}

/** The revision this device holds of the record an input names, if it holds it. */
function heldRevision(replica: Pick<Replica, 'row'>, input: RecordInput): number | undefined {
  if (typeof input.kind !== 'string' || typeof input.id !== 'string') return undefined
  if (!Object.hasOwn(RECORD_HOMES, input.kind)) return undefined
  const home = RECORD_HOMES[input.kind as keyof typeof RECORD_HOMES]
  if (home === null) return undefined
  const row = replica.row?.(home.target, home.row(input.id)) as { revision?: unknown } | undefined
  return typeof row?.revision === 'number' ? row.revision : undefined
}

/** Whether the server refuses this write unless it names a revision. */
function needsRevision(kind: string, input: RecordEditInput): boolean {
  const declaration = recordDeclaration(String(input.kind))
  if (declaration === undefined || kind !== 'recordEdit') return true
  const patch = input.patch ?? {}
  return loadedRecordDeclarations().editNeedsRevision(declaration, [
    ...Object.keys(patch).filter((name) => patch[name] !== undefined),
    ...(input.unset ?? []),
  ])
}

/**
 * A REFUSED WRITE, PUT ON THE LATEST VERSION: the input to send after a
 * `conflict`, when its author asks for the change on top of what somebody else
 * saved first.
 *
 * - It named no revision: nothing to renew, the input goes as it is. A made-up
 *   one would be refused (`Revision` is positive, and checked even on a field
 *   that needs none).
 * - The device holds the record: its current revision. Somebody who saves once
 *   more before this arrives is a conflict again, and can be retried again.
 * - The device does not hold it (not loaded, or gone): a field that needs no
 *   revision goes without one. One that needs it goes as it was made, and the
 *   server answers for the record: this device cannot tell the two cases apart,
 *   and must not say so if it could (ADR 3 Amendment 1 property 15).
 *
 * The same object comes back when there is nothing to change.
 */
export async function inputOnLatest(
  kind: string,
  input: unknown,
  replica: Pick<Replica, 'row'>,
): Promise<unknown> {
  if (!isRecordOutboxKind(kind) || typeof input !== 'object' || input === null) return input
  const { expectedRevision: made, ...rest } = input as RecordEditInput
  if (made === undefined) return input
  const held = heldRevision(replica, rest)
  if (held !== undefined) return held === made ? input : { ...rest, expectedRevision: held }
  if (!recordDeclarationsLoaded()) await loadRecordDeclarations()
  return needsRevision(kind, rest) ? input : rest
}
