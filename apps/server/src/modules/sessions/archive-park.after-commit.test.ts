/**
 * AN ARCHIVE'S PARK IS STORED WITH THE ARCHIVE (POD-6349, POD-7756).
 *
 * `sessions.setArchived` parks a running session: the row flips to hibernated
 * (or exited) and one `session.park` machine command is stored for its machine,
 * in the same transaction. Nothing is sent from inside the unit of work and
 * nothing waits for the machine. These tests open the unit of work themselves,
 * the way the sync entry point does:
 *
 *  - a rollback stores no park and leaves the agent running;
 *  - a commit stores exactly one park, and no stop request or kill frame;
 *  - an archived, parked row over a live process with no open park (a row
 *    parked before this change) gets one from the machine's held list.
 */

import { firstAdminMemberId, type SessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { openParkCommands } from '../../test-support/park-commands'
import { sessionColumns } from '../../test-support/session-columns'
import { runStarted } from '../../test-support/session-run'
import { clientSessionViews } from '../../test-support/session-views'
import { cancelMachineCommand } from '../machine-commands'

const registries: SessionRegistry[] = []

afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

/** The id of the held-sessions request the connect sent (POD-7684). */
function heldRequest(daemon: readonly ControlMessage[]): string {
  const request = daemon.find((m) => m.type === 'machineSessionsHeldRequest')
  if (!request || request.type !== 'machineSessionsHeldRequest') throw new Error('no request')
  return request.requestId
}

async function makeRegistry(): Promise<{ reg: SessionRegistry; daemon: ControlMessage[] }> {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'test-host',
    hostname: 'test-host',
    tokenHash: 'test',
    ownerUserId: await firstAdminMemberId(store),
    assignment: { server: true, agentExecution: true },
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  await attachHostDaemon(reg, (m) => {
    daemon.push(m)
  })
  return { reg, daemon }
}

async function liveResumable(reg: SessionRegistry): Promise<SessionId> {
  const { sessionId } = await reg.modules.sessions.createSession({
    agentKind: 'claude-code',
    cwd: '/r',
  })
  const machine = reg.sessionStore.hostMachine!.id
  await runStarted(reg, sessionId)
  await reg.gateway.routeDaemonFrame(machine, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/r',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await reg.gateway.routeDaemonFrame(machine, {
    type: 'sessionResumeRef',
    sessionId,
    resume: { kind: 'claude-session', value: 'native-1' },
  })
  return sessionId
}

/** Anything on the link that would end the process: none, since the park is a stored command. */
const stopsFor = (daemon: ControlMessage[], sessionId: SessionId) =>
  daemon.filter(
    (m) => (m.type === 'runtimeLifecycleRequest' || m.type === 'kill') && m.sessionId === sessionId,
  )

const parksOf = (reg: SessionRegistry, sessionId: SessionId) =>
  openParkCommands(reg.sessionStore, sessionId)

async function meta(reg: SessionRegistry, sessionId: SessionId) {
  return (await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)
}

describe('archive park is stored with the archive (POD-6349, POD-7756)', () => {
  it('a rolled-back archive stores no park and leaves the agent running', async () => {
    const { reg, daemon } = await makeRegistry()
    const sessionId = await liveResumable(reg)

    await expect(
      reg.sessionStore.transact(async () => {
        await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
          sessionId,
          archived: true,
        })
        throw new Error('forced rollback')
      }),
    ).rejects.toThrow('forced rollback')
    // Give a stray effect every chance to fire before asserting it did not.
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(stopsFor(daemon, sessionId)).toHaveLength(0)
    expect(await parksOf(reg, sessionId)).toHaveLength(0)
    expect(await meta(reg, sessionId)).toMatchObject({ archived: false, status: 'live' })
  })

  it('a committed archive stores exactly one park in its own transaction', async () => {
    const { reg, daemon } = await makeRegistry()
    const sessionId = await liveResumable(reg)

    let parksInsideTheUnitOfWork = -1
    await reg.sessionStore.transact(async () => {
      await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
        sessionId,
        archived: true,
      })
      parksInsideTheUnitOfWork = (await parksOf(reg, sessionId)).length
    })

    expect(parksInsideTheUnitOfWork).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await parksOf(reg, sessionId)).toHaveLength(1)
    expect(stopsFor(daemon, sessionId)).toHaveLength(0)
    expect(await meta(reg, sessionId)).toMatchObject({ archived: true, status: 'hibernated' })
  })

  it('an issue archive inside a unit of work orders the park of its member sessions', async () => {
    const { reg, daemon } = await makeRegistry()
    await reg.sessionStore.repos.addRepo('/r', reg.sessionStore.hostMachine!.id)
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'archived',
        startNow: false,
      },
    )
    const sessionId = await liveResumable(reg)
    await sessionColumns(reg).setSessionIssueId(
      reg.modules.sessions.serverWriter,
      sessionId,
      issue.id,
    )

    await reg.sessionStore.transact(async () => {
      await reg.modules.issues.attention.archive(
        reg.modules.issues.reports.store.serverWriter,
        issue.id,
      )
    })

    expect(await parksOf(reg, sessionId)).toHaveLength(1)
    expect(stopsFor(daemon, sessionId)).toHaveLength(0)
    // The archive and its park are row writes (POD-8156): the follower drops the parked copy.
    await reg.sessionFollower.catchUp(sessionId)
    expect(await meta(reg, sessionId)).toMatchObject({ archived: true, status: 'hibernated' })
  })

  it('the held list orders a park for an archived parked row whose process still runs', async () => {
    const { reg, daemon } = await makeRegistry()
    const sessionId = await liveResumable(reg)
    // A row parked before parks were commands: archived, parked, no open park,
    // and the machine still runs the agent.
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: true,
    })
    for (const id of await parksOf(reg, sessionId)) {
      await cancelMachineCommand(reg.sessionStore, id)
    }
    // A handed-over park ends only when this fixture daemon reports the cancellation.
    await vi.waitFor(async () => expect(await parksOf(reg, sessionId)).toHaveLength(0))
    const requestId = heldRequest(daemon)
    daemon.length = 0

    // The daemon's list after the connect: it holds no session, and the label still lives.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId,
      sessions: [],
      otherDurableLabels: [`podium-${sessionId}`],
    })

    await vi.waitFor(async () => expect(await parksOf(reg, sessionId)).toHaveLength(1))
    // Archive means stopped: the row is not revived and nothing reattaches it.
    expect(daemon.some((m) => m.type === 'reattach' && m.sessionId === sessionId)).toBe(false)
    expect(await meta(reg, sessionId)).toMatchObject({ archived: true, status: 'hibernated' })

    // Every later connect reports the same while that park is open: still one park, not one per
    // connect (POD-7756).
    const [open] = await parksOf(reg, sessionId)
    for (let connect = 0; connect < 2; connect++) {
      const again: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => {
        again.push(m)
      })
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'machineSessionsHeld',
        requestId: heldRequest(again),
        sessions: [],
        otherDurableLabels: [`podium-${sessionId}`],
      })
    }
    expect(await parksOf(reg, sessionId)).toEqual([open])
  })

  it('the held list leaves an archived parked row alone when its process is gone', async () => {
    const { reg, daemon } = await makeRegistry()
    const sessionId = await liveResumable(reg)
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: true,
    })
    for (const id of await parksOf(reg, sessionId)) {
      await cancelMachineCommand(reg.sessionStore, id)
    }
    await vi.waitFor(async () => expect(await parksOf(reg, sessionId)).toHaveLength(0))
    const requestId = heldRequest(daemon)
    daemon.length = 0

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId,
      sessions: [],
      otherDurableLabels: [],
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(stopsFor(daemon, sessionId)).toHaveLength(0)
    expect(await parksOf(reg, sessionId)).toHaveLength(0)
  })
})
