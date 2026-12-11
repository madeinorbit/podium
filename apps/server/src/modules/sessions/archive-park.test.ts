import { clientSessionViews } from '../../test-support/session-views'
/**
 * Archive stops the session process (POD-108): setArchived parks a running
 * session (one `session.park` command stored with the row, POD-7756; status
 * hibernated/exited, resume ref kept) instead of being pure metadata, and
 * attachDaemon parks legacy archived-but-live rows.
 */

import { firstAdminMemberId, type SessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { settleLocalRefresh } from '../../test-support/local-refresh'
import { openTestStore } from '../../test-support/open-test-store'
import { openParkCommands } from '../../test-support/park-commands'
import { sessionColumns } from '../../test-support/session-columns'
import { runStarted } from '../../test-support/session-run'

const registries: SessionRegistry[] = []

afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

async function makeRegistry(
  confirmed = true,
): Promise<{ reg: SessionRegistry; daemon: ControlMessage[] }> {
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
    if (m.type === 'runtimeLifecycleRequest')
      void reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'runtimeLifecycleResult',
        requestId: m.requestId,
        sessionId: m.sessionId,
        result: confirmed ? { ok: true, retirement: 'confirmed' } : { ok: true },
      })
  })
  return { reg, daemon }
}

async function bindLive(
  reg: SessionRegistry,
  sessionId: SessionId,
  cwd: string,
  opts: { resume?: boolean } = {},
): Promise<void> {
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd,
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  if (opts.resume !== false) {
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-1' },
    })
  }
}

async function meta(reg: SessionRegistry, sessionId: SessionId) {
  return (await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)
}

describe('archive parks the session process [POD-108]', () => {
  it('archiving a live resumable session hibernates it and orders its park', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    await reg.modules.sessions.markSessionRead(
      reg.modules.sessions.serverWriter,
      firstAdminMemberId(),
      sessionId,
    )
    expect((await meta(reg, sessionId))?.status).toBe('live')

    // POD-7843: the local feed only rechecks attribution this process actually holds.
    await reg.modules.issues.gitWorkflow.projectSessionGitActivity(sessionId, {
      touched: ['README.md'],
    })
    const gitCleanup = vi.spyOn(reg.modules.issues.gitWorkflow, 'onSessionRemovedOrArchived')
    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: true,
    })
    await settleLocalRefresh(reg.sessionStore)
    // POD-7292: a completed NOTIFY send can precede this process's LISTEN delivery.
    await vi.waitFor(() => expect(gitCleanup).toHaveBeenCalledWith(sessionId), {
      timeout: 5_000,
    })

    const m = await meta(reg, sessionId)
    expect(m?.archived).toBe(true)
    expect(m?.status).toBe('hibernated')
    expect(m?.stoppedAt).toBeTruthy()
    expect(m?.stopReason).toBe('parent')
    // Cold resume stays possible: the resume ref survives the park.
    expect(m?.resume).toEqual({ kind: 'claude-session', value: 'native-1' })
    // Archiving is the acknowledgment — the park must not resurface it unread.
    expect(m?.unread).toBe(false)
    // One park command, and no stop request or kill frame on the link.
    expect(await openParkCommands(reg.sessionStore, sessionId)).toHaveLength(1)
    expect(
      daemon.some(
        (c) =>
          (c.type === 'runtimeLifecycleRequest' || c.type === 'kill') && c.sessionId === sessionId,
      ),
    ).toBe(false)
  })

  it('archiving a live session without a resume ref marks it exited', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r', { resume: false })

    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: true,
    })

    expect((await meta(reg, sessionId))?.status).toBe('exited')
    expect(await openParkCommands(reg.sessionStore, sessionId)).toHaveLength(1)
  })

  it('archiving an already-parked session orders no second park', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    const r = await reg.modules.sessions.hibernateSession({ sessionId })
    expect(r.ok).toBe(true)
    expect(await openParkCommands(reg.sessionStore, sessionId)).toHaveLength(1)

    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: true,
    })

    expect((await meta(reg, sessionId))?.status).toBe('hibernated')
    expect(await openParkCommands(reg.sessionStore, sessionId)).toHaveLength(1)
  })

  it('unarchiving does not resurrect the process', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: true,
    })
    const spawnsBefore = daemon.filter((c) => c.type === 'spawn').length

    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: false,
    })

    const m = await meta(reg, sessionId)
    expect(m?.archived).toBe(false)
    expect(m?.status).toBe('hibernated')
    expect(daemon.filter((c) => c.type === 'spawn').length).toBe(spawnsBefore)
  })

  it('refuses to resurrect an archived session even when its resume ref survives', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    await sessionColumns(reg).setArchived(reg.modules.sessions.serverWriter, {
      sessionId,
      archived: true,
    })
    const spawnsBefore = daemon.filter((c) => c.type === 'spawn').length

    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toEqual({
      ok: false,
      reason: 'session is archived',
    })
    expect(await meta(reg, sessionId)).toMatchObject({ archived: true, status: 'hibernated' })
    expect(daemon.filter((c) => c.type === 'spawn')).toHaveLength(spawnsBefore)
  })

  it('attachDaemon parks legacy archived-but-live rows instead of reattaching', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    // Simulate a row archived before archive learned to kill: the flag is set
    // but the status is still live (17 such rows existed on the origin host).
    const internals = reg.modules.sessions as unknown as {
      sessions: Map<string, { archived: boolean }>
    }
    const row = internals.sessions.get(sessionId)
    if (!row) throw new Error('session row missing')
    row.archived = true
    expect((await meta(reg, sessionId))?.status).toBe('live')

    const reattached: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => {
      daemon.push(m)
      reattached.push(m)
    })

    const m = await meta(reg, sessionId)
    expect(m?.status).toBe('hibernated')
    expect(m?.resume).toEqual({ kind: 'claude-session', value: 'native-1' })
    expect(await openParkCommands(reg.sessionStore, sessionId)).toHaveLength(1)
    expect(reattached.some((c) => c.type === 'reattach' && c.sessionId === sessionId)).toBe(false)
  })

  it('permanent removal clears issue-owned session attribution', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await reg.modules.issues.gitWorkflow.projectSessionGitActivity(sessionId, {
      touched: ['README.md'],
    })
    const gitCleanup = vi.spyOn(reg.modules.issues.gitWorkflow, 'onSessionRemovedOrArchived')

    await reg.modules.sessions.killSession(reg.modules.sessions.serverWriter, { sessionId })
    await settleLocalRefresh(reg.sessionStore)

    // POD-7292: await the cleanup itself, including a notification still in transit.
    await vi.waitFor(() => expect(gitCleanup).toHaveBeenCalledWith(sessionId), {
      timeout: 5_000,
    })
    expect(await meta(reg, sessionId)).toBeUndefined()
  })
})

it('a kill answers after its commit: the tombstone, its saved exit and one session.remove (POD-8066)', async () => {
  const { reg, daemon } = await makeRegistry(false)
  const { sessionId } = await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/r' })
  await runStarted(reg, sessionId)
  const sentBefore = daemon.length
  await reg.sessionStore.transact(() =>
    reg.modules.sessions.killSession(reg.modules.sessions.serverWriter, { sessionId }),
  )
  expect(
    (await reg.sessionStore.sessions.loadDeletedSessions()).some((row) => row.id === sessionId),
  ).toBe(true)
  // The resident copy goes after the commit: the follower's reaction to the tombstone.
  await vi.waitFor(async () => expect(await meta(reg, sessionId)).toBeUndefined())
  // Nothing is asked of the machine in the request: no lifecycle request, no frame.
  expect(daemon.slice(sentBefore).filter((m) => m.type === 'runtimeLifecycleRequest')).toEqual([])
  const removals = await reg.sessionStore.machineCommands.openAllOfKindInPartition(
    `session:${sessionId}`,
    'session.remove',
  )
  expect(removals).toHaveLength(1)
  expect(JSON.parse(removals[0]!.bodyJson)).toMatchObject({
    sessionId,
    retire: { retiredAt: expect.any(String) },
  })
  expect(
    await reg.sessionStore.events.listEventsSince(0, {
      kinds: ['session.exited'],
      subject: sessionId,
    }),
  ).toHaveLength(1)
})
