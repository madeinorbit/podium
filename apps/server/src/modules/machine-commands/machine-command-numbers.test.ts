/**
 * Machine command numbers under concurrent writers (POD-7695). A command's number is taken in
 * the creating transaction by raising the machine's row of `machine_command_heads`
 * (`createMachineCommand` → `machineCommands.nextSeq`). The daemon stores nothing past a gap,
 * so the numbers a machine's committed commands carry must be 1 to N with none missing and
 * none twice, and a later number must never be committed while an earlier one is still open.
 *
 * ON POSTGRES each writer is a store of its own over one database: its own pool, so its own
 * connections, as separate server processes would be. Every write transaction of a workspace
 * begins with that workspace's lock (`sync_feed` row, `FOR UPDATE`, contract C4 in
 * `store/executor/pg-driver.ts`), so writers of one workspace commit one after another, and
 * the head row's own lock never waits on Postgres. Machines of different workspaces do not
 * wait for each other.
 *
 * ON SQLITE there is one connection and one write slot: the writers are concurrent calls into
 * one store, which the scheduler runs one at a time in call order. The numbering, rollback and
 * ordering cases hold there as well and run on both engines. The case that machines of two
 * workspaces progress side by side is Postgres only: SQLite has one writer for the database.
 */
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asWorkspaceId,
  firstAdminMemberId,
  type MachineId,
  type UserId,
} from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { createMachineCommand } from './commands'
import { createMachineCommandKinds, type MachineCommandKinds } from './kinds'

const PG = testStoreEngine() === 'pg'

const M1 = asMachineId('machine-one')
const M2 = asMachineId('machine-two')
/** The second workspace of the two-workspace case. */
const OTHER_WORKSPACE = asWorkspaceId('ws-numbers-other')

/** Case 1: writers at once for one machine, and what each writer does. */
const WRITERS = 16
const COMMITS_PER_WRITER = 15
/** Each writer's attempts: every sixth rolls back after `createMachineCommand` returned. */
const ATTEMPTS_PER_WRITER = 18
const ROLLS_BACK = (attempt: number): boolean => attempt % 6 === 5
/** Every third commit waits before it commits, holding its number open. */
const WAITS = (attempt: number): boolean => attempt % 3 === 1
const WAIT_MS = 8

/** Long enough for a write that does not wait to commit; one that waits cannot. */
const WINDOW_MS = 300
/** How long a writer that must NOT wait may take at most for its commits. */
const PROGRESS_LIMIT_MS = 4000

const kinds: MachineCommandKinds = (() => {
  const made = createMachineCommandKinds()
  made.define({ kind: 'test.probe', schema: z.object({ n: z.number() }), recheck: true })
  return made
})()

const opened: SessionStore[] = []

afterEach(async () => {
  const stores = opened.splice(0)
  for (const store of stores.reverse()) await store.close()
})

/** One database for this test: on Postgres a path names it, on SQLite one store holds it. */
const newLocation = (): string =>
  PG ? join(tmpdir(), `machine-command-numbers-${randomUUID()}.db`) : ':memory:'

async function open(location: string, workspace?: string): Promise<SessionStore> {
  const store = await openTestStore(
    location,
    undefined,
    undefined,
    workspace === undefined ? {} : { workspace: asWorkspaceId(workspace) },
  )
  opened.push(store)
  return store
}

/**
 * `count` writers over one database. On Postgres each is a store of its own (its own pool);
 * on SQLite they are the same store, as a second SQLite connection would block the loop the
 * first one's `await` needs.
 */
async function writersOver(location: string, count: number): Promise<SessionStore[]> {
  const first = await open(location)
  const writers = [first]
  for (let i = 1; i < count; i++) writers.push(PG ? await open(location) : first)
  return writers
}

async function registerMachines(
  store: SessionStore,
  machines: readonly MachineId[],
  owner: UserId,
): Promise<void> {
  for (const id of machines) {
    await store.machines.upsertMachine({
      id,
      name: id,
      hostname: id,
      tokenHash: `token-${id}`,
      ownerUserId: owner,
    })
  }
}

const create = (store: SessionStore, id: string, machineId: MachineId) =>
  createMachineCommand(
    store,
    // A partition per command: the numbers are the machine's, and one partition holds at most
    // 16 waiting commands (POD-7907).
    { id, machineId, kind: 'test.probe', partition: `session:${id}`, body: { n: 1 } },
    { kinds },
  )

/** A machine's committed commands, read the way the hand-over reads them. */
const committed = async (store: SessionStore, machineId: MachineId) =>
  await store.machineCommands.waitingAbove(machineId, 0, 1000)

const oneTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1)

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

class RolledBack extends Error {}

/** A point a transaction waits at: `reached` once it is there, `open()` lets it on. */
function gate(): {
  reached: Promise<void>
  arrive: () => void
  open: () => void
  opened: Promise<void>
} {
  let arrive = () => {}
  let open = () => {}
  const reached = new Promise<void>((resolve) => {
    arrive = resolve
  })
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { reached, arrive, open, opened }
}

/** Whether `call` settles within `ms`. */
async function settlesWithin(call: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  const settled = call.then(
    () => true as const,
    () => true as const,
  )
  try {
    return await Promise.race([settled, waited])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Hold a transaction open after `createMachineCommand` returned its number, until `release`;
 * then commit it, or roll it back with `rollBack`.
 */
function holdOpen(
  store: SessionStore,
  id: string,
  machineId: MachineId,
  opts: { rollBack?: boolean } = {},
): { seq: Promise<number>; done: Promise<void>; release: () => void } {
  const at = gate()
  let seq = 0
  const done = store
    .transact(async () => {
      seq = (await create(store, id, machineId)).command.seq
      at.arrive()
      await at.opened
      if (opts.rollBack) throw new RolledBack()
    })
    .catch((error: unknown) => {
      if (!(error instanceof RolledBack)) throw error
    })
  return { seq: at.reached.then(() => seq), done, release: at.open }
}

describe('machine command numbers with writers at once', () => {
  it(`numbers ${WRITERS} writers' commands for one machine 1 to N, with rollbacks and slow commits, and a reader never sees a gap`, async () => {
    const location = newLocation()
    const writers = await writersOver(location, WRITERS)
    const [first] = writers as [SessionStore, ...SessionStore[]]
    await registerMachines(first, [M1], firstAdminMemberId())
    // The reader is a store of its own on Postgres: its own connection, reading what has
    // committed while the writers write.
    const reader = PG ? await open(location) : first

    const committedSeqById = new Map<string, number>()
    const rolledBack: string[] = []
    let writing = true

    const writer = async (store: SessionStore, w: number): Promise<void> => {
      for (let attempt = 0; attempt < ATTEMPTS_PER_WRITER; attempt++) {
        const id = `w${w}-a${attempt}`
        let seq = 0
        try {
          await store.transact(async () => {
            seq = (await create(store, id, M1)).command.seq
            if (ROLLS_BACK(attempt)) {
              if (attempt % 12 === 11) await sleep(WAIT_MS)
              throw new RolledBack()
            }
            if (WAITS(attempt)) await sleep(WAIT_MS + (w % 4))
          })
          committedSeqById.set(id, seq)
        } catch (error) {
          if (!(error instanceof RolledBack)) throw error
          rolledBack.push(id)
        }
      }
    }

    // Case 2: every read of the committed commands must show 1 to its highest number, and
    // never fewer than the read before it.
    const reads: number[] = []
    const readerFaults: string[] = []
    const read = async (): Promise<void> => {
      while (writing) {
        const seqs = (await committed(reader, M1)).map((row) => row.seq)
        const expected = oneTo(seqs.length)
        if (seqs.join() !== expected.join()) {
          readerFaults.push(`read ${reads.length}: ${seqs.join(',')}`)
        }
        if (seqs.length < (reads.at(-1) ?? 0)) {
          readerFaults.push(`read ${reads.length}: ${seqs.length} after ${reads.at(-1)}`)
        }
        reads.push(seqs.length)
        await sleep(1)
      }
    }

    const reading = read()
    try {
      await Promise.all(writers.map((store, w) => writer(store, w)))
    } finally {
      writing = false
      await reading
    }

    const total = WRITERS * COMMITS_PER_WRITER
    expect(committedSeqById.size).toBe(total)
    expect(rolledBack).toHaveLength(WRITERS * (ATTEMPTS_PER_WRITER - COMMITS_PER_WRITER))

    // Case 1: the committed commands are numbered 1 to N, none missing, none twice, and each
    // carries the number its creating transaction was given.
    const rows = await committed(first, M1)
    expect(rows.map((row) => row.seq)).toEqual(oneTo(total))
    expect(new Map(rows.map((row) => [row.id, row.seq]))).toEqual(committedSeqById)
    for (const id of rolledBack) expect(await first.machineCommands.get(id)).toBeUndefined()
    expect((await first.machineCommands.nextSeq(M1, Date.now())) - 1).toBe(total)

    // Case 2: the reader ran during the writes and saw the numbers grow without a gap.
    expect(readerFaults).toEqual([])
    expect(new Set(reads).size).toBeGreaterThan(PG ? 10 : 1)
  }, 120_000)

  it.each([
    'commits',
    'rolls back',
  ] as const)('commits no later number while an earlier one is open; when the earlier one %s the next writer follows on', async (ending) => {
    const location = newLocation()
    const [holder, second] = (await writersOver(location, 2)) as [SessionStore, SessionStore]
    await registerMachines(holder, [M1], firstAdminMemberId())
    expect((await create(holder, 'before', M1)).command.seq).toBe(1)

    // The holder has taken number 2 and holds its transaction open.
    const held = holdOpen(holder, 'held', M1, { rollBack: ending === 'rolls back' })
    expect(await held.seq).toBe(2)
    // A second writer for the same machine does not get past it: nothing later commits.
    const next = create(second, 'next', M1)
    expect(await settlesWithin(next, WINDOW_MS)).toBe(false)
    // A reader on a connection of its own sees only number 1 meanwhile. On SQLite a read waits
    // for the one connection, which the open transaction holds, so there is no such reader.
    if (PG) expect((await committed(second, M1)).map((row) => row.seq)).toEqual([1])

    held.release()
    await held.done
    // Rolled back, number 2 was never committed, so the next writer takes it itself.
    expect((await next).command.seq).toBe(ending === 'commits' ? 3 : 2)
    const rows = await committed(holder, M1)
    expect(rows.map((row) => [row.seq, row.id])).toEqual(
      ending === 'commits'
        ? [
            [1, 'before'],
            [2, 'held'],
            [3, 'next'],
          ]
        : [
            [1, 'before'],
            [2, 'next'],
          ],
    )
  }, 30_000)
})

describe('writers for two machines at once', () => {
  // REVISIT WITH POD-7029 STAGE 2 (late workspace lock). Today a workspace's writers take
  // turns from their BEGIN, so this case shows them waiting. If the workspace lock moves late,
  // writers of one workspace overlap, the head row of `machine_command_heads` becomes what
  // they contend on, and this case must then show two machines NOT waiting for each other.
  it('in one workspace take turns: the second machine’s writer waits for the open one (contract C4), then both are numbered', async () => {
    const location = newLocation()
    const [holder, other] = (await writersOver(location, 2)) as [SessionStore, SessionStore]
    await registerMachines(holder, [M1, M2], firstAdminMemberId())

    const held = holdOpen(holder, 'm1-held', M1)
    expect(await held.seq).toBe(1)
    // The workspace's writers commit one after another on both engines: on Postgres the
    // workspace lock, on SQLite the one write slot. The head rows are not what it waits on.
    const m2 = create(other, 'm2-first', M2)
    expect(await settlesWithin(m2, WINDOW_MS)).toBe(false)
    held.release()
    await held.done
    expect((await m2).command.seq).toBe(1)
    expect((await create(other, 'm2-second', M2)).command.seq).toBe(2)
    expect((await committed(holder, M1)).map((row) => row.seq)).toEqual([1])
    expect((await committed(holder, M2)).map((row) => row.seq)).toEqual([1, 2])
  }, 30_000)

  // Postgres only: SQLite has one writer for the whole database, so a second workspace's
  // write waits there by design. On Postgres a workspace's lock is its own row.
  it.runIf(PG)(
    'in two workspaces do not wait for each other: each machine progresses while the other’s writer holds its transaction open',
    async () => {
      const location = newLocation()
      const owner = firstAdminMemberId()
      const home = await open(location)
      // Its own store, so its own pool, as another server process would be. Opening it
      // provisions the workspace.
      const away = await open(location, OTHER_WORKSPACE)
      await registerMachines(home, [M1], owner)
      await registerMachines(away, [M2], owner)
      // Each workspace also has a second writer, which must wait for its own workspace's holder.
      const homeSecond = await open(location)

      const pairs = [
        // M2 moves 1 to 5 while M1's number 1 is open.
        {
          holder: home,
          holderMachine: M1,
          heldSeq: 1,
          second: homeSecond,
          mover: away,
          moverMachine: M2,
          moves: [1, 2, 3, 4, 5],
        },
        // M1 (at 2 now) moves 3 to 7 while M2's number 6 is open.
        {
          holder: away,
          holderMachine: M2,
          heldSeq: 6,
          second: undefined,
          mover: home,
          moverMachine: M1,
          moves: [3, 4, 5, 6, 7],
        },
      ] as const
      for (const [round, pair] of pairs.entries()) {
        const held = holdOpen(pair.holder, `held-${round}`, pair.holderMachine)
        expect(await held.seq).toBe(pair.heldSeq)
        const blocked =
          pair.second === undefined ? undefined : create(pair.second, `blocked-${round}`, M1)
        // The other workspace's machine commits several commands while the transaction is open.
        const moved: number[] = []
        const moving = (async () => {
          for (let i = 0; i < 5; i++) {
            moved.push(
              (await create(pair.mover, `moved-${round}-${i}`, pair.moverMachine)).command.seq,
            )
          }
        })()
        const progressed = await settlesWithin(moving, PROGRESS_LIMIT_MS)
        const blockedMeanwhile = blocked === undefined ? false : await settlesWithin(blocked, 0)
        held.release()
        await held.done
        await moving
        if (blocked !== undefined) await blocked
        expect(progressed).toBe(true)
        expect(blockedMeanwhile).toBe(false)
        expect(moved).toEqual(pair.moves)
      }

      expect((await committed(home, M1)).map((row) => [row.seq, row.id])).toEqual([
        [1, 'held-0'],
        [2, 'blocked-0'],
        ...oneTo(5).map((n, i) => [n + 2, `moved-1-${i}`]),
      ])
      expect((await committed(away, M2)).map((row) => [row.seq, row.id])).toEqual([
        ...oneTo(5).map((n, i) => [n, `moved-0-${i}`]),
        [6, 'held-1'],
      ])
    },
    60_000,
  )
})
