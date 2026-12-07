/**
 * THE COLLAPSED DELTA IS THE SAME CATCH-UP (POD-7981, design catch-up-after-absence §7.8).
 *
 * The server half is the real code on both arms: `scopeChangesRange` (today's delta) and
 * `planCollapsedRange` + `scopeCollapsedRange` (the collapsed one), over one in-memory change
 * log with command provenance, a visibility policy and a visibility edge port. The client half
 * is real too: a `Replica` over the in-memory instantiation, the real `Outbox`, and the
 * overlay wired as the conformance harness wires it (retirement by envelope provenance and by
 * receipt cursor, ADR 2 D8 and ADR 12). Loads come from `CollectionServer`, so the device
 * holds collection instances with markers, as a device does.
 *
 * What is held equal, per acceptance criterion of the brief:
 *  2. two clients from one start, one healed uncollapsed and one collapsed, end with the same
 *     entities, cursor, markers, overlay and outbox; holdings differ only by records that
 *     matched a held instance in an intermediate state (coordinator decision 3), and the
 *     members a view reads are identical. The Loader's triggers (`readmitted`) are the same.
 *  3. a record appears once per collapsed answer unless one of its rows must survive;
 *  4. a heal cut after every frame and resumed ends where the uncut one does, and at every
 *     cut each command whose receipt the cursor reaches is retired, never before its row;
 *  5. for every range, the collapsed answer rescopes iff today's does, and reports an access
 *     move iff today's does.
 */

import { asMutationId, asUserId, type MutationId, RECORDS, STEP_RECORD_KINDS } from '@podium/model'
import type { Principal } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import type { ChangeRef } from '../change-log'
import { attributionOf, conformanceUser, keyOf } from '../conformance/authority'
import { CollectionServer, session, WORLD_NOW } from '../conformance/collection-server'
import { command, confirmationOf, MAX_AGE_MS } from '../conformance/harness'
import { inMemoryInstantiation } from '../conformance/in-memory'
import type { AnchorRef, EntityRef, FeedVisibilityPolicy, VisibilityEdge } from '../feed/visibility'
import { Outbox } from '../outbox/outbox'
import type { OutboxSubmitPort } from '../outbox/ports'
import type { OptimisticOverlayPort } from '../replica/overlay'
import type { AuthorityReadPort } from '../replica/ports'
import { Replica } from '../replica/replica'
import type {
  BootstrapRequired,
  ChangeEnvelope,
  Cursor,
  DeltaFrame,
  ReplicaEvent,
} from '../replica/types'
import type { ChangeLogReadRow, ScopedChange } from './change-lifecycle'
import { type CollapseOptions, planCollapsedRange, scopeCollapsedRange } from './collapse'
import { type ScopedDelivery, type ScopingDeps, scopeChangesRange } from './scoping'

const ADA = 'u-ada'
const PRINCIPAL: Principal = conformanceUser(ADA)
/** The kind of the rows that move visibility: never visible itself, so only derived rows show. */
const EDGE = 'machineAccess' as const
/** Small pages and frames, so every scenario spans many of both. */
const PAGE_ROWS = 3

const key = (entity: string, id: string): string => `${entity}:${id}`

/** A change log row as the store holds it, with the envelope. */
type Row = ChangeLogReadRow

/**
 * THE AUTHORITY'S HALF: one change log, a policy and an edge port, read as both delta
 * arms read them. It also counts the payloads read, by seq, for the "no payload is read
 * for a dropped row" half of the statement criterion.
 */
class ScopedLog {
  readonly rows: Row[] = []
  /** The visibility edge each edge row carries, by seq: what the real port answers. */
  readonly edges = new Map<number, VisibilityEdge>()
  /** Records Ada may not see now. */
  readonly hidden = new Set<string>()
  /** Every record's current value; absent once removed. */
  readonly current = new Map<string, unknown>()
  /** Seqs whose payload a read returned. */
  readonly payloadReads: number[] = []

  push(row: Row): void {
    this.rows.push(row)
    if (row.op === 'upsert')
      this.current.set(key(row.entity, row.entityId), JSON.parse(row.payload!))
    else this.current.delete(key(row.entity, row.entityId))
  }

  head(): number {
    return this.rows.at(-1)?.seq ?? 0
  }

  readonly store = {
    maxChangeSeq: async () => this.head(),
    minChangeSeq: async () => this.rows[0]?.seq ?? null,
    changesInRange: async (from: number, through: number, limit: number) => {
      const page = this.rows.filter((row) => row.seq > from && row.seq <= through).slice(0, limit)
      this.payloadReads.push(...page.map((row) => row.seq))
      return page
    },
    changeRefsInRange: async (from: number, through: number, limit: number): Promise<ChangeRef[]> =>
      this.rows
        .filter((row) => row.seq > from && row.seq <= through)
        .slice(0, limit)
        .map((row) => ({
          seq: row.seq,
          entity: row.entity,
          entityId: row.entityId,
          // The SQL adapter's shape: the key only on a row that carries provenance.
          ...(row.causationId !== undefined || row.mutationId !== undefined
            ? { provenance: true as const }
            : {}),
        })),
    changesAtSeqs: async (seqs: readonly number[]) => {
      const wanted = new Set(seqs)
      const out = this.rows.filter((row) => wanted.has(row.seq))
      this.payloadReads.push(...out.map((row) => row.seq))
      return out
    },
  }

  readonly policy: FeedVisibilityPolicy = {
    grade: 'per-principal',
    decide: (_principal, ref) => {
      const visible = ref.entity !== EDGE && !this.hidden.has(key(ref.entity, ref.entityId))
      return { visible, reason: visible ? 'granted' : 'personal-not-granted' }
    },
  }

  deps(rescopeThreshold = 50): ScopingDeps {
    return {
      policy: this.policy,
      rescopeThreshold,
      anchors: {
        visibilityEdges: async (refs: readonly AnchorRef[]) =>
          refs.map((ref) => (ref.seq === undefined ? null : (this.edges.get(ref.seq) ?? null))),
        currentValuesOf: async (refs: readonly EntityRef[]) =>
          refs.map((ref) => this.current.get(key(ref.entity, ref.entityId))),
      },
    }
  }

  options(stepKinds: ReadonlySet<string> = STEP_RECORD_KINDS): CollapseOptions {
    return { pageRows: PAGE_ROWS, frameRows: PAGE_ROWS, stepKinds }
  }

  /** Today's delta over `(from, through]`, as the worker frames it. */
  async uncollapsed(
    from: number,
    through: number,
    rescopeThreshold?: number,
  ): Promise<(ScopedDelivery & { fromSeq: number })[]> {
    const out: (ScopedDelivery & { fromSeq: number })[] = []
    for await (const delivery of scopeChangesRange(
      this.store,
      this.deps(rescopeThreshold),
      PRINCIPAL,
      from,
      through,
      PAGE_ROWS,
    )) {
      out.push(delivery)
      if (delivery.kind === 'rescope') break
    }
    return out
  }

  /** The collapsed delta over `(from, through]`: pass 1, then pass 2's frames. */
  async collapsed(
    from: number,
    through: number,
    rescopeThreshold?: number,
    stepKinds?: ReadonlySet<string>,
  ): Promise<(ScopedDelivery & { fromSeq: number })[]> {
    const deps = this.deps(rescopeThreshold)
    const options = this.options(stepKinds)
    const plan = await planCollapsedRange(this.store, deps, PRINCIPAL, from, through, options)
    if (plan.kind === 'rescope')
      return [{ kind: 'rescope', throughSeq: plan.throughSeq, reason: plan.reason, fromSeq: from }]
    const out: (ScopedDelivery & { fromSeq: number })[] = []
    for await (const frame of scopeCollapsedRange(this.store, deps, PRINCIPAL, plan, options))
      out.push(frame)
    return out
  }
}

/** A delivered row as the client's frame carries it (`toDeltaFrame` in client-core). */
function envelopeOf(change: ScopedChange): ChangeEnvelope {
  const base = { seq: change.seq, entity: change.entity, entityId: change.entityId }
  const row = change as ScopedChange & { value?: unknown }
  return {
    ...(change.op === 'upsert'
      ? { ...base, op: 'upsert' as const, payload: row.value }
      : { ...base, op: change.op }),
    ...(change.originId === undefined ? {} : { originId: change.originId }),
    ...(change.causationId === undefined ? {} : { causationId: change.causationId }),
    ...(change.mutationId === undefined ? {} : { mutationId: change.mutationId }),
  } as ChangeEnvelope
}

type Mode = 'uncollapsed' | 'collapsed'

/**
 * THE WORLD: a `CollectionServer` for the loads, and the scoped log for the deltas, kept on
 * one sequence. Its heal answers in the chosen mode, and can be cut after a number of
 * frames (a connection lost mid-answer) or capped below the head (a named `to`).
 */
class World extends CollectionServer {
  readonly scoped = new ScopedLog()
  /** Frames each heal sent, in order. */
  readonly answers: DeltaFrame[][] = []
  cutAfter: number | undefined
  ceiling: number | undefined

  constructor(readonly mode: Mode) {
    super()
  }

  write(id: string, fields: Readonly<Record<string, unknown>> = {}, envelope: Partial<Row> = {}) {
    const value = session(id, fields)
    this.put('session', id, value)
    this.scoped.push({
      seq: this.head,
      entity: 'session',
      entityId: id,
      op: 'upsert',
      payload: JSON.stringify(value),
      ...envelope,
    })
    return this.head
  }

  delete(id: string, envelope: Partial<Row> = {}) {
    this.drop('session', id, 'remove')
    this.scoped.push({
      seq: this.head,
      entity: 'session',
      entityId: id,
      op: 'remove',
      payload: null,
      ...envelope,
    })
    return this.head
  }

  /** One edge row: Ada's access moved, for `subjects` (none: a move with no row). */
  edge(grantId: string, change: 'hide' | 'show' | 'none', subjects: readonly string[]) {
    for (const id of subjects) {
      if (change === 'hide') this.scoped.hidden.add(key('session', id))
      if (change === 'show') this.scoped.hidden.delete(key('session', id))
    }
    this.head += 1
    this.scoped.push({
      seq: this.head,
      entity: EDGE,
      entityId: grantId,
      op: 'upsert',
      payload: '{}',
    })
    this.scoped.edges.set(this.head, {
      audience: [asUserId(ADA)],
      subjects: subjects.map((entityId) => ({ entity: 'session', entityId })),
    })
    return this.head
  }

  /** An edit of an edge row that moves nobody's visibility: no edge. */
  touchEdgeRow(grantId: string) {
    this.head += 1
    this.scoped.push({
      seq: this.head,
      entity: EDGE,
      entityId: grantId,
      op: 'upsert',
      payload: '{"n":1}',
    })
    return this.head
  }

  /** The command transport: applied at the head, with the receipt the sync route replies. */
  readonly submit: OutboxSubmitPort = {
    submit: async (envelope) => {
      const input = envelope.input as { entityId: string; value: Record<string, unknown> }
      this.write(input.entityId, input.value, {
        causationId: envelope.mutationId,
        mutationId: envelope.mutationId,
      })
      return {
        kind: 'applied',
        receipt: { feedId: this.feedId, epoch: this.epoch, seq: this.head },
      }
    },
  }

  override async changesRange(
    cursor: Cursor,
    _signal?: AbortSignal,
    onTarget?: Parameters<AuthorityReadPort['changesRange']>[2],
  ): Promise<AsyncIterable<DeltaFrame> | BootstrapRequired> {
    const through = Math.min(this.ceiling ?? this.head, this.head)
    if (cursor.seq >= through) return (async function* () {})()
    const deliveries =
      this.mode === 'collapsed'
        ? await this.scoped.collapsed(cursor.seq, through)
        : await this.scoped.uncollapsed(cursor.seq, through)
    if (deliveries.some((delivery) => delivery.kind === 'rescope'))
      return { kind: 'bootstrap-required', reason: 'rescope' }
    const frames: DeltaFrame[] = deliveries.map((delivery) => ({
      kind: 'delta',
      feedId: this.feedId,
      epoch: this.epoch,
      fromSeq: delivery.fromSeq,
      seq: delivery.throughSeq,
      minAvailableSeq: 0,
      changes: delivery.kind === 'batch' ? delivery.changes.map(envelopeOf) : [],
      ...(delivery.kind === 'batch' && delivery.access ? { access: true as const } : {}),
    }))
    this.answers.push(frames)
    onTarget?.({ feedId: this.feedId, epoch: this.epoch, seq: through }, {})
    const cut = this.cutAfter
    return (async function* () {
      for (const [index, frame] of frames.entries()) {
        if (cut !== undefined && index >= cut) throw new Error('connection lost')
        yield frame
      }
    })()
  }
}

const nextTask = (): Promise<void> =>
  new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(undefined)
  })

/** One device: the real Replica and Outbox over one in-memory store, Ada's view of it. */
async function openDevice(world: World) {
  const storage = await inMemoryInstantiation.open()
  const view = storage.viewFor(ADA)
  let minted = 0
  const outbox = await Outbox.open({
    store: view.outbox,
    submit: world.submit,
    principal: asUserId(ADA),
    now: () => WORLD_NOW,
    maxAgeMs: MAX_AGE_MS,
    newMutationId: () => asMutationId(`m${++minted}`),
    onStoreUnreadable: (error) => {
      throw error
    },
    onEvent: () => {},
  })
  // As `conformance/harness.ts` wires it: the outbox's own coverage rule decides and retires.
  const overlay: OptimisticOverlayPort = {
    pending: (entity, entityId) =>
      outbox
        .pending()
        .filter((record) => record.partitionKey === keyOf(entity, entityId))
        .map((record) => ({
          mutationId: record.mutationId,
          entity,
          entityId,
          command: record.command,
          attribution: {
            onBehalfOf: record.attribution.onBehalfOf,
            actor: record.attribution.actor,
          },
        })),
    reduce: (base) => ({ kind: 'value', value: base }),
    covers: (evidence) => outbox.isConfirmable(confirmationOf(evidence)),
    retire: async (evidence, span) => {
      await outbox.confirm(confirmationOf(evidence), span)
    },
  }
  const events: ReplicaEvent[] = []
  const replica = new Replica({
    store: view.cache,
    authority: world,
    overlay,
    unitOfWork: storage.unitOfWork,
    now: () => WORLD_NOW,
    schedule: () => () => {},
    onEvent: (event) => events.push(event),
  })
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      await replica.settled()
      await nextTask()
    }
  }
  /** Ada edits a session: queued, then sent; its echo is the feed's business. */
  const send = async (id: string, fields: Readonly<Record<string, unknown>>) => {
    const record = await outbox.enqueue({
      command: command('session.rename'),
      input: { entity: 'session', entityId: id, value: fields },
      attribution: attributionOf(PRINCIPAL),
      partitionKey: keyOf('session', id),
    })
    await outbox.drain()
    return record.mutationId
  }
  return { replica, outbox, cache: view.cache, events, settle, send }
}
type Device = Awaited<ReturnType<typeof openDevice>>

/** Everything the two runs must agree on, read from the device. */
function stateOf(device: Device) {
  const { cache, outbox, replica } = device
  const entities = cache
    .readEntities()
    .map((row) => ({
      key: key(row.entity, row.entityId),
      value: row.value,
      seq: row.provenance.seq,
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
  return {
    cursor: cache.readCursor(),
    posture: replica.posture,
    entities,
    stubs: cache
      .readStubs()
      .map((row) => key(row.entity, row.entityId))
      .sort(),
    markers: [...cache.readInstances().values()]
      .map((instance) => ({ key: instance.key, completeAt: instance.completeAt }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    outbox: outbox
      .all()
      .map((record) => ({ mutationId: record.mutationId, state: record.state }))
      .sort((a, b) => a.mutationId.localeCompare(b.mutationId)),
    // What a screen reads: authoritative truth with the pending commands over it.
    view: entities.map((row) => {
      const [entity, id] = row.key.split(':') as [string, string]
      return { key: row.key, value: replica.view(entity, id) }
    }),
  }
}

/** The live sessions a view reads: held, whole, and matching `session.live`. */
const liveMembers = (state: ReturnType<typeof stateOf>) =>
  state.entities
    .filter(
      (row) =>
        row.key.startsWith('session:') &&
        ['starting', 'live'].includes((row.value as { status?: string }).status ?? ''),
    )
    .map((row) => row.key)

/** Which records the Loader re-asks for: upserts that came back into view. */
const readmissions = (events: readonly ReplicaEvent[]) =>
  events
    .filter((event) => event.type === 'upserted' && event.readmitted)
    .map((event) =>
      event.type === 'upserted' ? key(event.record.entity, event.record.entityId) : '',
    )
    .sort()

interface Run {
  readonly world: World
  readonly device: Device
  readonly commands: { readonly mutationId: MutationId; readonly id: string }[]
  /** Records that matched `session.live` at some point in the gap but do not at its end. */
  readonly transient: ReadonlySet<string>
}

/**
 * THE SCENARIO. Phase A is common history every device has applied; phase B is the gap the
 * device misses while offline. Phase B covers every case of the brief: churn on one record,
 * remove, re-create, created and removed inside the gap, evict, readmit, an access move with
 * no row, a grant followed by an unrelated edit of its edge row, temporary membership both
 * ways, and commands sent before going offline whose records then churn on.
 */
async function scenario(mode: Mode, options: { cutAfter?: number; ceiling?: number } = {}) {
  const world = new World(mode)
  for (const id of ['s1', 's2', 's3', 's5', 's6', 's7', 's8', 's9'])
    world.write(id, { title: `${id} v0` })
  world.write('s10', { status: 'ended', title: 's10 v0' })
  const device = await openDevice(world)
  device.replica.connect()
  await device.settle()
  // Phase A: delivered live. s6 leaves Ada's view before the gap.
  world.write('s1', { title: 's1 a1' })
  world.edge('g-pre', 'hide', ['s6'])
  device.replica.disconnect()
  device.replica.connect()
  await device.settle()
  expect(device.replica.posture).toBe('live')

  // Phase B: Ada sends two commands, and the device goes offline before their echo.
  device.replica.disconnect()
  const m1 = await device.send('s1', { title: 's1 by Ada' })
  const m2 = await device.send('s8', { title: 's8 by Ada' })
  for (let i = 0; i < 4; i += 1) world.write('s1', { title: `s1 b${i}` }) // churn after m1
  world.delete('s2') // remove
  world.delete('s3')
  world.write('s3', { title: 's3 again' }) // re-create
  world.write('s4', { title: 's4 brief' })
  world.write('s4', { title: 's4 brief 2' })
  world.delete('s4') // created and removed inside the gap
  world.write('s5', { title: 's5 b' })
  world.edge('g-out', 'hide', ['s5']) // evict
  world.write('s5', { title: 's5 hidden edit' })
  world.edge('g-in', 'show', ['s6']) // readmit
  world.write('s6', { title: 's6 back' })
  world.edge('g-none', 'none', []) // an access move with no row
  world.edge('g-s7', 'show', ['s7']) // a grant on an edge row ...
  world.write('s7', { title: 's7 b' })
  world.touchEdgeRow('g-s7') // ... then an unrelated edit of that same row
  world.write('s8', { title: 's8 after' }) // churn after m2
  world.write('s9', { status: 'ended', title: 's9 ended' }) // leaves session.live ...
  world.write('s9', { status: 'live', title: 's9 back' }) // ... and comes back
  world.write('s10', { status: 'live', title: 's10 briefly live' }) // joins session.live ...
  world.write('s10', { status: 'ended', title: 's10 ended again' }) // ... and leaves it
  const m3 = await device.send('s3', { title: 's3 by Ada' }) // a command on the re-created row
  world.write('s3', { title: 's3 last' })

  // Reconnect: the device heals the gap.
  if (options.cutAfter !== undefined) world.cutAfter = options.cutAfter
  if (options.ceiling !== undefined) world.ceiling = options.ceiling
  device.replica.connect()
  await device.settle()
  const run: Run = {
    world,
    device,
    commands: [
      { mutationId: m1, id: 's1' },
      { mutationId: m2, id: 's8' },
      { mutationId: m3, id: 's3' },
    ],
    transient: new Set(['session:s10']),
  }
  return run
}

/** Heal again, uncut and to the head. */
async function finish(run: Run) {
  run.world.cutAfter = undefined
  run.world.ceiling = undefined
  run.device.replica.connect()
  await run.device.settle()
}

/** Two runs' end states are the same catch-up, up to the transient members. */
function expectSameCatchUp(collapsed: Run, uncollapsed: Run) {
  const k = stateOf(collapsed.device)
  const u = stateOf(uncollapsed.device)
  expect(k.cursor).toEqual(u.cursor)
  expect(k.cursor?.seq).toBe(collapsed.world.head)
  expect(k.posture).toBe('live')
  expect(u.posture).toBe('live')
  expect(k.markers).toEqual(u.markers)
  expect(k.stubs).toEqual(u.stubs)
  expect(k.outbox).toEqual(u.outbox)
  // Coordinator decision 3: holdings differ only by records that matched a held instance in
  // an intermediate state; the uncollapsed device was handed that state, the collapsed one
  // never was. Everything else is equal, value and seq.
  const transient = (row: { key: string }) => uncollapsed.transient.has(row.key)
  expect(k.entities.filter((row) => !transient(row))).toEqual(
    u.entities.filter((row) => !transient(row)),
  )
  expect(k.view.filter((row) => !transient(row))).toEqual(u.view.filter((row) => !transient(row)))
  // ... and the difference is exactly that set, held on one side only.
  const extra = u.entities.filter(transient).map((row) => row.key)
  expect(k.entities.filter(transient)).toEqual([])
  expect(extra).toEqual([...uncollapsed.transient])
  // The members a view reads are identical: a transient record is not a member at the end.
  expect(liveMembers(k)).toEqual(liveMembers(u))
  // The Loader's access trigger fires for the same records.
  expect(readmissions(collapsed.device.events)).toEqual(readmissions(uncollapsed.device.events))
}

describe("the collapsed delta against today's, on real clients", () => {
  it('ends in the same state: entities, cursor, markers, overlay and outbox (criterion 2)', async () => {
    const uncollapsed = await scenario('uncollapsed')
    const collapsed = await scenario('collapsed')
    expectSameCatchUp(collapsed, uncollapsed)
    // Every command retired on both: the provenance rows survived collapse.
    expect(stateOf(collapsed.device).outbox).toEqual([])
    // The canaries: the scenario is not trivially equal.
    const sent = (run: Run) => run.world.answers.flat().flatMap((frame) => frame.changes).length
    expect(sent(collapsed)).toBeLessThan(sent(uncollapsed))
    expect(readmissions(collapsed.device.events)).toEqual(['session:s6'])
    expect(stateOf(collapsed.device).entities.map((row) => row.key)).not.toContain('session:s5')
    expect(stateOf(collapsed.device).entities.map((row) => row.key)).toContain('session:s7')
    expect(stateOf(uncollapsed.device).entities.map((row) => row.key)).toContain('session:s10')
  })

  it('serves a named target below the head, then the rest, to the same end (`to` given)', async () => {
    const reference = await scenario('uncollapsed')
    const gapStart = reference.world.answers[1]![0]!.fromSeq
    for (const ceiling of [gapStart + 4, gapStart + 11]) {
      const uncollapsed = await scenario('uncollapsed', { ceiling })
      const collapsed = await scenario('collapsed', { ceiling })
      expect(stateOf(collapsed.device).cursor?.seq).toBe(ceiling)
      await finish(uncollapsed)
      await finish(collapsed)
      expectSameCatchUp(collapsed, uncollapsed)
    }
  })

  it('a heal cut after every frame resumes from its cursor to the same end (criterion 4)', async () => {
    const reference = await scenario('collapsed')
    const uncollapsed = await scenario('uncollapsed')
    // The heal of the gap is the device's second answer (the first is phase A's).
    const frames = reference.world.answers[1]!
    expect(frames.length).toBeGreaterThan(3)
    for (let cut = 1; cut < frames.length; cut += 1) {
      const run = await scenario('collapsed', { cutAfter: cut })
      const atCut = stateOf(run.device)
      expect(atCut.posture).not.toBe('live')
      const cursor = atCut.cursor!.seq
      expect(cursor).toBe(frames[cut - 1]!.seq)
      // At every cut: a command whose receipt the cursor reaches is retired, and its record
      // shows at least the command's own write; one beyond it is still pending.
      for (const { mutationId, id } of run.commands) {
        const row = run.world.scoped.rows.find((r) => r.mutationId === mutationId)!
        const retired = run.device.outbox.find(mutationId) === undefined
        expect(retired, `${mutationId} at cursor ${cursor}`).toBe(row.seq <= cursor)
        const held = atCut.entities.find((entity) => entity.key === key('session', id))
        if (retired && held !== undefined) expect(held.seq).toBeGreaterThanOrEqual(row.seq)
      }
      await finish(run)
      expectSameCatchUp(run, uncollapsed)
    }
  })
})

describe('what a collapsed answer carries', () => {
  /** The scenario's gap, on the log alone. */
  async function gap() {
    const run = await scenario('collapsed')
    const from = run.world.answers[1]![0]!.fromSeq
    return { log: run.world.scoped, from, through: run.world.head }
  }

  it('a record once, unless one of its rows must survive (criterion 3, both halves)', async () => {
    const { log, from, through } = await gap()
    const frames = await log.collapsed(from, through)
    const rows = frames.flatMap((frame) => (frame.kind === 'batch' ? frame.changes : []))
    const stored = new Map(log.rows.map((row) => [row.seq, row]))
    // A derived row shares the seq of the edge row that caused it, which is another record.
    const derived = (row: ScopedChange) => stored.get(row.seq)?.entityId !== row.entityId
    const ordinary = rows.filter((row) => !derived(row))
    const byRecord = new Map<string, ScopedChange[]>()
    for (const row of ordinary) {
      const k = key(row.entity, row.entityId)
      byRecord.set(k, [...(byRecord.get(k) ?? []), row])
    }
    for (const [record, own] of byRecord) {
      const last = log.rows.filter((r) => key(r.entity, r.entityId) === record).at(-1)!
      // The last row is the record's last change in the range ...
      expect(own.at(-1)!.seq, record).toBe(last.seq)
      // ... and every earlier row carries command provenance.
      for (const row of own.slice(0, -1))
        expect(row.causationId ?? row.mutationId, record).toBeDefined()
    }
    // The other half: every visible provenance row of the range is sent.
    const provenance = log.rows.filter(
      (row) =>
        row.seq > from &&
        row.mutationId !== undefined &&
        log.policy.decide(PRINCIPAL, { entity: row.entity, entityId: row.entityId }).visible,
    )
    expect(provenance.length).toBe(3)
    for (const row of provenance) expect(ordinary.map((r) => r.seq)).toContain(row.seq)
    // s1 appears twice (its command row and its last change); s2 once.
    expect(byRecord.get('session:s1')?.length).toBe(2)
    expect(byRecord.get('session:s2')?.length).toBe(1)
    // One record, two rows: s7's ordinary last change and its derived readmission.
    expect(rows.filter((row) => row.entityId === 's7').length).toBe(2)
    // Created and removed inside the range: the remove is sent.
    expect(byRecord.get('session:s4')?.map((row) => row.op)).toEqual(['remove'])
    // No payload is read for a dropped row: pass 2 reads exactly the rows it sends or decides.
    log.payloadReads.length = 0
    await log.collapsed(from, through)
    const survivors = new Set(ordinary.map((row) => row.seq))
    const hiddenLast = log.rows.filter(
      (row) => row.seq > from && row.entity !== EDGE && !survivors.has(row.seq),
    )
    for (const row of hiddenLast) {
      const lastOfRecord =
        log.rows.filter((r) => r.entity === row.entity && r.entityId === row.entityId).at(-1)!
          .seq === row.seq
      expect(log.payloadReads.includes(row.seq), `seq ${row.seq}`).toBe(lastOfRecord)
    }
  })

  it('every row of a step kind, in order', async () => {
    const { log, from, through } = await gap()
    const steps = await log.collapsed(from, through, undefined, new Set(['session']))
    const all = await log.uncollapsed(from, through)
    const sessions = (frames: readonly ScopedDelivery[]) =>
      frames
        .flatMap((frame) => (frame.kind === 'batch' ? frame.changes : []))
        .filter((row) => log.rows.find((r) => r.seq === row.seq)?.entity === 'session')
        .map((row) => `${row.seq}:${row.entityId}:${row.op}`)
    expect(sessions(steps)).toEqual(sessions(all))
  })

  it('no record kind declares steps today, and the property is read from the declaration', () => {
    expect(STEP_RECORD_KINDS.size).toBe(0)
    for (const record of RECORDS) expect(['state', 'steps']).toContain(record.changes)
  })

  it('frames are contiguous, certify the whole range, and keep seqs ascending', async () => {
    const { log, from, through } = await gap()
    const frames = await log.collapsed(from, through)
    expect(frames[0]!.fromSeq).toBe(from)
    for (let i = 1; i < frames.length; i += 1)
      expect(frames[i]!.fromSeq).toBe(frames[i - 1]!.throughSeq)
    expect(frames.at(-1)!.throughSeq).toBe(through)
    for (const frame of frames) {
      if (frame.kind !== 'batch') continue
      const seqs = frame.changes.map((row) => row.seq)
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
      for (const seq of seqs) {
        expect(seq).toBeGreaterThan(frame.fromSeq)
        expect(seq).toBeLessThanOrEqual(frame.throughSeq)
      }
    }
  })
})

describe('for every range, the same answer on rescope and on access (criterion 5)', () => {
  /** A log where one edge moves three subjects: over a threshold of 2 it rescopes. */
  async function log() {
    const world = new World('collapsed')
    for (const id of ['a', 'b', 'c', 'd']) world.write(id)
    world.write('a', { title: 'a1' })
    world.edge('one', 'hide', ['a'])
    world.write('b', { title: 'b1' })
    world.edge('none', 'none', [])
    world.write('c', { title: 'c1' })
    world.edge('three', 'hide', ['b', 'c', 'd'])
    world.write('d', { title: 'd1' })
    world.edge('back', 'show', ['a'])
    world.touchEdgeRow('back')
    world.write('a', { title: 'a2' })
    return world.scoped
  }

  it('rescopes iff today does, and reports an access move iff today does', async () => {
    const scoped = await log()
    const head = scoped.head()
    let rescopes = 0
    let moves = 0
    for (const threshold of [2, 50]) {
      for (let from = 0; from < head; from += 1) {
        for (let through = from + 1; through <= head; through += 1) {
          const today = await scoped.uncollapsed(from, through, threshold)
          const collapsed = await scoped.collapsed(from, through, threshold)
          const rescope = (frames: readonly ScopedDelivery[]) =>
            frames.some((frame) => frame.kind === 'rescope')
          const access = (frames: readonly ScopedDelivery[]) =>
            frames.some((frame) => frame.kind === 'batch' && frame.access === true)
          const range = `(${from}, ${through}] threshold ${threshold}`
          expect(rescope(collapsed), range).toBe(rescope(today))
          if (!rescope(today)) expect(access(collapsed), range).toBe(access(today))
          if (rescope(today)) rescopes += 1
          else if (access(today)) moves += 1
        }
      }
    }
    // Both arms of both questions were reached.
    expect(rescopes).toBeGreaterThan(0)
    expect(moves).toBeGreaterThan(0)
  })

  it('a collapsed rescope is decided before any frame', async () => {
    const scoped = await log()
    const frames = await scoped.collapsed(0, scoped.head(), 2)
    expect(frames).toHaveLength(1)
    expect(frames[0]!.kind).toBe('rescope')
  })
})
