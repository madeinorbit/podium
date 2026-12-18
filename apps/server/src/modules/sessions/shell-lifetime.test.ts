import { CLIENT_WIRE_VERSION } from '@podium/protocol'
/**
 * SHELL LIFETIME TRIGGERS (POD-4435): the tab-release edge and the
 * issue-close / worktree-free upgrade, against a real registry.
 *
 * - releaseShellTab kills an untouched shell and keeps a touched one;
 * - stopSession parks a shell; the confirmed worktree free tombstones an untouched,
 *   unheld shell whose owner is gone, and keeps touched shells;
 * - the tabRelease client frame forwards through client control with the same
 *   attach-grade authorization (silence otherwise).
 */

import { asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientConn } from '../../gateway/client-registry'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { testClientPrincipal } from '../../test-support/client-principal'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { endCommandAsMachine, openFreeCommands } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { openParkCommands } from '../../test-support/park-commands'
import { reportPersonTyped } from '../../test-support/session-activity'
import { runStarted } from '../../test-support/session-run'
import { SessionClientControl } from './client-control'
import type { SessionInbox } from './inbox'
import type { SessionLifecycle } from './lifecycle'
import type { Session } from './session'

const registries: SessionRegistry[] = []

afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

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
  await attachHostDaemon(reg, (m) => daemon.push(m))
  await reg.sessionStore.repos.addRepo(
    '/r',
    reg.sessionStore.hostMachine!.id,
    'git@github.com:example/r.git',
  )
  return { reg, daemon }
}

function lifecycleOf(reg: SessionRegistry): SessionLifecycle {
  return reg.live.sessions as unknown as SessionLifecycle
}

function liveSession(reg: SessionRegistry, sessionId: SessionId): Session {
  const session = lifecycleOf(reg).sessions.get(sessionId)
  if (!session) throw new Error(`no live session ${sessionId}`)
  return session
}

function stubClient(id: string): ClientConn & { sent: ServerMessage[] } {
  const sent: ServerMessage[] = []
  return {
    id,
    principal: testClientPrincipal(id),
    send: (m: ServerMessage) => sent.push(m),
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    viewports: new Map(),
    attached: new Set(),
    caps: new Set(),
    wireVersion: CLIENT_WIRE_VERSION,
    transcriptSubs: new Set(),
    visible: true,
    viewVisible: new Set(),
    focused: null,
    viewModes: {},
    sent,
  }
}

/**
 * A person typed a command line into the shell: the client attaches (first attach becomes
 * controller) and the daemon reports the input (POD-7679).
 */
async function typeInto(reg: SessionRegistry, sessionId: SessionId, clientId: string) {
  liveSession(reg, sessionId).terminal.attachClient(stubClient(clientId) as ClientConn)
  await reportPersonTyped(reg, sessionId, { submitted: true })
}

async function liveIds(reg: SessionRegistry): Promise<SessionId[]> {
  return (await reg.live.sessions.listSessions(undefined, 'rpc')).map((s) => s.sessionId)
}

describe('releaseShellTab (tab-release trigger)', () => {
  it('kills an untouched shell: the row is tombstoned, not parked', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)

    await lifecycleOf(reg).releaseShellTab(sessionId, 'c-reporter')

    expect((await reg.sessionStore.sessions.getSession(sessionId))?.deletedAt).toBeTruthy()
    // The resident copy goes once the follower read the tombstone (POD-8066).
    await vi.waitFor(async () => expect(await liveIds(reg)).not.toContain(sessionId))
  })

  it('keeps a touched shell live, with its scrollback intact', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    await typeInto(reg, sessionId, 'c-typer')

    await lifecycleOf(reg).releaseShellTab(sessionId, 'c-reporter')

    expect(await liveIds(reg)).toContain(sessionId)
    expect(liveSession(reg, sessionId).status).not.toBe('hibernated')
  })

  it('keeps an untouched shell another client still holds: no cross-client kill', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const holder = stubClient('c-holder')
    holder.viewVisible.add(sessionId)
    lifecycleOf(reg).clients.add(holder as ClientConn)

    await lifecycleOf(reg).releaseShellTab(sessionId, 'c-reporter')

    expect(await liveIds(reg)).toContain(sessionId)
  })

  it('ignores non-shell sessions and unknown ids', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)

    await lifecycleOf(reg).releaseShellTab(sessionId, 'c-reporter')
    await lifecycleOf(reg).releaseShellTab(asSessionId('nope'), 'c-reporter')

    expect(await liveIds(reg)).toContain(sessionId)
  })
})

describe('stopSession shell upgrade (issue-close / worktree-free trigger)', () => {
  it('tombstones an untouched, unheld shell after its closed issue’s worktree is freed', async () => {
    const { reg } = await makeRegistry()
    const issue = await reg.services.issues.crud.create(
      reg.services.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Closed work',
        startNow: false,
      },
    )
    await reg.services.issues.crud.update(
      reg.services.issues.reports.store.serverWriter,
      issue.id,
      {
        stage: 'done',
        worktreePath: '/r/.worktrees/closed',
        branch: 'issue/closed',
      },
    )
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/.worktrees/closed',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)

    // Complete the spawned shell's run before testing its park and the subsequent free.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'bash',
      cwd: '/r/.worktrees/closed',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })

    const r = await reg.live.issueSessionLifecycle.stopSession({ sessionId })

    expect(r.ok).toBe(true)
    expect((await reg.sessionStore.sessions.getSession(sessionId))?.status).toBe('hibernated')
    const parks = await openParkCommands(reg.sessionStore, sessionId)
    expect(parks).toHaveLength(1)
    expect(await openFreeCommands(reg.sessionStore)).toEqual([])
    await endCommandAsMachine(reg.sessionStore, parks[0]!, { state: 'succeeded' })
    const frees = await openFreeCommands(reg.sessionStore)
    expect(frees).toHaveLength(1)
    await endCommandAsMachine(reg.sessionStore, frees[0]!, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/closed' },
    })
    expect((await reg.sessionStore.sessions.getSession(sessionId))?.deletedAt).toBeTruthy()
    await reg.sessionFollower.catchUp(sessionId)
    expect(await liveIds(reg)).not.toContain(sessionId)
  })

  it('still parks a touched shell on a closed issue', async () => {
    const { reg } = await makeRegistry()
    const issue = await reg.services.issues.crud.create(
      reg.services.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Closed work',
        startNow: false,
      },
    )
    await reg.services.issues.crud.update(
      reg.services.issues.reports.store.serverWriter,
      issue.id,
      {
        stage: 'done',
      },
    )
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await typeInto(reg, sessionId, 'c-typer')

    const r = await reg.live.issueSessionLifecycle.stopSession({ sessionId })

    expect(r.ok).toBe(true)
    expect((await reg.sessionStore.sessions.getSession(sessionId))?.status).toBe('hibernated')
    await reg.sessionFollower.catchUp(sessionId)
    const meta = (await reg.live.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(meta?.status).toBe('hibernated')
  })

  it('still parks an untouched shell whose issue is open (owner not gone)', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)

    const r = await reg.live.issueSessionLifecycle.stopSession({ sessionId })

    expect(r.ok).toBe(true)
    expect((await reg.sessionStore.sessions.getSession(sessionId))?.status).toBe('hibernated')
    await reg.sessionFollower.catchUp(sessionId)
    const meta = (await reg.live.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(meta?.status).toBe('hibernated')
  })
})

describe('tabRelease client frame', () => {
  function control(
    session: Session,
    onTabRelease: (sessionId: SessionId, reporterClientId: string) => void,
  ): { ctl: SessionClientControl; client: ClientConn & { sent: ServerMessage[] } } {
    const sessions = new Map([[session.sessionId, session]])
    const client = stubClient('c1')
    const ctl = new SessionClientControl({
      sessions,
      follows: { follow: vi.fn(), unfollow: vi.fn() },
      state: { replayDrafts: vi.fn(), handleDraftEdit: vi.fn() } as never,
      inbox: {} as SessionInbox as never,
      browserOpen: { submitCallback: vi.fn(), dismiss: vi.fn() } as never,
      mutate: () => {},
      broadcastSessions: vi.fn(),
      pushPriorities: vi.fn(),
      setDraft: vi.fn(),
      editDraft: vi.fn(),
      sessionOwner: async () => ({ owner: await firstAdminMemberId(), grants: [] }),
      machineUseFor: async () => 'granted' as const,
      onTabRelease: (sessionId, reporterClientId) => onTabRelease(sessionId, reporterClientId),
    })
    return { ctl, client }
  }

  it('forwards an authorized release to the policy trigger', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const seen: { sessionId: SessionId; reporter: string }[] = []
    const { ctl, client } = control(liveSession(reg, sessionId), (id, reporter) =>
      seen.push({ sessionId: id, reporter }),
    )

    await ctl.onFrame(client.principal, client, { type: 'tabRelease', sessionId })

    expect(seen).toEqual([{ sessionId, reporter: 'c1' }])
    expect(client.sent).toEqual([])
  })

  it('stays silent for a session the caller cannot see', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const seen: SessionId[] = []
    const sessions = new Map([[sessionId, liveSession(reg, sessionId)]])
    const client = stubClient('c1')
    const ctl = new SessionClientControl({
      sessions,
      follows: { follow: vi.fn(), unfollow: vi.fn() },
      state: { replayDrafts: vi.fn(), handleDraftEdit: vi.fn() } as never,
      inbox: {} as SessionInbox as never,
      browserOpen: { submitCallback: vi.fn(), dismiss: vi.fn() } as never,
      mutate: () => {},
      broadcastSessions: vi.fn(),
      pushPriorities: vi.fn(),
      setDraft: vi.fn(),
      editDraft: vi.fn(),
      // No resolvable owner: absent and invisible share one denial.
      sessionOwner: async () => undefined,
      machineUseFor: async () => 'granted' as const,
      onTabRelease: (id) => {
        seen.push(id)
      },
    })

    await ctl.onFrame(client.principal, client, { type: 'tabRelease', sessionId })

    expect(seen).toEqual([])
    expect(client.sent).toEqual([])
  })
})
