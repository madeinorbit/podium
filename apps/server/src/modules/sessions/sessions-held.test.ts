/**
 * THE SESSIONS A DAEMON HOLDS, END TO END ON THE STORE (POD-7684; ADR 15 D2, D5).
 *
 * A connect asks the daemon once what it holds, behind the frames queued for it; the answer is
 * applied from the database; and a held session's end arrives as a durable report that ends the
 * row once. Runs on the engine of the lane (SQLite by default, Postgres in `server-store-pg`).
 */
import type { SessionId } from '@podium/model'
import { CAP_REPO_ROOT_CHECK, CAP_SESSION_ACCESS } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type HeldSessionEntry,
  type MachineSessionsHeldMessage,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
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
/** What a daemon of this build offers: the confirmations of its reports need the commands cap. */
const CURRENT_DAEMON_CAPS = [
  CAP_SESSION_ACCESS,
  CAP_REPO_ROOT_CHECK,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_COMMANDS_V1,
]

async function connect(f: Server) {
  const sent: ControlMessage[] = []
  await attachHostDaemon(
    f.reg,
    (message) => {
      sent.push(message)
    },
    { caps: CURRENT_DAEMON_CAPS },
  )
  const request = sent.find((m) => m.type === 'machineSessionsHeldRequest') as
    | { requestId: string }
    | undefined
  return { sent, requestId: request?.requestId }
}

const BIND = { cmd: 'claude', agentKind: 'claude-code', geometry: { cols: 100, rows: 30 } } as const

/** A session the daemon started and bound. */
async function bound(f: Server, cwd: string): Promise<SessionId> {
  const { sessionId } = await f.reg.modules.sessions.createSession({
    agentKind: 'claude-code',
    cwd,
  })
  await f.reg.gateway.routeDaemonFrame(f.machine, {
    type: 'bind',
    sessionId,
    cwd,
    ...BIND,
  } as never)
  return sessionId
}

function running(f: Server, sessionId: SessionId): HeldSessionEntry {
  const s = f.reg.modules.sessions.sessions.get(sessionId)!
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
): Promise<void> {
  const message: MachineSessionsHeldMessage = {
    type: 'machineSessionsHeld',
    requestId: requestId!,
    sessions,
    otherDurableLabels,
  }
  await f.reg.gateway.routeDaemonFrame(f.machine, message as never)
  await f.reg.modules.sessions.flushActivity()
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
    await f.reg.modules.machines.toMachine(f.machine, { type: 'kill', sessionId: id } as never)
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
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'agentExit',
      sessionId: parked,
      code: 0,
    })
    f.reg.gateway.detachDaemon(f.machine)

    const first = await connect(f)
    await answer(f, first.requestId, [running(f, held), running(f, parked)])
    const sessions = f.reg.modules.sessions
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
    await answer(f, second.requestId, [running(f, held), running(f, parked)])
    expect(
      JSON.stringify([...(await f.store.sessions.getSessions([held, lost, parked])).values()]),
    ).toBe(stored)
    expect(await exits(f, lost)).toBe(1)
  })

  it('does not end a start the daemon could not list yet', async () => {
    const f = await server()
    const first = await connect(f)
    // Sent after the request: the answer cannot name it.
    const { sessionId } = await f.reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/late',
    })
    expect(first.sent.map((m) => m.type)).toContain('spawn')
    await answer(f, first.requestId, [])
    expect(f.reg.modules.sessions.sessions.get(sessionId)?.status).toBe('starting')
    // A start the daemon received before the request is in its list, as starting.
    f.reg.gateway.detachDaemon(f.machine)
    const second = await connect(f)
    const s = f.reg.modules.sessions.sessions.get(sessionId)!
    await answer(f, second.requestId, [
      { sessionId, durableLabel: s.durableLabel, state: 'starting' },
    ])
    expect(s.status).toBe('starting')
  })

  it('ignores an answer after its connection is gone', async () => {
    const f = await server()
    const first = await connect(f)
    const id = await bound(f, '/r/x')
    f.reg.gateway.detachDaemon(f.machine)
    await connect(f)
    await answer(f, first.requestId, [])
    expect(f.reg.modules.sessions.sessions.get(id)?.status).toBe('live')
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
      await f.reg.modules.sessions.flushActivity()
      await quietBackgroundWork(f.reg)
      f.reg.gateway.detachDaemon(f.machine)
      const { requestId } = await connect(f)
      await f.reg.modules.sessions.flushActivity()
      // Every connect starts a shipping reconcile (`machine.connected`); let it finish outside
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
  it('ends the row once, however often it arrives, and is confirmed each time', async () => {
    const f = await server()
    const first = await connect(f)
    const id = await bound(f, '/r/ends')
    // The process exited while the link was down; the report arrives after the reconnect.
    f.reg.gateway.detachDaemon(f.machine)
    const second = await connect(f)
    const report = {
      type: 'sessionEnded',
      deliveryId: 'delivery-1',
      sessionId: id,
      end: { kind: 'exited', code: 0 },
    }
    await f.reg.gateway.routeDaemonFrame(f.machine, report as never)
    await f.reg.gateway.routeDaemonFrame(f.machine, report as never)
    await f.reg.modules.sessions.flushActivity()
    expect((await f.store.sessions.getSession(id))?.status).toBe('exited')
    expect(await exits(f, id)).toBe(1)
    const confirmations = second.sent.filter(
      (m) =>
        m.type === 'daemonReportConfirmed' &&
        (m as { deliveryId: string }).deliveryId === 'delivery-1',
    )
    expect(confirmations).toHaveLength(2)
    expect(first.sent.some((m) => m.type === 'daemonReportConfirmed')).toBe(false)
  })

  it('ends a failed start and a failed recovery with their reason', async () => {
    const f = await server()
    const { sent } = await connect(f)
    const { sessionId: start } = await f.reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/start',
    })
    const recover = await bound(f, '/r/recover')
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'sessionEnded',
      deliveryId: 'd-start',
      sessionId: start,
      end: { kind: 'start-failed', message: 'no such binary' },
    } as never)
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'sessionEnded',
      deliveryId: 'd-recover',
      sessionId: recover,
      end: { kind: 'recovery-failed', reason: 'the durable host is gone' },
    } as never)
    await f.reg.modules.sessions.flushActivity()
    expect((await f.store.sessions.getSession(start))?.status).toBe('exited')
    const recovered = await f.store.sessions.getSession(recover)
    expect(recovered?.status).toBe('exited')
    expect(recovered?.spawnFailure).toBe('the durable host is gone')
    expect(sent.filter((m) => m.type === 'daemonReportConfirmed')).toHaveLength(2)
  })
})
