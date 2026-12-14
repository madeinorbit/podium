/**
 * WHAT A HARNESS PROCESS ADDS FOR THE POOLS SCENARIOS (POD-8487). Test support only.
 *
 * Each hook is off unless the harness's environment for that process turns it on, as the fault
 * of scenario k is (server-root.ts). None changes what the server does; each one only drops what
 * a lost signal would drop, hands the worker what a hosted root would hand it, or counts.
 *
 * - DROPPED WAKE-UPS (`MANY_WORKSPACES_FAULTS=1`): the message
 *   `{ type: 'drop-wake-ups', signals }` makes the process drop every wake-up signal it receives
 *   of those kinds (an empty list: none), as a lost notification would; it answers
 *   `{ type: 'wake-ups-dropped', count }` with how many it dropped since the last message. The
 *   healing poll still runs.
 * - WAKE-UP SIGNAL OFF (`MANY_WORKSPACES_FAULTS=1`, POD-8488): the message
 *   `{ type: 'drop-wake-up-sends', on }` makes the process send no wake-up signal at all while
 *   `on` (no `NOTIFY` leaves it); every reader is left to its poll. It answers
 *   `{ type: 'wake-up-sends-dropped', count }` with the sends it dropped since the last message.
 * - IDENTITY SEAMS (`MANY_WORKSPACES_IDENTITY_SEAMS=1`): the process is given
 *   `workspaces.identity`, as a hosted root gives each process the identity seam of every
 *   workspace, so a worker-only process runs lane `identity` (POD-8092). Each seam opens the
 *   workspace's own identity on a second, read-only handle of the database (the harness keeps
 *   the memberships in the workspace's database, as provision.ts made them).
 * - ACCESS WORK COUNTED (`MANY_WORKSPACES_ACCESS_FIGURES=1`): the Authority's recording of access
 *   moves (its passes, and the replays of a range another process wrote, POD-6954 section 9) and
 *   the member-access follower's reads are counted; `{ type: 'access-figures' }` is answered with
 *   the counts. Each change the follower applies to its connections is sent to the parent as
 *   `{ type: 'access-applied', … }` with the time it was applied.
 */
import type { WorkspaceId } from '@podium/model'
import { Authority } from '@podium/sync'
import { MemberAccessFollower } from '../../gateway/member-access-follower'
import { type IdentitySeam, openServerIdentity } from '../../identity/server-identity'
import { StoreDatabase } from '../../store'
import type { MemberAccessChange } from '../../store/users'
import type { WakeUpSignal } from '../../store/workspace-wake-up'

export const IDENTITY_SEAMS_ENV = 'MANY_WORKSPACES_IDENTITY_SEAMS'
export const ACCESS_FIGURES_ENV = 'MANY_WORKSPACES_ACCESS_FIGURES'

/** The harness's message: drop wake-up signals of these kinds from now on. */
export interface DropWakeUpsMessage {
  readonly type: 'drop-wake-ups'
  readonly signals: readonly WakeUpSignal[]
}

/** What the process received and dropped, per kind, since the last `drop-wake-ups`. */
export interface WakeUpsDroppedAnswer {
  readonly type: 'wake-ups-dropped'
  readonly count: number
}

interface ReceivesWakeUps {
  receive(key: string, signal?: WakeUpSignal): void
}

/** Wrap the process's wake-up receipt so the harness can drop signals of chosen kinds. */
export function acceptWakeUpDrops(wakeUps: ReceivesWakeUps): void {
  let dropping = new Set<WakeUpSignal>()
  let dropped = 0
  const receive = wakeUps.receive.bind(wakeUps)
  wakeUps.receive = (key, signal = 'log') => {
    if (dropping.has(signal)) dropped++
    else receive(key, signal)
  }
  process.on('message', (message: DropWakeUpsMessage) => {
    if (message?.type !== 'drop-wake-ups') return
    dropping = new Set(message.signals)
    process.send?.({ type: 'wake-ups-dropped', count: dropped } satisfies WakeUpsDroppedAnswer)
    dropped = 0
  })
}

/** The harness's message: send no wake-up signal while `on` (POD-8488). */
export interface DropWakeUpSendsMessage {
  readonly type: 'drop-wake-up-sends'
  readonly on: boolean
}

/** The sends dropped since the last `drop-wake-up-sends`. */
export interface WakeUpSendsDroppedAnswer {
  readonly type: 'wake-up-sends-dropped'
  readonly count: number
}

interface SendsWakeUps {
  send(keys: readonly string[], signal: WakeUpSignal): Promise<void>
}

/** Wrap the process's wake-up transport so the harness can turn every send off (POD-8488). */
export function acceptWakeUpSendDrops(hub: unknown): void {
  const transport = (hub as { options?: { transport?: SendsWakeUps } }).options?.transport
  if (transport === undefined) throw new Error('the wake-up hub has no transport to wrap')
  let dropping = false
  let dropped = 0
  const send = transport.send.bind(transport)
  transport.send = (keys, signal) => {
    if (!dropping) return send(keys, signal)
    dropped += keys.length
    return Promise.resolve()
  }
  process.on('message', (message: DropWakeUpSendsMessage) => {
    if (message?.type !== 'drop-wake-up-sends') return
    dropping = message.on
    process.send?.({
      type: 'wake-up-sends-dropped',
      count: dropped,
    } satisfies WakeUpSendsDroppedAnswer)
    dropped = 0
  })
}

/**
 * The `workspaces` option of a hosted root: each workspace's identity, opened on its own
 * database through a second read-only handle (made at the first ask).
 */
export function identitySeams(location: string): {
  identity(id: WorkspaceId): IdentitySeam
} {
  let opening: Promise<StoreDatabase> | undefined
  const database = () => {
    opening ??= StoreDatabase.open(location, null, {
      readOnly: true,
      migrateAtBoot: false,
      createVaultKey: false,
      poolSize: 4,
    })
    return opening
  }
  return {
    identity: (id) => async () => {
      const store = await (await database()).workspace(id)
      const opened = await openServerIdentity(store, { readOnly: true })
      return opened.workspace
    },
  }
}

/** The counts of {@link countAccessWork}, as `{ type: 'access-figures' }` is answered. */
export interface AccessFigures {
  readonly type: 'access-figures'
  /** The Authority's passes that recorded a batch's access moves, and the rows they evaluated. */
  readonly passes: number
  readonly passRows: number
  /** Passes that found a gap before their batch (another process wrote in between). */
  readonly gapPasses: number
  /** Replays of a range (`catchUpAccessMoves`), the rows they read again, and their pages. */
  readonly replays: number
  readonly replayRows: number
  readonly replayPages: number
  /** The member-access follower's reads (one statement each) and the members they read. */
  readonly followerReads: number
  readonly followerMembers: number
  /** Changes the follower applied to this process's connections. */
  readonly followerApplied: number
}

/** One change the follower applied here (sent to the parent as it happens). */
export interface AccessApplied {
  readonly type: 'access-applied'
  readonly workspaceId: string
  readonly memberId: string
  readonly reason: string
  readonly role: string | null
  readonly connections: number
  readonly at: number
}

type Counts = Omit<AccessFigures, 'type'>

/** Count the access work of this process (see the file comment). */
export function countAccessWork(): void {
  const counts: { -readonly [K in keyof Counts]: number } = {
    passes: 0,
    passRows: 0,
    gapPasses: 0,
    replays: 0,
    replayRows: 0,
    replayPages: 0,
    followerReads: 0,
    followerMembers: 0,
    followerApplied: 0,
  }
  type Seq = { seq: number }
  const authority = Authority.prototype as unknown as {
    recordAccessMoves(
      this: { recordedThrough: number | null },
      changes: Seq[],
      prepared: unknown,
    ): Promise<void>
    replayAccessMoves(from: number, through: number): Promise<void>
    changeRefs(from: number, through: number): Promise<readonly Seq[]>
  }
  const record = authority.recordAccessMoves
  authority.recordAccessMoves = function (changes, prepared) {
    const first = changes[0]?.seq
    if (first !== undefined) {
      counts.passes++
      counts.passRows += changes.length
      const mark = this.recordedThrough
      if (mark !== null && mark < first - 1) counts.gapPasses++
    }
    return record.call(this, changes, prepared)
  }
  const replay = authority.replayAccessMoves
  authority.replayAccessMoves = function (from, through) {
    if (through > from) counts.replays++
    return replay.call(this, from, through)
  }
  const refs = authority.changeRefs
  authority.changeRefs = async function (from, through) {
    const read = await refs.call(this, from, through)
    counts.replayPages++
    counts.replayRows += read.length
    return read
  }
  const follower = MemberAccessFollower.prototype as unknown as {
    pass(this: FollowerThis, wanted: unknown, signaled: unknown): Promise<void>
    changeFor(
      this: FollowerThis,
      member: string,
      row: unknown,
      conns: readonly unknown[],
    ): MemberAccessChange | undefined
  }
  interface FollowerThis {
    reads: number
    deps: { workspaceId: string; connections(): Iterable<{ principal: { user: string } }> }
  }
  const pass = follower.pass
  follower.pass = async function (wanted, signaled) {
    const before = this.reads
    await pass.call(this, wanted, signaled)
    if (this.reads > before) {
      counts.followerReads += this.reads - before
      const held = new Set<string>()
      for (const conn of this.deps.connections()) held.add(conn.principal.user)
      counts.followerMembers += [...held].filter(
        (member) => wanted === 'all' || (wanted as Set<string>).has(member),
      ).length
    }
  }
  const changeFor = follower.changeFor
  follower.changeFor = function (member, row, conns) {
    const change = changeFor.call(this, member, row, conns)
    if (change !== undefined) {
      counts.followerApplied++
      process.send?.({
        type: 'access-applied',
        workspaceId: this.deps.workspaceId,
        memberId: member,
        reason: change.reason,
        role: change.role,
        connections: conns.length,
        at: Date.now(),
      } satisfies AccessApplied)
    }
    return change
  }
  process.on('message', (message: { type?: string }) => {
    if (message?.type !== 'access-figures') return
    process.send?.({ type: 'access-figures', ...counts } satisfies AccessFigures)
  })
}
