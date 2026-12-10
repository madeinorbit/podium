/**
 * A PARK THE SERVER WANTS IS ONE MACHINE COMMAND (POD-7756; ADR 15 D4, D5).
 *
 * The park is stored with the row and waits for an offline machine; a wake cancels it; while it
 * is open the daemon's held list does not make the row running again; and its end is only
 * logged. Runs on the engine of the lane (SQLite by default, Postgres in `server-store-pg`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, type MachineId, type SessionId } from '@podium/model'
import { CAP_REPO_ROOT_CHECK, CAP_SESSION_ACCESS } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type HeldSessionEntry,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { captureLogs } from '../../test-support/capture-logs'
import { assignHostMachine, attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { openParkCommands } from '../../test-support/park-commands'
import { runStarted } from '../../test-support/session-run'
import { WORKTREE_FREE_KIND } from '../issues/worktree-free-command'
import {
  cancelMachineCommand,
  getMachineCommand,
  type MachineCommandView,
  machineCommandKinds,
} from '../machine-commands'
import { onParkEnded, orderPark } from './park-command'
import { SESSION_RUN_KIND } from './run-command'

const registries: SessionRegistry[] = []
const directories: string[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function server(
  location = ':memory:',
  opts: { readonly repo?: boolean; readonly machineId?: MachineId } = {},
) {
  // A reopened store keeps its host machine: a fresh one would be another machine's commands.
  const store = await openTestStore(location, opts.machineId)
  if (opts.repo !== false) await store.repos.addRepo('/r', store.hostMachine!.id)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  return { store, reg, machine: store.hostMachine!.id }
}

type Server = Awaited<ReturnType<typeof server>>

/** A daemon of this build: it lists what it holds and takes machine commands. */
const CURRENT_DAEMON_CAPS = [
  CAP_SESSION_ACCESS,
  CAP_REPO_ROOT_CHECK,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
]

async function connect(f: Server, caps?: readonly string[]) {
  const sent: ControlMessage[] = []
  await attachHostDaemon(f.reg, (message) => sent.push(message), caps ? { caps } : {})
  const request = sent.find((m) => m.type === 'machineSessionsHeldRequest') as
    | { requestId: string }
    | undefined
  return { sent, requestId: request?.requestId }
}

const BIND = { cmd: 'claude', agentKind: 'claude-code', geometry: { cols: 100, rows: 30 } } as const

/** A session the daemon started, bound and gave a resume reference. */
async function bound(
  f: Server,
  cwd = '/r',
  opts: { readonly shell?: boolean; readonly resume?: boolean } = {},
): Promise<SessionId> {
  const agentKind = opts.shell ? 'shell' : 'claude-code'
  const { sessionId } = await f.reg.modules.sessions.createSession({ agentKind, cwd })
  await runStarted(f.reg, sessionId)
  await f.reg.gateway.routeDaemonFrame(f.machine, {
    type: 'bind',
    sessionId,
    cwd,
    ...BIND,
    ...(opts.shell ? { cmd: 'bash', agentKind: 'shell' } : {}),
  } as never)
  if (opts.shell || opts.resume === false) return sessionId
  await f.reg.gateway.routeDaemonFrame(f.machine, {
    type: 'sessionResumeRef',
    sessionId,
    resume: { kind: 'claude-session', value: 'native-1' },
  })
  return sessionId
}

async function statusOf(f: Server, sessionId: SessionId) {
  return (await f.reg.modules.sessions.listSessions(undefined, 'rpc')).find(
    (s) => s.sessionId === sessionId,
  )?.status
}

const endingFrames = (sent: readonly ControlMessage[], sessionId: SessionId) =>
  sent.filter(
    (m) => (m.type === 'kill' || m.type === 'runtimeLifecycleRequest') && m.sessionId === sessionId,
  )

describe('a park is one stored machine command', () => {
  it('a hibernate stores one session.park command with the row, with no latest start', async () => {
    const f = await server()
    const { sent } = await connect(f)
    const sessionId = await bound(f)

    expect(await f.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })

    expect(await statusOf(f, sessionId)).toBe('hibernated')
    const [id] = await openParkCommands(f.store, sessionId)
    expect(id).toBeDefined()
    const command = await getMachineCommand(f.store, id!)
    const session = f.reg.modules.sessions.sessions.get(sessionId)
    expect(command).toMatchObject({
      machineId: f.machine,
      kind: 'session.park',
      partition: `session:${sessionId}`,
      body: { sessionId, durableLabel: session?.durableLabel ?? `podium-${sessionId}` },
      state: 'waiting',
    })
    expect((await f.store.machineCommands.get(id!))?.startBy).toBeNull()
    expect(endingFrames(sent, sessionId)).toEqual([])
  })

  it('waits for an offline machine and is handed over when it connects', async () => {
    const f = await server()
    await connect(f)
    const sessionId = await bound(f)
    f.reg.gateway.detachDaemon(f.machine)

    expect(await f.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const [id] = await openParkCommands(f.store, sessionId)
    expect(id).toBeDefined()

    const { sent } = await connect(f, CURRENT_DAEMON_CAPS)
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'machineCommandsReceived',
      databaseId: 'park-test-daemon',
      epoch: 0,
      mark: 0,
    } as never)

    await vi.waitFor(() =>
      expect(sent).toContainEqual(
        expect.objectContaining({ type: 'machineCommand', id, kind: 'session.park' }),
      ),
    )
    expect(endingFrames(sent, sessionId)).toEqual([])
  })

  it('a machine that takes no command keeps the park without one', async () => {
    const f = await server()
    const target = {
      sessionId: 'ses_unknown_machine' as SessionId,
      machineId: asMachineId('mch_not_here'),
      durableLabel: 'podium-ses_unknown_machine',
    }
    const logs = captureLogs()
    try {
      expect(await orderPark(f.store, target)).toBeUndefined()
      expect(logs.text()).toContain('the park of a session was stored without a command')
    } finally {
      logs.restore()
    }
  })
})

describe('the backlog never refuses a stop (POD-7907)', () => {
  it('session.park and session.interrupt are never refused; session.run and worktree.free are', () => {
    // A stop refused for a full backlog would leave the process running: a park is stored with
    // the row's own park, and an access stop (POD-7880) is a park or, headless, an interrupt.
    expect(machineCommandKinds.get('session.park')?.neverRefusedForBacklog).toBe(true)
    expect(machineCommandKinds.get('session.interrupt')?.neverRefusedForBacklog).toBe(true)
    expect(machineCommandKinds.get(SESSION_RUN_KIND)?.neverRefusedForBacklog).toBeFalsy()
    expect(machineCommandKinds.get(WORKTREE_FREE_KIND)?.neverRefusedForBacklog).toBeFalsy()
    expect(machineCommandKinds.get(SESSION_RUN_KIND)).toBeDefined()
    expect(machineCommandKinds.get(WORKTREE_FREE_KIND)).toBeDefined()
  })
  it('a session holds at most one open park: a loop of parks joins the open one', async () => {
    // A park is never refused for a full backlog, so its number is bounded by the session's
    // state instead: a second park while one is open stores nothing (orderPark).
    const f = await server()
    // A park is a command for the session's machine, which must be known.
    await assignHostMachine(f.store)
    const target = {
      sessionId: 'ses_park_loop' as SessionId,
      machineId: f.machine,
      durableLabel: 'podium-ses_park_loop',
    }
    const first = await orderPark(f.store, target)
    expect(first).toMatchObject({ kind: 'session.park', state: 'waiting' })
    for (let i = 0; i < 50; i++) {
      expect((await orderPark(f.store, target))?.id).toBe(first?.id)
    }
    expect(await openParkCommands(f.store, target.sessionId)).toEqual([first?.id])
    const waiting = await f.store.machineCommands.waitingCounts(
      f.machine,
      `session:${target.sessionId}`,
    )
    expect(waiting.partition).toBe(1)
  })

  it('a cancelled park is not joined: the next park is stored', async () => {
    const f = await server()
    await assignHostMachine(f.store)
    const target = {
      sessionId: 'ses_park_after_cancel' as SessionId,
      machineId: f.machine,
      durableLabel: 'podium-ses_park_after_cancel',
    }
    const first = await orderPark(f.store, target)
    await cancelMachineCommand(f.store, first!.id)
    const second = await orderPark(f.store, target)
    expect(second?.id).not.toBe(first?.id)
    expect(await openParkCommands(f.store, target.sessionId)).toEqual([second?.id])
  })
})

describe('a wake cancels the park', () => {
  it('a park still waiting on the server ends cancelled and is never sent', async () => {
    const f = await server()
    await connect(f)
    const sessionId = await bound(f)
    // Keep this park on the server; a connected current daemon takes it asynchronously.
    f.reg.gateway.detachDaemon(f.machine)
    expect(await f.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const [id] = await openParkCommands(f.store, sessionId)

    expect(await f.reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject(
      {
        ok: true,
      },
    )

    expect(await getMachineCommand(f.store, id!)).toMatchObject({ state: 'cancelled' })
    expect(await openParkCommands(f.store, sessionId)).toEqual([])
    const { sent } = await connect(f)
    expect(sent.some((m) => m.type === 'machineCommand' && m.id === id)).toBe(false)
  })

  it('a park already handed over is asked to cancel when the session wakes', async () => {
    const f = await server()
    await connect(f)
    const sessionId = await bound(f)
    f.reg.gateway.detachDaemon(f.machine)
    expect(await f.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const [id] = await openParkCommands(f.store, sessionId)
    // The fixture daemon states its mark on connecting (its own database id), so the park is
    // handed over to it.
    const { sent } = await connect(f, CURRENT_DAEMON_CAPS)
    await vi.waitFor(() =>
      expect(sent).toContainEqual(
        expect.objectContaining({ type: 'machineCommand', id, kind: 'session.park' }),
      ),
    )

    expect(await f.reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject(
      { ok: true },
    )

    // The daemon has it: the cancel is asked for and sent, and the daemon ends it cancelled. The
    // wake is a `session.run` command in the park's partition (POD-7680): the daemon runs it after
    // the park ended, and its start follows.
    await vi.waitFor(() =>
      expect(sent).toContainEqual(expect.objectContaining({ type: 'machineCommandCancel', id })),
    )
    await vi.waitFor(async () =>
      expect(await getMachineCommand(f.store, id!)).toMatchObject({ state: 'cancelled' }),
    )
    await vi.waitFor(() =>
      expect(sent.some((m) => m.type === 'spawn' && m.sessionId === sessionId)).toBe(true),
    )
  })
})

describe('an open park wins over the held list', () => {
  const running = (f: Server, sessionId: SessionId): HeldSessionEntry => {
    const s = f.reg.modules.sessions.sessions.get(sessionId)
    return {
      sessionId,
      durableLabel: s?.durableLabel ?? `podium-${sessionId}`,
      state: 'running',
      bind: { cwd: '/r', ...BIND },
    }
  }

  async function answer(f: Server, requestId: string | undefined, entry: HeldSessionEntry) {
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'machineSessionsHeld',
      requestId: requestId!,
      sessions: [entry],
      otherDurableLabels: [],
    } as never)
  }

  it('a running entry does not make the row running while its park is open', async () => {
    const f = await server()
    await connect(f, CURRENT_DAEMON_CAPS)
    const sessionId = await bound(f)
    expect(await f.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const entry = running(f, sessionId)

    const first = await connect(f, CURRENT_DAEMON_CAPS)
    await answer(f, first.requestId, entry)
    expect(await statusOf(f, sessionId)).toBe('hibernated')

    // With the park ended (here: cancelled; the daemon ends it at the cancel), the list rules again.
    for (const id of await openParkCommands(f.store, sessionId)) {
      await cancelMachineCommand(f.store, id)
    }
    const second = await connect(f, CURRENT_DAEMON_CAPS)
    // The daemon ends the cancelled park at its cancel; then its list rules.
    await vi.waitFor(async () => expect(await openParkCommands(f.store, sessionId)).toEqual([]))
    await answer(f, second.requestId, entry)
    expect(await statusOf(f, sessionId)).toBe('live')
  })

  it('a live durable label does not revive a row whose park is open', async () => {
    const f = await server()
    await connect(f, CURRENT_DAEMON_CAPS)
    const sessionId = await bound(f)
    expect(await f.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const label = running(f, sessionId).durableLabel

    const { requestId, sent } = await connect(f, CURRENT_DAEMON_CAPS)
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'machineSessionsHeld',
      requestId: requestId!,
      sessions: [],
      otherDurableLabels: [label],
    } as never)

    expect(await statusOf(f, sessionId)).toBe('hibernated')
    expect(sent.some((m) => m.type === 'reattach' && m.sessionId === sessionId)).toBe(false)
  })
})

describe('how a park ended', () => {
  const ended = (state: MachineCommandView['state']): MachineCommandView => ({
    id: 'park:ses_a:1',
    machineId: asMachineId('mch_a'),
    seq: 1,
    kind: 'session.park',
    partition: 'session:ses_a',
    body: { sessionId: 'ses_a', durableLabel: 'podium-ses_a' },
    onBehalfOf: null,
    state,
    reason: state === 'failed' ? 'the session’s process did not confirm its end' : null,
    result: { wasRunning: true },
    cancelRequested: false,
    handedOver: true,
    createdAt: 0,
    endedAt: 1,
  })

  it('logs a failed or unknown end with the session and the reason, and nothing else', async () => {
    const logs = captureLogs()
    try {
      await onParkEnded(ended('succeeded'))
      await onParkEnded(ended('cancelled'))
      expect(logs.text()).not.toContain('a park did not end')
      await onParkEnded(ended('failed'))
      await onParkEnded(ended('unknown'))
      const warned = logs.records.filter(
        (r) => r.msg === 'a park did not end the session’s process',
      )
      expect(warned.map((r) => [r.sessionId, r.state])).toEqual([
        ['ses_a', 'failed'],
        ['ses_a', 'unknown'],
      ])
      expect(warned[0]?.reason).toBe('the session’s process did not confirm its end')
    } finally {
      logs.restore()
    }
  })
})

describe('the cases the acceptance names (POD-7756)', () => {
  /** The daemon of this build confirms what it received, so the hand-over sends what waits. */
  async function received(f: Server) {
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'machineCommandsReceived',
      databaseId: 'park-test-daemon',
      epoch: 0,
      mark: 0,
    } as never)
  }

  const isPark = (id: string | undefined) =>
    expect.objectContaining({ type: 'machineCommand', id, kind: 'session.park' })

  it('a shell parked after its worktree was freed stores one park command and sends nothing', async () => {
    const f = await server()
    const { sent } = await connect(f)
    const sessionId = await bound(f, '/r', { shell: true })

    expect(await f.reg.modules.sessions.parkShellSession({ sessionId })).toEqual({ ok: true })

    expect(await statusOf(f, sessionId)).toBe('hibernated')
    expect(await openParkCommands(f.store, sessionId)).toHaveLength(1)
    expect(endingFrames(sent, sessionId)).toEqual([])
  })

  it.each([
    'hibernate',
    'shell park',
  ] as const)('a %s that rolls back after the row write stores neither the row nor the command', async (kind) => {
    const f = await server()
    const { sent } = await connect(f)
    const sessionId = await bound(f, '/r', { shell: kind === 'shell park' })

    await expect(
      f.store.transact(async () => {
        const parked =
          kind === 'hibernate'
            ? await f.reg.modules.sessions.hibernateSession({ sessionId })
            : await f.reg.modules.sessions.parkShellSession({ sessionId })
        expect(parked).toEqual({ ok: true })
        // Inside the unit of work the row and its command are written together.
        expect(await openParkCommands(f.store, sessionId)).toHaveLength(1)
        throw new Error('forced rollback')
      }),
    ).rejects.toThrow('forced rollback')

    expect(await openParkCommands(f.store, sessionId)).toEqual([])
    expect((await f.store.sessions.getSession(sessionId))?.status).toBe('live')
    expect(endingFrames(sent, sessionId)).toEqual([])
  })

  it('the refusals of a hibernate are unchanged and store no command', async () => {
    const f = await server()
    await connect(f)
    const noResume = await bound(f, '/r', { resume: false })
    expect(await f.reg.modules.sessions.hibernateSession({ sessionId: noResume })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('no resume ref'),
    })

    const busy = await bound(f)
    for (const phase of ['working', 'compacting'] as const) {
      const session = f.reg.modules.sessions.sessions.get(busy)!
      session.agentState = { ...(session.agentState ?? {}), phase } as never
      expect(await f.reg.modules.sessions.hibernateSession({ sessionId: busy })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('agent is working'),
      })
    }
    f.reg.modules.sessions.sessions.get(busy)!.agentState = undefined

    const parked = await bound(f)
    expect(await f.reg.modules.sessions.hibernateSession({ sessionId: parked })).toEqual({
      ok: true,
    })
    expect(await f.reg.modules.sessions.hibernateSession({ sessionId: parked })).toEqual({
      ok: false,
      reason: 'not running',
    })

    expect(await openParkCommands(f.store, noResume)).toEqual([])
    expect(await openParkCommands(f.store, busy)).toEqual([])
    // The one park that went through, and none for the refused second click.
    expect(await openParkCommands(f.store, parked)).toHaveLength(1)
    expect(await statusOf(f, noResume)).toBe('live')
    expect(await statusOf(f, busy)).toBe('live')
  })

  it('offline, then a connect reporting the process running: the row stays parked and the park is handed over', async () => {
    const f = await server()
    await connect(f)
    const sessionId = await bound(f)
    const label = f.reg.modules.sessions.sessions.get(sessionId)?.durableLabel
    f.reg.gateway.detachDaemon(f.machine)

    expect(await f.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const [id] = await openParkCommands(f.store, sessionId)

    const { sent, requestId } = await connect(f, CURRENT_DAEMON_CAPS)
    await f.reg.gateway.routeDaemonFrame(f.machine, {
      type: 'machineSessionsHeld',
      requestId: requestId!,
      sessions: [
        {
          sessionId,
          durableLabel: label ?? `podium-${sessionId}`,
          state: 'running',
          bind: { cwd: '/r', ...BIND },
        },
      ],
      otherDurableLabels: [],
    } as never)
    await received(f)

    await vi.waitFor(() => expect(sent).toContainEqual(isPark(id)))
    expect(await statusOf(f, sessionId)).toBe('hibernated')
    expect((await f.store.sessions.getSession(sessionId))?.status).toBe('hibernated')
    expect(sent.some((m) => m.type === 'reattach' && m.sessionId === sessionId)).toBe(false)
    expect(endingFrames(sent, sessionId)).toEqual([])
  })

  it('a park ordered while the machine is offline survives a server restart and is handed over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-park-restart-'))
    directories.push(dir)
    const file = join(dir, 'podium.db')
    const before = await server(file)
    await connect(before)
    const sessionId = await bound(before)
    before.reg.gateway.detachDaemon(before.machine)
    expect(await before.reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const [id] = await openParkCommands(before.store, sessionId)
    expect(id).toBeDefined()
    registries.splice(registries.indexOf(before.reg), 1)
    await before.reg.dispose()

    const after = await server(file, { repo: false, machineId: before.machine })
    expect(await statusOf(after, sessionId)).toBe('hibernated')
    expect(await openParkCommands(after.store, sessionId)).toEqual([id])
    const { sent } = await connect(after, CURRENT_DAEMON_CAPS)
    await received(after)

    await vi.waitFor(() => expect(sent).toContainEqual(isPark(id)))
    expect(endingFrames(sent, sessionId)).toEqual([])
  })
})
