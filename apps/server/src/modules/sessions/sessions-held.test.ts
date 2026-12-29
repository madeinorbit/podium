/**
 * THE SESSIONS A DAEMON HOLDS, END TO END ON THE STORE (POD-7684; ADR 15 D2, D5).
 *
 * A connect asks the daemon once what it holds, behind the frames queued for it; the answer is
 * applied from the database; and a held session's end arrives as a durable report that ends the
 * row once. Runs on the engine of the lane (SQLite by default, Postgres in `server-store-pg`).
 */
import { asMachineId, type SessionId } from '@podium/model'
import { CAP_REPO_ROOT_CHECK, CAP_SESSION_ACCESS } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type HeldSessionEntry,
  type MachineSessionsHeldMessage,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { TRIGGER_RULES } from '../../steward'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { endFirstStart, nextRunCommand, runStarted } from '../../test-support/session-run'
import {
  countStatements,
  describeGrowth,
  quietBackgroundWork,
} from '../../test-support/statement-count'
import { LOST_REASON } from './machine-reconciler'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function server() {
  const store = await openTestStore(':memory:')
  await store.repos.addRepo('/r', store.hostMachine!.id)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  return { store, reg, machine: store.hostMachine!.id }
}

type Server = Awaited<ReturnType<typeof server>>

/** A daemon of this build connects; what the server sent it, and the request id it asked. */
/** What a daemon of this build offers: the answers to its reports need the reports cap. */
const CURRENT_DAEMON_CAPS = [
  CAP_SESSION_ACCESS,
  CAP_REPO_ROOT_CHECK,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
]

async function connect(f: Server, opts: { runSessionRuns?: false } = {}) {
  const sent: ControlMessage[] = []
  await attachHostDaemon(
    f.reg,
    (message) => {
      sent.push(message)
    },
    { caps: CURRENT_DAEMON_CAPS, ...opts },
  )
  const request = sent.find((m) => m.type === 'machineSessionsHeldRequest') as
    | { requestId: string }
    | undefined
  return { sent, requestId: request?.requestId }
}

const BIND = { cmd: 'claude', agentKind: 'claude-code', geometry: { cols: 100, rows: 30 } } as const

/** A session the daemon started and bound. */
async function bound(f: Server, cwd: string, played?: ControlMessage[]): Promise<SessionId> {
  const { sessionId } = await f.reg.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd,
  })
  if (!played) await runStarted(f.reg, sessionId)
  await f.reg.gateway.routeDaemonFrame(f.machine, {
    type: 'bind',
    sessionId,
    cwd,
    ...BIND,
  } as never)
  if (played) await endFirstStart(f.reg, f.machine, played, sessionId)
  return sessionId
}

function running(f: Server, sessionId: SessionId): HeldSessionEntry {
  const s = f.reg.live.sessions.sessions.get(sessionId)!
  return {
    sessionId,
    durableLabel: s.durableLabel,
    state: 'running',
    bind: { cwd: s.cwd, ...BIND },
  }
}

async function answer(
  f: Server,
  requestId: string | undefined,
  sessions: HeldSessionEntry[],
  otherDurableLabels: string[] = [],
  endsWaiting?: SessionId[],
): Promise<void> {
  const message: MachineSessionsHeldMessage = {
    type: 'machineSessionsHeld',
    requestId: requestId!,
    sessions,
    otherDurableLabels,
    ...(endsWaiting ? { endsWaiting } : {}),
  }
  await f.reg.gateway.routeDaemonFrame(f.machine, message as never)
}

/** The stored observer lease of each session, as text. */
async function leases(f: Server, ids: SessionId[]): Promise<string> {
  const out: unknown[] = []
  for (const id of ids) out.push(await f.store.observationCheckpoints.get(id))
  return JSON.stringify(out)
}

async function exits(f: Server, sessionId: SessionId): Promise<number> {
  const events = await f.store.events.listEventsSince(0, { kinds: ['session.exited'] })
  return events.filter((event) => event.subject === sessionId).length
}

describe('a daemon connect', () => {
  it('asks once, behind the queued frames, and sends no reattach and no generation', async () => {
    const f = await server()
    await connect(f)
    const id = await bound(f, '/r/a')
    const exited = await bound(f, '/r/b')
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'agentExit',
      sessionId: exited,
      code: 0,
    })
    f.reg.gateway.detachDaemon(f.machine)
    // A frame queued while the machine is away goes out before the request.
    await f.reg.live.machines.toMachine(f.machine, { type: 'kill', sessionId: id } as never)
    const before = await leases(f, [id, exited])
    const { sent } = await connect(f)
    const types = sent.map((m) => m.type)
    expect(types.filter((t) => t === 'machineSessionsHeldRequest')).toHaveLength(1)
    expect(types.indexOf('kill')).toBeLessThan(types.indexOf('machineSessionsHeldRequest'))
    expect(types).not.toContain('reattach')
    expect(await leases(f, [id, exited])).toEqual(before)
  })

  it('asks a daemon without the capability nothing', async () => {
    const f = await server()
    const sent: ControlMessage[] = []
    await attachHostDaemon(f.reg, (m) => sent.push(m), { caps: [] })
    expect(sent.map((m) => m.type)).not.toContain('machineSessionsHeldRequest')
    expect(sent.map((m) => m.type)).not.toContain('reattach')
  })
})

describe('the held list on the store', () => {
  it('keeps a held session, ends a missing one as lost once, and a second list changes nothing', async () => {
    const f = await server()
    await connect(f)
    const held = await bound(f, '/r/held')
    const lost = await bound(f, '/r/lost')
    const parked = await bound(f, '/r/parked')
    // Taken while it runs: an exited session is not resident (POD-7678: no unwritten activity
    // keeps it in memory).
    const parkedEntry = running(f, parked)
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'agentExit',
      sessionId: parked,
      code: 0,
    })
    f.reg.gateway.detachDaemon(f.machine)

    const first = await connect(f)
    await answer(f, first.requestId, [running(f, held), parkedEntry])
    const sessions = f.reg.live.sessions
    expect(sessions.sessions.get(held)?.status).toBe('live')
    // b. A wrongly exited row the daemon runs is live again.
    expect(sessions.sessions.get(parked)?.status).toBe('live')
    // e. Lost, with the reason and one exit event.
    const row = await f.store.sessions.getSession(lost)
    expect(row?.status).toBe('exited')
    expect(sessions.sessions.get(lost)?.spawnFailure).toBe(LOST_REASON)
    expect(await exits(f, lost)).toBe(1)

    // The same list on the next connect: no row is written.
    const stored = JSON.stringify([
      ...(await f.store.sessions.getSessions([held, lost, parked])).values(),
    ])
    f.reg.gateway.detachDaemon(f.machine)
    const second = await connect(f)
    await answer(f, second.requestId, [running(f, held), parkedEntry])
    expect(
      JSON.stringify([...(await f.store.sessions.getSessions([held, lost, parked])).values()]),
    ).toBe(stored)
    expect(await exits(f, lost)).toBe(1)
  })

  it('does not end a start the daemon could not list yet', async () => {
    const f = await server()
    const first = await connect(f, { runSessionRuns: false })
    // Sent after the request: the answer cannot name it.
    const { sessionId } = await f.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/late',
    })
    expect(await nextRunCommand(first.sent, sessionId)).toMatchObject({ kind: 'session.run' })
    await answer(f, first.requestId, [])
    expect(f.reg.live.sessions.sessions.get(sessionId)?.status).toBe('starting')
    // A start the daemon received before the request is in its list, as starting.
    f.reg.gateway.detachDaemon(f.machine)
    const second = await connect(f, { runSessionRuns: false })
    const s = f.reg.live.sessions.sessions.get(sessionId)!
    await answer(f, second.requestId, [
      { sessionId, durableLabel: s.durableLabel, state: 'starting' },
    ])
    expect(s.status).toBe('starting')
  })

  it('leaves a start that still waits for its repository to the end of the clone (POD-9344)', async () => {
    const f = await server()
    await connect(f)
    f.reg.gateway.detachDaemon(f.machine)
    const other = asMachineId('other-machine')
    await f.store.machines.upsertMachine({
      id: other,
      name: 'Other',
      hostname: 'other',
      tokenHash: 'other',
      ownerUserId: null,
    })
    await f.store.repos.addRepo('/home/x/shared', other, 'https://git.example.com/team/shared.git')
    const { sessionId } = await f.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/home/x/shared',
      machineId: f.machine,
      planTarget: true,
    })
    const waits = (await f.store.sessions.getSession(sessionId))?.startWaitsOn
    expect(waits).toBeTruthy()

    // Its machine connects and holds nothing.
    const { requestId } = await connect(f, { runSessionRuns: false })
    await answer(f, requestId, [])

    expect(await f.store.sessions.getSession(sessionId)).toMatchObject({
      status: 'starting',
      startWaitsOn: waits,
    })
  })

  it('ignores an answer after its connection is gone', async () => {
    const f = await server()
    const first = await connect(f)
    const id = await bound(f, '/r/x')
    f.reg.gateway.detachDaemon(f.machine)
    await connect(f)
    await answer(f, first.requestId, [])
    expect(f.reg.live.sessions.sessions.get(id)?.status).toBe('live')
  })

  it("the pass's statements do not grow with the machine's exited rows", async () => {
    const measure = async (size: number) => {
      const f = await server()
      await connect(f)
      for (let i = 0; i < size; i++) {
        const id = await bound(f, `/r/e${i}`)
        await f.reg.gateway.routeDaemonFrame(f.machine, {
          type: 'agentExit',
          sessionId: id,
          code: 0,
        })
      }
      const held = await bound(f, '/r/held')
      await quietBackgroundWork(f.reg)
      f.reg.gateway.detachDaemon(f.machine)
      const { requestId } = await connect(f)
      // Let background machine connection recovery finish outside
      // the counted window.
      await quietBackgroundWork(f.reg)
      await new Promise((resolve) => setTimeout(resolve, 50))
      const entry = running(f, held)
      return await countStatements(f.store, () => answer(f, requestId, [entry]))
    }
    const small = await measure(3)
    const large = await measure(30)
    expect(large.statements, describeGrowth(small, large)).toBe(small.statements)
  })
})

describe('a durable end report', () => {
  it('ends the row once, however often it arrives, and is saved each time', async () => {
    const f = await server()
    const first = await connect(f)
    const id = await bound(f, '/r/ends')
    await endFirstStart(f.reg, f.machine, first.sent, id)
    // The first start acknowledged its command on this link; only end reports follow.
    first.sent.length = 0
    // The process exited while the link was down; the report arrives after the reconnect.
    f.reg.gateway.detachDaemon(f.machine)
    const second = await connect(f)
    const body = { sessionId: id, end: { kind: 'exited', code: 0 } } as const
    expect(await reportToServer(f.reg, f.machine, 'sessionEnded', body)).toBeUndefined()
    expect(await reportToServer(f.reg, f.machine, 'sessionEnded', body)).toBeUndefined()
    expect((await f.store.sessions.getSession(id))?.status).toBe('exited')
    expect(await exits(f, id)).toBe(1)
    // The answers go over the live link only (POD-7725).
    expect(second.sent.filter((m) => m.type === 'machineReportsSaved')).toHaveLength(2)
    expect(first.sent.some((m) => m.type === 'machineReportsSaved')).toBe(false)
  })

  it.each([
    // The daemon's flag (POD-7757): its turn had ended, and nothing was typed after.
    ['ended, then exited', { turnHadEnded: true }, false],
    // Typed after the end, exited mid-turn, or a session with no observed turns: no flag.
    ['exited with no flag', {}, true],
  ] as const)('%s: the exit event carries the daemon flag, which decides whether the parent is told', async (_name, flag, parentTold) => {
    const f = await server()
    await connect(f)
    const id = await bound(f, '/r/flag')
    // Made while the link was down, the report arrives after the reconnect with its flag.
    f.reg.gateway.detachDaemon(f.machine)
    await connect(f)
    await reportToServer(f.reg, f.machine, 'sessionEnded', {
      sessionId: id,
      end: { kind: 'exited', code: 0, ...flag },
    })
    const exited = (await f.store.events.listEventsSince(0, { kinds: ['session.exited'] })).find(
      (event) => event.subject === id,
    )
    if (!exited) throw new Error('no session.exited event')
    if (parentTold) expect(exited.payload).not.toHaveProperty('terminalFenceReported')
    else expect(exited.payload).toMatchObject({ terminalFenceReported: true })
    // The steward's rule for the event: a parent nudge, unless the turn had ended.
    expect(TRIGGER_RULES['session.exited']!(exited as never)).toBe(
      parentTold ? `sessionparentnudge:exited:${id}` : undefined,
    )
  })

  it('ends a failed start and a failed recovery with their reason', async () => {
    const f = await server()
    const { sent } = await connect(f, { runSessionRuns: false })
    const { sessionId: start } = await f.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/start',
    })
    await nextRunCommand(sent, start)
    const recover = await bound(f, '/r/recover', sent)
    // Only the two end reports below: the recovery fixture's first start reported too.
    const savedBefore = sent.filter((m) => m.type === 'machineReportsSaved').length
    await reportToServer(f.reg, f.machine, 'sessionEnded', {
      sessionId: start,
      end: { kind: 'start-failed', message: 'no such binary' },
    } as never)
    await reportToServer(f.reg, f.machine, 'sessionEnded', {
      sessionId: recover,
      end: { kind: 'recovery-failed', reason: 'the durable host is gone' },
    } as never)
    expect((await f.store.sessions.getSession(start))?.status).toBe('exited')
    const recovered = await f.store.sessions.getSession(recover)
    expect(recovered?.status).toBe('exited')
    expect(recovered?.spawnFailure).toBe('the durable host is gone')
    expect(sent.filter((m) => m.type === 'machineReportsSaved')).toHaveLength(savedBefore + 2)
  })
})

/**
 * AN END AFTER THE MACHINE'S DAEMON RESTARTED (POD-9287). The restarted daemon gives every session
 * it picks up a new observer generation and names it in the end. The server mints a lease only for
 * the harnesses whose turns it orders; for the others the number is no fence.
 */
describe('an end after the daemon restarted', () => {
  type Kind = 'shell' | 'pi' | 'opencode' | 'cursor' | 'claude-code'

  /** A session that ran before the daemon restarted, listed again under generation 2. */
  async function pickedUp(agentKind: Kind, state: 'running' | 'recovering' = 'running') {
    const f = await server()
    const first = await connect(f, { runSessionRuns: false })
    const cwd = `/r/${agentKind}`
    const { sessionId } = await f.reg.live.sessions.createSession({ agentKind, cwd })
    await nextRunCommand(first.sent, sessionId)
    const bind = { cwd, ...BIND, agentKind }
    await f.reg.gateway.routeDaemonFrame(f.machine, { type: 'bind', sessionId, ...bind } as never)
    await endFirstStart(f.reg, f.machine, first.sent, sessionId)
    const { durableLabel } = f.reg.live.sessions.sessions.get(sessionId)!
    f.reg.gateway.detachDaemon(f.machine)
    const second = await connect(f, { runSessionRuns: false })
    await answer(f, second.requestId, [
      {
        sessionId,
        durableLabel,
        state,
        observerGeneration: 2,
        ...(state === 'running' ? { bind } : {}),
      } as HeldSessionEntry,
    ])
    const status = async () => (await f.store.sessions.getSession(sessionId))?.status
    expect(await status()).toBe('live')
    const ends = (end: object, observerGeneration?: number) =>
      reportToServer(f.reg, f.machine, 'sessionEnded', {
        sessionId,
        ...(observerGeneration !== undefined ? { observerGeneration } : {}),
        end,
      } as never)
    return { f, sessionId, sent: second.sent, status, ends }
  }
  const EXITED = { kind: 'exited', code: 0 }

  it.each([
    'shell',
    'pi',
    'opencode',
    'cursor',
    'claude-code',
  ] as const)('%s: the row ends at once, with one exit event', async (agentKind) => {
    const { f, sessionId, status, ends } = await pickedUp(agentKind)
    await ends(EXITED, 2)
    expect(await status()).toBe('exited')
    expect(await exits(f, sessionId)).toBe(1)
  })

  it.each([
    'shell',
    'claude-code',
  ] as const)('%s: a program that ended while no daemon ran ends the row with the reason', async (agentKind) => {
    const { f, sessionId, status, ends } = await pickedUp(agentKind, 'recovering')
    await ends({ kind: 'recovery-failed', reason: 'session not found' }, 2)
    expect(await status()).toBe('exited')
    expect(await exits(f, sessionId)).toBe(1)
  })

  it('after a restart the daemon refused, the old process’s end ends the row at once (POD-9264)', async () => {
    const { f, sessionId, sent, status, ends } = await pickedUp('claude-code')
    const generation = async () =>
      (await f.store.observationCheckpoints.get(sessionId))?.observationGeneration
    const restart = async () => {
      await f.reg.live.issueSessionLifecycle.resurrectSession({ sessionId, replace: true })
      const { epoch, id } = await nextRunCommand(sent, sessionId)
      await reportToServer(f.reg, f.machine, 'machineCommandStarted', { epoch, id } as never)
      expect(await status()).toBe('starting')
      return { epoch, id }
    }
    const refused = await restart()
    // The start it was asked for would have run under the next generation.
    expect(await generation()).toBe(3)
    await reportToServer(f.reg, f.machine, 'machineCommandResult', {
      ...refused,
      state: 'failed',
      reason: 'in-turn',
      result: { step: 'stop', oldStopped: false },
    } as never)
    await vi.waitFor(async () => expect(await status()).toBe('live'))
    expect(await generation()).toBe(2)
    await ends(EXITED, 1)
    expect(await status()).toBe('live')
    await ends(EXITED, 2)
    expect(await status()).toBe('exited')
    expect(await exits(f, sessionId)).toBe(1)
  })

  it('a restart that stopped the old process keeps its generation: a later end of the old one is stale', async () => {
    const { f, sessionId, sent, status, ends } = await pickedUp('claude-code')
    await f.reg.live.issueSessionLifecycle.resurrectSession({ sessionId, replace: true })
    const { epoch, id } = await nextRunCommand(sent, sessionId)
    await reportToServer(f.reg, f.machine, 'machineCommandStarted', { epoch, id } as never)
    await ends(EXITED, 2)
    expect(await status()).toBe('starting')
    await reportToServer(f.reg, f.machine, 'machineCommandResult', {
      epoch,
      id,
      state: 'failed',
      reason: 'the old process did not confirm its end',
      result: { step: 'stop', oldStopped: true },
    } as never)
    await vi.waitFor(async () => expect(await status()).toBe('hibernated'))
    expect((await f.store.observationCheckpoints.get(sessionId))?.observationGeneration).toBe(3)
  })

  it.each([
    'the list first',
    'the end first',
  ] as const)('an end stored while the link was down keeps its exit code and its flag: %s (POD-9264)', async (order) => {
    const { f, sessionId, status, ends } = await pickedUp('claude-code')
    f.reg.gateway.detachDaemon(f.machine)
    const { requestId } = await connect(f, { runSessionRuns: false })
    const steps = [
      // The daemon no longer holds it, and says that its end is on the way.
      () => answer(f, requestId, [], [], [sessionId]),
      () => ends({ kind: 'exited', code: 7, turnHadEnded: true }, 2),
    ]
    if (order === 'the end first') steps.reverse()
    for (const step of steps) await step()
    expect(await status()).toBe('exited')
    const row = await f.store.sessions.getSession(sessionId)
    expect(row).toMatchObject({ exitCode: 7 })
    expect(row?.spawnFailure ?? null).toBeNull()
    const events = (await f.store.events.listEventsSince(0, { kinds: ['session.exited'] })).filter(
      (event) => event.subject === sessionId,
    )
    expect(events.map((event) => event.payload)).toEqual([{ code: 7, terminalFenceReported: true }])
  })

  it.each([
    'shell',
    'claude-code',
  ] as const)('%s: an end that overtakes the list the daemon sent before it is not undone by the list', async (agentKind) => {
    const { f, sessionId, status, ends } = await pickedUp(agentKind)
    const s = f.reg.live.sessions.sessions.get(sessionId)!
    // Another command line than the row's: the listed bind is written, not only compared.
    const entry = {
      ...running(f, sessionId),
      durableLabel: s.durableLabel,
      observerGeneration: 3,
      bind: { cwd: s.cwd, ...BIND, agentKind, cmd: 'attach again' },
    } as HeldSessionEntry
    f.reg.gateway.detachDaemon(f.machine)
    const { requestId } = await connect(f, { runSessionRuns: false })
    // The list is being applied: it stands at its first statement until the end was saved.
    const { observationCheckpoints } = f.store
    const raise = observationCheckpoints.raiseGenerations.bind(observationCheckpoints)
    let go = (): void => {}
    const held = new Promise<void>((resolve) => {
      go = resolve
    })
    const spy = vi
      .spyOn(observationCheckpoints, 'raiseGenerations')
      .mockImplementationOnce(async (entries) => {
        await held
        return await raise(entries)
      })
    const applied = answer(f, requestId, [entry])
    await vi.waitFor(() => expect(spy).toHaveBeenCalled())
    await ends(EXITED, 3)
    go()
    await applied
    expect(await status()).toBe('exited')
    expect(await exits(f, sessionId)).toBe(1)
  })

  it('refuses the end an earlier daemon stated for a session a lease fences', async () => {
    const { f, sessionId, status, ends } = await pickedUp('claude-code')
    await ends(EXITED, 1)
    expect(await status()).toBe('live')
    expect(await exits(f, sessionId)).toBe(0)
  })

  it.each([
    ['shell', EXITED],
    ['claude-code', EXITED],
    ['shell', { kind: 'recovery-failed', reason: 'session not found' }],
    ['claude-code', { kind: 'recovery-failed', reason: 'session not found' }],
    ['shell', { kind: 'parked', because: 'memory' }],
    ['shell', { kind: 'retired', because: 'untouched' }],
  ] as const)('%s started again: the old process’s end %o does not end the new start; the new one’s does', async (agentKind, end) => {
    const { f, sessionId, sent, status, ends } = await pickedUp(agentKind)
    await f.reg.live.issueSessionLifecycle.resurrectSession({ sessionId, replace: true })
    const command = await nextRunCommand(sent, sessionId)
    expect(await status()).toBe('starting')
    // Stored before the daemon read the command, so it is ahead of the run's own reports.
    await ends(end, 2)
    expect(await status()).toBe('starting')
    expect(await exits(f, sessionId)).toBe(0)

    const { epoch, id } = command
    await reportToServer(f.reg, f.machine, 'machineCommandStarted', { epoch, id } as never)
    const lease = await f.store.observationCheckpoints.get(sessionId)
    await ends(EXITED, lease?.observationGeneration)
    expect(await status()).toBe('exited')
    expect(await exits(f, sessionId)).toBe(1)
  })
})

/**
 * THE DAEMON'S OWN PARKS (POD-7681; design D10). The daemon decided and ended the process; the
 * server applies the report: `parked` hibernates the row, `retired` removes it as a kill does.
 * Neither sends the machine anything, and both drop the session's parking facts.
 */
describe('a parked or retired end report', () => {
  /** What would end a process on the machine: a stop or a kill. */
  const ENDING: readonly string[] = ['stop', 'kill']
  const toMachine = (sent: ControlMessage[], from: number) =>
    sent.slice(from).filter((m) => ENDING.includes(m.type))

  it('parked: the row is hibernated once, nothing is sent, and the parking facts go', async () => {
    const f = await server()
    const { sent } = await connect(f)
    const id = await bound(f, '/r/parked')
    // The session's start wrote its parking facts (D2).
    await expect.poll(async () => await f.store.parkingFacts.get(id)).toBeDefined()
    const before = sent.length
    const body = { sessionId: id, end: { kind: 'parked', because: 'count' } } as const
    await reportToServer(f.reg, f.machine, 'sessionEnded', body)
    await reportToServer(f.reg, f.machine, 'sessionEnded', body)
    expect((await f.store.sessions.getSession(id))?.status).toBe('hibernated')
    expect(await exits(f, id)).toBe(0)
    expect(toMachine(sent, before)).toEqual([])
    await expect.poll(async () => await f.store.parkingFacts.get(id)).toBeUndefined()
  })

  it('retired: the row is removed as a kill removes it, and no kill is sent', async () => {
    const f = await server()
    const { sent } = await connect(f)
    const { sessionId: id } = await f.reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/retired',
    })
    await runStarted(f.reg, id)
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'bind',
      sessionId: id,
      cwd: '/r/retired',
      cmd: 'bash',
      agentKind: 'shell',
      geometry: { cols: 100, rows: 30 },
    } as never)
    const before = sent.length
    await reportToServer(f.reg, f.machine, 'sessionEnded', {
      sessionId: id,
      end: { kind: 'retired', because: 'shell-owner-gone' },
    })
    expect((await f.store.sessions.getSession(id))?.deletedAt).toBeTruthy()
    // The resident copy goes once the follower read the tombstone (POD-8066), and the machine
    // is asked nothing: its process is already gone.
    await vi.waitFor(async () => {
      const listed = await f.reg.live.sessions.listSessions(undefined, 'rpc')
      expect(listed.some((s) => s.sessionId === id)).toBe(false)
    })
    expect(toMachine(sent, before)).toEqual([])
    await expect.poll(async () => await f.store.parkingFacts.get(id)).toBeUndefined()
  })

  it('a message queued before the report does not undo the park, and wakes the session after it (acceptance 17)', async () => {
    const f = await server()
    const { sent, requestId } = await connect(f)
    if (!requestId) throw new Error('the daemon needs its initial held-sessions request')
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'machineSessionsHeld',
      requestId,
      sessions: [],
      otherDurableLabels: [],
    })
    const { sessionId: id } = await f.reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/queued',
    })
    await nextRunCommand(sent, id)
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'bind',
      sessionId: id,
      cwd: '/r/queued',
      cmd: 'bash',
      agentKind: 'shell',
      geometry: { cols: 100, rows: 30 },
    } as never)
    await endFirstStart(f.reg, f.machine, sent, id)
    // Sent after the daemon parked and before the server applied the report: it waits in the queue.
    await f.store.sync.enqueueMessage({ id: 'q-between', sessionId: id, text: 'hi', queuedAt: 1 })
    await reportToServer(f.reg, f.machine, 'sessionEnded', {
      sessionId: id,
      end: { kind: 'parked', because: 'shell-idle' },
    })
    await expect
      .poll(async () => (await f.reg.live.sessions.sessionRun.newestRun(id))?.body)
      .toMatchObject({
        sessionId: id,
        wish: { origin: 'queued-message' },
        setup: { priorStatus: 'hibernated' },
      })
    expect(await f.store.sync.listQueuedMessages(id)).toMatchObject([
      { id: 'q-between', text: 'hi' },
    ])
  })

  it('parked for a session that already ended changes nothing', async () => {
    const f = await server()
    await connect(f)
    const id = await bound(f, '/r/ended')
    await reportToServer(f.reg, f.machine, 'sessionEnded', {
      sessionId: id,
      end: { kind: 'exited', code: 0 },
    })
    await reportToServer(f.reg, f.machine, 'sessionEnded', {
      sessionId: id,
      end: { kind: 'parked', because: 'memory' },
    })
    expect((await f.store.sessions.getSession(id))?.status).toBe('exited')
  })
})
