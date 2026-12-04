import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { postureNotices, sessionModeReadout } from '@podium/client-core/values'
import {
  type AgentPhase,
  type AgentRuntimeState,
  actorAgent,
  actorUser,
  agentCapabilityRejection,
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type MachineAccessWire,
  machineAccessRowId,
  resolveTelegramPrincipal,
  type SessionId,
  type SessionMeta,
} from '@podium/model'
import {
  asDelegationRef,
  CAP_REPO_ROOT_CHECK,
  CAP_SESSION_ACCESS,
  CLIENT_WIRE_VERSION,
  DriverSelectedMessage,
  type ServerMessage,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
} from '@podium/protocol/daemon'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createJobKinds } from './modules/jobs/kinds'
import { defineAttentionPushJob } from './modules/notify/attention-push-job'
import { memberFacts } from './store/fixtures/test-support'
import { runJobNow } from './test-support/jobs'
import { messageTestWriter, messageTestWriters } from './test-support/message-writer'
import { testStoreRecords } from './test-support/record-writer'
import { clientSessionViews } from './test-support/session-views'

/** Every durable session row names a machine (POD-318) — there is no column default. */
const TEST_MACHINE = asMachineId('machine-under-test')

import { fixtureWriteScope } from '@podium/sync/testing'
import { userCommandPrincipal } from './command-principal'
import { feedPrincipalOf } from './gateway/client-principal'
import { CredentialHealth } from './modules/credentials/health'
import { cancelMachineCommand } from './modules/machine-commands'
import { REPO_ROOT_UNCHECKED } from './modules/machines/refused-send'
import { MessageDeliveryService } from './modules/messages/service'
import { sessionCommandCtx } from './modules/sessions/command-ctx'
import { dispatchSessionCommand } from './modules/sessions/command-plane'
import { SessionRuntimeGateway } from './modules/sessions/runtime-gateway'
import { ShippingService } from './modules/shipping/service'
import { SessionRegistry } from './relay'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionRow } from './store'
import { SessionStore } from './store'
import { permissiveFixturePrincipalAsync } from './test-support/capabilities'
import { captureLogs } from './test-support/capture-logs'
import { attachTestClient } from './test-support/client-transport'
import { attachDaemonWithInventory, fixtureInventory } from './test-support/daemon-inventory'
import { assignHostMachine, attachHostDaemon } from './test-support/host-daemon'
import { reportToServer, TEST_DAEMON_DATABASE_ID } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { openParkCommands } from './test-support/park-commands'
import { relayFeed } from './test-support/relay-feed'
import { seedRows } from './test-support/seed-rows'
import {
  type ProcessStartFrame,
  runEnded,
  runningSessionRuns,
  runStarted,
  started,
} from './test-support/session-run'

// POD-518: every mkdtemp in this file is tracked and removed when the file's
// tests finish, so a suite run leaves nothing behind in tmp.
const tmpDirs: string[] = []
function trackTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

function sink() {
  const sent: ServerMessage[] = []
  return { send: (m: ServerMessage) => sent.push(m), sent }
}

it('serves after hydration while recovery passes run, then drains them before disposal', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const passes = [
    vi.spyOn(SessionRuntimeGateway.prototype, 'replayBoardProjection').mockReturnValue(held),
    vi.spyOn(ShippingService.prototype, 'reconcile').mockReturnValue(held),
    vi.spyOn(CredentialHealth.prototype, 'checkExpiry').mockReturnValue(held),
  ]
  const store = await openTestStore(':memory:')
  let registry: SessionRegistry | undefined
  let failure: unknown
  const creating = SessionRegistry.create(store, undefined, { instanceId: 'startup-ownership' })
    .then((value) => {
      registry = value
    })
    .catch((error: unknown) => {
      failure = error
    })
  let disposal: Promise<void> | undefined
  try {
    await vi.waitFor(
      () => {
        expect(failure).toBeUndefined()
        expect(registry).toBeDefined()
      },
      { timeout: 5000 },
    )
    for (const pass of passes) expect(pass).toHaveBeenCalledTimes(1)
    let disposed = false
    disposal = registry!.dispose().then(() => {
      disposed = true
    })
    await Promise.resolve()
    expect(disposed).toBe(false)
    release()
    await disposal
    expect(disposed).toBe(true)
  } finally {
    release()
    await creating
    await (disposal ?? registry?.dispose())
    for (const pass of passes) pass.mockRestore()
    await store.close()
  }
})

async function attachCurrent(
  reg: SessionRegistry,
  send: (message: ServerMessage) => void,
): Promise<string> {
  let bootstrapped = false
  const id = attachTestClient(reg.clientGateway, send)
  await reg.clientGateway.routeClientFrame(id, {
    type: 'hello',
    caps: ['sync.http.v1'],
    clientId: id,
    viewport: { cols: 80, rows: 24, dpr: 1 },
    wireVersion: CLIENT_WIRE_VERSION,
  })
  // Saved data comes on the app's `/feed` socket (POD-7769).
  relayFeed(reg).attach((message) => {
    send(message)
    if (message.type === 'feedResume') bootstrapped = true
  })
  await vi.waitFor(() => expect(bootstrapped).toBe(true))
  return id
}

function feedValues(sent: ServerMessage[], entity: string): unknown[] {
  return sent
    .flatMap((message) => (message.type === 'feedDelta' ? message.changes : []))
    .filter((change) => change.entity === entity && change.op === 'upsert')
    .map((change) => change.value)
}
const G = { cols: 80, rows: 24 }
const bind = (sessionId: SessionId) =>
  ({
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/',
    agentKind: 'claude-code',
    geometry: G,
  }) as const

/** Auto-continue's 'continue' as typed: inside the short frame (POD-4868). */
const CONTINUE_IN_SHORT_FRAME = expect.stringMatching(
  /^\[podium message (msg_\S+) · from system:auto-continue · to your session\]\ncontinue\n\[end podium message \1\]$/,
)

/** End the session's open park commands (POD-7756): cancelled, as if the machine had run them. */
async function endParks(reg: SessionRegistry, sessionId: SessionId): Promise<void> {
  for (const id of await openParkCommands(reg.sessionStore, sessionId)) {
    await cancelMachineCommand(reg.sessionStore, id)
  }
}

/** The id of the held-sessions request a connect sent (POD-7684). */
function heldRequestOf(sent: readonly ControlMessage[]): string {
  const request = sent.find((m) => m.type === 'machineSessionsHeldRequest')
  if (!request || request.type !== 'machineSessionsHeldRequest') throw new Error('no request')
  return request.requestId
}

describe('SessionRegistry', () => {
  it('serves recovery reads from a query-only store without mutating durable state', async () => {
    const file = join(trackTmp('podium-recovery-only-'), 'podium.db')
    const nativeId = 'subagent-under-test'
    const stalePath = '/project/subagents/stale-name.jsonl'
    const seeded = await SessionStore.open(file, { id: TEST_MACHINE })
    const seededRegistry = await SessionRegistry.create(seeded, undefined, { instanceId: 'seed' })
    await attachHostDaemon(seededRegistry)
    const { sessionId } = await seededRegistry.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/project',
    })
    await runStarted(seededRegistry, sessionId)
    await seeded.conversations.registry.ensure({
      machineId: TEST_MACHINE,
      nativeId,
      providerId: 'codex',
      path: stalePath,
    })
    expect(await seeded.conversations.registry.segmentPath(TEST_MACHINE, nativeId)).toBe(stalePath)
    await seededRegistry.dispose()
    await seeded.close()

    const queryOnly = await SessionStore.open(file, { id: TEST_MACHINE }, { queryOnly: true })
    expect(await queryOnly.sessions.getSession(sessionId)).toBeDefined()
    const recovery = await SessionRegistry.create(queryOnly, undefined, {
      instanceId: 'recovery-only',
      recoveryOnly: true,
    })
    expect(await queryOnly.conversations.registry.segmentPath(TEST_MACHINE, nativeId)).toBe(
      stalePath,
    )
    expect(await recovery.modules.sessions.listSessions(undefined, 'rpc')).toEqual([
      expect.objectContaining({ sessionId }),
    ])
    // Reads remain available, while recovery may not repair or mutate the row.
    await expect(
      queryOnly.sessions.markSessionRead(
        fixtureWriteScope(),
        await firstAdminMemberId(queryOnly),
        sessionId,
        new Date().toISOString(),
      ),
    ).rejects.toThrow()
    expect(
      await queryOnly.sessions.getReadAt(await firstAdminMemberId(queryOnly), sessionId),
    ).toBeNull()
    await recovery.dispose()
    await queryOnly.close()
  })

  it('create spawns via the daemon and lists the session as starting', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({
        type: 'spawn',
        sessionId,
        agentKind: 'claude-code',
        cwd: '/proj',
        binding: {
          transitionId: `spawn:${sessionId}`,
          machineAccess: 'allowed',
          principal: { kind: 'user', userId: firstAdminMemberId() },
          // The server-authored delegation record rides the spawn binding since
          // 3b63a0125 (POD-3961, wire widened in 289e59734): the session acts as
          // its own agent identity on behalf of the creating member, with the
          // narrow default scope (no issue → none) and no parent binding.
          delegation: {
            actor: sessionId,
            onBehalfOf: firstAdminMemberId(),
            grantedScope: { kind: 'none' },
            parentBindingId: null,
            revision: 1,
          },
        },
      }),
    )
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toMatchObject([
      {
        sessionId,
        status: 'starting',
        agentKind: 'claude-code',
        cwd: '/proj',
        origin: { kind: 'spawn' },
      },
    ])
  })

  // D3 (POD-6108): being born on, attached to, or claiming an issue never takes
  // the coordinator seat — only a session's first split of its own issue does.
  it('leaves the coordinator seat empty when agents start on or claim an issue', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      await attachHostDaemon(reg, () => {}, { repos: ['/proj'] })
      const issue = await reg.modules.issues.crud.create(
        reg.modules.issues.reports.store.serverWriter,
        {
          repoPath: '/proj',
          title: 'Coordinator default',
          startNow: false,
        },
      )
      const first = (
        await started(
          reg,
          reg.modules.sessions.createSession({
            agentKind: 'codex',
            cwd: '/proj',
            issueId: issue.id,
          }),
        )
      ).sessionId
      await runStarted(reg, first)
      await reg.modules.issues.crud.claim(reg.modules.issues.reports.store.serverWriter, issue.id, {
        actorSessionId: first,
      })
      expect((await reg.modules.issues.reports.get(issue.id))?.coordinatorSessionId).toBeUndefined()

      await reg.modules.issues.crud.create(reg.modules.issues.reports.store.serverWriter, {
        repoPath: '/proj',
        title: 'First split',
        startNow: false,
        parentId: issue.id,
        startedBySession: first,
      })
      expect((await reg.modules.issues.reports.get(issue.id))?.coordinatorSessionId).toBe(first)
    } finally {
      await reg.dispose()
    }
  })

  it('records and reuses repo-affine targets for host and remote worktrees', async () => {
    const store = await openTestStore(':memory:', asMachineId('host-under-test'))
    await store.machines.upsertMachine({
      id: 'remote-first',
      name: 'remote',
      hostname: 'remote',
      tokenHash: 'remote-token',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    await store.machines.upsertMachine({
      id: store.hostMachine!.id,
      name: 'host',
      hostname: 'host',
      tokenHash: 'host-token',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: true, agentExecution: true },
    })
    const inventory = fixtureInventory({
      agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }],
      // Issue start requests a headed driver (fb68d2f05); a real daemon advertises it.
      runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
    })
    await store.machines.setMachineInventory(asMachineId('remote-first'), JSON.stringify(inventory))
    await store.machines.setMachineInventory(store.hostMachine!.id, JSON.stringify(inventory))
    await store.repos.addRepo('/host/project', store.hostMachine!.id)
    await store.repos.addRepo('/remote/project', asMachineId('remote-first'))

    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const remote: ControlMessage[] = []
    const host: ControlMessage[] = []
    const answerRepoOps =
      (machineId: string, frames: ControlMessage[]) => (message: ControlMessage) => {
        frames.push(message)
        if (message.type === 'repoOpRequest') {
          reg.gateway.routeDaemonFrame(machineId, {
            type: 'repoOpResult',
            requestId: message.requestId,
            ok: true,
            output: '',
          })
        }
      }

    try {
      // Attach the remote first so default ordering cannot accidentally make the
      // host case pass; repository affinity must select each registered owner.
      await attachDaemonWithInventory(
        reg,
        'remote-first',
        answerRepoOps('remote-first', remote),
        inventory,
      )
      await attachDaemonWithInventory(
        reg,
        store.hostMachine!.id,
        answerRepoOps(store.hostMachine!.id, host),
        inventory,
      )
      const hostIssue = await reg.modules.issues.crud.create(
        reg.modules.issues.reports.store.serverWriter,
        {
          repoPath: '/host/project',
          title: 'Host routed',
          startNow: false,
        },
      )
      const remoteIssue = await reg.modules.issues.crud.create(
        reg.modules.issues.reports.store.serverWriter,
        {
          repoPath: '/remote/project',
          title: 'Remote routed',
          startNow: false,
        },
      )

      const hostStarted = await reg.modules.issues.gitWorkflow.start(hostIssue.id)
      const remoteStarted = await reg.modules.issues.gitWorkflow.start(remoteIssue.id)

      expect(hostStarted.machineId).toBe(store.hostMachine!.id)
      expect(remoteStarted.machineId).toBe('remote-first')
      expect(
        host.filter((message) => message.type === 'repoOpRequest' && message.op === 'worktreeAdd'),
      ).toHaveLength(1)
      expect(
        remote.filter(
          (message) => message.type === 'repoOpRequest' && message.op === 'worktreeAdd',
        ),
      ).toHaveLength(1)
    } finally {
      await reg.dispose()
    }
  })

  /**
   * PLACEMENT NEEDS A DAEMON THAT IS THERE (34aa06cf2, POD-4142).
   *
   * This used to pin the boot race the other way round: a session created before
   * the daemon's socket connected was placed on the host anyway, its spawn queued,
   * and the queue flushed on attach. Since 34aa06cf2 the server picks only a
   * machine that is assigned agent execution AND has a daemon attached, and
   * otherwise refuses — so nothing is created, and nothing is queued for a daemon
   * that may never come. The control-frame queue itself still exists (frames for a
   * KNOWN machine that is briefly away); it is pinned at its own seam in
   * `modules/machines/service.test.ts` ("flushes queued control and canonical
   * input in FIFO order without re-encoding").
   */
  it('refuses to place a session before any daemon attaches, and queues no spawn for it', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await assignHostMachine(reg.sessionStore)
    // Boot race: a starter session is requested before the daemon ws has connected.
    await expect(
      reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/proj' }),
    ).rejects.toThrow('no assigned and available daemon')
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toEqual([])
    expect(await reg.sessionStore.sessions.loadSessions()).toEqual([])
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    expect(daemon.filter((m) => m.type === 'spawn')).toEqual([])
    // Once a daemon is attached, the same request places normally.
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/proj' }),
    )
  })

  it('create can spawn a shell session', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({ type: 'spawn', sessionId, agentKind: 'shell', cwd: '/proj' }),
    )
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toMatchObject([
      { sessionId, agentKind: 'shell', cwd: '/proj' },
    ])
  })

  it('createSession records spawnedBy provenance, persists it, and omits it when unset (issue #60)', async () => {
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store = await openTestStore(file, TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
      spawnedBy: 'issue:iss_1',
    })
    await runStarted(reg, sessionId)
    const anon = (
      await started(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/other',
        }),
      )
    ).sessionId
    await runStarted(reg, anon)
    const metaOf = async (id: string, r: SessionRegistry = reg) =>
      (await r.modules.sessions.listSessions(undefined, 'rpc')).find((s) => s.sessionId === id)
    expect((await metaOf(sessionId))?.spawnedBy).toBe('issue:iss_1')
    // No default at the registry layer: an untagged programmatic create stays unknown.
    expect((await metaOf(anon))?.spawnedBy).toBeUndefined()
    await reg.dispose()
    await store.close()
    // Survives a restart (round-trips through the sessions table).
    const reg2 = await SessionRegistry.create(await openTestStore(file, TEST_MACHINE), undefined, {
      instanceId: 'default',
    })
    expect((await metaOf(sessionId, reg2))?.spawnedBy).toBe('issue:iss_1')
    expect((await metaOf(anon, reg2))?.spawnedBy).toBeUndefined()
  })

  it('createSession honors a client-provided sessionId verbatim (optimistic row reconciliation)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const clientId = 'client-picked-id-123'
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
      sessionId: asSessionId(clientId),
    })
    await runStarted(reg, sessionId)
    expect(sessionId).toBe(clientId)
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toMatchObject([
      { sessionId: clientId, cwd: '/proj' },
    ])
    expect(daemon).toContainEqual(expect.objectContaining({ type: 'spawn', sessionId: clientId }))
  })

  it('createSession mints a random uuid when sessionId is omitted (unchanged default behavior)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('createSession refuses a client sessionId that already exists (never clobbers a live session)', async () => {
    // Server-minted uuids were unique by construction; a client-supplied id is not,
    // so a collision must be rejected rather than overwrite the live Session (which
    // would orphan its PTY/daemon binding) or re-fire a spawn.
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const clientId = 'dup-id-xyz'
    await started(
      reg,
      reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/proj',
        sessionId: asSessionId(clientId),
      }),
    )
    await runStarted(reg, clientId)
    await expect(
      reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/other',
        sessionId: asSessionId(clientId),
      }),
    ).rejects.toThrow()
    // The original session is intact — not overwritten by the second cwd.
    const mine = (await reg.modules.sessions.listSessions(undefined, 'rpc')).filter(
      (s) => s.sessionId === clientId,
    )
    expect(mine).toHaveLength(1)
    expect(mine[0]?.cwd).toBe('/proj')
  })

  it('restamps session cwd when the agent moves into a worktree (hook cwd change)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/repo',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionCwd',
      sessionId,
      cwd: '/repo/.worktrees/feat',
    })
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.cwd,
    ).toBe('/repo/.worktrees/feat')
  })

  it('ignores a sessionCwd that is empty or unchanged', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/repo',
    })
    await runStarted(reg, sessionId)
    const cwdOf = async () =>
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.cwd
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionCwd',
      sessionId,
      cwd: '',
    })
    expect(await cwdOf()).toBe('/repo')
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionCwd',
      sessionId,
      cwd: '/repo',
    })
    expect(await cwdOf()).toBe('/repo')
  })

  // ---- adopting the worktree a session actually works in ----

  const adopting = async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {}, { repos: ['/repo'] })
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/repo',
        title: 'Adopt me',
        startNow: false,
      },
    )
    // Born at the repo root, the way every session in POD-664 was: no worktree of
    // its own, so nothing stops the harness from making one.
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/repo',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    const cwdMsg = (over: Record<string, unknown>) =>
      reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'sessionCwd',
        sessionId,
        cwd: '/repo/.claude/worktrees/x',
        kind: 'worktree',
        branch: 'claude/x',
        repoRoot: '/repo',
        ...over,
      } as never)
    return { reg, issue, cwdMsg, read: async () => await reg.modules.issues.reports.get(issue.id) }
  }

  it('adopts a worktree the harness made for itself, stamping branch and path together', async () => {
    const { reg, cwdMsg, read } = await adopting()
    await cwdMsg({})
    await expect.poll(read).toMatchObject({
      worktreePath: '/repo/.claude/worktrees/x',
      branch: 'claude/x',
      machineId: reg.sessionStore.hostMachine!.id,
    })
  })

  it('never adopts the repo MAIN checkout as an issue workspace', async () => {
    // An issue owning main would swallow every unattached session.
    const { cwdMsg, read } = await adopting()
    await cwdMsg({ cwd: '/repo', kind: 'main', branch: 'main' })
    await expect.poll(read).toMatchObject({ worktreePath: null, branch: null })
  })

  it('never adopts a directory outside git', async () => {
    const { cwdMsg, read } = await adopting()
    await cwdMsg({ cwd: '/tmp/scratch', kind: 'none', branch: undefined, repoRoot: undefined })
    await expect.poll(read).toMatchObject({ worktreePath: null })
  })

  it('never steals a worktree another issue already owns', async () => {
    // A `cd` into a sibling's workspace to read something must not hand it over.
    const { reg, cwdMsg, read } = await adopting()
    const sibling = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/repo',
        title: 'Sibling',
        startNow: false,
      },
    )
    await reg.modules.issues.crud.update(
      reg.modules.issues.reports.store.serverWriter,
      sibling.id,
      { worktreePath: '/repo/.worktrees/sibling' },
    )
    await cwdMsg({ cwd: '/repo/.worktrees/sibling', branch: 'issue/sibling' })
    await expect.poll(read).toMatchObject({ worktreePath: null })
  })

  it('never adopts a worktree belonging to a different repo', async () => {
    const { cwdMsg, read } = await adopting()
    await cwdMsg({ cwd: '/other/.worktrees/x', repoRoot: '/other' })
    await expect.poll(read).toMatchObject({ worktreePath: null })
  })

  it('leaves an issue that already has a worktree alone', async () => {
    const { reg, issue, cwdMsg, read } = await adopting()
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/repo/.worktrees/mine',
      branch: 'mine',
    })
    await cwdMsg({})
    await expect.poll(read).toMatchObject({ worktreePath: '/repo/.worktrees/mine', branch: 'mine' })
  })

  it('takes the worktree but leaves the branch claim alone when HEAD is detached', async () => {
    const { cwdMsg, read } = await adopting()
    await cwdMsg({ branch: undefined })
    await expect
      .poll(read)
      .toMatchObject({ worktreePath: '/repo/.claude/worktrees/x', branch: null })
  })

  it('a daemon too old to classify never adopts, declared or not', async () => {
    // Only git can tell a worktree from main, so a daemon that cannot say `kind` is
    // not trusted to stamp anything. It self-heals when its binary updates.
    const drifted = await adopting()
    await drifted.cwdMsg({ kind: undefined, branch: undefined, repoRoot: undefined })
    expect(await drifted.read()).toMatchObject({ worktreePath: null })

    const declared = await adopting()
    await declared.cwdMsg({
      kind: undefined,
      branch: undefined,
      repoRoot: undefined,
      explicit: true,
    })
    expect(await declared.read()).toMatchObject({ worktreePath: null })
  })

  it('an old daemon cannot stamp live main by reporting it under a different path', async () => {
    // THE hole that retired the old daemon's guard, reproduced. That guard identified
    // main by string-comparing the REGISTERED repo path, but git reports a symlinked
    // repo by its REAL path — so `repoPath !== cwd` answered "not main" and the issue
    // swallowed live main, the failure exists to prevent. Verified with
    // real git: `git -C /link/repo rev-parse --show-toplevel` prints /real/repo.
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {}, { repos: ['/link/repo'] })
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/link/repo', // registered through a symlink…
        title: 'Symlinked',
        startNow: false,
      },
    )
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/link/repo',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionCwd',
      sessionId,
      cwd: '/real/repo', // …but git resolves it to here, so a path compare says "not main"
      explicit: true, // the old daemon's one stamping trigger
    })
    expect(await reg.modules.issues.reports.get(issue.id)).toMatchObject({ worktreePath: null })
  })

  it('an explicit declaration is not a licence to stamp main', async () => {
    const { cwdMsg, read } = await adopting()
    await cwdMsg({
      cwd: '/real/repo',
      kind: 'main',
      branch: 'main',
      repoRoot: '/real/repo',
      explicit: true,
    })
    await expect.poll(read).toMatchObject({ worktreePath: null })
  })

  it('passes initialPrompt to the daemon spawn for argv-capable agents (claude/codex/grok)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      initialPrompt: 'fix the bug',
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({
        type: 'spawn',
        agentKind: 'claude-code',
        initialPrompt: 'fix the bug',
      }),
    )
  })

  it('pins one exact workflow revision without exposing it in the human prompt, and starts a run', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
      ...(await reg.modules.settings.getSettings()),
      // An upgraded install may still have the removed feature's toggle.
      experimental: { workflows: true, specs: true },
    })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (message) => daemon.push(message), { repos: ['/w'] })
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
    const operator = {
      actor: { kind: 'operator' as const, id: null },
      capability: principal.capability,
      principal,
      onBehalfOf: firstAdminMemberId(),
      protectedWrite: true,
    }
    // POD-732: the eleven shims are deleted; every caller enters at `execute`.
    const created = await reg.modules.workflows.execute(operator, 'create', {
      name: 'Research, plan, implement',
      description: '',
      scope: 'global',
      instructions: 'Research before changing code.',
      steps: [
        {
          id: 'research',
          title: 'Research',
          instructions: 'Inspect the system.',
          completionGuidance: 'Unknowns resolved.',
        },
      ],
    })
    await reg.modules.workflows.execute(operator, 'publish', { revisionId: created.revision.id })
    // A binding is the generic edit's record (POD-6676); `assign` runs its checks.
    await reg.modules.workflows.assign(operator, {
      targetKind: 'global',
      targetId: '',
      revisionId: created.revision.id,
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      initialPrompt: 'fix the bug',
    })
    await runStarted(reg, sessionId)
    const spawn = daemon.find(
      (message) => message.type === 'spawn' && message.sessionId === sessionId,
    )
    expect(spawn).toMatchObject({ type: 'spawn' })
    const deliveredPrompt = (spawn as ProcessStartFrame | undefined)?.initialPrompt
    expect(deliveredPrompt).toBe('fix the bug')
    expect(deliveredPrompt).not.toContain('# Podium workflow')
    expect(deliveredPrompt).not.toContain('Research before changing code.')
    const hiddenInstructions = (spawn as ProcessStartFrame | undefined)?.instructions
    expect(hiddenInstructions?.map((instruction) => instruction.source)).toEqual([
      'podium:issues',
      'podium:workflow',
    ])
    expect(
      hiddenInstructions?.find((instruction) => instruction.source === 'podium:workflow')?.content,
    ).toContain('Research before changing code.')
    expect(
      hiddenInstructions?.every((instruction) => !instruction.content.includes('fix the bug')),
    ).toBe(true)
    expect(await reg.modules.workflows.runs({}, operator)).toMatchObject([
      { coordinatorSessionId: sessionId, revision: { id: created.revision.id } },
    ])

    // A workflow-only session receives neither a synthetic user prompt nor a
    // composer draft, while still starting a run pinned to the revision.
    const client = sink()
    attachTestClient(reg.clientGateway, client.send)
    const blankSessionId = (
      await started(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'shell',
          cwd: '/w',
        }),
      )
    ).sessionId
    await runStarted(reg, blankSessionId)
    const blankSpawn = daemon.find(
      (message) => message.type === 'spawn' && message.sessionId === blankSessionId,
    )
    expect(blankSpawn).toMatchObject({
      type: 'spawn',
      instructions: expect.arrayContaining([
        expect.objectContaining({ source: 'podium:workflow' }),
      ]),
    })
    expect(blankSpawn).not.toHaveProperty('initialPrompt')
    expect(client.sent).not.toContainEqual(
      expect.objectContaining({ type: 'sessionDraftChanged', sessionId: blankSessionId }),
    )
    expect(await reg.modules.workflows.runs({}, operator)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          coordinatorSessionId: blankSessionId,
          revision: expect.objectContaining({ id: created.revision.id }),
        }),
      ]),
    )
  })

  it('delivers worker checkpoints through the durable system:workflow message ledger', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const coordinator = (
      await started(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/w',
        }),
      )
    ).sessionId
    await runStarted(reg, coordinator)
    const worker = (
      await started(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'codex',
          cwd: '/w',
        }),
      )
    ).sessionId
    await runStarted(reg, worker)
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
    const operator = {
      actor: { kind: 'operator' as const, id: null },
      capability: principal.capability,
      principal,
      onBehalfOf: firstAdminMemberId(),
      protectedWrite: true,
    }
    const created = await reg.modules.workflows.execute(operator, 'create', {
      name: 'Delegated review',
      description: '',
      scope: 'global',
      instructions: 'Use a separate reviewer.',
      steps: [
        {
          id: 'review',
          title: 'Review',
          instructions: 'Review the change.',
          completionGuidance: 'Report findings.',
        },
      ],
    })
    const run = await reg.modules.workflows.startRun({
      sessionId: coordinator,
      cwd: '/w',
      revisionId: created.revision.id,
      onBehalfOf: firstAdminMemberId(),
    })
    const coordinatorCapability = await reg.modules.sessions.capabilityForSession(coordinator)
    const coordinatorCaller = {
      actor: { kind: 'session' as const, id: coordinator },
      capability: coordinatorCapability,
      principal: await permissiveFixturePrincipalAsync(
        SELF_HOSTED_WORKSPACE_ID,
        coordinatorCapability,
        {
          parentSessionOf: () => undefined,
          onBehalfOfFor: async (candidate) =>
            (await reg.modules.sessions.sessionOwner(candidate))?.owner,
        },
      ),
      onBehalfOf: firstAdminMemberId(),
    }
    await reg.modules.workflows.execute(coordinatorCaller, 'assignStep', {
      runId: run.id,
      stepId: 'review',
      sessionId: worker,
    })
    const workerCapability = await reg.modules.sessions.capabilityForSession(worker)
    await reg.modules.workflows.execute(
      {
        actor: { kind: 'session', id: worker },
        capability: workerCapability,
        principal: await permissiveFixturePrincipalAsync(
          SELF_HOSTED_WORKSPACE_ID,
          workerCapability,
          {
            parentSessionOf: () => undefined,
            onBehalfOfFor: async (candidate) =>
              (await reg.modules.sessions.sessionOwner(candidate))?.owner,
          },
        ),
        onBehalfOf: firstAdminMemberId(),
      },
      'checkpoint',
      {
        runId: run.id,
        stepId: 'review',
        status: 'complete',
        summary: 'No findings.',
        evidence: { summary: '', tests: [], artifacts: [] },
      },
    )

    await expect
      .poll(
        async () =>
          (await store.messages.listMessagesFor({ kind: 'session', id: coordinator })).length,
      )
      .toBe(1)
    const notices = await store.messages.listMessagesFor({ kind: 'session', id: coordinator })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      fromKind: 'system',
      fromName: 'workflow',
      toKind: 'session',
      toId: coordinator,
      kind: 'notification',
      urgency: 'fyi',
      lifecycle: 'wait',
      body: 'Workflow step "Review" complete: No findings.',
    })
    expect(
      (await store.events.listEventsSince(0, { kinds: ['message.queued'] })).at(-1)?.payload,
    ).toMatchObject({ fromKind: 'system', fromName: 'workflow' })
    // Notifications never expect an ack, so #468's settle fallback cannot
    // repeatedly nag the coordinator for workflow notices.
    expect(await reg.modules.messages.deliveredUnacked(coordinator)).toEqual([])
    await reg.dispose()
  })

  it('delivers initialPrompt for non-argv agents with an empty composer', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const client = sink()
    attachTestClient(reg.clientGateway, client.send)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/w',
      initialPrompt: 'remember this',
    })
    await runStarted(reg, sessionId)
    const spawn = daemon.find((m) => m.type === 'spawn')
    expect(spawn).toBeDefined()
    expect(spawn).not.toHaveProperty('initialPrompt')
    expect((await reg.sessionStore.sessions.loadDrafts())[sessionId]).toBeUndefined()
    expect(client.sent).not.toContainEqual(
      expect.objectContaining({ type: 'sessionDraftChanged', sessionId }),
    )
  })

  it('resolves the "auto" agent sentinel to a concrete kind (issue start-flow)', async () => {
    // The issue start-flow spawns with the issue's defaultAgent, which falls back
    // to the 'auto' settings sentinel and is cast `as AgentKind` at the boundary.
    // A session must NEVER persist/broadcast 'auto' — it is not a valid AgentKind,
    // so it fails the sessionsChanged zod-parse and silently wipes the entire
    // session list on every client.
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'auto' as unknown as 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({ type: 'spawn', sessionId, agentKind: 'claude-code' }),
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.agentKind).toBe(
      'claude-code',
    )
  })

  it('starts a session from an agent profile: candidate order, fields on top, recorded, instructions last (POD-6107)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    // The seeded `review` starter prefers codex, then claude-code.
    const review = await reg.modules.agentProfiles.show('review')
    const spawnOf = (sessionId: string) =>
      daemon.find((m) => m.type === 'spawn' && m.sessionId === sessionId)

    const fromProfile = await reg.modules.sessions.createSession({
      cwd: '/proj',
      agentProfileId: review.id,
    })
    await runStarted(reg, fromProfile.sessionId)
    const spawn = spawnOf(fromProfile.sessionId)
    expect(spawn).toMatchObject({ type: 'spawn', agentKind: 'codex' })
    const instructions = (spawn as ProcessStartFrame | undefined)?.instructions ?? []
    expect(instructions.at(-1)).toMatchObject({ source: 'podium:profile' })
    expect(instructions.at(-1)?.content).toContain('review task')
    const row = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === fromProfile.sessionId,
    )
    expect(row).toMatchObject({ agentKind: 'codex', agentProfileId: review.id })

    // A harness named by the caller goes ON TOP: it keeps that candidate.
    const overridden = await reg.modules.sessions.createSession({
      cwd: '/proj',
      agentKind: 'claude-code',
      agentProfileId: review.id,
    })
    await runStarted(reg, overridden.sessionId)
    expect(spawnOf(overridden.sessionId)).toMatchObject({ agentKind: 'claude-code' })

    // No profile, no profile source.
    const plain = await reg.modules.sessions.createSession({
      cwd: '/proj',
      agentKind: 'claude-code',
    })
    await runStarted(reg, plain.sessionId)
    const plainSpawn = spawnOf(plain.sessionId)
    expect(
      ((plainSpawn as ProcessStartFrame | undefined)?.instructions ?? []).map((i) => i.source),
    ).not.toContain('podium:profile')
  })

  it('resume spawns with the resume ref + resume origin', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'codex',
      cwd: '/w',
      resume: { kind: 'codex-thread', value: 't9' },
      conversationId: 'c9',
      title: 'old',
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({
        type: 'spawn',
        sessionId,
        resume: { kind: 'codex-thread', value: 't9' },
        instructions: expect.arrayContaining([
          expect.objectContaining({ source: 'podium:issues' }),
        ]),
      }),
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc')).at(0)).toMatchObject({
      origin: { kind: 'resume', conversationId: 'c9' },
      title: 'old',
    })
  })

  it('resume reuses an existing LIVE row for the same conversation instead of spawning a duplicate', async () => {
    // The bug: each resume of one conversation minted a fresh row + its own
    // durable master. dedupeSessionsByResume only HID the siblings, so closing
    // the visible row revealed a masked one (its own title/transcript/stage).
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const first = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'codex',
      cwd: '/w',
      resume: { kind: 'codex-thread', value: 't9' },
      conversationId: 'c9',
    })
    await runStarted(reg, first.sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(first.sessionId))
    const spawnsBefore = daemon.filter((m) => m.type === 'spawn').length
    const second = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'codex',
      cwd: '/w',
      resume: { kind: 'codex-thread', value: 't9' },
      conversationId: 'c9',
    })
    await runStarted(reg, second.sessionId)
    expect(second.sessionId).toBe(first.sessionId)
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toHaveLength(1)
    // No second durable master spawned for the same conversation.
    expect(daemon.filter((m) => m.type === 'spawn').length).toBe(spawnsBefore)
  })

  it('resume resurrects an existing HIBERNATED row for the same conversation (one row, same id)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const first = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'codex',
      cwd: '/w',
      resume: { kind: 'codex-thread', value: 't9' },
      conversationId: 'c9',
    })
    await runStarted(reg, first.sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(first.sessionId))
    await reg.modules.sessions.hibernateSession({ sessionId: first.sessionId })
    const second = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'codex',
      cwd: '/w',
      resume: { kind: 'codex-thread', value: 't9' },
      conversationId: 'c9',
    })
    await runStarted(reg, second.sessionId)
    expect(second.sessionId).toBe(first.sessionId)
    await runStarted(reg, second.sessionId)
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toHaveLength(1)
    // Reusing a parked row resurrects it (respawn under the same id).
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
  })

  it('resume keeps the original provenance on an existing row, stamps its own only on the fresh-spawn fallback (issue #60)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    // An issue-spawned session that later learned its resume ref.
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      spawnedBy: 'issue:iss_1',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'r1' },
    })
    // Resuming that conversation reuses the row — the resume's own tag must NOT win.
    const reused = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/w',
      resume: { kind: 'claude-session', value: 'r1' },
      conversationId: 'c1',
      spawnedBy: 'user',
    })
    await runStarted(reg, reused.sessionId)
    expect(reused.sessionId).toBe(sessionId)
    const metaOf = async (id: string) =>
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find((s) => s.sessionId === id)
    expect((await metaOf(sessionId))?.spawnedBy).toBe('issue:iss_1')
    // No existing row for this ref → fresh spawn carries the caller's tag.
    const fresh = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/w',
      resume: { kind: 'claude-session', value: 'r2' },
      conversationId: 'c2',
      spawnedBy: 'user',
    })
    await runStarted(reg, fresh.sessionId)
    expect(fresh.sessionId).not.toBe(sessionId)
    expect((await metaOf(fresh.sessionId))?.spawnedBy).toBe('user')
  })

  it('resume still spawns a fresh row when no session exists for that conversation', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    await started(
      reg,
      reg.modules.issueSessionLifecycle.resumeSession({
        agentKind: 'codex',
        cwd: '/w',
        resume: { kind: 'codex-thread', value: 't1' },
        conversationId: 'c1',
      }),
    )
    await started(
      reg,
      reg.modules.issueSessionLifecycle.resumeSession({
        agentKind: 'codex',
        cwd: '/w',
        resume: { kind: 'codex-thread', value: 't2' },
        conversationId: 'c2',
      }),
    )
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toHaveLength(2)
  })

  it('answers a client ping with pong (browser-level keepalive)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, { type: 'ping' })
    expect(c.sent).toContainEqual({ type: 'pong', serverTime: expect.any(Number) })
  })

  it('routes frames only to clients attached to that session (ISOLATION)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    const s2 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/b' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s1))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s2))
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId: s1 })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentFrame',
      sessionId: s1,
      seq: 0,
      data: 'QQ==',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentFrame',
      sessionId: s2,
      seq: 0,
      data: 'Qg==',
    })
    const frames = c.sent.filter((m) => m.type === 'outputFrame')
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ sessionId: s1, data: 'QQ==' })
  })

  it('routes controller input to the daemon tagged with the right sessionId', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s1))
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId: s1 })
    await reg.clientGateway.routeClientFrame(id, { type: 'input', sessionId: s1, data: 'eA==' })
    expect(daemon).toContainEqual({
      type: 'input',
      sessionId: s1,
      data: 'eA==',
      inputOrigin: 'human',
      attribution: {
        actor: { kind: 'user', id: firstAdminMemberId() },
        onBehalfOf: firstAdminMemberId(),
      },
    })
  })

  it('takeover on one session leaves another session epoch untouched', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    const s2 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/b' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s1))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s2))
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId: s1 })
    await reg.clientGateway.routeClientFrame(id, { type: 'requestControl', sessionId: s1 })
    expect(reg.modules.sessions.sessions.get(s2)?.terminal.epoch).toBe(0)
  })

  it('heals a foreground resize that arrives before its viewState (quarter-size bug)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s1))
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId: s1 })
    await reg.clientGateway.routeClientFrame(id, { type: 'presence', visible: true })
    // Real client order on a live foreground: the panel's effect fires before the
    // store's, so requestControl + the fitted resize arrive BEFORE viewState.
    await reg.clientGateway.routeClientFrame(id, { type: 'requestControl', sessionId: s1 })
    await reg.clientGateway.routeClientFrame(id, {
      type: 'resize',
      sessionId: s1,
      cols: 200,
      rows: 50,
    })
    // The viewVisible gate dropped it (the session isn't in viewState yet).
    expect(daemon).not.toContainEqual({ type: 'resize', sessionId: s1, cols: 200, rows: 50 })
    // viewState lands → the dropped size self-heals instead of sticking at 80x24.
    await reg.clientGateway.routeClientFrame(id, { type: 'viewState', visible: [s1], focused: s1 })
    expect(daemon).toContainEqual({ type: 'resize', sessionId: s1, cols: 200, rows: 50 })
  })

  it('never reconciles one session viewport into another visible session', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    const s2 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/b' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s1))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s2))
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId: s1 })
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId: s2 })

    // A resize for hidden s2 is remembered for s2 only. When viewState later says
    // s1 is visible, reconciliation must not apply s2's small grid to s1.
    await reg.clientGateway.routeClientFrame(id, {
      type: 'resize',
      sessionId: s2,
      cols: 40,
      rows: 12,
    })
    await reg.clientGateway.routeClientFrame(id, { type: 'viewState', visible: [s1], focused: s1 })

    expect(daemon).not.toContainEqual({ type: 'resize', sessionId: s1, cols: 40, rows: 12 })
  })

  it('kill removes the session and tells the daemon', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    await reg.modules.sessions.killSession(reg.modules.sessions.serverWriter, { sessionId: s1 })
    expect(daemon).toContainEqual({
      type: 'sessionBindingRetire',
      sessionId: s1,
      transitionId: `retire:${s1}`,
      retiredAt: expect.any(String),
      durableLabel: `podium-${s1}`,
    })
    expect(await reg.modules.sessions.listSessions(undefined, 'rpc')).toHaveLength(0)
  })

  it('agentExit marks the session exited but keeps it listed', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId: s1,
      code: 0,
    })
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find((m) => m.sessionId === s1),
    ).toMatchObject({
      status: 'exited',
      exitCode: 0,
    })
  })

  // A row can be persisted 'exited' yet still be alive: the daemon lost its
  // attachment on a restart while the host + agent survived in their scope. On
  // boot the durable host — not the stale row — is the source of truth, so the
  // registry probes exited rows and reattaches the ones still running.
  const exitedRow = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
    id: asSessionId(id),
    ownerUserId: firstAdminMemberId(),
    agentKind: 'claude-code',
    cwd: '/proj',
    title: 'agent',
    name: null,
    originKind: 'resume',
    conversationId: 'conv-1',
    resumeKind: 'claude-session',
    resumeValue: 'resume-1',
    status: 'exited',
    exitCode: 0,
    durableLabel: `podium-${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: TEST_MACHINE,
    ...over,
  })

  // The daemon refuses a reattach for a session it has no binding record for,
  // which is EVERY session older than the binding store. It cannot mint one
  // itself — it has the label and the cwd but not the owner — so the reattach
  // has to carry that identity or a whole pre-upgrade fleet stays unreachable
  // (POD-1647). Since POD-7684 the reattach goes out only for a running row whose
  // label the daemon's held list names as alive but not held: such a survivor.
  it('the held list reattaches a survivor it does not hold, carrying the owner', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const id = 'orphan-adopt'
    await seedRows(
      store,
      async () =>
        await store.sessions.upsertSession(
          fixtureWriteScope(),
          exitedRow(id, { status: 'live', exitCode: null }),
        ),
    )
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    // A connect asks for the list and sends no reattach of its own.
    expect(daemon.some((m) => m.type === 'reattach')).toBe(false)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId: heldRequestOf(daemon),
      sessions: [],
      otherDurableLabels: [`podium-${id}`],
    })
    await vi.waitFor(() =>
      expect(daemon.some((m) => m.type === 'reattach' && m.sessionId === id)).toBe(true),
    )
    const survivor = daemon.find((m) => m.type === 'reattach' && m.sessionId === id)
    expect(survivor && 'binding' in survivor ? survivor.binding : undefined).toMatchObject({
      principal: { kind: 'system' },
      adopt: { ownerUserId: firstAdminMemberId() },
    })
  })

  it('the held list makes an exited row live when the daemon still runs it', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const id = 'orphan-1'
    await seedRows(
      store,
      async () => await store.sessions.upsertSession(fixtureWriteScope(), exitedRow(id)),
    )
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    // No probe: the daemon's list says what it runs (POD-7684).
    expect(daemon.some((m) => m.type === 'reattach')).toBe(false)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId: heldRequestOf(daemon),
      sessions: [
        {
          sessionId: asSessionId(id),
          durableLabel: `podium-${id}`,
          state: 'running',
          bind: { cmd: 'claude', cwd: '/', agentKind: 'claude-code', geometry: G },
        },
      ],
      otherDurableLabels: [],
    })
    // The stale exit is cleared. Without the list it would stay 'exited' forever.
    await vi.waitFor(async () =>
      expect(
        (await reg.modules.sessions.listSessions(undefined, 'rpc')).find((m) => m.sessionId === id),
      ).toMatchObject({ status: 'live' }),
    )
    const healed = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (m) => m.sessionId === id,
    )
    expect(healed?.exitCode).toBeUndefined()
    expect(daemon.some((m) => m.type === 'reattach')).toBe(false)
  })

  it('leaves a dead exited session exited and untouched when its master is gone', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const id = 'dead-1'
    await seedRows(
      store,
      async () => await store.sessions.upsertSession(fixtureWriteScope(), exitedRow(id)),
    )
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    // The durable host has no such session → reattachFailed. An already-exited row
    // must stay put: no status change, no exitCode churn (0 → -1), no re-broadcast.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'reattachFailed',
      sessionId: asSessionId(id),
      reason: 'session not found',
    })
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find((m) => m.sessionId === id),
    ).toMatchObject({
      status: 'exited',
      exitCode: 0,
    })
  })

  it('does not probe an archived exited session', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    await seedRows(
      store,
      async () =>
        await store.sessions.upsertSession(
          fixtureWriteScope(),
          exitedRow('arch-1', { archived: true }),
        ),
    )
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    expect(daemon.some((m) => m.type === 'reattach' && m.sessionId === 'arch-1')).toBe(false)
  })

  /**
   * THE SNAPSHOT IS THE HTTP BOOTSTRAP NOW, NOT A SOCKET WORLD (d1052b199,
   * 6b22a3650, da48d4c7c).
   *
   * This used to read the session and conversation snapshots off the socket
   * right after `hello`. Since d1052b199 ("Remove legacy sync paths") and
   * 6b22a3650 (a client must declare `sync.http.v1` at admission) the socket
   * grants only a POSITION — `welcome`, then `feedResume` at the head — and the
   * replica paints its world from the HTTP sync authority, the same range reads
   * `issues.normalized-wire.test.ts` uses. What still holds, and what this pins:
   * a freshly admitted client is welcomed, and the world it is entitled to
   * contains the session and the (now podium-identified) conversation.
   */
  it('attachClient welcomes the client without shape tokens, and its HTTP bootstrap carries the session and conversation snapshots', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: 'conv-1' },
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'conversationsChanged',
      conversations: [{ id: 'conv-1', agentKind: 'codex', providerId: 'codex-jsonl' }],
      diagnostics: [],
    })
    const c = sink()
    const id = await attachCurrent(reg, c.send)
    // `/client`'s welcome carries no shape tokens: the Sync process's `/feed` welcome does
    // (POD-7769).
    const welcome = c.sent.find((message) => message.type === 'welcome')
    expect(welcome).toMatchObject({ type: 'welcome', clientId: id })
    expect(welcome).not.toHaveProperty('kindTokens')
    const principal = reg.clientGateway.principalOf(id)
    if (!principal) throw new Error('missing authenticated principal')
    const authority = reg.syncDelta.authority
    const head = await authority.captureHead()
    // The socket's position is the head the bootstrap is read up to.
    expect(c.sent).toContainEqual(expect.objectContaining({ type: 'feedResume', seq: head }))
    const world = new Map<string, unknown>()
    for await (const page of authority.changesRange(feedPrincipalOf(principal), 0, head, 100)) {
      if (page.kind !== 'batch') throw new Error('fresh fixture unexpectedly requires recovery')
      for (const change of page.changes) {
        if (change.op === 'upsert') world.set(`${change.entity}:${change.entityId}`, change.value)
      }
    }
    const values = (entity: string) =>
      [...world.entries()].filter(([key]) => key.startsWith(`${entity}:`)).map(([, value]) => value)
    expect(values('session')).toContainEqual(expect.objectContaining({ sessionId }))
    expect(values('conversation')).toContainEqual(
      expect.objectContaining({
        id: 'conv-1',
        agentKind: 'codex',
        providerId: 'codex-jsonl',
        podiumId: expect.stringMatching(/^conv_/),
      }),
    )
  })

  it("scopes each member's machine access rows to that member", async () => {
    const colleague = asUserId('colleague')
    const store = await openTestStore(':memory:', TEST_MACHINE)
    // The host's own row, as setup enrollment writes it (boot no longer does,
    // 6fd4f7221) for a host that runs the server only: agent execution is not
    // assigned (34aa06cf2), so it carries no daemon component. The shared
    // `assignHostMachine` fixture assigns agent execution, which is the other
    // side of the POD-2700 split pinned below.
    await store.machines.upsertMachine({
      id: TEST_MACHINE,
      name: 'Host',
      hostname: 'test',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: true, agentExecution: false },
    })
    await store.machines.upsertMachine({
      id: 'shared',
      name: 'Shared but denied',
      hostname: 'shared',
      tokenHash: 'shared-token',
      ownerUserId: colleague,
    })
    await store.machines.upsertMachine({
      id: 'hidden',
      name: 'Hidden',
      hostname: 'hidden',
      tokenHash: 'hidden-token',
      ownerUserId: colleague,
    })
    await store.grants.upsert({
      resourceKind: 'machine',
      resourceId: 'shared',
      grantee: firstAdminMemberId(),
      verb: 'see',
      owner: colleague,
      visibility: 'owned-compute',
      createdAt: '2026-08-02T00:00:00.000Z',
      actorKind: 'user',
      actorId: colleague,
      onBehalfOf: colleague,
    })
    // The colleague is a member, so the server writes their access rows too.
    await memberFacts(store).create(
      {
        id: colleague,
        displayName: 'Colleague',
        role: 'member',
        createdAt: '2026-08-02T00:00:00.000Z',
        disabledAt: null,
      },
      'hash',
    )
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })

    // Each member's machines are their own `machineAccess` rows (POD-6644).
    const rawIds = (await reg.modules.machines.listMachines()).map((machine) => machine.id).sort()
    const accessOf = async (user: string) =>
      (
        await testStoreRecords(store).build(
          'machineAccess',
          rawIds.map((machine) => machineAccessRowId(asUserId(user), asMachineId(machine))),
        )
      ).map((row) => {
        const access = row.value as MachineAccessWire
        return { ...access, id: access.machineId, online: false }
      })

    // The admin SEES every machine (80bc92021 POD-3960: administration grants
    // see and manage, never execution consent); the member sees only what it
    // owns or was granted. So the two members' rows differ, by principal.
    const ownerInitial = await accessOf(firstAdminMemberId())
    const otherInitial = await accessOf(colleague)

    expect(rawIds).toEqual(['hidden', TEST_MACHINE, 'shared'])
    expect(ownerInitial.map((machine) => machine.id).sort()).toEqual(rawIds)
    expect(otherInitial.map((machine) => machine.id).sort()).toEqual(['hidden', 'shared'])
    // Seeing is not using: the colleague's machines, granted `see` or not, are
    // denied to the admin, and a denied row carries no inventory (paths and
    // provider identities need USE even for an admin).
    expect(Object.fromEntries(ownerInitial.map((machine) => [machine.id, machine.use]))).toEqual({
      [TEST_MACHINE]: 'granted',
      shared: 'denied',
      hidden: 'denied',
    })
    expect(Object.fromEntries(otherInitial.map((machine) => [machine.id, machine.use]))).toEqual({
      shared: 'granted',
      hidden: 'granted',
    })
    expect(ownerInitial.find((machine) => machine.id === 'hidden')).not.toHaveProperty('inventory')

    const denied = ownerInitial.find((machine) => machine.id === 'shared')
    const hostRow = ownerInitial.find((machine) => machine.id === TEST_MACHINE)
    expect(denied).toMatchObject({ use: 'denied' })
    expect(hostRow).toMatchObject({ use: 'granted' })
    expect(agentCapabilityRejection(denied!, 'shell')).toBe('unauthorized')
    // THREE ANSWERS NOW, NOT TWO (POD-2700). `TEST_MACHINE` runs the server
    // only: agent execution is not assigned to it, so the honest answer is that
    // it runs no daemon, NOT that it is offline. The structural axis reads the
    // ASSIGNMENT (34aa06cf2).
    expect(hostRow?.components).toEqual(['server'])
    expect(hostRow?.serviceAssignment?.agentExecution).toBe(false)
    expect(agentCapabilityRejection(hostRow!, 'shell')).toBe('no-daemon')
    // A machine ASSIGNED to run agents whose daemon is merely disconnected
    // still answers `offline`.
    expect(
      agentCapabilityRejection(
        {
          ...hostRow!,
          online: false,
          serviceAssignment: { ...hostRow!.serviceAssignment!, agentExecution: true },
        },
        'shell',
      ),
    ).toBe('offline')

    expect(await accessOf(firstAdminMemberId())).toEqual(ownerInitial)
    expect(await accessOf(colleague)).toEqual(otherInitial)
    expect(otherInitial.map((machine) => machine.id).sort()).not.toEqual(rawIds)
  })

  it('broadcasts updated metas when a session gains a resume ref (resumable → hibernate)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    await attachCurrent(reg, c.send)
    c.sent.length = 0

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: 'thread-1' },
    })
    await reg.modules.sessions.flushBroadcasts() // createSession's broadcast armed the coalescer — run the pending pipeline

    await expect
      .poll(() => feedValues(c.sent, 'session'))
      .toContainEqual(expect.objectContaining({ sessionId, resumable: true }))
  })

  it('lets exact Codex identity evidence heal a stale heuristic sibling projection', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const first = await reg.modules.sessions.createSession({ agentKind: 'codex', cwd: '/proj' })
    await runStarted(reg, first.sessionId)
    const second = await reg.modules.sessions.createSession({ agentKind: 'codex', cwd: '/proj' })
    await runStarted(reg, second.sessionId)
    const meta = async (sessionId: string) =>
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (session) => session.sessionId === sessionId,
      )

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: first.sessionId,
      resume: { kind: 'codex-thread', value: 'thread-collision' },
      confidence: 'heuristic',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: second.sessionId,
      resume: { kind: 'codex-thread', value: 'thread-collision' },
      confidence: 'heuristic',
    })
    expect((await meta(first.sessionId))?.resume?.value).toBe('thread-collision')
    expect((await meta(second.sessionId))?.resume).toBeUndefined()

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: second.sessionId,
      resume: { kind: 'codex-thread', value: 'thread-collision' },
      confidence: 'exact',
    })
    expect((await meta(first.sessionId))?.resume).toBeUndefined()
    expect((await meta(second.sessionId))?.resume?.value).toBe('thread-collision')
  })

  it('broadcasts daemon conversation changes to current clients', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'conv-2' },
    })
    const c = sink()
    await attachCurrent(reg, c.send)
    c.sent.length = 0

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'conversationsChanged',
      conversations: [{ id: 'conv-2', agentKind: 'claude-code', providerId: 'claude-code-jsonl' }],
      diagnostics: [],
    })
    // SERVING IS COALESCED (POD-1203): the commit enters the funnel's ordered
    // pipe and leaves on the microtask boundary, so a synchronous assertion here
    // would see nothing. This is the same deterministic seam the delta tests
    // already used; what changed is that the legacy list rides it too.
    await relayFeed(reg).flush()

    await expect
      .poll(() => feedValues(c.sent, 'conversation'))
      .toContainEqual(
        expect.objectContaining({
          id: 'conv-2',
          agentKind: 'claude-code',
          providerId: 'claude-code-jsonl',
          podiumId: expect.stringMatching(/^conv_/),
        }),
      )
  })

  it('scanResult updates the latest conversation snapshot and broadcasts it', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/a',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: 'conv-3' },
    })
    const c = sink()
    await attachCurrent(reg, c.send)
    c.sent.length = 0
    const p = reg.modules.rpc.scan()
    await expect.poll(() => daemon.some((m) => m.type === 'scanRequest')).toBe(true)
    const req = daemon.find((m) => m.type === 'scanRequest') as { requestId: string } | undefined
    expect(req).toBeDefined()
    if (!req) throw new Error('scanRequest not sent')

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'scanResult',
      requestId: req.requestId,
      conversations: [{ id: 'conv-3', agentKind: 'codex', providerId: 'codex-jsonl' }],
      diagnostics: [],
    })

    await expect(p).resolves.toMatchObject({ conversations: [{ id: 'conv-3' }] })
    await expect
      .poll(() => feedValues(c.sent, 'conversation'))
      .toContainEqual(
        expect.objectContaining({
          id: 'conv-3',
          agentKind: 'codex',
          providerId: 'codex-jsonl',
          podiumId: expect.stringMatching(/^conv_/),
        }),
      )
  })

  it('scan correlates the daemon scanResult back to the caller', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const p = reg.modules.rpc.scan()
    await expect.poll(() => daemon.some((m) => m.type === 'scanRequest')).toBe(true)
    const req = daemon.find((m) => m.type === 'scanRequest') as { requestId: string } | undefined
    expect(req).toBeDefined()
    if (!req) throw new Error('scanRequest not sent')
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'scanResult',
      requestId: req.requestId,
      conversations: [{ id: 'x', agentKind: 'claude-code', providerId: 'p' }],
      diagnostics: [],
    })
    await expect(p).resolves.toMatchObject({ conversations: [{ id: 'x' }], diagnostics: [] })
  })

  it('scanRepos correlates the daemon scanReposResult back to the caller', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const p = reg.modules.rpc.scanRepos(['/home/u/src'])
    await expect.poll(() => daemon.some((m) => m.type === 'scanReposRequest')).toBe(true)
    const req = daemon.find((m) => m.type === 'scanReposRequest') as
      | { requestId: string; roots: string[] }
      | undefined
    expect(req).toBeDefined()
    if (!req) throw new Error('scanReposRequest not sent')
    expect(req.roots).toEqual(['/home/u/src'])
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'scanReposResult',
      requestId: req.requestId,
      repositories: [{ path: '/r', kind: 'repository', worktrees: [] }],
      diagnostics: [],
    })
    await expect(p).resolves.toMatchObject({ repositories: [{ path: '/r' }], diagnostics: [] })
  })

  it('a daemon title updates synced session facts without a legacy title push', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    attachTestClient(reg.clientGateway, c.send)
    c.sent.length = 0 // drop startup frames

    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionTitle', {
      sessionId,
      title: '✳ rename functionality',
      source: 'osc',
    })

    // The leading `✳` is a frame of the harness's own terminal spinner, not part
    // of the title, and it is stripped before anything is stored or sent
    // (POD-1607) — otherwise each frame is a different string and every frame is
    // a broadcast to every client.
    expect(c.sent.map((m) => m.type)).not.toContain('sessionTitleChanged')
    // Not a full list rebroadcast.
    expect(c.sent.map((m) => m.type)).not.toContain('sessionsChanged')
    // Late joiners see it via listSessions() — also without the frame, so the
    // session does not keep whichever one the spinner happened to stop on.
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc')).at(0)).toMatchObject({
      sessionId,
      title: 'rename functionality',
    })
  })

  it('says nothing more while only the spinner frame turns', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    attachTestClient(reg.clientGateway, c.send)
    c.sent.length = 0

    for (const frame of ['✳', '✶', '✷', '✸']) {
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionTitle', {
        sessionId,
        title: `${frame} rename functionality`,
        source: 'osc',
      })
    }

    // The stored title remains stable across every spinner frame.
    expect(c.sent.map((m) => m.type)).not.toContain('sessionTitleChanged')
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.title,
    ).toBe('rename functionality')
  })

  /**
   * THE LOCK SURVIVES A RESTART (POD-7671). The daemon reports a title only when its stable text
   * changed, so a restarted server is NOT told the title again. The lock is stored with the
   * session (`title_locked`); were it held in memory only, the prompt-title fallback would rename
   * the session to its first prompt. Asserted through the consequence and on the row.
   */
  async function titledThenRestarted(title: string) {
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store = await openTestStore(file, TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionTitle', {
      sessionId,
      title,
      source: 'osc',
    })
    await reg.dispose()
    await store.close()

    // THE RESTART, and no title report after it.
    const store2 = await openTestStore(file, TEST_MACHINE)
    const reg2 = await SessionRegistry.create(store2, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg2, () => {})
    // Now a first prompt arrives.
    await reg2.gateway.routeDaemonFrame(reg2.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [{ id: 'u1', role: 'user', text: 'Refactor the transcript reader', cursor: 'c1' }],
      tail: 'c1',
    })
    const listed = (await reg2.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    const row = (await store2.sessions.getSessions([sessionId])).get(sessionId)
    return { title: listed?.title, row }
  }

  it('the title lock survives a restart: no prompt renames a locked session', async () => {
    const after = await titledThenRestarted('✳ rename functionality')
    expect(after.title).toBe('rename functionality')
    expect(after.row?.titleLocked).toBe(true)
  })

  it('an unlocked (generic) title is still replaced by the first prompt after a restart', async () => {
    const after = await titledThenRestarted('Claude Code')
    expect(after.title).toBe('Refactor the transcript reader')
    // The prompt title locks too, and that is stored.
    expect(after.row?.titleLocked).toBe(true)
  })

  it('ignores a title for an unknown session', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const c = sink()
    await attachCurrent(reg, c.send)
    c.sent.length = 0
    expect(
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionTitle', {
        sessionId: asSessionId('nope'),
        title: 'x',
        source: 'osc',
      }),
    ).toBe('not-yours')
    expect(c.sent).toEqual([])
  })

  it('write-through: a spawned session is persisted, live/exit/title update the row', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
      title: 't',
    })
    await runStarted(reg, sessionId)
    expect(await store.sessions.loadSessions()).toMatchObject([
      { id: sessionId, status: 'starting', title: 't' },
    ])
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    expect((await store.sessions.loadSessions()).at(0)).toMatchObject({ status: 'live' })
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionTitle', {
      sessionId,
      title: '✳ working',
      source: 'osc',
    })
    // Persisted without the harness's spinner frame (POD-1607): the row must not
    // keep whichever frame the spinner happened to stop on.
    expect((await store.sessions.loadSessions()).at(0)).toMatchObject({ title: 'working' })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    expect((await store.sessions.loadSessions()).at(0)).toMatchObject({
      status: 'exited',
      exitCode: 0,
    })
    await reg.modules.sessions.killSession(reg.modules.sessions.serverWriter, { sessionId })
    expect(await store.sessions.loadSessions()).toEqual([])
  })

  it('write-through: an agentState change persists lastActiveAt so recency survives a restart', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    const future = '2999-01-01T00:00:00.000Z'
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase: 'working', since: future, nativeSubagentCount: 0 },
    })
    expect((await store.sessions.loadSessions()).at(0)?.lastActiveAt).toBe(future)
  })

  it('write-through: running-shell activity persists the row (recency is durable)', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/a',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    // The daemon's keeper saw a command line submitted (POD-7679) and reports the shell busy.
    const typedAt = '2999-01-01T00:00:00.000Z'
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionActivity', {
      sessionId,
      active: true,
      busy: true,
      lastInputAt: typedAt,
      lastHumanInputAt: typedAt,
      lastOutputAt: null,
    })
    expect(reg.modules.sessions.sessions.get(sessionId)?.activity.busy).toBe(true)
    const row = (await store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(row).toMatchObject({ busy: true, active: true, lastHumanInputAt: typedAt })
    expect(row?.lastActiveAt).toBe(typedAt)
  })

  it('mints opaque durable session ids (uuid), not the s0 counter', async () => {
    const reg = await SessionRegistry.create(
      await openTestStore(':memory:', TEST_MACHINE),
      undefined,
      {
        instanceId: 'default',
      },
    )
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
    })
    await runStarted(reg, sessionId)
    expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/)
  })

  it('boot reconcile: persisted live sessions retain geometry, and a survivor reattaches at that size', async () => {
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store1 = await openTestStore(file, TEST_MACHINE)
    const reg1 = await SessionRegistry.create(store1, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {})
    const { sessionId } = await reg1.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'codex',
      cwd: '/w',
      resume: { kind: 'codex-thread', value: 't9' },
      conversationId: 'c9',
      title: 'old',
    })
    await runStarted(reg1, sessionId)
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, bind(sessionId))
    const clientId = attachTestClient(reg1.clientGateway, sink().send)
    await reg1.clientGateway.routeClientFrame(clientId, { type: 'attach', sessionId })
    await reg1.clientGateway.routeClientFrame(clientId, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
    })
    await reg1.clientGateway.routeClientFrame(clientId, {
      type: 'resize',
      sessionId,
      cols: 173,
      rows: 47,
    })
    // The daemon answers with the size the pty now has; that report, not the
    // forward, moves the copy (POD-4771).
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, {
      type: 'geometryApplied',
      sessionId,
      geometry: { cols: 173, rows: 47 },
      cause: 'request',
    })
    await reg1.dispose() // flushes the coalesced geometry before the graceful restart
    await store1.close()

    // Restart: fresh registry over the same db.
    const store2 = await openTestStore(file, TEST_MACHINE)
    const reg2 = await SessionRegistry.create(store2, undefined, { instanceId: 'default' })
    expect(
      (await reg2.modules.sessions.listSessions(undefined, 'rpc')).find(
        (m) => m.sessionId === sessionId,
      ),
    ).toMatchObject({
      status: 'live',
      title: 'old',
      origin: { kind: 'resume', conversationId: 'c9' },
    })
    // The size is not a record field (POD-6764): the terminal state topic
    // answers it, from the stored column after the restart.
    expect(
      await reg2.modules.sessions.liveTopics.snapshot('session.terminalState', sessionId),
    ).toMatchObject({ geometry: { cols: 173, rows: 47 } })
    // Attaching the daemon fires a reattach for the session awaiting its rebind.
    // A connect asks for the held list and probes nothing (POD-7684). The reattach goes out
    // only for a survivor the daemon names as alive but does not hold.
    const control: import('@podium/protocol/daemon').ControlMessage[] = []
    await attachHostDaemon(reg2, (m) => control.push(m))
    expect(control.some((m) => m.type === 'reattach')).toBe(false)
    await reg2.gateway.routeDaemonFrame(reg2.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId: heldRequestOf(control),
      sessions: [],
      otherDurableLabels: [`podium-${sessionId}`],
    })
    await vi.waitFor(() => expect(control.some((m) => m.type === 'reattach')).toBe(true))
    expect(control).toContainEqual(
      expect.objectContaining({
        type: 'reattach',
        sessionId,
        durableLabel: `podium-${sessionId}`,
        lastKnownGeometry: { cols: 173, rows: 47 },
        observationGeneration: expect.any(Number),
        binding: {
          transitionId: expect.stringMatching(`^reattach:${sessionId}:`),
          machineAccess: 'allowed',
          sessionAccess: 'allowed',
          principal: { kind: 'system' },
          // The prober is the system; the OWNER rides alongside so the daemon
          // can adopt a survivor that has no binding record (POD-1647).
          adopt: { ownerUserId: firstAdminMemberId() },
          // The persisted server-authored delegation rides the reattach too
          // (3b63a0125, POD-3961): recovery re-sends the canonical record the
          // spawn carried, surviving the restart unchanged.
          delegation: {
            actor: sessionId,
            onBehalfOf: firstAdminMemberId(),
            grantedScope: { kind: 'none' },
            parentBindingId: null,
            revision: 1,
          },
        },
      }),
    )
    await reg2.dispose()
    await store2.close()
  })

  it('reattach success: bind on a session awaiting its rebind binds it live', async () => {
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store1 = await openTestStore(file, TEST_MACHINE)
    const reg1 = await SessionRegistry.create(store1, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {})
    const { sessionId } = await reg1.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
    })
    await runStarted(reg1, sessionId)
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, bind(sessionId))
    await reg1.dispose()
    await store1.close()
    const reg2 = await SessionRegistry.create(await openTestStore(file, TEST_MACHINE), undefined, {
      instanceId: 'default',
    })
    await attachHostDaemon(reg2, () => {})
    expect((await reg2.modules.sessions.listSessions(undefined, 'rpc')).at(0)?.status).toBe('live')
    await reg2.gateway.routeDaemonFrame(reg2.sessionStore.hostMachine!.id, bind(sessionId))
    expect((await reg2.modules.sessions.listSessions(undefined, 'rpc')).at(0)?.status).toBe('live')
  })

  /**
   * POD-2290 ROUND 2, the seam the reviewer DROVE rather than read.
   *
   * A server restart rehydrates persisted live/starting rows awaiting a rebind.
   * Round two held the driver decision in memory only, so after a restart a
   * headless session came back with no driver family at all — and the web panel
   * reads a family-unknown live row as "assume a terminal", which is the
   * original bug's screen: the OpenCode session opened on NATIVE with a
   * switcher and a spinner that could not end while the daemon was away.
   *
   * Driven through the REAL rehydration path (a second registry over the same
   * database file), not by hand-building a row: the defect was that the fact
   * never reached the row, and a test that constructed the row itself would
   * have passed against the broken code.
   */
  it('carries the driver family across a server restart, with the daemon away', async () => {
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store1 = await openTestStore(file, TEST_MACHINE)
    const reg1 = await SessionRegistry.create(store1, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {})
    const { sessionId } = await reg1.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/a',
    })
    await runStarted(reg1, sessionId)
    // The daemon announces its decision before it launches anything; it never
    // gets as far as a bind here, which is also the case that used to lose it.
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, {
      type: 'driverSelected',
      sessionId,
      driverId: 'opencode-server',
    })
    expect((await reg1.modules.sessions.listSessions(undefined, 'rpc')).at(0)?.driverFamily).toBe(
      'server',
    )
    await reg1.dispose()
    await store1.close()

    // Restart, and DO NOT attach a daemon — that is the window.
    const reg2 = await SessionRegistry.create(await openTestStore(file, TEST_MACHINE), undefined, {
      instanceId: 'default',
    })
    const restored = (await reg2.modules.sessions.listSessions(undefined, 'rpc')).at(0)
    // Its stored status, unchanged by the boot (it never bound before the restart).
    expect(restored?.status).toBe('starting')
    expect(restored?.driverFamily).toBe('server')
    // …and still no claim that a live handle exists, which is the other half:
    // `driverId` names a driver we are currently driving through, and after a
    // restart with the daemon away we are driving through nothing.
    expect(restored?.driverId).toBeUndefined()
  })

  /**
   * THE LAUNCH'S APPLIED TERMS (POD-6858 Task 11). The daemon repeats its
   * decision with `posture` once the launch's terms are applied: the session
   * then carries the mode Podium asked for and one entry per requirement the
   * launch cannot meet, which the clients turn into one notice each. A new
   * decision (no `posture`) drops the previous launch's report.
   */
  it('keeps the launch report from the repeated decision, and drops it on the next decision', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({ agentKind: 'pi', cwd: '/a' })
      await runStarted(reg, sessionId)
      const meta = async () =>
        (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === sessionId,
        )
      const decision = { type: 'driverSelected' as const, sessionId, driverId: 'generic-pty' }
      const report = {
        requestedMode: null,
        unmet: [
          {
            requirement: 'autonomy' as const,
            reason: 'Pi has no approval gate, so it cannot ask first',
          },
        ],
      }

      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, decision)
      expect((await meta())?.launchPosture).toBeUndefined()

      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        ...decision,
        posture: report,
      })
      const reported = await meta()
      expect(reported?.launchPosture).toEqual(report)
      expect(reported?.driverFamily).toBe('terminal')
      // Client-core owns the notice wording; this pins the server's reported inputs.
      expect(postureNotices(reported as SessionMeta)).toEqual(
        postureNotices({ agentKind: 'pi', launchPosture: report }),
      )

      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, decision)
      expect((await meta())?.launchPosture).toBeUndefined()
    } finally {
      await reg.dispose()
      await store.close()
    }
  })

  /**
   * AN OLDER SERVER READS THE REPEAT AS THE SAME DECISION (POD-6858 Task 11).
   * Its schema has no `posture`, so the field is stripped on parse and the
   * repeat is the decision frame again: the stored row is the same after it.
   */
  it('stores the same row when a server without posture reads the repeated decision', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/a',
      })
      await runStarted(reg, sessionId)
      const decision = { type: 'driverSelected' as const, sessionId, driverId: 'codex-app-server' }
      const repeat = {
        ...decision,
        posture: {
          requestedMode: 'never',
          unmet: [
            { requirement: 'autonomy' as const, reason: 'a one-shot turn has nobody to ask' },
          ],
        },
      }
      // The frame as a server that predates the field parses it.
      const preposture = DriverSelectedMessage.omit({ posture: true })
      const asOldServerReadsIt = preposture.parse(repeat)
      expect(asOldServerReadsIt).toEqual(decision)

      await reg.gateway.routeDaemonFrame(
        reg.sessionStore.hostMachine!.id,
        preposture.parse(decision),
      )
      const row = async () => (await store.sessions.loadSessions()).find((r) => r.id === sessionId)
      const before = await row()
      const metaBefore = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, asOldServerReadsIt)
      expect(await row()).toEqual(before)
      const metaAfter = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )
      expect(metaAfter?.driverFamily).toBe(metaBefore?.driverFamily)
      expect(metaAfter?.status).toBe(metaBefore?.status)
    } finally {
      await reg.dispose()
      await store.close()
    }
  })

  /**
   * THE MODE THE HARNESS REPORTS WINS (POD-6858 Task 11, §4.9). Podium asked
   * for `auto`; the harness reports `default` (auto mode is not available to
   * it), and the session shows `default`.
   */
  it('shows the mode the harness reports over the one Podium asked for', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/a',
      })
      await runStarted(reg, sessionId)
      const meta = async () =>
        (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === sessionId,
        )
      const decision = { type: 'driverSelected' as const, sessionId, driverId: 'generic-pty' }
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, decision)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        ...decision,
        posture: { requestedMode: 'auto', unmet: [] },
      })
      expect(sessionModeReadout((await meta()) as SessionMeta)).toEqual({
        mode: 'auto',
        source: 'requested',
      })

      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'agentMode',
        sessionId,
        mode: 'default',
        source: 'transcript',
      })
      expect(sessionModeReadout((await meta()) as SessionMeta)).toEqual({
        mode: 'default',
        source: 'observed',
      })
    } finally {
      await reg.dispose()
      await store.close()
    }
  })

  it('lets a bind correct the persisted decision when the launch fell back', async () => {
    // The durable fact has to describe what actually ran. A session that asked
    // for a server driver and ended up on the terminal one must come back from
    // a restart as a TERMINAL session, or the panel withholds a view it has.
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store1 = await openTestStore(file, TEST_MACHINE)
    const reg1 = await SessionRegistry.create(store1, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {})
    const { sessionId } = await reg1.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/a',
    })
    await runStarted(reg1, sessionId)
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, {
      type: 'driverSelected',
      sessionId,
      driverId: 'opencode-server',
    })
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      agentKind: 'opencode',
      driverId: 'generic-pty',
      attachKinds: ['engine'],
    })
    expect((await reg1.modules.sessions.listSessions(undefined, 'rpc')).at(0)?.attachKinds).toEqual(
      ['engine'],
    )
    await reg1.dispose()
    await store1.close()

    const reg2 = await SessionRegistry.create(await openTestStore(file, TEST_MACHINE), undefined, {
      instanceId: 'default',
    })
    expect((await reg2.modules.sessions.listSessions(undefined, 'rpc')).at(0)?.driverFamily).toBe(
      'terminal',
    )
  })

  it('clears a persisted pre-launch driver decision when the spawn is refused', async () => {
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store1 = await openTestStore(file, TEST_MACHINE)
    const reg1 = await SessionRegistry.create(store1, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {})
    const { sessionId } = await reg1.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/a',
    })
    await runStarted(reg1, sessionId)

    // Defend the durable boundary even against an older daemon that announced
    // its fallback before discovering that the explicit server request must be
    // refused. No driver bound, so no driver may survive the spawn error.
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, {
      type: 'driverSelected',
      sessionId,
      driverId: 'generic-pty',
    })
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, {
      type: 'spawnError',
      sessionId,
      message: 'explicit codex-app-server request cannot be honoured',
    })
    expect((await store1.sessions.loadSessions()).at(0)?.selectedDriverId).toBeNull()
    await reg1.dispose()
    await store1.close()

    const store2 = await openTestStore(file, TEST_MACHINE)
    const reg2 = await SessionRegistry.create(store2, undefined, { instanceId: 'default' })
    const restored = (await reg2.modules.sessions.listSessions(undefined, 'rpc')).at(0)
    expect(restored?.status).toBe('exited')
    expect(restored?.driverFamily).toBeUndefined()
    expect((await store2.sessions.loadSessions()).at(0)?.selectedDriverId).toBeNull()
    await reg2.dispose()
    await store2.close()
  })

  it('reattachFailed marks the session exited', async () => {
    const file = join(trackTmp('podium-relay-'), 'podium.db')
    const store1 = await openTestStore(file, TEST_MACHINE)
    const reg1 = await SessionRegistry.create(store1, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {})
    const { sessionId } = await reg1.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/a',
    })
    await runStarted(reg1, sessionId)
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, bind(sessionId))
    await reg1.dispose()
    await store1.close()
    const reg2 = await SessionRegistry.create(await openTestStore(file, TEST_MACHINE), undefined, {
      instanceId: 'default',
    })
    await attachHostDaemon(reg2, () => {})
    expect((await reg2.modules.sessions.listSessions(undefined, 'rpc')).at(0)?.status).toBe('live') // handler must drive the transition
    await reg2.gateway.routeDaemonFrame(reg2.sessionStore.hostMachine!.id, {
      type: 'reattachFailed',
      sessionId,
      reason: 'no durable session',
    })
    expect((await reg2.modules.sessions.listSessions(undefined, 'rpc')).at(0)?.status).toBe(
      'exited',
    )
  })

  it('skips a persisted session with an invalid agentKind on load', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    await seedRows(
      store,
      async () =>
        await store.sessions.upsertSession(fixtureWriteScope(), {
          id: asSessionId('good'),
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/a',
          title: 'good',
          name: null,
          archived: false,
          workState: null,
          machineId: TEST_MACHINE,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'live',
          exitCode: null,
          durableLabel: 'podium-good',
          createdAt: '2026-06-09T00:00:00.000Z',
          lastActiveAt: '2026-06-09T00:00:00.000Z',
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
        }),
    )
    // upsertSession now refuses an out-of-enum agentKind (write-side guard), so a
    // legacy/externally-corrupted row is simulated by writing a valid row and then
    // corrupting the persisted agent_kind directly — the exact loadFromStore scenario.
    await seedRows(
      store,
      async () =>
        await store.sessions.upsertSession(fixtureWriteScope(), {
          id: asSessionId('bad'),
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/b',
          title: 'bad',
          name: null,
          archived: false,
          workState: null,
          machineId: TEST_MACHINE,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'live',
          exitCode: null,
          durableLabel: 'podium-bad',
          createdAt: '2026-06-09T00:00:00.000Z',
          lastActiveAt: '2026-06-09T00:00:00.000Z',
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
        }),
    )
    ;(store as unknown as { db: { prepare(q: string): { run(...a: unknown[]): unknown } } }).db
      .prepare("UPDATE sessions SET agent_kind = 'bogus-agent' WHERE id = 'bad'")
      .run()
    const logs = captureLogs()
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const ids = (await reg.modules.sessions.listSessions(undefined, 'rpc')).map((m) => m.sessionId)
    expect(ids).toContain('good')
    expect(ids).not.toContain('bad')
    expect(logs.at('warn')).not.toHaveLength(0)
    logs.restore()
  })
})

describe('host metrics relay', () => {
  const sample = (hostname: string, availableBytes = 16) => ({
    type: 'hostMetrics' as const,
    hostname,
    sampledAt: '2026-06-11T00:00:00.000Z',
    memory: { totalBytes: 32, availableBytes, swapTotalBytes: 8, swapFreeBytes: 8 },
  })
  const metricsMsgs = (sent: ServerMessage[]) =>
    sent.filter((m): m is Extract<ServerMessage, { type: 'hostMetricsChanged' }> => {
      return m.type === 'hostMetricsChanged'
    })

  it('broadcasts the latest sample per host to all clients', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const a = sink()
    const b = sink()
    attachTestClient(reg.clientGateway, a.send)
    attachTestClient(reg.clientGateway, b.send)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, sample('podium-host'))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, sample('podium-host', 8)) // newer sample replaces, not appends
    const last = metricsMsgs(a.sent).at(-1)
    expect(last?.hosts).toEqual([expect.objectContaining({ hostname: 'podium-host' })])
    expect(last?.hosts[0]?.memory.availableBytes).toBe(8)
    expect(metricsMsgs(b.sent).at(-1)).toEqual(last)
  })

  it('keeps hosts side by side when several machines report', async () => {
    // Per-machine model: each machine reports its own single host sample, keyed by its
    // machineId, so two distinct machines sit side by side (a SAME-machine re-report
    // replaces — see the "latest sample per host" test above).
    const store = await openTestStore(':memory:', TEST_MACHINE)
    await store.machines.upsertMachine({
      id: 'm-alpha',
      name: 'alpha',
      hostname: 'alpha',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    await store.machines.upsertMachine({
      id: 'm-beta',
      name: 'beta',
      hostname: 'beta',
      tokenHash: 'y',
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await reg.gateway.attachDaemon('m-alpha', () => {})
    await reg.gateway.attachDaemon('m-beta', () => {})
    const a = sink()
    attachTestClient(reg.clientGateway, a.send)
    await reg.gateway.routeDaemonFrame('m-alpha', sample('alpha'))
    await reg.gateway.routeDaemonFrame('m-beta', sample('beta'))
    const hosts = metricsMsgs(a.sent)
      .at(-1)
      ?.hosts.map((h) => h.hostname)
    expect(hosts?.sort()).toEqual(['alpha', 'beta'])
  })

  it('snapshots current metrics to a late-joining client', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, sample('podium-host'))
    const late = sink()
    attachTestClient(reg.clientGateway, late.send)
    await expect
      .poll(() => metricsMsgs(late.sent).at(-1)?.hosts)
      .toEqual([expect.objectContaining({ hostname: 'podium-host' })])
  })

  it('clears and re-broadcasts when the daemon detaches (stale numbers never linger)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const a = sink()
    attachTestClient(reg.clientGateway, a.send)
    await attachHostDaemon(reg, () => {})
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, sample('podium-host'))
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    expect(metricsMsgs(a.sent).at(-1)?.hosts).toEqual([])
  })
})

describe('memory breakdown relay', () => {
  const memory = { totalBytes: 32, availableBytes: 16, swapTotalBytes: 0, swapFreeBytes: 0 }

  it('forwards the request to the daemon and resolves with its answer', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const pending = reg.modules.hosts.memoryBreakdown(['/src/app'])
    await expect.poll(() => daemon.some((m) => m.type === 'memoryBreakdownRequest')).toBe(true)
    const req = daemon.find(
      (m): m is Extract<ControlMessage, { type: 'memoryBreakdownRequest' }> =>
        m.type === 'memoryBreakdownRequest',
    )
    expect(req?.roots).toEqual(['/src/app'])
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'memoryBreakdownResult',
      requestId: req?.requestId ?? '',
      hostname: 'podium-host',
      sampledAt: '2026-06-11T00:00:00.000Z',
      supported: true,
      memory,
      agents: [{ sessionId: asSessionId('s1'), bytes: 4, processCount: 2 }],
      projects: [],
      otherBytes: 12,
    })
    const result = await pending
    expect(result?.hostname).toBe('podium-host')
    expect(result?.agents[0]?.sessionId).toBe('s1')
    expect(result).not.toHaveProperty('requestId')
  })

  it('resolves undefined when no daemon answers in time', async () => {
    vi.useFakeTimers()
    try {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      await attachHostDaemon(reg, () => {})
      const pending = reg.modules.hosts.memoryBreakdown([])
      // The broker awaits target/build inputs before arming its timeout.
      await vi.advanceTimersByTimeAsync(10_500)
      await expect(pending).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('agent state', () => {
  const STATE = {
    phase: 'errored' as const,
    since: '2026-06-12T10:00:00.000Z',
    nativeSubagentCount: 0,
    error: { class: 'rate_limit', retryable: true },
  }

  it('agentState from the daemon lands on synced session facts without a legacy push', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const client = sink()
    attachTestClient(reg.clientGateway, client.send)
    client.sent.length = 0
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: STATE,
    })
    expect(client.sent.map((m) => m.type)).not.toContain('sessionAgentStateChanged')
    // Hook events fire often — this must NOT re-broadcast the whole session list.
    expect(client.sent.map((m) => m.type)).not.toContain('sessionsChanged')
    // Late joiners still see the state via listSessions().
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.agentState,
    ).toEqual(STATE)
  })
  // POD-7682 replaced "rebases daemon tracker resets into the canonical synced total": the daemon
  // owns the total and carries it across its own restarts, so the server adds nothing.
  it('stores the working time total the daemon reports, adding nothing (POD-7682)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    const client = sink()
    attachTestClient(reg.clientGateway, client.send)
    client.sent.length = 0

    const send = async (
      phase: 'working' | 'idle',
      workingMsTotal: number,
      since: string,
    ): Promise<void> => {
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: {
          phase,
          since,
          workingMsTotal,
          nativeSubagentCount: 0,
          ...(phase === 'idle' ? { idle: { kind: 'done' as const } } : {}),
        },
      })
    }

    await send('working', 0, '2026-06-12T10:00:00.000Z')
    await send('idle', 5_000, '2026-06-12T10:00:05.000Z')
    await send('working', 5_000, '2026-06-12T10:01:00.000Z')
    await send('idle', 7_000, '2026-06-12T10:01:02.000Z')

    expect(client.sent.map((m) => m.type)).not.toContain('sessionAgentStateChanged')
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.agentState,
    ).toMatchObject({ workingMsTotal: 7_000 })
    // A smaller total is the daemon's to explain; the server stores it as told.
    await send('working', 2_000, '2026-06-12T10:02:00.000Z')
    expect(
      (await reg.sessionStore.sessions.loadSessions()).find((row) => row.id === sessionId)
        ?.workingMsTotal,
    ).toBe(2_000)
  })

  it('stores replayed history without reactions, and reacts to a live change (POD-7682)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/proj',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const reactions = vi.fn()
    reg.bus.on('session.stateChanged', reactions)
    const errored = {
      phase: 'errored' as const,
      since: '2026-06-12T10:00:00.000Z',
      nativeSubagentCount: 0,
      error: { class: 'server_error' as const, retryable: true },
    }
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: errored,
      replayed: true,
    })
    expect((await reg.modules.sessions.sessionById(sessionId))?.agentState).toMatchObject({
      phase: 'errored',
    })
    expect(reactions).not.toHaveBeenCalled()
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase: 'working', since: '2026-06-12T10:01:00.000Z', nativeSubagentCount: 0 },
    })
    expect(reactions).toHaveBeenCalledTimes(1)
  })

  it('agentState for an unknown session is refused as not-yours', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    await expect(
      reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId: asSessionId('ghost'),
        state: STATE,
      }),
    ).resolves.toBe('not-yours')
  })

  /**
   * RE-PINNED ON THE CONTRACT (358ad0ffb POD-4427, POD-4279). This used to pin
   * 'continue\r' typed at the PTY. An agent's continue is now a message from
   * system:auto-continue (POD-4846, `autoContinueSender`): one when-ready
   * `runtimeSendRequest` carrying 'continue' stamped 'auto_continue'. A plain
   * shell (POD-4278) keeps the raw keystroke. The gate is unchanged on both:
   * only while errored.
   */
  it('continueSession hands an agent\'s "continue" to its driver only while errored; a shell gets "continue\\r" typed', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const runtimeSends = (sessionId: SessionId) =>
        daemon.filter((m) => m.type === 'runtimeSendRequest' && m.sessionId === sessionId)
      const ptyInputs = (sessionId: SessionId) =>
        daemon
          .filter(
            (m): m is Extract<ControlMessage, { type: 'input' }> =>
              m.type === 'input' && m.sessionId === sessionId,
          )
          .map((m) => ({
            inputOrigin: m.inputOrigin,
            data: Buffer.from(m.data, 'base64').toString('utf8'),
          }))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/proj',
      })
      await runStarted(reg, sessionId)
      // not errored yet → refused, and nothing is sent
      expect(
        await reg.modules.sessions.continueSession(reg.modules.sessions.serverWriter, {
          sessionId,
        }),
      ).toEqual({ ok: false })
      expect(runtimeSends(sessionId)).toEqual([])
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: STATE,
      })
      expect(
        await reg.modules.sessions.continueSession(reg.modules.sessions.serverWriter, {
          sessionId,
        }),
      ).toEqual({ ok: true })
      // One durable row, like every agent send (POD-4795).
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      expect(durableSends(daemon, sessionId)).toEqual([
        expect.objectContaining({
          text: CONTINUE_IN_SHORT_FRAME,
          origin: 'auto_continue',
          delivery: 'when-ready',
        }),
      ])
      expect(runtimeSends(sessionId)).toEqual([])
      expect(ptyInputs(sessionId)).toEqual([])

      const shell = (await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/proj' }))
        .sessionId
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        ...bind(shell),
        cmd: 'bash',
        agentKind: 'shell',
      })
      expect(
        await reg.modules.sessions.continueSession(reg.modules.sessions.serverWriter, {
          sessionId: shell,
        }),
      ).toEqual({
        ok: false,
      })
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId: shell,
        state: STATE,
      })
      expect(
        await reg.modules.sessions.continueSession(reg.modules.sessions.serverWriter, {
          sessionId: shell,
        }),
      ).toEqual({ ok: true })
      expect(ptyInputs(shell)).toEqual([{ inputOrigin: 'auto_continue', data: 'continue\r' }])
      expect(runtimeSends(shell)).toEqual([])

      expect(
        await reg.modules.sessions.continueSession(reg.modules.sessions.serverWriter, {
          sessionId: asSessionId('ghost'),
        }),
      ).toEqual({
        ok: false,
      })
    } finally {
      await reg.dispose()
    }
  })

  it('sends every configured external push target only when no client is visible', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    // POD-419: the bot token is a server-owned secret and lives in the keyed
    // store, not the blob. Written through the repository here for the same
    // reason the preferences below are: this fixture is arranging state, not
    // exercising the command surface (`service.commands.test.ts` does that).
    await store.secrets.set(
      'notifications.telegramBotToken',
      '123456:secret',
      '2026-07-30T00:00:00.000Z',
    )
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      experimental: { ...settings.experimental, notifications: true },
      notifications: {
        ...settings.notifications,
        web: true,
        ntfyTopic: 'podium-topic',
        telegramChatId: '-100123',
      },
    })
    const ntfy = vi.fn(async () => {})
    const telegram = vi.fn(async () => {})

    try {
      const reg = await SessionRegistry.create(store, { ntfy, telegram }, { instanceId: 'default' })
      const telegramRequest = vi.fn()
      reg.bus.on('notification.telegramRequested', telegramRequest)
      await store.telegramBindings.upsert({
        chatId: '-100123',
        userId: firstAdminMemberId(),
        boundAt: '2026-07-30T00:00:00.000Z',
        boundBy: {
          actor: { kind: 'user', id: firstAdminMemberId() },
          onBehalfOf: firstAdminMemberId(),
        },
      })
      const kinds = createJobKinds()
      const pushJob = defineAttentionPushJob(kinds, { ntfy, telegram }, async (_store, request) => {
        telegramRequest(request)
      })
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/proj',
        title: 'keyboard',
      })
      await runStarted(reg, sessionId)
      const hidden = sink()
      const hiddenId = attachTestClient(reg.clientGateway, hidden.send)
      await reg.clientGateway.routeClientFrame(hiddenId, { type: 'presence', visible: false })
      hidden.sent.length = 0

      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: {
          phase: 'needs_user',
          since: '2026-06-12T10:00:00.000Z',
          nativeSubagentCount: 0,
          need: { kind: 'question', summary: 'SQLite or Postgres?' },
        },
      })

      await expect
        .poll(() => hidden.sent)
        .toContainEqual({
          type: 'attentionEvent',
          sessionId,
          title: 'keyboard needs you',
          body: 'SQLite or Postgres?',
        })
      // The serving process sent the in-app event and executed no push code.
      expect(ntfy).not.toHaveBeenCalled()
      expect(telegramRequest).not.toHaveBeenCalled()
      await runJobNow(store.database, kinds, {
        kind: pushJob.kind,
        workspace: store.workspaceId,
        key: sessionId,
      })
      await expect
        .poll(() => ntfy)
        .toHaveBeenCalledWith('podium-topic', {
          title: 'keyboard needs you',
          body: 'SQLite or Postgres?',
        })
      await expect
        .poll(() => telegramRequest)
        .toHaveBeenCalledWith({
          ownerUserId: firstAdminMemberId(),
          sessionId,
          text: 'keyboard needs you\n\nSQLite or Postgres?',
        })
      expect(telegram).not.toHaveBeenCalled()

      ntfy.mockClear()
      telegramRequest.mockClear()
      const visible = sink()
      const visibleId = attachTestClient(reg.clientGateway, visible.send)
      await reg.clientGateway.routeClientFrame(visibleId, { type: 'presence', visible: true })
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: {
          phase: 'errored',
          since: '2026-06-12T10:01:00.000Z',
          nativeSubagentCount: 0,
          error: { class: 'rate_limit', retryable: true },
        },
      })

      await runJobNow(store.database, kinds, {
        kind: pushJob.kind,
        workspace: store.workspaceId,
        key: sessionId,
      })
      expect(ntfy).not.toHaveBeenCalled()
      expect(telegramRequest).not.toHaveBeenCalled()
      expect(telegram).not.toHaveBeenCalled()
    } finally {
      await store.close()
    }
  })

  it('notifyExternal pushes to every configured target, visible client or not (#470)', async () => {
    // The subscription "Notify" switch is an explicit standing request — unlike the
    // attention path it must NOT be suppressed by an open browser tab.
    const store = await openTestStore(':memory:', TEST_MACHINE)
    // POD-419: the bot token is a server-owned secret and lives in the keyed
    // store, not the blob. Written through the repository here for the same
    // reason the preferences below are: this fixture is arranging state, not
    // exercising the command surface (`service.commands.test.ts` does that).
    await store.secrets.set(
      'notifications.telegramBotToken',
      '123456:secret',
      '2026-07-30T00:00:00.000Z',
    )
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      experimental: { ...settings.experimental, notifications: true },
      notifications: {
        ...settings.notifications,
        ntfyTopic: 'podium-topic',
        telegramChatId: '-100123',
      },
    })
    const ntfy = vi.fn(async () => {})
    const telegram = vi.fn(async () => {})
    try {
      const reg = await SessionRegistry.create(store, { ntfy, telegram }, { instanceId: 'default' })
      const visible = sink()
      const visibleId = attachTestClient(reg.clientGateway, visible.send)
      await reg.clientGateway.routeClientFrame(visibleId, { type: 'presence', visible: true })

      const notice = { title: 'Podium: issue.closed', body: 'issue.closed fired for iss_x' }
      await reg.modules.notify.notifyExternal(notice)

      expect(ntfy).toHaveBeenCalledWith('podium-topic', notice)
      expect(telegram).toHaveBeenCalledWith(
        { botToken: '123456:secret', chatId: '-100123' },
        notice,
      )
    } finally {
      await store.close()
    }
  })

  it('connects Telegram from a start-code update', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    // POD-419: the bot token is a server-owned secret and lives in the keyed
    // store, not the blob. Written through the repository here for the same
    // reason the preferences below are: this fixture is arranging state, not
    // exercising the command surface (`service.commands.test.ts` does that).
    await store.secrets.set(
      'notifications.telegramBotToken',
      '123456:secret',
      '2026-07-30T00:00:00.000Z',
    )
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      notifications: {
        ...settings.notifications,
      },
    })
    const getMe = vi.fn().mockResolvedValue({ username: 'mwpodium_bot' })
    vi.spyOn(store.telegramPoll, 'setupUpdates').mockResolvedValue([
      {
        update_id: 12,
        message: {
          chat: { id: 129784115, type: 'private', title: 'Member' },
          text: '/start PODIUM123',
        },
      },
    ])
    const sendMessage = vi.fn().mockResolvedValue(undefined)

    try {
      const reg = await SessionRegistry.create(
        store,
        { ntfy: vi.fn(), telegram: vi.fn() },
        {
          instanceId: 'default',
          telegramSetup: { getMe, sendMessage },
          generateTelegramSetupCode: () => 'PODIUM123',
          now: () => 1_000,
        },
      )

      const setup = await reg.modules.settings.startTelegramSetup(firstAdminMemberId())
      expect(setup).toEqual({
        setupId: expect.any(String),
        code: 'PODIUM123',
        botUsername: 'mwpodium_bot',
        telegramUrl: 'https://t.me/mwpodium_bot?start=PODIUM123',
        expiresAt: new Date(301_000).toISOString(),
      })

      const result = await reg.modules.settings.pollTelegramSetup(
        setup.setupId,
        firstAdminMemberId(),
      )

      expect(result.status).toBe('connected')
      if (result.status !== 'connected') throw new Error('expected setup to connect')
      expect(result.settings.notifications.telegramChatId).toBe('129784115')
      expect(sendMessage).toHaveBeenCalledWith(
        { botToken: '123456:secret', chatId: '129784115' },
        expect.stringContaining('Telegram notifications are connected'),
      )

      // POD-1080: the ceremony now writes a BINDING, and this is the only test
      // that sees it through the real composition root — a real `SessionStore`,
      // the real `SessionRegistry` wiring, and the real `deviceGradeSoleOwner`
      // that supplies the minting user. The service-level tests can vary that
      // user; only this one proves the root actually supplies one.
      const bindings = await store.telegramBindings.list()
      expect(bindings).toHaveLength(1)
      expect(bindings[0]?.chatId).toBe('129784115')
      expect(bindings[0]?.userId).toBe(firstAdminMemberId())
      // …and it RESOLVES, which is what the inbound gate will ask. Asserting the
      // row exists is not the same claim as the chat being usable.
      expect(resolveTelegramPrincipal(bindings, '129784115')).toEqual({
        ok: true,
        userId: firstAdminMemberId(),
      })
      // The negative control on the same live table: any OTHER chat still
      // resolves to nobody, so the ceremony bound one chat rather than opening
      // the edge.
      expect(resolveTelegramPrincipal(bindings, '99999').ok).toBe(false)
    } finally {
      await store.close()
    }
  })

  it('sends a catch-up Telegram push when Telegram is enabled for an existing attention session', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const ntfy = vi.fn(async () => {})
    const telegram = vi.fn(async () => {})

    try {
      const reg = await SessionRegistry.create(store, { ntfy, telegram }, { instanceId: 'default' })
      const telegramRequest = vi.fn()
      reg.bus.on('notification.telegramRequested', telegramRequest)
      await store.telegramBindings.upsert({
        chatId: '-100123',
        userId: firstAdminMemberId(),
        boundAt: '2026-07-30T00:00:00.000Z',
        boundBy: {
          actor: { kind: 'user', id: firstAdminMemberId() },
          onBehalfOf: firstAdminMemberId(),
        },
      })
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/proj',
        title: 'keyboard',
      })
      await runStarted(reg, sessionId)
      const visible = sink()
      const visibleId = attachTestClient(reg.clientGateway, visible.send)
      await reg.clientGateway.routeClientFrame(visibleId, { type: 'presence', visible: true })

      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: {
          phase: 'needs_user',
          since: '2026-06-12T10:00:00.000Z',
          nativeSubagentCount: 0,
          need: { kind: 'question', summary: 'SQLite or Postgres?' },
        },
      })

      expect(telegram).not.toHaveBeenCalled()

      // The bot token is a SERVER-OWNED SECRET and no longer rides the blob
      // write (POD-420): `settings.set` refuses a secret change, so configuring
      // one goes through the online-sensitive command that exists for it.
      await reg.modules.settings.setSecret('notifications.telegramBotToken', '123456:secret')
      const settings = await reg.modules.settings.getSettings()
      await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
        ...settings,
        experimental: { ...settings.experimental, notifications: true },
        notifications: {
          ...settings.notifications,
          telegramChatId: '-100123',
        },
      })

      expect(telegramRequest).toHaveBeenCalledWith({
        ownerUserId: firstAdminMemberId(),
        sessionId,
        text: 'keyboard needs you\n\nSQLite or Postgres?',
      })
      expect(telegram).not.toHaveBeenCalled()
      expect(ntfy).not.toHaveBeenCalled()

      telegramRequest.mockClear()
      const updated = await reg.modules.settings.getSettings()
      await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
        ...updated,
        notifications: {
          ...updated.notifications,
          web: false,
        },
      })

      expect(telegramRequest).not.toHaveBeenCalled()
    } finally {
      await store.close()
    }
  })
})

describe('structured transcript channel', () => {
  it('replays nothing on an empty subscribe, then streams live deltas', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const client = sink()
    const clientId = attachTestClient(reg.clientGateway, client.send)
    // Empty cache → subscribe sends no replay delta (NOT a snapshot/reset — the
    // client loads its history off disk via transcriptRead, not the stream).
    await reg.clientGateway.routeClientFrame(clientId, { type: 'transcriptSubscribe', sessionId })
    expect(client.sent.filter((m) => m.type === 'transcriptDelta')).toEqual([])

    const item = { id: 'u1', role: 'user' as const, text: 'hi', cursor: 'c1' }
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [item],
      tail: 'c1',
    })
    expect(client.sent).toContainEqual({
      type: 'transcriptDelta',
      sessionId,
      items: [item],
      tail: 'c1',
    })

    // A reset delta (tailer switched files) clears the cache and fans out reset:true.
    const item2 = { id: 'u2', role: 'user' as const, text: 'again', cursor: 'c2' }
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [item2],
      reset: true,
    })
    expect(client.sent.at(-1)).toEqual({
      type: 'transcriptDelta',
      sessionId,
      items: [item2],
      reset: true,
    })
  })

  it('replays only cached items after `since`, and the whole cache when since is unknown', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    // Seed the recent-delta cache via live deltas.
    const a = { id: 'a', role: 'user' as const, text: 'a', cursor: 'c1' }
    const b = { id: 'b', role: 'assistant' as const, text: 'b', cursor: 'c2' }
    const c = { id: 'c', role: 'user' as const, text: 'c', cursor: 'c3' }
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [a, b, c],
      tail: 'c3',
    })

    // since=c1 → replay strictly after it (b, c).
    const known = sink()
    const knownId = attachTestClient(reg.clientGateway, known.send)
    await reg.clientGateway.routeClientFrame(knownId, {
      type: 'transcriptSubscribe',
      sessionId,
      since: 'c1',
    })
    expect(known.sent.filter((m) => m.type === 'transcriptDelta')).toEqual([
      { type: 'transcriptDelta', sessionId, items: [b, c] },
    ])

    // since unknown to the cache → replay the whole cache (client cursor-dedups).
    const stale = sink()
    const staleId = attachTestClient(reg.clientGateway, stale.send)
    await reg.clientGateway.routeClientFrame(staleId, {
      type: 'transcriptSubscribe',
      sessionId,
      since: 'c0-older',
    })
    expect(stale.sent.filter((m) => m.type === 'transcriptDelta')).toEqual([
      { type: 'transcriptDelta', sessionId, items: [a, b, c] },
    ])

    // since = the newest cached cursor → nothing after it, send nothing.
    const caught = sink()
    const caughtId = attachTestClient(reg.clientGateway, caught.send)
    await reg.clientGateway.routeClientFrame(caughtId, {
      type: 'transcriptSubscribe',
      sessionId,
      since: 'c3',
    })
    expect(caught.sent.filter((m) => m.type === 'transcriptDelta')).toEqual([])
  })

  it('a subscriber needs no PTY attachment, and unsubscribe stops the stream', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const client = sink()
    const clientId = attachTestClient(reg.clientGateway, client.send)
    await reg.clientGateway.routeClientFrame(clientId, { type: 'transcriptSubscribe', sessionId })
    await reg.clientGateway.routeClientFrame(clientId, { type: 'transcriptUnsubscribe', sessionId })
    // Count transcript-stream frames only: the first delta flips the session's
    // transcriptAvailable flag, which broadcasts a sessionsChanged to every
    // client (subscribed or not) — that capability flip is not a stream frame.
    const frames = () => client.sent.filter((m) => m.type === 'transcriptDelta').length
    const before = frames()
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [{ id: 'x', role: 'user', text: 'unseen', cursor: 'cx' }],
    })
    expect(frames()).toBe(before)
  })

  it('a daemon transcriptDelta drives the Claude first-prompt title', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const client = sink()
    attachTestClient(reg.clientGateway, client.send)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [{ id: 'u1', role: 'user', text: 'Refactor the transcript reader', cursor: 'c1' }],
      tail: 'c1',
    })
    // First-prompt fallback names the session from the first user prompt.
    expect(client.sent.map((m) => m.type)).not.toContain('sessionTitleChanged')
    const titled = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(titled?.title).toContain('Refactor')
  })

  it('a leading slash command never titles the session — the first REAL prompt does', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const client = sink()
    attachTestClient(reg.clientGateway, client.send)
    // The user opened the session by typing `/model`. Claude records that turn as a
    // pseudo-XML wrapper, NOT as a prompt — titling from it used to produce the
    // literal "<command-name>/model</command-name>" and lock it in forever.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [
        {
          id: 'u1',
          role: 'user',
          text: '<command-name>/model</command-name>\n<command-message>model</command-message>',
          cursor: 'c1',
        },
      ],
      tail: 'c1',
    })
    expect(client.sent.filter((m) => ['sessionTitleChanged'].includes(m.type))).toEqual([])

    // …then they say what they actually want. THAT titles the session.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptDelta',
      sessionId,
      items: [{ id: 'u2', role: 'user', text: 'Refactor the transcript reader', cursor: 'c2' }],
      tail: 'c2',
    })
    const titled = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(titled?.title).toContain('Refactor')
    expect(titled?.title).not.toContain('command-name')
  })

  it('refuses a command-wrapper title arriving over the OSC title channel', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const client = sink()
    attachTestClient(reg.clientGateway, client.send)
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionTitle', {
      sessionId,
      title: '<command-name>/effort</command-name>',
      source: 'osc',
    })
    expect(client.sent.filter((m) => ['sessionTitleChanged'].includes(m.type))).toEqual([])
  })
})

describe('readTranscript (disk read via daemon — no cache short-circuit)', () => {
  it('a LIVE session with an EMPTY cache still round-trips to the daemon (the bug fix)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    // A live, bound session whose recent-delta cache is empty (e.g. right after a
    // server restart). The OLD code short-circuited and returned [] without ever
    // asking the daemon — the core bug. The new code MUST round-trip to disk.
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))

    const p = reg.modules.rpc.readTranscript(
      { sessionId, direction: 'before', limit: 50 },
      { kind: 'user', id: firstAdminMemberId() },
    )
    await expect.poll(() => daemon.some((m) => m.type === 'transcriptRead')).toBe(true)
    const req = daemon.find((m) => m.type === 'transcriptRead') as
      | { requestId: string; direction: string; limit: number; sessionId: string }
      | undefined
    expect(req).toBeDefined()
    if (!req) throw new Error('transcriptRead not sent — short-circuit regression')
    expect(req.direction).toBe('before')
    expect(req.limit).toBe(50)
    expect(req.sessionId).toBe(sessionId)

    const items = [{ id: 'd1', role: 'user' as const, text: 'from disk', cursor: 'c1' }]
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptReadResult',
      requestId: req.requestId,
      sessionId,
      items,
      head: 'c1',
      tail: 'c1',
      hasMore: true,
    })
    await expect(p).resolves.toEqual({ items, head: 'c1', tail: 'c1', hasMore: true })
  })

  it('passes anchor/direction/limit + agentKind/cwd/resume through to the daemon message', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'codex',
      cwd: '/repo',
      resume: { kind: 'codex-rollout', value: '/r/rollout.jsonl' },
      conversationId: 'conv-1',
    })
    await runStarted(reg, sessionId)

    const p = reg.modules.rpc.readTranscript(
      {
        sessionId,
        anchor: 'c42',
        direction: 'after',
        limit: 200,
      },
      { kind: 'user', id: firstAdminMemberId() },
    )
    await expect.poll(() => daemon.some((m) => m.type === 'transcriptRead')).toBe(true)
    const req = daemon.find((m) => m.type === 'transcriptRead') as
      | {
          requestId: string
          agentKind: string
          cwd: string
          resume?: { kind: string; value: string }
          anchor?: string
          direction: string
          limit: number
        }
      | undefined
    expect(req).toBeDefined()
    if (!req) throw new Error('transcriptRead not sent')
    expect(req.agentKind).toBe('codex')
    expect(req.cwd).toBe('/repo')
    expect(req.resume).toEqual({ kind: 'codex-rollout', value: '/r/rollout.jsonl' })
    expect(req.anchor).toBe('c42')
    expect(req.direction).toBe('after')
    expect(req.limit).toBe(200)

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'transcriptReadResult',
      requestId: req.requestId,
      sessionId,
      items: [],
      hasMore: false,
    })
    await expect(p).resolves.toEqual({ items: [], hasMore: false })
  })

  it('resolves an empty page for an unknown session (no daemon round-trip)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    await expect(
      reg.modules.rpc.readTranscript(
        { sessionId: asSessionId('nope'), direction: 'before', limit: 10 },
        { kind: 'user', id: firstAdminMemberId() },
      ),
    ).resolves.toEqual({ items: [], hasMore: false })
    expect(daemon.find((m) => m.type === 'transcriptRead')).toBeUndefined()
  })
})

/**
 * THE TWO LANES AGREE FROM HERE, AND THIS IS THE SENTENCE THAT SAYS SO (POD-2837).
 *
 * `apps/server/src/modules/sessions/inbox.test.ts` is the unit lane over the
 * same call, and it asserts `{ok: true, queued: true}` for a chat send to a
 * bound claude-code session with nothing on the PTY until the readiness window
 * has run. This file used to assert the opposite about that one call — a bare
 * `{ok: true}` and a bracketed paste on the wire at +100ms of fake time. The
 * tip carried both answers; only one lane was gated; an eleven-test regression
 * stayed invisible for three days.
 *
 * THE QUEUE IS THE CONTRACT for a bound, idle claude-code session (ruled
 * 2026-08-26, `docs/plans/pod-1761-release-ledger.md`). A bind makes a session
 * live BEFORE its composer is mounted, and bytes typed into an unmounted
 * composer are accepted by the pty and dropped by the app (POD-2116) — a
 * SILENT loss, where the queue's cost is a visible wait. Claude's composer
 * readiness cannot be observed at all (`composerReadiness: 'confirmed-turn'`,
 * POD-2823), so the only proof it will take typing is a user turn in the
 * transcript, and no synchronous contract can be honoured for it.
 *
 * SO IF YOU CHANGE ONE LANE, CHANGE THE OTHER. A repo that asserts both
 * answers drifts back to whichever one nobody runs. There are four files in
 * that set, not two: `relay.outbox.test.ts` (BOUNDARY) and
 * `modules/sessions/oracle-commands.test.ts` (SERVICES) were brought to the
 * same answer by POD-2842.
 *
 * WHAT DID NOT CHANGE IS A SINGLE BYTE. The paste wrapper, the separated CR,
 * the bounded submit retry and the needs_user guard are asserted below exactly
 * as they were — same envelopes, same `\r`, same counts. Only the moment they
 * are asserted at moved, and the tests now reach the typing by driving the
 * queue instead of by assuming there is no queue.
 */
/**
 * THE CHAT SEND PATH, RE-PINNED ON THE DRIVER CONTRACT (358ad0ffb / 81460a99b
 * POD-4427 / POD-4279; cfb9924a7 POD-4661; fdc7bad1e POD-4666).
 *
 * This describe used to pin the server TYPING an agent's chat send: the
 * bracketed paste, a CR delayed into its own PTY read, a bounded CR retry while
 * no user turn echoed (POD-152), Grok's raw first turn (POD-901), and the #473
 * refusal to type into an open menu. 358ad0ffb deleted that machine from
 * inbox.ts. Every one of those keystrokes now belongs to the daemon's terminal
 * driver and is pinned there:
 *   - paste then a separate CR: apps/daemon/src/runtime/terminal-driver.test.ts
 *     "types a later Grok turn as bracketed paste and a separate CR, never one chunk"
 *   - Grok's raw first turn: terminal-driver.test.ts "does not type a raw first
 *     turn into a grok that is past its first turn" and "...into an ADOPTED
 *     conversation whose replay buffer has rolled";
 *     packages/harness/src/driver/families/terminal/terminal.test.ts "guards the
 *     envelope-less raw first turn too"
 *   - submit confirmation and CR nudges (POD-152): terminal.test.ts "derives the
 *     verification window from the retry ladder, one tick longer", "fences the
 *     delayed Enter and confirmation nudges after cancellation", "keeps the
 *     original proof watch while busy, without submitting another payload";
 *     terminal-driver.test.ts describe "the echo baseline"
 *   - the menu guard (#473): terminal-driver.test.ts "refuses a send while a
 *     native prompt is open, and typing nothing is the point" and "POD-4387:
 *     needs_user still refuses on an unsettled session instead of queueing"
 *   - ESC before an interrupt's text: terminal-driver.test.ts "sends ESC before
 *     the replacement prompt on an interrupt delivery"
 *
 * WHAT THE SERVER STILL DOES, pinned here. An agent's send is ONE durable row,
 * handed on at once as ONE `runtimeDurableSendRequest` carrying the text
 * verbatim, whatever the server believes the agent's phase is (cfb9924a7). A
 * plain shell (POD-4278) has no driver, so it keeps raw PTY bytes: the paste
 * and its CR at once, with no timers behind them, and the #473 menu refusal on
 * both its direct and its queued path (inbox.ts `sendText`, `forwardShellRows`).
 */
describe('sendText (chat send path)', () => {
  const readInputs = (daemon: ControlMessage[]): string[] =>
    daemon
      .filter((m) => m.type === 'input')
      .map((m) => Buffer.from((m as { data: string }).data, 'base64').toString())
  const agentStateMsg = (
    sessionId: SessionId,
    phase: AgentPhase,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      sessionId,
      state: { phase, since: '2026-01-01T00:00:00.000Z', nativeSubagentCount: 0, ...extra },
    }) as const
  const shellBind = (sessionId: SessionId) =>
    ({ ...bind(sessionId), cmd: 'bash', agentKind: 'shell' }) as const

  async function liveAgent(reg: SessionRegistry) {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    return sessionId
  }
  async function liveShell(reg: SessionRegistry) {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, shellBind(sessionId))
    return sessionId
  }

  it('POD-901: a first Grok chat send is handed to its driver as the plain text — the raw first-turn keystrokes are the driver’s', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'grok',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        ...bind(sessionId),
        cmd: 'grok',
        agentKind: 'grok',
      })
      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId,
          text: 'start this chat',
        }),
      ).toEqual({
        ok: true,
        queued: true,
      })
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      // The text exactly as the human wrote it: no paste envelope, no CR, and
      // no raw-keystroke variant. Whether a cold Grok TUI needs raw keys is the
      // driver's question (`rawFirstTurn`, terminal-driver.ts).
      expect(durableSends(daemon, sessionId)[0]).toMatchObject({
        text: 'start this chat',
        origin: 'controller',
        deliveryRecovery: false,
      })
      expect(readInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
    }
  })

  it('a single-line send reaches an agent as ONE durable send and is never typed; a shell gets the bracketed paste and its CR at once', async () => {
    vi.useFakeTimers()
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const agent = await liveAgent(reg)
      const shell = await liveShell(reg)

      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: agent,
          text: 'run the tests',
        }),
      ).toEqual({
        ok: true,
        queued: true,
      })
      await vi.waitFor(() => expect(durableSends(daemon, agent)).toHaveLength(1))
      const [handedOn] = durableSends(daemon, agent)
      expect(handedOn).toMatchObject({ text: 'run the tests', origin: 'controller' })
      // The daemon takes custody, as a real one does at once.
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'runtimeSendResult',
        requestId: handedOn!.requestId,
        sessionId: agent,
        receipt: {
          outcome: 'queued',
          position: 1,
          deliveredAs: 'queue',
          at: '2026-01-01T00:00:00.000Z',
        },
      })

      // The shell's answer is a plain ok: the bytes are on the wire already.
      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: shell,
          text: 'run the tests',
        }),
      ).toEqual({
        ok: true,
      })
      expect(readInputs(daemon)).toEqual(['\x1b[200~run the tests\x1b[201~', '\r'])
      // No timers behind them (358ad0ffb): no delayed CR, no retried CR,
      // nothing ever typed for the agent, and nothing re-sent after custody.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(readInputs(daemon)).toEqual(['\x1b[200~run the tests\x1b[201~', '\r'])
      expect(durableSends(daemon, shell)).toEqual([])
      expect(durableSends(daemon, agent)).toHaveLength(1)
    } finally {
      await reg.dispose()
      vi.useRealTimers()
    }
  })

  it('a multi-line send reaches an agent verbatim, newline and all; a shell keeps the newline INSIDE the paste envelope', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const agent = await liveAgent(reg)
      const shell = await liveShell(reg)

      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: agent,
          text: 'a\nb',
        }),
      ).toEqual({
        ok: true,
        queued: true,
      })
      await vi.waitFor(() => expect(durableSends(daemon, agent)).toHaveLength(1))
      expect(durableSends(daemon, agent)[0]?.text).toBe('a\nb')

      // The embedded newline must never be the thing that submits a
      // half-written message: it stays inside the envelope, and the one CR
      // after it is the submit.
      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: shell,
          text: 'a\nb',
        }),
      ).toEqual({
        ok: true,
      })
      expect(readInputs(daemon)).toEqual(['\x1b[200~a\nb\x1b[201~', '\r'])
    } finally {
      await reg.dispose()
    }
  })

  it('#473: a plain shell waiting on a menu refuses a send — no paste, no CR; an agent’s send still goes to its driver', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const shell = await liveShell(reg)
      const agent = await liveAgent(reg)
      for (const sessionId of [shell, agent]) {
        await reportToServer(
          reg,
          reg.sessionStore.hostMachine!.id,
          'sessionAgentState',
          agentStateMsg(sessionId, 'needs_user', { need: { kind: 'question' } }),
        )
      }

      // The shell: the submitting CR would answer the highlighted default, so
      // nothing at all reaches the PTY, and the caller hears "no", not "later".
      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: shell,
          text: 'this must NOT submit the menu',
        }),
      ).toEqual({ ok: false })
      expect(readInputs(daemon)).toEqual([])
      expect(await reg.sessionStore.sync.listQueuedMessages(shell)).toEqual([])

      // The agent: the server's phase is a lagging copy of the daemon's, so it
      // does not hold the send on it (cfb9924a7). The row goes to the driver,
      // which owns the menu guard.
      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: agent,
          text: 'for the driver',
        }),
      ).toEqual({
        ok: true,
        queued: true,
      })
      await vi.waitFor(() => expect(durableSends(daemon, agent)).toHaveLength(1))
      expect(durableSends(daemon, agent)[0]?.text).toBe('for the driver')
      expect(readInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
    }
  })

  /**
   * THE SHELL'S BACKSTOP, REACHED THE WAY THE QUEUE REACHES IT (POD-2837, #473).
   *
   * The test above refuses a menu at accept time on `sendText`. A queued row
   * (`queueText`) is accepted whatever the phase, so the drain's own guard in
   * `forwardShellRows` is the only thing between it and the menu: the row
   * must wait, still durable, and be typed once the menu clears (the re-arm
   * in `stateChanged`). This used to be pinned on a claude-code session; since
   * 358ad0ffb an agent's rows never reach the PTY at all, so the guard it
   * named only exists for shells, and it is pinned there.
   */
  it('#473: a queued row that meets a menu at the shell’s drain waits, and is typed once the menu clears', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const shell = await liveShell(reg)
      await reportToServer(
        reg,
        reg.sessionStore.hostMachine!.id,
        'sessionAgentState',
        agentStateMsg(shell, 'needs_user', { need: { kind: 'question' } }),
      )

      expect(
        await reg.modules.sessions.queueText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: shell,
          text: 'queued before the menu',
        }),
      ).toEqual({
        ok: true,
        queued: true,
      })
      // Held at the drain: no paste, above all no CR, and the row is still the
      // operator's.
      expect(readInputs(daemon)).toEqual([])
      expect(await reg.sessionStore.sync.listQueuedMessages(shell)).toHaveLength(1)

      await reportToServer(
        reg,
        reg.sessionStore.hostMachine!.id,
        'sessionAgentState',
        agentStateMsg(shell, 'idle'),
      )
      await vi.waitFor(() =>
        expect(readInputs(daemon)).toEqual(['\x1b[200~queued before the menu\x1b[201~', '\r']),
      )
      await vi.waitFor(async () =>
        expect(await reg.sessionStore.sync.listQueuedMessages(shell)).toEqual([]),
      )
    } finally {
      await reg.dispose()
    }
  })

  it('#473: once the menu resolves (phase leaves needs_user), a fresh sendText to the shell types at once', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const shell = await liveShell(reg)
      await reportToServer(
        reg,
        reg.sessionStore.hostMachine!.id,
        'sessionAgentState',
        agentStateMsg(shell, 'needs_user', { need: { kind: 'question' } }),
      )
      expect(
        (
          await reg.modules.sessions.sendText({
            writer: reg.modules.sessions.serverWriter,
            sessionId: shell,
            text: 'held',
          })
        ).ok,
      ).toBe(false)
      // Human answers the menu → phase → idle.
      await reportToServer(
        reg,
        reg.sessionStore.hostMachine!.id,
        'sessionAgentState',
        agentStateMsg(shell, 'idle'),
      )
      // ACCEPTED now, because the menu is gone — and the refusal above is the
      // proof nothing was swallowed on the way: only this send is typed.
      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId: shell,
          text: 'now ok',
        }),
      ).toEqual({
        ok: true,
      })
      expect(readInputs(daemon)).toEqual(['\x1b[200~now ok\x1b[201~', '\r'])
    } finally {
      await reg.dispose()
    }
  })

  it('#473: interrupt reaches an agent waiting on a menu as one durable row in the interrupt mode, nothing typed', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const sessionId = await liveAgent(reg)
      await reportToServer(
        reg,
        reg.sessionStore.hostMachine!.id,
        'sessionAgentState',
        agentStateMsg(sessionId, 'needs_user', { need: { kind: 'question' } }),
      )
      daemon.length = 0

      expect(
        await reg.modules.sessions.interruptText({
          writer: reg.modules.sessions.serverWriter,
          sessionId,
          text: 'stop and read this',
        }),
      ).toEqual({ ok: true, queued: true })
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      // The row carries the mode; the daemon's queue decides whether there is
      // a turn or a menu to cut, and cuts it before typing (POD-4795). The
      // server sends no stop of its own and types nothing.
      expect(durableSends(daemon, sessionId)[0]).toMatchObject({
        text: 'stop and read this',
        delivery: 'interrupt',
      })
      expect(daemon.filter((m) => m.type === 'runtimeInterruptRequest')).toEqual([])
      expect(readInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
    }
  })

  it('refuses for exited sessions', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    expect(
      await reg.modules.sessions.sendText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'hello?',
      }),
    ).toEqual({
      ok: false,
    })
  })
})

/**
 * NO READINESS WINDOW (cfb9924a7 POD-4661; 4bd403fed).
 *
 * This describe used to pin the server holding a queued row until the spawned
 * TUI had drawn and gone quiet (quiet + floor), with a fallback for a silent
 * spawn after a max window (#5b). The server no longer waits on anything it
 * observes of the agent: readiness is the daemon's delivery queue (pinned in
 * apps/daemon/src/runtime/terminal-driver.test.ts describe "the queue drain":
 * "does not type into a session that is still starting", "delivers once the CLI
 * is up"). What the server does, pinned here, is hand the row on at once.
 * Each case runs on a virtual clock and allows it far less time than the
 * shortest window the old design waited, so a reintroduced wait reads red.
 */
describe('queueText drain (the server hands rows on at once — no readiness window)', () => {
  /** Far below the old quiet+floor window (~1.4 s) and its 5-7 s silent fallback. */
  const NO_WINDOW_MS = 50
  const codexBind = (sessionId: SessionId) =>
    ({ ...bind(sessionId), cmd: 'codex', agentKind: 'codex' }) as const

  it('hands a row queued while the TUI is still drawing to the daemon at once — no output-settle wait', async () => {
    vi.useFakeTimers()
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, codexBind(sessionId)) // -> live
      // The TUI is drawing: output arrives right up to the send.
      for (let seq = 0; seq < 10; seq += 1) {
        await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
          type: 'agentFrame',
          sessionId,
          seq,
          data: 'eA==',
        })
      }
      await reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'deferred-msg',
      })
      await vi.advanceTimersByTimeAsync(NO_WINDOW_MS)
      expect(durableSends(daemon, sessionId).map((send) => send.text)).toEqual(['deferred-msg'])
      expect(ptyInputsWith(daemon, 'deferred-msg')).toEqual([])
    } finally {
      await reg.dispose()
      vi.useRealTimers()
    }
  })

  it('hands a brand-new session’s row on from admission, while it is still starting', async () => {
    vi.useFakeTimers()
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/w',
      }) // 'starting'
      await reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'too-early',
      })
      await vi.advanceTimersByTimeAsync(NO_WINDOW_MS)
      // 4bd403fed: a new session (no transcript yet) forwards from admission;
      // the daemon's delivery queue holds it until the CLI is up.
      expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
        'starting',
      )
      expect(durableSends(daemon, sessionId).map((send) => send.text)).toEqual(['too-early'])
      expect(ptyInputsWith(daemon, 'too-early')).toEqual([])
    } finally {
      await reg.dispose()
      vi.useRealTimers()
    }
  })

  it('hands a silent spawn’s row on at once — there is no fallback window to wait out', async () => {
    vi.useFakeTimers()
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, codexBind(sessionId)) // live, never emits output
      await reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'silent-msg',
      })
      await vi.advanceTimersByTimeAsync(NO_WINDOW_MS)
      expect(durableSends(daemon, sessionId).map((send) => send.text)).toEqual(['silent-msg'])
      expect(ptyInputsWith(daemon, 'silent-msg')).toEqual([])
    } finally {
      await reg.dispose()
      vi.useRealTimers()
    }
  })
})

describe('hibernation', () => {
  async function liveSession(reg: SessionRegistry, daemon: ControlMessage[]) {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'abc-123' },
    })
    return sessionId
  }

  /**
   * The fence defers the daemon's inventory write. Idle pressure is no longer the
   * server's write to defer (POD-7681): the daemon parks by itself and reports it,
   * so a host sample during the fence only updates what people see.
   */
  it('defers daemon inventory writes across the transfer fence', async () => {
    // Store shutdown drains workspace wake-ups on setImmediate; keep host turns real.
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    vi.setSystemTime(new Date('2026-08-18T00:00:00.000Z'))
    const store = await SessionStore.open(':memory:', { id: TEST_MACHINE })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (message) => daemon.push(message))

      await store.beginTransferFence()
      await expect(
        reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
          type: 'inventoryReport',
          machineId: reg.sessionStore.hostMachine!.id,
          inventory: {
            os: 'linux',
            arch: 'x64',
            podiumVersion: 'fenced-report',
            agents: [],
            tools: [],
          },
        }),
      ).resolves.toBeUndefined()
      await expect(
        reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
          type: 'hostMetrics',
          hostname: 'box',
          sampledAt: new Date().toISOString(),
          memory: {
            totalBytes: 100,
            availableBytes: 90,
            swapTotalBytes: 0,
            swapFreeBytes: 0,
          },
        }),
      ).resolves.toBeUndefined()
      expect(
        (await store.machines.getMachine(reg.sessionStore.hostMachine!.id))?.inventory,
      ).toBeUndefined()

      await store.endTransferFence()
      await reg.modules.machines.resumeAfterTransferFence()
      expect(
        (await store.machines.getMachine(reg.sessionStore.hostMachine!.id))?.inventory,
      ).toMatchObject({
        podiumVersion: 'fenced-report',
      })
    } finally {
      await reg.dispose()
      await store.close()
      vi.useRealTimers()
    }
  })

  it('does not write the DB on every output frame — coalesces to the flush', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    const spy = vi.spyOn(store.sessions, 'upsertSession')
    for (let i = 0; i < 50; i++) {
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'agentFrame',
        sessionId,
        seq: i,
        data: 'eA==',
      })
    }
    const duringFrames = spy.mock.calls.length
    expect(spy.mock.calls.length - duringFrames).toBeLessThanOrEqual(1) // one write at flush
    expect(duringFrames).toBe(0) // zero writes during the 50 frames
  })

  it('dispose stops the periodic flush timer (no DB write after shutdown) and is idempotent', async () => {
    vi.useFakeTimers()
    try {
      const store = await openTestStore(':memory:', TEST_MACHINE)
      const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const sessionId = await liveSession(reg, daemon)
      // Mark the session dirty so a timer tick WOULD persist it if the timer still ran.
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'agentFrame',
        sessionId,
        seq: 0,
        data: 'eA==',
      })
      await reg.dispose()
      // Calling dispose twice must be safe (graceful-shutdown path may double-fire).
      await reg.dispose()
      const spy = vi.spyOn(store.sessions, 'upsertSession')
      // Advance well past the 12s flush interval — the timer is cleared, so nothing fires.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('seeds the stored activity report from the DB on a fresh registry (survives restart)', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    const outputAt = '2026-09-01T00:00:01.000Z'
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionActivity', {
      sessionId,
      active: true,
      busy: false,
      lastInputAt: null,
      lastHumanInputAt: null,
      lastOutputAt: outputAt,
    })
    // New registry on the SAME store — simulates a restart.
    const reg2 = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    // biome-ignore lint/suspicious/noExplicitAny: inspect the rehydrated session
    const seeded = (reg2 as any).modules.sessions.sessions.get(sessionId)
    expect(seeded.activity).toMatchObject({ lastOutputAt: outputAt, active: true })
  })

  /**
   * THE PARK IS ONE MACHINE COMMAND (POD-7756).
   *
   * A park used to be a stop request to the driver and, unconfirmed, a `kill`
   * frame. It is now one stored `session.park` machine command: the daemon ends
   * the process and reports one result, and `ok: true` means the row and the
   * command are stored. Nothing goes on the link with the park.
   */
  it('hibernate stores one park command, keeps the row, survives the agentExit echo', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)

    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    expect(await openParkCommands(reg.sessionStore, sessionId)).toHaveLength(1)
    expect(
      daemon.filter(
        (m) =>
          (m.type === 'runtimeLifecycleRequest' || m.type === 'kill') && m.sessionId === sessionId,
      ),
    ).toEqual([])
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]).toMatchObject({
      sessionId,
      status: 'hibernated',
    })
    // The daemon's kill produces an exit — it must not flip hibernated → exited.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
  })

  // POD-1953. A park flips the row before the kill is on the wire, so 'hibernated'
  // is only ever a claim about a kill that was REQUESTED. When the reap silently
  // failed the row said parked over a running agent for hours, and the next Resume
  // spawned a second process under a label the first still owned (POD-1945). The
  // daemon now reports what the reap actually did, and the durable host wins.
  it('revives a parked row whose kill the daemon could not confirm', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )

    daemon.length = 0
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionKillResult',
      sessionId,
      durableLabel: `podium-${sessionId}`,
      killed: false,
      reason: 'the durable host is still running',
    })

    // Live and awaiting a rebind (server-only): the daemon disposed the PTY bridge
    // when it took the kill, so the reattach below binds a new one.
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('live')
    expect(daemon.map((m) => m.type)).toContain('reattach')
  })

  // POD-2249. For the PTY family the revive's reattach is passive; for the
  // server family it routes to adoptFromJournal, and codex's adopt() STARTS A
  // FRESH APP-SERVER — so a blind revive of an unconfirmed reap would put a
  // second credentialed child beside the un-killable first, once per receipt,
  // unbounded. A killed:false for a server-family row must hold the park.
  it('holds the park on an unconfirmed kill of a SERVER-family session — no reattach, no spawn loop', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'codex app-server (codex-app-server)',
      agentKind: 'codex',
      driverId: 'codex-app-server',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: '019fff94-7326-7032-b90b-3cc7e1805180' },
    })
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })

    daemon.length = 0
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionKillResult',
      sessionId,
      durableLabel: `podium-cx-${sessionId}`,
      killed: false,
      reason: 'the server-driver process is still running',
    })

    // Parked, held: no reattach means no adopt means no second codex child.
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
    expect(daemon.map((m) => m.type)).not.toContain('reattach')
  })

  // The guard's first version keyed on driverId, which is transient — bind-only,
  // not in toRow() — so a parked server row that survived a SERVER REDEPLOY had
  // driverId undefined and failed OPEN into the spawn loop. The persisted
  // resume kind is the durable fallback; this is the no-bind shape that caught it.
  it('…and still holds it after a server redeploy, when the bind-time driverId is gone', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'codex app-server (codex-app-server)',
      agentKind: 'codex',
      driverId: 'codex-app-server',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: '019fff94-7326-7032-b90b-3cc7e1805181' },
    })
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })

    // New registry on the SAME store — the redeploy. The rehydrated row has no
    // driverId (never persisted; hibernated rows are never reattached) but its
    // resume kind survives in the row.
    const reg2 = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon2: ControlMessage[] = []
    await attachHostDaemon(reg2, (m) => daemon2.push(m))

    daemon2.length = 0
    await reg2.gateway.routeDaemonFrame(reg2.sessionStore.hostMachine!.id, {
      type: 'sessionKillResult',
      sessionId,
      durableLabel: `podium-cx-${sessionId}`,
      killed: false,
      reason: 'the server-driver process is still running',
    })

    expect((await reg2.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
    expect(daemon2.map((m) => m.type)).not.toContain('reattach')
  })

  // The hold must NOT swallow the census repair for PTY-driven rows of the same
  // harnesses: the census measures a live durable host under the row's label — an
  // identity no server-family session ever has — so its revive stays a passive
  // PTY reattach and is exempt from the server-family hold.
  it('the census still revives a PTY-driven codex row the hold would otherwise catch', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    // A plain PTY bind: no driverId — a shell-like bind with no driver behind
    // it — but the same per-harness resume kind the server driver reports.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'codex',
      agentKind: 'codex',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: '019fff94-7326-7032-b90b-3cc7e1805182' },
    })
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    // The redeployed shape for the guard too: no live handle (the parked
    // session has left memory) and no bound driver (the bind named none), so
    // the census-vs-receipt split cannot depend on a driver id (POD-6160).
    expect(reg.modules.sessions.sessions.has(sessionId)).toBe(false)
    // Its park command has ended and the host lives on: an open one would win (POD-7756).
    await endParks(reg, sessionId)

    const requestId = heldRequestOf(daemon)
    daemon.length = 0
    // The daemon's list after the connect (POD-7684): it holds none, the label still lives.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId,
      sessions: [],
      otherDurableLabels: [`podium-${sessionId}`],
    })

    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('live')
    expect(daemon.map((m) => m.type)).toContain('reattach')
  })

  /**
   * POD-2456: the same unknown-driver-id inversion as POD-2327, at the guard
   * whose recorded consequence is a SPAWN LOOP, so the safe direction flips.
   *
   * The guard used to ask `driverIdIsServerFamily`, and an id no manifest here
   * declares answers false — which both let the revive through AND skipped the
   * durable `resume.kind` fallback, so it was less safe WITH a driver id than
   * without one. A newer daemon binding a renamed or brand-new server driver
   * therefore walked the row into `adoptFromJournal`, and codex's `adopt()`
   * starts a fresh app-server: a second credentialed child per `killed:false`.
   *
   * The driver ids below are SYNTHETIC AND DELIBERATELY UNKNOWN. Nothing is
   * meant to add them to the manifests later — the point is that this server
   * cannot enumerate what a future daemon will bind.
   */
  const parkedCodexRow = async (
    reg: SessionRegistry,
    bindFields: { driverId?: string },
    resumeValue: string,
  ) => {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'codex',
      agentKind: 'codex',
      ...bindFields,
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: resumeValue },
    })
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    return sessionId
  }

  const unconfirmedKill = (reg: SessionRegistry, sessionId: SessionId, label: string) =>
    reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionKillResult',
      sessionId,
      durableLabel: label,
      killed: false,
      reason: 'the server-driver process is still running',
    })

  it('holds the park for a driver id no manifest declares — no reattach, no adopt [POD-2456]', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    // A newer daemon's server driver. This build has never heard of it.
    const sessionId = await parkedCodexRow(
      reg,
      { driverId: 'codex-app-server-v2' },
      '019fff94-7326-7032-b90b-3cc7e1805190',
    )

    daemon.length = 0
    await unconfirmedKill(reg, sessionId, `podium-cx-${sessionId}`)

    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
    expect(daemon.map((m) => m.type)).not.toContain('reattach')

    // …and once per receipt, unbounded, is the shape that made this a spawn
    // loop rather than a single stray child. Repeat it.
    await unconfirmedKill(reg, sessionId, `podium-cx-${sessionId}`)
    await unconfirmedKill(reg, sessionId, `podium-cx-${sessionId}`)
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
    expect(daemon.map((m) => m.type)).not.toContain('reattach')
  })

  it('holds the park for an EMBEDDED driver id too — it has no PTY either [POD-2456]', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      driverId: 'claude-sdk', // declared, but as claude-code's EMBEDDED driver
    })
    // claude-code declares NO server driver, so the durable fallback would let
    // this row through. The hold has to come from the driver id alone.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'abc-456' },
    })
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })

    daemon.length = 0
    await unconfirmedKill(reg, sessionId, `podium-${sessionId}`)

    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
    expect(daemon.map((m) => m.type)).not.toContain('reattach')
  })

  it('…and the durable resume kind still holds that row after a redeploy drops the unknown id [POD-2456]', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await parkedCodexRow(
      reg,
      { driverId: 'codex-app-server-v2' },
      '019fff94-7326-7032-b90b-3cc7e1805191',
    )

    // The redeploy: a new server over the same store. The live handle is gone;
    // the row's bound driver id (POD-6160) still names the unknown driver, and
    // the resume kind answers for a row bound before that column — the two
    // facts have to compose, not mask each other.
    const reg2 = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon2: ControlMessage[] = []
    await attachHostDaemon(reg2, (m) => daemon2.push(m))

    daemon2.length = 0
    await unconfirmedKill(reg2, sessionId, `podium-cx-${sessionId}`)

    expect((await reg2.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
    expect(daemon2.map((m) => m.type)).not.toContain('reattach')
  })

  // The guard must not have become "always hold": a manifest-declared TERMINAL
  // driver PROVES a PTY behind the row, so its reattach is the passive bind and
  // receipt-driven repair stays on — even for a harness that also declares a
  // server driver, whose per-harness resume kind alone cannot tell the two
  // apart. This is the one case where believing `driverId` is a proof.
  it('still revives a row bound to a manifest-declared TERMINAL driver [POD-2456]', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await parkedCodexRow(
      reg,
      { driverId: 'generic-pty' },
      '019fff94-7326-7032-b90b-3cc7e1805192',
    )

    daemon.length = 0
    await unconfirmedKill(reg, sessionId, `podium-${sessionId}`)

    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('live')
    expect(daemon.map((m) => m.type)).toContain('reattach')
  })

  // POD-6160 D2g: the hold/revive decision must not depend on residency. A
  // parked session leaves memory, and a restart drops every live handle; the
  // row's bound driver id answers both times, as the live handle did.
  for (const { name, agentKind, driverId, resume, label, status, reattach } of [
    {
      name: 'an EMBEDDED driver is held',
      agentKind: 'claude-code' as const,
      driverId: 'claude-sdk',
      resume: { kind: 'claude-session', value: 'emb-1' },
      label: (id: SessionId) => `podium-${id}`,
      status: 'hibernated',
      reattach: false,
    },
    {
      name: 'a TERMINAL driver is revived',
      agentKind: 'codex' as const,
      driverId: 'generic-pty',
      resume: { kind: 'codex-thread', value: '019fff94-7326-7032-b90b-3cc7e1805193' },
      label: (id: SessionId) => `podium-${id}`,
      status: 'live',
      reattach: true,
    },
  ]) {
    it(`${name} out of memory and after a restart, as while resident [POD-6160]`, async () => {
      const park = async (reg: SessionRegistry): Promise<SessionId> => {
        const { sessionId } = await reg.modules.sessions.createSession({ agentKind, cwd: '/w' })
        await runStarted(reg, sessionId)
        await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
          ...bind(sessionId),
          cmd: agentKind,
          agentKind,
          driverId,
        })
        await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
          type: 'sessionResumeRef',
          sessionId,
          resume,
        })
        expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
        expect((await reg.sessionStore.sessions.getSession(sessionId))?.boundDriverId).toBe(
          driverId,
        )
        return sessionId
      }
      const outcome = async (reg: SessionRegistry, sessionId: SessionId) => {
        const daemon: ControlMessage[] = []
        await attachHostDaemon(reg, (m) => daemon.push(m))
        daemon.length = 0
        await unconfirmedKill(reg, sessionId, label(sessionId))
        return {
          status: (await reg.modules.sessions.sessionById(sessionId))?.status,
          reattach: daemon.map((m) => m.type).includes('reattach'),
        }
      }

      // Out of memory: the parked session left the map with its live handle.
      const reg = await SessionRegistry.create(
        await openTestStore(':memory:', TEST_MACHINE),
        undefined,
        { instanceId: 'default' },
      )
      await attachHostDaemon(reg)
      const evicted = await park(reg)
      expect(reg.modules.sessions.sessions.has(evicted)).toBe(false)
      expect(await outcome(reg, evicted)).toEqual({ status, reattach })
      await reg.dispose()

      // After a restart over the same store.
      const store = await openTestStore(':memory:', TEST_MACHINE)
      const before = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
      await attachHostDaemon(before)
      const restarted = await park(before)
      await before.dispose()
      const after = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
      expect(await outcome(after, restarted)).toEqual({ status, reattach })
      await after.dispose()
    })
  }

  it('leaves a parked row alone when the daemon confirms the kill', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })

    daemon.length = 0
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionKillResult',
      sessionId,
      durableLabel: `podium-${sessionId}`,
      killed: true,
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe(
      'hibernated',
    )
    expect(daemon.map((m) => m.type)).not.toContain('reattach')
  })

  // The census covers the kills this server never saw the end of: one sent into a
  // socket that had already died, or issued by a server process that has since
  // restarted. Ten rows were sitting like that across two machines when this was
  // written, the oldest for a week.
  it('revives only the parked rows the census says are still running', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const ghost = await liveSession(reg, daemon)
    const reallyParked = await liveSession(reg, daemon)
    expect(await reg.modules.sessions.hibernateSession({ sessionId: ghost })).toEqual({ ok: true })
    expect(await reg.modules.sessions.hibernateSession({ sessionId: reallyParked })).toEqual({
      ok: true,
    })
    // Both parks ended; the census decides from what the machine runs (POD-7756).
    await endParks(reg, ghost)
    await endParks(reg, reallyParked)

    const requestId = heldRequestOf(daemon)
    daemon.length = 0
    // The daemon's list after the connect (POD-7684): it holds none, the label still lives.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineSessionsHeld',
      requestId,
      sessions: [],
      otherDurableLabels: [`podium-${ghost}`],
    })

    const byId = new Map(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).map((s) => [
        s.sessionId,
        s.status,
      ]),
    )
    expect(byId.get(ghost)).toBe('live')
    // Absent from the census = the park told the truth. It must stay parked, or
    // every deliberate hibernation would come back on the next daemon connect.
    expect(byId.get(reallyParked)).toBe('hibernated')
    expect(
      daemon
        .filter((m) => m.type === 'reattach')
        .map((m) => (m as { sessionId: string }).sessionId),
    ).toEqual([ghost])
  })

  it('refuses to hibernate a session with no resume ref (would be a kill)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    expect((await reg.modules.sessions.hibernateSession({ sessionId })).ok).toBe(false)
  })

  // A wake the authorization gate refuses is CORRECT — revocation must stop a
  // parked session being woken by input it may no longer accept. Refusing it
  // silently was the defect: the sender is told 'queued', the session never
  // returns, and nothing records why, so a refused wake and a broken one look
  // identical (POD-1650).
  it('a refused wake says so instead of dropping the request silently', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    await reg.modules.sessions.hibernateSession({ sessionId })
    daemon.length = 0

    const logs = captureLogs()
    // A user principal naming a user that no longer exists — the shape a
    // revoked delegation leaves behind. The gate refuses it, so no spawn may go
    // out; the refusal must still be visible.
    const ghost = 'usr_ghost'
    const before = await reg.modules.sessions.sessionRun.newestRun(sessionId)
    await reg.modules.sessions.queueText({
      writer: reg.modules.sessions.serverWriter,
      sessionId,
      text: 'waiting for an explicit resume',
      principal: {
        kind: 'user',
        principalRef: ghost,
        attribution: { actor: { kind: 'user', id: ghost }, onBehalfOf: ghost },
      } as never,
    })

    expect(daemon.some((m) => m.type === 'spawn')).toBe(false)
    expect((await reg.modules.sessions.sessionRun.newestRun(sessionId))?.id).toBe(before?.id)
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    await expect.poll(() => logs.text()).toContain('wake refused')
    logs.restore()
  })

  it('resurrect respawns under the same id with the resume ref', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    await reg.modules.sessions.hibernateSession({ sessionId })
    daemon.length = 0

    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({
        type: 'spawn',
        sessionId,
        resume: { kind: 'claude-session', value: 'abc-123' },
        instructions: expect.arrayContaining([
          expect.objectContaining({ source: 'podium:issues' }),
        ]),
      }),
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
  })

  // POD-7678 (24): with the 12-second write gone, a wake is stored by the write that wakes. Both
  // callers of `markResumed`: reopening a live session by its resume ref, and a resurrect. The
  // row is read straight from the store, as a restart right after would find it.
  it('stores each wake in the row by the write that wakes', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    const stored = async () =>
      (await reg.sessionStore.sessions.getSession(sessionId as SessionId))?.lastResumedAt ?? null
    const before = await stored()
    await new Promise((resolve) => setTimeout(resolve, 5))
    await reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/w',
      resume: { kind: 'claude-session', value: 'abc-123' },
      conversationId: 'abc-123',
    })
    const reopened = await stored()
    expect(reopened).not.toBeNull()
    expect(reopened).not.toBe(before)
    await reg.modules.sessions.hibernateSession({ sessionId })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    // The wake is stamped by the hand-over's one write.
    await runStarted(reg, sessionId)
    const woke = await stored()
    expect(woke).not.toBeNull()
    expect(Date.parse(woke!)).toBeGreaterThan(Date.parse(reopened!))
  })

  // The memory section (POD-7747, person memory design §7.1, D2): a marked
  // Concertmaster started again reads its person's facts in `podium:memory`,
  // before `podium:profile` so the profile still layers last. A session that is
  // not a Concertmaster gets nothing in phase 1, though its person has facts.
  it('relaunches a Concertmaster with its memory section before the profile, and no other session', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
      ...(await reg.modules.settings.getSettings()),
      experimental: { concertmaster: true },
    })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const review = await reg.modules.agentProfiles.show('review')
    const { sessionId: marked } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      agentProfileId: review.id,
    })
    await runStarted(reg, marked)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(marked))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: marked,
      resume: { kind: 'claude-session', value: 'abc-marked' },
    })
    const plain = asSessionId(await liveSession(reg, daemon))
    const owner = (await reg.sessionStore.sessions.getSession(marked))?.ownerUserId
    expect(owner).toBeDefined()
    expect((await reg.sessionStore.sessions.getSession(plain))?.ownerUserId).toBe(owner)
    await reg.modules.personMemory!.write(
      { kind: 'person', userId: owner! },
      { text: 'Works late evenings, Berlin time.', tier: 'profile', said: true },
    )
    await reg.modules.sessions.setConcertmaster(reg.modules.sessions.serverWriter, {
      sessionId: marked,
      concertmaster: true,
    })
    await reg.modules.sessions.hibernateSession({ sessionId: marked })
    await reg.modules.sessions.hibernateSession({ sessionId: plain })
    daemon.length = 0

    expect(
      await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId: marked }),
    ).toMatchObject({ ok: true })
    await runStarted(reg, marked)
    expect(
      await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId: plain }),
    ).toMatchObject({
      ok: true,
    })
    await runStarted(reg, plain)
    const instructionsOf = (id: SessionId) => {
      const spawn = daemon.find((m) => m.type === 'spawn' && m.sessionId === id)
      return (spawn as ProcessStartFrame | undefined)?.instructions ?? []
    }
    const sources = instructionsOf(marked).map((i) => i.source)
    expect(sources).toContain('podium:concertmaster')
    expect(sources.indexOf('podium:memory')).toBeGreaterThan(-1)
    expect(sources.indexOf('podium:memory')).toBeLessThan(sources.indexOf('podium:profile'))
    expect(sources.at(-1)).toBe('podium:profile')
    expect(instructionsOf(marked).find((i) => i.source === 'podium:memory')?.content).toContain(
      '(said) Works late evenings, Berlin time.',
    )
    expect(instructionsOf(plain).map((i) => i.source)).not.toContain('podium:memory')
    await reg.dispose()
  })

  // The daemon REFUSES a spawn frame carrying neither `binding` nor
  // `adoptedBinding` (MISSING_SESSION_BINDING_MESSAGE), so a resurrect that
  // omitted it left every parked session unresumable — green on both sides of
  // the boundary, broken across it (POD-1647). It is a RELAUNCH: the binding
  // already exists for anything born under the store.
  it('resurrect carries a relaunch spawn binding', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    await reg.modules.sessions.hibernateSession({ sessionId })
    daemon.length = 0

    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    const spawn = daemon.find((m) => m.type === 'spawn')
    expect(spawn && 'binding' in spawn ? spawn.binding : undefined).toMatchObject({
      relaunch: true,
      machineAccess: 'allowed',
      principal: { kind: 'user' },
    })
  })

  it('resurrect revives an exited (crashed) session with a resume ref', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    // The process dies out from under us (crash / external kill).
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('exited')
    daemon.length = 0

    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    expect(daemon).toContainEqual(
      expect.objectContaining({
        type: 'spawn',
        sessionId,
        resume: { kind: 'claude-session', value: 'abc-123' },
      }),
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
  })

  it('rejects a fenced Grok exit when the durable lease is absent', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (message) => daemon.push(message))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'grok',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const spawn = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    const generation = spawn?.observationGeneration
    expect(generation).toEqual(expect.any(Number))
    if (generation === undefined) throw new Error('initial spawn was not fenced')
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'grok agent stdio (grok-acp)',
      agentKind: 'grok',
      driverId: 'grok-acp',
    })

    await reg.sessionStore.observationCheckpoints.purge(sessionId)
    expect(await reg.sessionStore.observationCheckpoints.get(sessionId)).toBeNull()
    daemon.length = 0

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
      observerGeneration: generation,
    })

    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('live')
    expect(daemon.some((message) => message.type === 'spawn')).toBe(false)
    await reg.dispose()
  })

  it('forwards a chat send to a busy agent at once and answers without waiting on its turn [POD-4661]', async () => {
    // The server never holds a message on its own view of the agent: only the
    // daemon knows whether the turn is really still running. A virtual clock
    // lets any wait on the agent's turn show up as elapsed time.
    let clockOffset = 0
    const reg = await SessionRegistry.create(undefined, undefined, {
      instanceId: 'default',
      now: () => Date.now() + clockOffset,
      mailAwait: {
        sleep: async (ms) => {
          clockOffset += ms
        },
        pollMs: 1_000_000,
      },
    })
    try {
      const daemon: ControlMessage[] = []
      // A daemon-backed machine assigned to run agents (2b803efb5).
      await reg.sessionStore.machines.upsertMachine({
        id: reg.sessionStore.hostMachine!.id,
        name: 'Host',
        hostname: 'test',
        tokenHash: 'test',
        ownerUserId: firstAdminMemberId(),
        assignment: { server: true, agentExecution: true },
      })
      await attachHostDaemon(reg, (message) => daemon.push(message))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'grok',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        ...bind(sessionId),
        cmd: 'grok agent stdio (grok-acp)',
        agentKind: 'grok',
        driverId: 'grok-acp',
      })
      // The server now believes a turn is in flight: the daemon reports it working (POD-7682).
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: {
          phase: 'working',
          since: '2026-08-23T00:00:00.000Z',
          workingMsTotal: 0,
          nativeSubagentCount: 0,
          turnStartedAt: '2026-08-23T00:00:00.000Z',
        },
      })
      expect(
        (await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.agentState?.phase,
      ).toBe('working')
      daemon.length = 0

      const ctx = await sessionCommandCtx(
        reg.modules,
        userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin').capability,
      )
      const first = await dispatchSessionCommand(ctx, 'sendText', {
        sessionId,
        text: 'first while busy',
      })
      const second = await dispatchSessionCommand(ctx, 'sendText', {
        sessionId,
        text: 'second while busy',
      })

      // Nothing waited on the agent's turn: each send answered at once.
      expect(clockOffset).toBe(0)
      expect(first).toMatchObject({ ok: true, disposition: 'queued' })
      expect(second).toMatchObject({ ok: true, disposition: 'queued' })
      // Both went to the daemon, in order, with no idle edge seen by the server.
      const handedOn = () =>
        daemon
          .filter(
            (entry) =>
              (entry.type === 'runtimeSendRequest' || entry.type === 'runtimeDurableSendRequest') &&
              entry.sessionId === sessionId,
          )
          .map((entry) => JSON.stringify(entry))
      // The daemon takes custody of each row at once (queued in its delivery
      // queue); the FIFO forwards the next row after that acknowledgement.
      const acked = new Set<string>()
      await vi.waitFor(async () => {
        for (const entry of daemon) {
          if (entry.type !== 'runtimeDurableSendRequest' || acked.has(entry.requestId)) continue
          acked.add(entry.requestId)
          await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
            type: 'runtimeSendResult',
            requestId: entry.requestId,
            sessionId,
            receipt: {
              outcome: 'queued',
              position: 1,
              deliveredAs: 'queue',
              at: '2026-08-23T00:00:01.000Z',
            },
          })
        }
        expect(handedOn()).toHaveLength(2)
      })
      expect(handedOn()[0]).toContain('first while busy')
      expect(handedOn()[1]).toContain('second while busy')
    } finally {
      await reg.dispose()
    }
  })

  it('resumes a Grok row admitted just before its child exit reaches the server', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    const lifecycle: string[] = []
    let target: SessionId | undefined
    await attachHostDaemon(reg, (m) => {
      daemon.push(m)
      if (m.type === 'spawn' && m.sessionId === target) lifecycle.push('spawn')
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'grok',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    target = sessionId
    const initialSpawn = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    const initialGeneration = initialSpawn?.observationGeneration
    expect(initialGeneration).toEqual(expect.any(Number))
    if (initialGeneration === undefined) throw new Error('initial spawn was not fenced')
    reg.bus.on('session.exited', (event) => {
      if (event.sessionId === sessionId) lifecycle.push('exit')
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'grok agent stdio (grok-acp)',
      agentKind: 'grok',
      driverId: 'grok-acp',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'grok-session', value: 'grok-dead-child-resume' },
    })
    daemon.length = 0

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      deliveryId: 'grok-order-bootstrap',
      sessionId,
      event: {
        t: 'state',
        change: { kind: 'session_started' },
        at: '2026-08-23T00:00:00.000Z',
        provenance: 'bootstrap',
        cursor: { segmentId: 'grok-order-segment', components: { seq: 1 } },
        observerGeneration: initialGeneration,
        turnEpoch: 0,
      },
    })

    expect(
      await reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'accepted before exit projection',
      }),
    ).toEqual({ ok: true, queued: true })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
      observerGeneration: initialGeneration,
    })

    await vi.waitFor(() => expect(lifecycle).toEqual(['exit', 'spawn']))
    const recoverySpawn = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    expect(recoverySpawn).toMatchObject({
      type: 'spawn',
      sessionId,
      resume: { kind: 'grok-session', value: 'grok-dead-child-resume' },
    })
    const recoveryGeneration = recoverySpawn?.observationGeneration
    expect(recoveryGeneration).toBeGreaterThan(initialGeneration)
    if (recoveryGeneration === undefined) throw new Error('recovery spawn was not fenced')
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')

    // The real exit must publish before its synchronous wake mutates the same row.
    expect(lifecycle).toEqual(['exit', 'spawn'])

    // A duplicate from the dead generation cannot poison or double-spawn the
    // starting replacement.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
      observerGeneration: initialGeneration,
    })
    expect(lifecycle).toEqual(['exit', 'spawn'])
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1)
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
    // The durable process event may arrive after the ordinary exit frame. The
    // recovery above has already advanced the lease, so this same-generation
    // replay must not apply a second exit or spawn another replacement.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      deliveryId: 'grok-order-process-after-agent-exit',
      sessionId,
      event: {
        t: 'process',
        ev: { ev: 'exited', code: null, signal: null, classification: 'crashed' },
        at: '2026-08-23T00:00:01.000Z',
        provenance: 'live',
        cursor: { segmentId: 'grok-order-segment', components: { seq: 2 } },
        observerGeneration: initialGeneration,
        turnEpoch: 0,
      },
    })
    expect(lifecycle).toEqual(['exit', 'spawn'])
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1)
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')

    // The automatic replacement can fail before bind. Its spawnError closes
    // that attempt, while the accepted row remains durable for an authorized
    // retry instead of being consumed or stranded behind lifecycle bookkeeping.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'spawnError',
      sessionId,
      message: 'grok session/load timed out',
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('exited')
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    await runEnded(reg, sessionId)

    daemon.length = 0
    await expect(
      reg.modules.issueSessionLifecycle.resurrectSession({ sessionId }),
    ).resolves.toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    const retrySpawn = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    const retryGeneration = retrySpawn?.observationGeneration
    expect(retryGeneration).toBeGreaterThan(recoveryGeneration)
    if (retryGeneration === undefined) throw new Error('authorized retry was not fenced')
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')

    for (const staleGeneration of [initialGeneration, recoveryGeneration]) {
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'agentExit',
        sessionId,
        code: 137,
        observerGeneration: staleGeneration,
      })
    }
    await vi.waitFor(() =>
      expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1),
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1)

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'grok agent stdio (grok-acp)',
      agentKind: 'grok',
      driverId: 'grok-acp',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
      observerGeneration: recoveryGeneration,
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('live')
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1)

    // A matching current-generation exit after bind is the replacement's real
    // death. It applies once and hands the still-durable row to the next wake.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 139,
      observerGeneration: retryGeneration,
    })
    await vi.waitFor(() =>
      expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(2),
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
    const postBindSpawns = daemon.filter(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    expect(postBindSpawns).toHaveLength(2)
    expect(postBindSpawns[1]?.observationGeneration).toBeGreaterThan(retryGeneration)

    // Recovery advanced the lease, so replaying that same exit generation is
    // now stale. It cannot poison the new starting process or spawn a third one.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 139,
      observerGeneration: retryGeneration,
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(2)
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    await reg.dispose()
  })

  // POD-7684: the held session's durable end report carries the exit; the runtime stream's
  // process event no longer ends the row.
  it('recovers a queued Grok send from the durable end report', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    const lifecycle: string[] = []
    let target: SessionId | undefined
    // A daemon of this build: its end report is confirmed over the machine-commands link.
    await attachHostDaemon(
      reg,
      (message) => {
        daemon.push(message)
        if (message.type === 'spawn' && message.sessionId === target) lifecycle.push('spawn')
      },
      {
        caps: [
          CAP_SESSION_ACCESS,
          CAP_REPO_ROOT_CHECK,
          CAP_MACHINE_SESSIONS_HELD_V1,
          CAP_MACHINE_COMMANDS_V1,
        ],
      },
    )
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'grok',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    target = sessionId
    const initialSpawn = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    const initialGeneration = initialSpawn?.observationGeneration
    expect(initialGeneration).toEqual(expect.any(Number))
    if (initialGeneration === undefined) throw new Error('initial spawn was not fenced')
    reg.bus.on('session.exited', (event) => {
      if (event.sessionId === sessionId) lifecycle.push('exit')
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'grok agent stdio (grok-acp)',
      agentKind: 'grok',
      driverId: 'grok-acp',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'grok-session', value: 'grok-durable-exit-resume' },
    })
    daemon.length = 0

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      deliveryId: 'grok-process-bootstrap',
      sessionId,
      event: {
        t: 'state',
        change: { kind: 'session_started' },
        at: '2026-08-23T00:00:00.000Z',
        provenance: 'bootstrap',
        cursor: { segmentId: 'grok-durable-exit-resume', components: { seq: 1 } },
        observerGeneration: initialGeneration,
        turnEpoch: 0,
      },
    })
    expect(
      await reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'durable process event recovery',
      }),
    ).toEqual({ ok: true, queued: true })
    // The ordinary agentExit frame is intentionally absent: it is the frame
    // that the daemon/server disconnect can drop after the child closes.
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionEnded', {
      sessionId,
      observerGeneration: initialGeneration,
      end: { kind: 'exited', code: 1 },
    })
    // The legacy frame is the lossy copy, but it can race after the durable
    // process event. The lease minted by recovery rejects this stale frame.
    await vi.waitFor(() => expect(lifecycle).toEqual(['exit', 'spawn']))
    const spawnCountAfterDurableExit = daemon.filter((message) => message.type === 'spawn').length
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
      observerGeneration: initialGeneration,
    })
    expect(lifecycle).toEqual(['exit', 'spawn'])
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(
      spawnCountAfterDurableExit,
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')

    await vi.waitFor(() => expect(lifecycle).toEqual(['exit', 'spawn']))
    const recoverySpawn = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    expect(recoverySpawn).toMatchObject({
      type: 'spawn',
      sessionId,
      resume: { kind: 'grok-session', value: 'grok-durable-exit-resume' },
    })
    expect(recoverySpawn?.observationGeneration).toBeGreaterThan(initialGeneration)
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
    expect(lifecycle).toEqual(['exit', 'spawn'])
    // The end report was saved, not refused (POD-7725: the mechanism confirms it by number).
    expect(reg.machineReports.counters().kinds.sessionEnded).toMatchObject({
      applied: 1,
      refused: {},
    })
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    await reg.dispose()
  })

  it('deduplicates legacy unfenced exits and clears their guard on spawnError', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (message) => daemon.push(message))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'grok',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'grok agent stdio (grok-acp)',
      agentKind: 'grok',
      driverId: 'grok-acp',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'grok-session', value: 'grok-legacy-exit-resume' },
    })
    daemon.length = 0
    expect(
      await reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'legacy exit compatibility',
      }),
    ).toEqual({ ok: true, queued: true })

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
    })
    await vi.waitFor(() =>
      expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1),
    )
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1)

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'spawnError',
      sessionId,
      message: 'legacy replacement failed before bind',
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('exited')
    await runEnded(reg, sessionId)

    daemon.length = 0
    await expect(
      reg.modules.issueSessionLifecycle.resurrectSession({ sessionId }),
    ).resolves.toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 138,
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('exited')
    expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1)
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    await reg.dispose()
  })

  it('keeps a revoked delegated row durable without waking after exit', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const actorSessionId = (
      await started(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/actor',
        }),
      )
    ).sessionId
    await runStarted(reg, actorSessionId)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'grok',
      cwd: '/target',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      cmd: 'grok agent stdio (grok-acp)',
      agentKind: 'grok',
      driverId: 'grok-acp',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'grok-session', value: 'grok-revoked-resume' },
    })
    const principal = {
      kind: 'agent' as const,
      principalRef: actorSessionId,
      delegation: asDelegationRef(actorSessionId),
      attribution: {
        actor: actorAgent(asAgentIdentityId(actorSessionId)),
        onBehalfOf: firstAdminMemberId(),
      },
    }
    expect(
      await reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'delegation revoked before process exit',
        principal,
      }),
    ).toEqual({ ok: true, queued: true })

    // Removing the delegated actor revokes the reference before the target's
    // death applies. Exit recovery must re-resolve it live, refuse the wake,
    // and retain the durable row for an explicit authorized recovery.
    await reg.modules.sessions.killSession(reg.modules.sessions.serverWriter, {
      sessionId: actorSessionId,
    })
    daemon.length = 0
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
    })

    expect(daemon.some((message) => message.type === 'spawn')).toBe(false)
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.status,
    ).toBe('exited')
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    await reg.dispose()
  })

  it('restarts an exited shell fresh in the same cwd — no resume ref needed', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 137,
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('exited')
    daemon.length = 0

    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    const spawn = daemon.find((m) => m.type === 'spawn')
    expect(spawn).toMatchObject({ sessionId, agentKind: 'shell', cwd: '/w' })
    expect(spawn && 'resume' in spawn ? spawn.resume : undefined).toBeUndefined()
  })

  /**
   * THE NEVER-BOUND ARM (POD-2392). Codex shows its own updater prompt before it
   * opens a thread; taking the update exits the TUI with no thread id and hands
   * off to an installer that can fail. The row that is left has no resume ref —
   * and the pre-POD-2392 rule read that as "a conversation we must not discard",
   * so the only action the panel could offer was deleting the session.
   *
   * These four cases are one claim: the relaxation is keyed to PROOF, not to the
   * absence of a ref. Three of them are the safeguard, unchanged.
   */
  const codexBind = (sessionId: SessionId) =>
    ({ type: 'bind', sessionId, cmd: 'codex', cwd: '/w', agentKind: 'codex', geometry: G }) as const

  async function exitedCodex(reg: SessionRegistry, daemon: ControlMessage[]): Promise<SessionId> {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, codexBind(sessionId))
    let exited = false
    reg.bus.on('session.exited', (event) => {
      if (event.sessionId === sessionId) exited = true
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    await vi.waitFor(() => expect(exited).toBe(true))
    daemon.length = 0
    return sessionId
  }

  it('starts a never-bound agent again, fresh and with no resume ref', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await exitedCodex(reg, daemon)
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]).toMatchObject({
      status: 'exited',
      neverBound: true,
    })

    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    const spawn = daemon.find((m) => m.type === 'spawn')
    expect(spawn).toMatchObject({ sessionId, agentKind: 'codex', cwd: '/w' })
    expect(spawn && 'resume' in spawn ? spawn.resume : undefined).toBeUndefined()
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('starting')
  })

  it('still refuses one that HAD a ref and lost it to identity arbitration', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, codexBind(sessionId))
    // A heuristic binding — a real thread, identified by inference.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: 'thread-1' },
    })
    // A second session proves it owns that thread exactly, so the first one's
    // ref is taken away — its transcript did not stop existing.
    const other = (await reg.modules.sessions.createSession({ agentKind: 'codex', cwd: '/w' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, codexBind(other))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: other,
      resume: { kind: 'codex-thread', value: 'thread-1' },
      confidence: 'exact',
    })
    const stripped = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(stripped?.resumable).toBeUndefined()
    expect(stripped?.neverBound).toBeUndefined() // NOT proof — it was bound once
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    daemon.length = 0

    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toEqual({
      ok: false,
      reason: 'no resume ref',
    })
    await runStarted(reg, sessionId)
    expect(daemon.find((m) => m.type === 'spawn')).toBeUndefined()
  })

  /** Boot a second registry over the same file and attach a daemon for the
   *  machine the STORED session belongs to — a fresh `SessionStore` mints its
   *  own host machine id, so routing by the new one would collect no frames and
   *  make a "nothing was spawned" assertion pass for free.
   */
  async function reboot(file: string): Promise<{ reg: SessionRegistry; frames: ControlMessage[] }> {
    const reg = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    const frames: ControlMessage[] = []
    const machineId = (await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.machineId
    if (!machineId) throw new Error('the rebooted registry loaded no placed session')
    await reg.gateway.attachDaemon(
      machineId,
      runningSessionRuns(reg, machineId, (m) => frames.push(m)),
      [CAP_SESSION_ACCESS, CAP_MACHINE_COMMANDS_V1],
    )
    await reg.gateway.routeDaemonFrame(machineId, {
      type: 'machineCommandsReceived',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch: 0,
      mark: 0,
    })
    frames.length = 0 // reattach probes are not what these tests are reading
    return { reg, frames }
  }

  it('still refuses a row written before the proof existed', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'podium-legacy-binding-')), 'state.sqlite')
    const store = await openTestStore(file)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await exitedCodex(reg, daemon)
    // Forge the pre-POD-2392 shape: the column is NULL, which is "no claim".
    // (Only a 'never' claim can be erased this way; the upsert refuses to walk
    // 'bound' back — see `store.test.ts`.)
    const stored = await store.sessions.getSession(sessionId)
    if (!stored) throw new Error('the forged row went missing')
    await seedRows(
      store,
      async () =>
        await store.sessions.upsertSession(fixtureWriteScope(), {
          ...stored,
          conversationBinding: null,
        }),
    )

    await reg.dispose()
    await reg.sessionStore.close()
    const { reg: rebooted, frames } = await reboot(file)
    expect(
      (await rebooted.modules.sessions.listSessions(undefined, 'rpc'))[0]?.neverBound,
    ).toBeUndefined()
    expect(await rebooted.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toEqual({
      ok: false,
      reason: 'no resume ref',
    })
    expect(frames.find((m) => m.type === 'spawn')).toBeUndefined()
  })

  it('carries the proof across a restart, so the retry survives a reboot', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'podium-never-bound-')), 'state.sqlite')
    const reg = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await exitedCodex(reg, daemon)

    await reg.dispose()
    await reg.sessionStore.close()
    const { reg: rebooted, frames } = await reboot(file)
    expect((await rebooted.modules.sessions.listSessions(undefined, 'rpc'))[0]?.neverBound).toBe(
      true,
    )
    expect(
      await rebooted.modules.issueSessionLifecycle.resurrectSession({ sessionId }),
    ).toMatchObject({
      ok: true,
    })
    await runStarted(rebooted, sessionId)
    expect(frames.find((m) => m.type === 'spawn')).toMatchObject({ agentKind: 'codex' })
  })

  it('treats resurrecting a live session as an idempotent no-op', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg, daemon)
    const daemonFrames = daemon.length
    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    expect(daemon).toHaveLength(daemonFrames)
  })

  /**
   * THE SERVER NO LONGER PARKS ON A SAMPLE (POD-7681). Which idle sessions to park is each
   * daemon's own decision (`apps/daemon/src/hibernation`); the server only applies what the
   * daemon reports. A sample under memory pressure, with an idle agent quiet past every cutoff,
   * moves nothing and sends nothing to the machine.
   */
  it('parks nothing and sends nothing to the machine on a host sample under pressure', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    await store.settings.setSettings({
      ...(await store.settings.getSettings()),
      hibernation: {
        enabled: true,
        memoryPct: 80,
        loadPerCore: null,
        maxIdleSessions: 0,
        idleMinutes: 1,
        idleShellMinutes: null,
        backstopMinutes: null,
      },
    })
    const sessionId = await liveSession(reg, daemon)
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: {
        phase: 'idle',
        since: '2026-06-12T00:00:00.000Z',
        nativeSubagentCount: 0,
        idle: { kind: 'done' },
      },
    })
    // biome-ignore lint/suspicious/noExplicitAny: reach into the private map on purpose
    const internal = (reg as any).modules.sessions.sessions.get(sessionId)
    internal.lastActiveAt = new Date(Date.now() - 3_600_000).toISOString()
    const before = daemon.length
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'hostMetrics',
      hostname: 'box',
      sampledAt: new Date().toISOString(),
      memory: { totalBytes: 100, availableBytes: 10, swapTotalBytes: 0, swapFreeBytes: 0 },
    })
    expect((await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.status).toBe('live')
    expect(daemon.slice(before).map((m) => m.type)).not.toContain('stop')
    expect(daemon.slice(before).map((m) => m.type)).not.toContain('kill')
  })
})

describe('reconnect identity (hello reclaim)', () => {
  const VP = { cols: 80, rows: 24, dpr: 1 }

  it('a reconnecting client reclaims its prior controller role and evicts the stale one', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(s1))

    // First socket: attaches and becomes controller; its input flows.
    const a = sink()
    const idA = attachTestClient(reg.clientGateway, a.send)
    await reg.clientGateway.routeClientFrame(idA, { type: 'attach', sessionId: s1 })
    await reg.clientGateway.routeClientFrame(idA, { type: 'input', sessionId: s1, data: 'eA==' })
    expect(daemon).toContainEqual({
      type: 'input',
      sessionId: s1,
      data: 'eA==',
      inputOrigin: 'human',
      attribution: {
        actor: { kind: 'user', id: firstAdminMemberId() },
        onBehalfOf: firstAdminMemberId(),
      },
    })

    // The socket goes half-open; a new socket connects and re-presents idA in hello,
    // then re-attaches the way the client does on reconnect.
    const b = sink()
    const idB = attachTestClient(reg.clientGateway, b.send)
    await reg.clientGateway.routeClientFrame(idB, {
      type: 'hello',
      caps: ['sync.http.v1'],
      clientId: idA,
      viewport: VP,
    })
    await reg.clientGateway.routeClientFrame(idB, { type: 'attach', sessionId: s1 })

    daemon.length = 0
    // B now drives input (it inherited control)...
    await reg.clientGateway.routeClientFrame(idB, { type: 'input', sessionId: s1, data: 'eQ==' })
    expect(daemon).toContainEqual({
      type: 'input',
      sessionId: s1,
      data: 'eQ==',
      inputOrigin: 'human',
      attribution: {
        actor: { kind: 'user', id: firstAdminMemberId() },
        onBehalfOf: firstAdminMemberId(),
      },
    })
    // ...and the stale A is gone: its messages are dropped, not honored.
    await reg.clientGateway.routeClientFrame(idA, { type: 'input', sessionId: s1, data: 'eg==' })
    expect(daemon).not.toContainEqual({ type: 'input', sessionId: s1, data: 'eg==' })
  })

  it('hello with an unknown prior id is a harmless no-op', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await expect(
      reg.clientGateway.routeClientFrame(id, {
        type: 'hello',
        caps: ['sync.http.v1'],
        clientId: 'c-stale-gone',
        viewport: VP,
      }),
    ).resolves.toBeUndefined()
  })

  describe('session draft sync', () => {
    /**
     * Draft writes are gated on the session EXISTING (POD-380): `sessions.setDraft`
     * is an owner-or-grant write, and a session nobody can resolve has no owner, so
     * the envelope refuses it as the presence class's silent no-op. These fixtures
     * therefore create the session they type into.
     *
     * That is a deliberate behaviour change, and it is why these tests changed: the
     * legacy path wrote a draft row against ANY id, which POD-379 recorded for
     * snoozes/pins as a write that "SUCCEEDS against an id that does not exist".
     * Under §3.1.5 the draft cannot keep that property — a draft on a session you
     * cannot see must fail exactly like one on a session that does not exist.
     *
     * Note what this ALSO fixed: 'clears a draft when text is empty' kept passing
     * after the gate landed, because its assertion is that NO broadcast happens and
     * a refused write broadcasts nothing either. It was green for the wrong reason.
     */
    const seedSession = async (reg: SessionRegistry): Promise<SessionId> => {
      await attachHostDaemon(reg)
      return (await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/p' })).sessionId
    }
    // POD-2045 changed the AUDIENCE: the sender is included now, because it is
    // the only way it learns which rev its edit became. See the flag-off
    // describe below for why that is load-bearing rather than merely tidy.
    it('broadcasts setSessionDraft to every client, the sender included', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const sessionId = await seedSession(reg)
      const a: ServerMessage[] = []
      const b: ServerMessage[] = []
      const idA = attachTestClient(reg.clientGateway, (m) => a.push(m))
      attachTestClient(reg.clientGateway, (m) => b.push(m))
      await reg.clientGateway.routeClientFrame(idA, {
        type: 'setSessionDraft',
        sessionId: asSessionId(sessionId),
        text: 'half typed',
      })
      const shape = expect.objectContaining({
        type: 'sessionDraftChanged',
        sessionId,
        text: 'half typed',
      })
      await expect.poll(() => a).toContainEqual(shape)
      await expect.poll(() => b).toContainEqual(shape)
    })

    it('REFUSES a draft for a session that does not exist, silently, like the rest of the class', async () => {
      // The counterfactual for the fixtures above: they pass because the session
      // exists, not because the gate is absent. POD-379's not-found shape for the
      // presence writes is a silent no-op — no throw, no row, no broadcast — and the
      // draft now shares it (§3.1.5).
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const seen: ServerMessage[] = []
      const idA = attachTestClient(reg.clientGateway, () => {})
      attachTestClient(reg.clientGateway, (m) => seen.push(m))

      await expect(
        reg.clientGateway.routeClientFrame(idA, {
          type: 'setSessionDraft',
          sessionId: asSessionId('no-such-session'),
          text: 'into the void',
        }),
      ).resolves.toBeUndefined()

      expect(seen.filter((m) => m.type === 'sessionDraftChanged')).toEqual([])
      expect(
        (await reg.sessionStore.sessions.loadDrafts())[asSessionId('no-such-session')],
      ).toBeUndefined()
    })

    it('replays stored drafts to a freshly connected client', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const sessionId = await seedSession(reg)
      const idA = attachTestClient(reg.clientGateway, () => {})
      await reg.clientGateway.routeClientFrame(idA, {
        type: 'setSessionDraft',
        sessionId: asSessionId(sessionId),
        text: 'wip',
      })
      const c: ServerMessage[] = []
      attachTestClient(reg.clientGateway, (m) => c.push(m))
      await expect
        .poll(() => c)
        .toContainEqual(
          expect.objectContaining({ type: 'sessionDraftChanged', sessionId, text: 'wip' }),
        )
    })

    it('clears a draft when text is empty', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const sessionId = await seedSession(reg)
      const idA = attachTestClient(reg.clientGateway, () => {})
      await reg.clientGateway.routeClientFrame(idA, {
        type: 'setSessionDraft',
        sessionId: asSessionId(sessionId),
        text: 'wip',
      })
      // The write LANDED first — asserted, because this test's real assertion is an
      // ABSENCE and an absence proves nothing unless the presence came first: it
      // passed vacuously once the existence gate landed. Evidence is the BROADCAST
      // rather than the row, because persistence is debounced and the row would not
      // be there yet even on the happy path.
      const watcher: ServerMessage[] = []
      attachTestClient(reg.clientGateway, (m) => watcher.push(m))
      await reg.clientGateway.routeClientFrame(idA, {
        type: 'setSessionDraft',
        sessionId: asSessionId(sessionId),
        text: 'wip again',
      })
      await expect
        .poll(() => watcher)
        .toContainEqual(
          expect.objectContaining({
            type: 'sessionDraftChanged',
            sessionId,
            text: 'wip again',
          }),
        )

      await reg.clientGateway.routeClientFrame(idA, {
        type: 'setSessionDraft',
        sessionId: asSessionId(sessionId),
        text: '',
      })
      expect((await reg.sessionStore.sessions.loadDrafts())[sessionId]).toBeUndefined()
      const c: ServerMessage[] = []
      attachTestClient(reg.clientGateway, (m) => c.push(m))
      expect(c.filter((m) => m.type === 'sessionDraftChanged')).toEqual([])
    })

    it('persists a draft (debounced) across a server restart and replays it', async () => {
      vi.useFakeTimers()
      try {
        const dir = trackTmp('podium-draft-')
        const dbPath = join(dir, 'podium.db')
        const store = await openTestStore(dbPath)
        const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
        const sessionId = await seedSession(reg)
        const idA = attachTestClient(reg.clientGateway, () => {})
        await reg.clientGateway.routeClientFrame(idA, {
          type: 'setSessionDraft',
          sessionId: asSessionId(sessionId),
          text: 'real work',
        })
        // Not written yet — keystrokes coalesce; the row appears once the debounce fires.
        expect((await store.sessions.loadDrafts())[sessionId]).toBeUndefined()
        await vi.advanceTimersByTimeAsync(1000)
        expect((await store.sessions.loadDrafts())[sessionId]).toBe('real work')
        await reg.dispose()
        await store.close()

        // "Restart": a fresh registry on the same DB replays the persisted draft
        // to the first client to connect (issue #34: survives a full reload).
        const store2 = await openTestStore(dbPath)
        const reg2 = await SessionRegistry.create(store2, undefined, { instanceId: 'default' })
        const c: ServerMessage[] = []
        attachTestClient(reg2.clientGateway, (m) => c.push(m))
        await expect
          .poll(() => c)
          .toContainEqual(
            expect.objectContaining({
              type: 'sessionDraftChanged',
              sessionId,
              text: 'real work',
            }),
          )
        await reg2.dispose()
        await store2.close()
      } finally {
        vi.useRealTimers()
      }
    })

    it('clears the persisted draft immediately when the composer empties (send)', async () => {
      // Store shutdown drains workspace wake-ups on setImmediate; keep host turns real.
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      })
      try {
        const store = await openTestStore(':memory:', TEST_MACHINE)
        const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
        const sessionId = await seedSession(reg)
        const idA = attachTestClient(reg.clientGateway, () => {})
        await reg.clientGateway.routeClientFrame(idA, {
          type: 'setSessionDraft',
          sessionId: asSessionId(sessionId),
          text: 'about to send',
        })
        await vi.advanceTimersByTimeAsync(1000)
        // The debounced write LANDED — the absence below is only meaningful against
        // a presence (this test asserted an absence that a refused write also gives).
        expect((await store.sessions.loadDrafts())[sessionId]).toBe('about to send')

        await reg.clientGateway.routeClientFrame(idA, {
          type: 'setSessionDraft',
          sessionId: asSessionId(sessionId),
          text: '',
        })
        // No debounce wait: an empty draft flushes at once so a restart right after
        // a send never restores stale text.
        expect((await store.sessions.loadDrafts())[sessionId]).toBeUndefined()
        await reg.dispose()
        await store.close()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

describe('session drafts — versioned (POD-859)', () => {
  // A real session of the connected member's: a draft edit of a session that
  // does not exist, or that its sender cannot read, is refused (POD-7561).
  async function draftReg(store?: SessionStore) {
    store ??= await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    return { reg, store, sessionId: asSessionId(sessionId) }
  }

  it('draftEdit broadcasts a versioned sessionDraftChanged to every client', async () => {
    const { reg, sessionId } = await draftReg()
    const a: ServerMessage[] = []
    const b: ServerMessage[] = []
    const idA = attachTestClient(reg.clientGateway, (m) => a.push(m))
    attachTestClient(reg.clientGateway, (m) => b.push(m))
    await reg.clientGateway.routeClientFrame(idA, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'hi',
    })
    const shape = { type: 'sessionDraftChanged', text: 'hi', rev: 1, origin: idA }
    // The sender is included (POD-2045): it needs the rev its edit became, and
    // the broadcast is the only place that number exists.
    await expect.poll(() => a.find((m) => m.type === 'sessionDraftChanged')).toMatchObject(shape)
    await expect.poll(() => b.find((m) => m.type === 'sessionDraftChanged')).toMatchObject(shape)
  })

  it('assigns monotonically increasing revs', async () => {
    const { reg, sessionId } = await draftReg()
    const b: ServerMessage[] = []
    const idA = attachTestClient(reg.clientGateway, () => {})
    attachTestClient(reg.clientGateway, (m) => b.push(m))
    await reg.clientGateway.routeClientFrame(idA, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'a',
    })
    await reg.clientGateway.routeClientFrame(idA, {
      type: 'draftEdit',
      sessionId,
      baseRev: 1,
      text: 'ab',
    })
    const revs = b
      .filter((m) => m.type === 'sessionDraftChanged')
      .map((m) => (m as { rev?: number }).rev)
    expect(revs).toEqual([1, 2])
  })

  it('rejects a stale edit and replies to the sender with the current doc', async () => {
    const { reg, sessionId } = await draftReg()
    const a: ServerMessage[] = []
    const b: ServerMessage[] = []
    const idA = attachTestClient(reg.clientGateway, (m) => a.push(m))
    const idB = attachTestClient(reg.clientGateway, (m) => b.push(m))
    await reg.clientGateway.routeClientFrame(idA, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'from A',
    })
    a.length = 0
    b.length = 0
    await reg.clientGateway.routeClientFrame(idB, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'from B',
    })
    await expect
      .poll(() => b)
      .toContainEqual(
        expect.objectContaining({ type: 'sessionDraftChanged', text: 'from A', rev: 1 }),
      )
    expect(a.filter((m) => m.type === 'sessionDraftChanged')).toEqual([])
  })
})

/**
 * VERSIONED DRAFTS ARE NOT AN EXPERIMENT (POD-2045).
 *
 * The versioned draft DOCUMENT (revs, arbitration, history) is the conflict
 * model, and a client cannot be offline-first without it — a browser holding
 * unsent text needs a rev to rebase onto, or the two sides have no way to agree
 * on whose sentence survives. It is unconditional. Nothing copies the document
 * into the agent's own composer box or back (POD-7417).
 */
describe('versioned drafts (POD-2045)', () => {
  const plainReg = async (store?: SessionStore, attachDaemon = true) => {
    store ??= await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    if (attachDaemon) await attachHostDaemon(reg)
    return { reg, store }
  }

  it('stamps a rev on a legacy setSessionDraft frame', async () => {
    const { reg } = await plainReg()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    const b: ServerMessage[] = []
    const idA = attachTestClient(reg.clientGateway, () => {})
    attachTestClient(reg.clientGateway, (m) => b.push(m))

    await reg.clientGateway.routeClientFrame(idA, {
      type: 'setSessionDraft',
      sessionId,
      text: 'legacy',
    })

    await expect
      .poll(() => b.find((m) => m.type === 'sessionDraftChanged'))
      .toMatchObject({
        type: 'sessionDraftChanged',
        sessionId,
        text: 'legacy',
        rev: 1,
      })
  })

  // The echo is what lets a rev-aware client keep its baseRev fresh. Excluding
  // the sender means its base goes stale the moment its own edit lands, so its
  // NEXT edit after a typing pause is rejected as stale and costs an extra
  // round trip — every time. The sender is told what it just wrote because that
  // is the cheapest way for it to learn WHERE IN THE SEQUENCE it wrote it.
  it('echoes the accepted document back to the client that sent it', async () => {
    const { reg } = await plainReg()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    const a: ServerMessage[] = []
    const idA = attachTestClient(reg.clientGateway, (m) => a.push(m))

    await reg.clientGateway.routeClientFrame(idA, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'mine',
    })

    await expect
      .poll(() => a.find((m) => m.type === 'sessionDraftChanged'))
      .toMatchObject({
        text: 'mine',
        rev: 1,
        origin: idA,
      })
  })

  it('arbitrates a stale edit instead of taking it last-writer-wins', async () => {
    const { reg } = await plainReg()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    const b: ServerMessage[] = []
    const idA = attachTestClient(reg.clientGateway, () => {})
    const idB = attachTestClient(reg.clientGateway, (m) => b.push(m))
    await reg.clientGateway.routeClientFrame(idA, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'from A',
    })
    b.length = 0

    // B typed against rev 0, which A has already superseded, and B holds no
    // lease. Under the legacy path this simply overwrote A.
    await reg.clientGateway.routeClientFrame(idB, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'from B',
    })

    await expect
      .poll(() => b)
      .toContainEqual(
        expect.objectContaining({ type: 'sessionDraftChanged', text: 'from A', rev: 1 }),
      )
  })

  it('replays the versioned document to a freshly connected client', async () => {
    const { reg } = await plainReg()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    const idA = attachTestClient(reg.clientGateway, () => {})
    await reg.clientGateway.routeClientFrame(idA, {
      type: 'setSessionDraft',
      sessionId,
      text: 'wip',
    })

    const c: ServerMessage[] = []
    attachTestClient(reg.clientGateway, (m) => c.push(m))

    await expect
      .poll(() => c.find((m) => m.type === 'sessionDraftChanged'))
      .toMatchObject({
        sessionId,
        text: 'wip',
        rev: 1,
      })
  })

  // `session_drafts` is ONE row per session: the versioning columns sit beside
  // the text the legacy reader has always used. So a server that ships this and
  // is then rolled back still finds every draft — the downgrade reads the same
  // row and simply ignores the columns it does not know about.
  it('leaves a row a rolled-back server can still read', async () => {
    vi.useFakeTimers()
    try {
      const { reg, store } = await plainReg()
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'shell',
        cwd: '/p',
      })
      await runStarted(reg, sessionId)
      const idA = attachTestClient(reg.clientGateway, () => {})

      await reg.clientGateway.routeClientFrame(idA, {
        type: 'setSessionDraft',
        sessionId,
        text: 'readable either way',
      })
      await vi.advanceTimersByTimeAsync(1000)

      expect((await store.sessions.loadDrafts())[sessionId]).toBe('readable either way')
      await reg.dispose()
      await store.close()
    } finally {
      vi.useRealTimers()
    }
  })

  // The upgrade's other direction: a draft written by the PREVIOUS build has the
  // text column and nothing else. It must come back as a document, or text that
  // was on screen before the upgrade is gone after it.
  it('adopts a pre-upgrade draft row as a versioned document', async () => {
    const dir = trackTmp('podium-draft-migrate-')
    const dbPath = join(dir, 'podium.db')
    const store = await openTestStore(dbPath)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    // Exactly what the old build persisted: text and updated_at, no rev, no
    // origin, no history.
    await seedRows(
      store,
      async () => await store.sessions.setDraft(sessionId, 'written before the upgrade'),
    )
    await reg.dispose()
    await store.close()

    const store2 = await openTestStore(dbPath)
    const reg2 = await SessionRegistry.create(store2, undefined, { instanceId: 'default' })
    const c: ServerMessage[] = []
    await attachCurrent(reg2, (m) => c.push(m))

    await expect
      .poll(() => c.find((m) => m.type === 'sessionDraftChanged'))
      .toMatchObject({
        sessionId,
        text: 'written before the upgrade',
      })
    await reg2.dispose()
    await store2.close()
  })

  /**
   * THE ROW MUST NOT FALL ARBITRARILY FAR BEHIND THE REVS ALREADY BROADCAST
   * (POD-1204).
   *
   * The write is debounced, and the debounce used to RESTART on every accepted
   * edit — so somebody typing steadily persisted nothing at all, while every one
   * of those revs went out to the clients. Anything that then re-hydrated from
   * the store (a restart, `restoreDeletedForIssue`) came back at a rev BELOW the
   * one the browsers had adopted, and their next edit — including the clear a
   * submit performs — could only be rejected as stale from then on.
   */
  describe('the draft write window', () => {
    it('persists mid-burst instead of waiting for the typist to pause', async () => {
      vi.useFakeTimers()
      try {
        const { reg, store } = await plainReg()
        const { sessionId } = await reg.modules.sessions.createSession({
          agentKind: 'shell',
          cwd: '/p',
        })
        await runStarted(reg, sessionId)
        const seen: ServerMessage[] = []
        const idA = attachTestClient(reg.clientGateway, (m) => seen.push(m))

        // Continuous typing: every gap is SHORTER than the write window, which is
        // exactly the shape that used to starve it.
        for (let i = 1; i <= 5; i += 1) {
          await reg.clientGateway.routeClientFrame(idA, {
            type: 'draftEdit',
            sessionId,
            baseRev: i - 1,
            text: 'x'.repeat(i),
          })
          await vi.advanceTimersByTimeAsync(700)
        }

        const broadcastRev = seen
          .filter((m) => m.type === 'sessionDraftChanged')
          .map((m) => (m as { rev?: number }).rev ?? 0)
          .at(-1)
        expect(broadcastRev).toBe(5)

        const persisted = (await store.sessions.loadDraftDocs())[sessionId]
        expect(persisted).toBeDefined()
        // Behind the live document (the window coalesces), but only by a window —
        // never by the whole burst, which is what "rev 0 / no row" would mean.
        expect(persisted!.rev).toBeGreaterThan(0)
        expect(persisted!.rev).toBeLessThanOrEqual(broadcastRev!)
        expect(persisted!.text).toBe('x'.repeat(persisted!.rev))
        await reg.dispose()
        await store.close()
      } finally {
        vi.useRealTimers()
      }
    })

    it('writes a clear immediately, even with a window already open', async () => {
      vi.useFakeTimers()
      try {
        const { reg, store } = await plainReg()
        const { sessionId } = await reg.modules.sessions.createSession({
          agentKind: 'shell',
          cwd: '/p',
        })
        await runStarted(reg, sessionId)
        const idA = attachTestClient(reg.clientGateway, () => {})

        await reg.clientGateway.routeClientFrame(idA, {
          type: 'draftEdit',
          sessionId,
          baseRev: 0,
          text: 'about to send this',
        })
        await vi.advanceTimersByTimeAsync(1000) // the window closes: the row is on disk
        expect((await store.sessions.loadDraftDocs())[sessionId]).toBeDefined()

        await reg.clientGateway.routeClientFrame(idA, {
          type: 'draftEdit',
          sessionId,
          baseRev: 1,
          text: 'about to send this!',
        })
        // A window is open again. The submit's clear must not sit behind it: a
        // stale non-empty row is what holds a session's message delivery.
        await reg.clientGateway.routeClientFrame(idA, {
          type: 'draftEdit',
          sessionId,
          baseRev: 2,
          text: '',
        })

        expect((await store.sessions.loadDraftDocs())[sessionId]).toBeUndefined()
        // …and the open window does not resurrect it when it elapses.
        await vi.advanceTimersByTimeAsync(2000)
        expect((await store.sessions.loadDraftDocs())[sessionId]).toBeUndefined()
        await reg.dispose()
        await store.close()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

describe('SessionRegistry read state (#124)', () => {
  it('a fresh session is unread; markSessionRead clears it and persists across reload', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))

    const before = (await clientSessionViews(reg))[0]
    expect(before?.readAt).toBeNull()
    expect(before?.unread).toBe(true)

    await reg.modules.sessions.markSessionRead(
      reg.modules.sessions.serverWriter,
      firstAdminMemberId(),
      sessionId,
    )
    const after = (await clientSessionViews(reg))[0]
    expect(after?.readAt).not.toBeNull()
    expect(after?.unread).toBe(false)

    // read_at is durable — a fresh registry over the same store reads it back.
    const reg2 = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    expect((await clientSessionViews(reg2))[0]?.readAt).toBe(after?.readAt)
    await reg.dispose()
    await reg2.dispose()
  })

  it('markSessionRead broadcasts the personal cursor', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    const c = sink()
    await attachCurrent(reg, c.send)
    c.sent.length = 0

    await reg.modules.sessions.markSessionRead(
      reg.modules.sessions.serverWriter,
      firstAdminMemberId(),
      sessionId,
    )
    await reg.modules.sessions.flushBroadcasts()

    await expect
      .poll(() => feedValues(c.sent, 'sessionUserState'))
      .toContainEqual(
        expect.objectContaining({
          sessionId,
          userId: firstAdminMemberId(),
          readAt: expect.any(String),
        }),
      )
    await reg.dispose()
  })

  it('markSessionUnread nulls readAt so the session re-reads as unread + broadcasts (#138)', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    await reg.modules.sessions.markSessionRead(
      reg.modules.sessions.serverWriter,
      firstAdminMemberId(),
      sessionId,
    )
    expect((await clientSessionViews(reg))[0]?.unread).toBe(false)

    const c = sink()
    await attachCurrent(reg, c.send)
    c.sent.length = 0
    await reg.modules.sessions.markSessionUnread(
      reg.modules.sessions.serverWriter,
      firstAdminMemberId(),
      sessionId,
    )
    await reg.modules.sessions.flushBroadcasts()

    const after = (await clientSessionViews(reg))[0]
    expect(after?.readAt).toBeNull()
    expect(after?.unread).toBe(true)
    // Durable: a fresh registry over the same store reads readAt back as null.
    const reg2 = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    expect((await clientSessionViews(reg2))[0]?.readAt).toBeNull()
    // And the scoped-feed change was broadcast to clients.
    await expect
      .poll(() => feedValues(c.sent, 'sessionUserState'))
      .toContainEqual(
        expect.objectContaining({ sessionId, userId: firstAdminMemberId(), readAt: null }),
      )
    await reg.dispose()
    await reg2.dispose()
  })
})

describe('SessionRegistry snooze', () => {
  const agentState = (
    sessionId: SessionId,
    phase: AgentPhase,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      sessionId,
      state: { phase, since: '2026-06-19T00:00:00.000Z', nativeSubagentCount: 0, ...extra },
    }) as const

  it('set/list/clear round-trips and shows on the session meta', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))

    await reg.modules.sessions.setSnooze(reg.modules.sessions.serverWriter, {
      userId: firstAdminMemberId(),
      sessionId,
      until: null,
    })
    expect(await reg.sessionStore.sessions.listSnoozes(firstAdminMemberId())).toEqual({
      [sessionId]: null,
    })
    expect((await clientSessionViews(reg))[0]?.snoozedUntil).toBeNull()

    await reg.modules.sessions.clearSnooze(
      reg.modules.sessions.serverWriter,
      firstAdminMemberId(),
      sessionId,
    )
    expect(await reg.sessionStore.sessions.listSnoozes(firstAdminMemberId())).toEqual({})
    expect((await clientSessionViews(reg))[0]?.snoozedUntil).toBeUndefined()
  })

  it('a submitted prompt (sendText) clears the snooze', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    await reg.modules.sessions.setSnooze(reg.modules.sessions.serverWriter, {
      userId: firstAdminMemberId(),
      sessionId,
      until: null,
    })

    await reg.modules.sessions.sendText({
      writer: reg.modules.sessions.serverWriter,
      sessionId,
      text: 'hi',
    })
    expect(await reg.sessionStore.sessions.listSnoozes(firstAdminMemberId())).toEqual({})
  })

  it('leaving the attention phase clears it; staying in attention keeps it', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    await reportToServer(
      reg,
      reg.sessionStore.hostMachine!.id,
      'sessionAgentState',
      agentState(sessionId, 'needs_user', { need: { kind: 'question' } }),
    )
    await reg.modules.sessions.setSnooze(reg.modules.sessions.serverWriter, {
      userId: firstAdminMemberId(),
      sessionId,
      until: null,
    })

    // needs_user -> idle/question is still attention: snooze survives.
    await reportToServer(
      reg,
      reg.sessionStore.hostMachine!.id,
      'sessionAgentState',
      agentState(sessionId, 'idle', { idle: { kind: 'question' } }),
    )
    expect(await reg.sessionStore.sessions.listSnoozes(firstAdminMemberId())).toEqual({
      [sessionId]: null,
    })

    // -> working leaves attention: snooze clears.
    await reportToServer(
      reg,
      reg.sessionStore.hostMachine!.id,
      'sessionAgentState',
      agentState(sessionId, 'working'),
    )
    expect(await reg.sessionStore.sessions.listSnoozes(firstAdminMemberId())).toEqual({})
  })

  it('seeds snoozedUntil from the store at load', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    await seedRows(
      store,
      async () =>
        await store.sessions.upsertSession(fixtureWriteScope(), {
          id: asSessionId('s1'),
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/p',
          title: 't',
          name: null,
          machineId: TEST_MACHINE,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'hibernated',
          exitCode: null,
          durableLabel: 'd',
          createdAt: '2026-06-19T00:00:00.000Z',
          lastActiveAt: '2026-06-19T00:00:00.000Z',
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
          archived: false,
          workState: null,
        }),
    )
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s1'),
      null,
    )
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    expect((await clientSessionViews(reg))[0]?.snoozedUntil).toBeNull()
  })
})

describe('SessionRegistry boot over model rows at feed head 0', () => {
  it('raises the head to 1 so the start-up load carries the rows (ADR 2 D12)', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE)
    // Written without an append, as setup, migrations and backfills may: head stays 0.
    await seedRows(
      store,
      async () =>
        await store.sessions.upsertSession(fixtureWriteScope(), {
          id: asSessionId('s1'),
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/p',
          title: 't',
          name: null,
          machineId: TEST_MACHINE,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'hibernated',
          exitCode: null,
          durableLabel: 'd',
          createdAt: '2026-06-19T00:00:00.000Z',
          lastActiveAt: '2026-06-19T00:00:00.000Z',
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
          archived: false,
          workState: null,
        }),
    )
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s1'),
      null,
    )
    expect((await store.sync.readFeedState()).headSeq).toBe(0)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    expect(await store.sync.readFeedState()).toEqual({ headSeq: 1, floorSeq: 1 })
    // The load is stamped at head 1 and the client accepts it.
    expect(await clientSessionViews(reg)).toEqual([
      expect.objectContaining({ sessionId: 's1', snoozedUntil: null }),
    ])
  })
})

describe('SessionRegistry — auto-continue', () => {
  const erroredState: AgentRuntimeState = {
    phase: 'errored',
    since: '2026-06-24T00:00:00Z',
    nativeSubagentCount: 0,
    error: { class: 'server_error', retryable: true },
  }
  // An agent's continue is a when-ready contract send, not 'continue\r' typed
  // at the PTY (358ad0ffb POD-4427, POD-4279), a message from
  // system:auto-continue (POD-4846) typed in the short frame (POD-4868), and
  // like every agent send a durable row (POD-4795).
  const continueInput = expect.objectContaining({
    type: 'runtimeDurableSendRequest',
    delivery: 'when-ready',
    text: CONTINUE_IN_SHORT_FRAME,
    origin: 'auto_continue',
  })

  async function enableAutoContinue(reg: SessionRegistry) {
    const s = await reg.modules.settings.getSettings()
    await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
      ...s,
      autoContinue: { enabled: true, promptDismissed: false },
    })
  }

  // A session must exist (createSession) and be marked live (bind) before agentState
  // does anything — `bind` only marks an already-registered session live, it does not
  // create the row. continueSession's status gate then accepts the live session.
  async function liveSession(reg: SessionRegistry): Promise<string> {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    return sessionId
  }

  it('does NOT auto-send continue when the setting is off', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg)
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId: asSessionId(sessionId),
      state: erroredState,
    })
    expect(daemon).not.toContainEqual(continueInput)
    await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
      ...(await reg.modules.settings.getSettings()),
      autoContinue: { enabled: false, promptDismissed: false },
    })
  })

  it('auto-sends continue when an enabled session hits a retryable error', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    await enableAutoContinue(reg)
    const sessionId = await liveSession(reg)
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId: asSessionId(sessionId),
      state: erroredState,
    })
    await expect.poll(() => daemon).toContainEqual(continueInput)
    // Cancel the live loop so no real backoff timer dangles past the test.
    await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
      ...(await reg.modules.settings.getSettings()),
      autoContinue: { enabled: false, promptDismissed: false },
    })
  })

  it('arms already-errored sessions when the setting is switched on', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const sessionId = await liveSession(reg)
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId: asSessionId(sessionId),
      state: erroredState,
    })
    expect(daemon).not.toContainEqual(continueInput) // off → silent so far
    await enableAutoContinue(reg)
    await expect.poll(() => daemon).toContainEqual(continueInput) // flipping on arms the errored session
    await reg.modules.settings.setSettingsFor(firstAdminMemberId(), {
      ...(await reg.modules.settings.getSettings()),
      autoContinue: { enabled: false, promptDismissed: false },
    })
  })
})

describe('output-relay priority + frame batch', () => {
  const priorities = (daemon: ControlMessage[]) =>
    daemon.filter(
      (m): m is Extract<ControlMessage, { type: 'sessionPriority' }> =>
        m.type === 'sessionPriority',
    )

  it('a client viewState{visible:[s],focused:s} pushes sessionPriority{priority:0} to the daemon', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    daemon.length = 0 // drop the spawn + daemon-connect priority push

    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
    })
    // Focused beats visible/attached: tier 0.
    expect(priorities(daemon)).toContainEqual({
      type: 'sessionPriority',
      sessionId,
      priority: 0,
      nativeView: true,
      attached: false,
    })
  })

  it('stores the rendered-mode map and signals chat without changing relay priority', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (message) => daemon.push(message))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)

    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
      modes: { [sessionId]: 'native' },
    })
    daemon.length = 0
    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
      modes: { [sessionId]: 'chat' },
    })
    const client = (reg as any).modules.sessions.clients.get(id)
    expect(client.viewModes).toEqual({ [sessionId]: 'chat' })
    expect(priorities(daemon)).toContainEqual({
      type: 'sessionPriority',
      sessionId,
      priority: 0,
      nativeView: false,
      attached: false,
    })
  })

  it('defaults viewModes to {} when a viewState omits modes (backward compatible)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)

    // First set a mode, then send a modes-less viewState — it must reset, not retain.
    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
      modes: { [sessionId]: 'native' },
    })
    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
    })
    const client = (reg as any).modules.sessions.clients.get(id)
    expect(client.viewModes).toEqual({})
  })

  it('a fresh client starts with empty viewModes', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    expect((reg as any).modules.sessions.clients.get(id).viewModes).toEqual({})
  })

  it('computes per-session priority across ALL sessions (clients iterable is materialized, not exhausted)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    // Two sessions: the second would wrongly read as tier 3 if the clients iterator
    // were single-use (it exhausts after the first session) — the array-materialize
    // guard is what keeps this correct.
    const s1 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' }))
      .sessionId
    const s2 = (await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/b' }))
      .sessionId
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    daemon.length = 0

    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [s1, s2],
      focused: s2,
    })
    const sent = priorities(daemon)
    expect(sent).toContainEqual({
      type: 'sessionPriority',
      sessionId: s1,
      priority: 1,
      nativeView: true,
      attached: false,
    }) // visible
    expect(sent).toContainEqual({
      type: 'sessionPriority',
      sessionId: s2,
      priority: 0,
      nativeView: true,
      attached: false,
    }) // focused
  })

  it('only CHANGED sessions are re-pushed (deltas, not the whole map every time)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)

    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
    })
    daemon.length = 0
    // An identical viewState changes nothing → no re-send.
    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
    })
    expect(priorities(daemon)).toEqual([])
  })

  it('a fresh daemon (re)connect gets the current priority of every live session', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, {
      type: 'viewState',
      visible: [sessionId],
      focused: sessionId,
    })
    // The daemon drops; a fresh one attaches — it knows no priorities, so the full
    // current map must be re-pushed (lastPriority.clear() + pushPriorities()).
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    const daemon2: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon2.push(m))
    expect(priorities(daemon2)).toContainEqual({
      type: 'sessionPriority',
      sessionId,
      priority: 0,
      nativeView: true,
      attached: false,
    })
  })

  it('POD-7760: attached is true exactly while a device has the terminal attached; chat only is tier 1, not attached', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    const phone = attachTestClient(reg.clientGateway, sink().send)
    const desktop = attachTestClient(reg.clientGateway, sink().send)
    daemon.length = 0
    // The phone shows only the chat view: visible, tier 1, the terminal not attached.
    await reg.clientGateway.routeClientFrame(phone, {
      type: 'viewState',
      visible: [sessionId],
      focused: null,
      modes: { [sessionId]: 'chat' },
    })
    expect(priorities(daemon)).toEqual([
      { type: 'sessionPriority', sessionId, priority: 1, nativeView: false, attached: false },
    ])
    daemon.length = 0
    // The desktop attaches the terminal: a change of `attached` alone sends the frame.
    await reg.clientGateway.routeClientFrame(desktop, { type: 'attach', sessionId })
    expect(priorities(daemon)).toEqual([
      { type: 'sessionPriority', sessionId, priority: 1, nativeView: false, attached: true },
    ])
    daemon.length = 0
    // Nothing changed: no frame.
    await reg.clientGateway.routeClientFrame(phone, {
      type: 'viewState',
      visible: [sessionId],
      focused: null,
      modes: { [sessionId]: 'chat' },
    })
    expect(priorities(daemon)).toEqual([])
    await reg.clientGateway.routeClientFrame(desktop, { type: 'detach', sessionId })
    expect(priorities(daemon)).toEqual([
      { type: 'sessionPriority', sessionId, priority: 1, nativeView: false, attached: false },
    ])
  })

  it('POD-7760: the attach tells the daemon the session is watched before anything asks it for a picture', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bind(sessionId),
      pictures: true,
    })
    const id = attachTestClient(reg.clientGateway, sink().send)
    daemon.length = 0
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId })
    const order = daemon
      .filter((m) => m.type === 'sessionPriority' || m.type === 'redraw')
      .map((m) => m.type)
    expect(order).toEqual(['sessionPriority', 'redraw'])
    expect(daemon.find((m) => m.type === 'sessionPriority')).toMatchObject({ attached: true })
    expect(daemon.find((m) => m.type === 'redraw')).toEqual({
      type: 'redraw',
      sessionId,
      replayRequired: true,
    })
  })

  it('POD-7760: a machine that connects is told `attached` for every session of that machine', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const watchedSession = (
      await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/a' })
    ).sessionId
    const unwatchedSession = (
      await reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/b' })
    ).sessionId
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(watchedSession))
    const id = attachTestClient(reg.clientGateway, sink().send)
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId: watchedSession })
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    const daemon2: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon2.push(m))
    expect(priorities(daemon2)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: watchedSession, priority: 2, attached: true }),
        expect.objectContaining({ sessionId: unwatchedSession, priority: 3, attached: false }),
      ]),
    )
  })

  it('agentFrameBatch stays coalesced through the client broadcast', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, { type: 'attach', sessionId })
    c.sent.length = 0

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentFrameBatch',
      sessionId,
      frames: ['ZDE=', 'ZDI='],
    })
    const frames = c.sent.filter(
      (m): m is Extract<ServerMessage, { type: 'outputFrame' }> => m.type === 'outputFrame',
    )
    expect(frames).toHaveLength(1)
    expect(Buffer.from(frames[0]!.data, 'base64').toString()).toBe('d1d2')
    expect(frames[0]!.seq).toBe(0)
  })
})

describe('listDir routing', () => {
  it('routes listDir to the worktree machine and resolves entries', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    await reg.sessionStore.repos.addRepo('/w', reg.sessionStore.hostMachine!.id)

    const p = reg.modules.rpc.listDir({
      machineId: reg.sessionStore.hostMachine!.id,
      root: '/w',
      path: '/w',
    })
    await expect.poll(() => daemon.some((m) => m.type === 'dirListRequest')).toBe(true)
    const req = daemon.find((m) => m.type === 'dirListRequest') as
      | { requestId: string; path: string }
      | undefined
    expect(req).toBeDefined()
    if (!req) throw new Error('dirListRequest not sent')

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'dirListResult',
      requestId: req.requestId,
      ok: true,
      path: req.path,
      entries: [{ name: 'src', isDir: true }],
    })

    const r = await p
    expect(r.ok).toBe(true)
    expect(r.entries).toEqual([{ name: 'src', isDir: true }])
  })

  // POD-7501: the daemon realpaths the root and this repository, so a root that is a
  // symlink inside the repository (text match) still cannot leave it on disk.
  it('hands every root-addressed file request the registered repository it matched', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const machineId = reg.sessionStore.hostMachine!.id
    await reg.sessionStore.repos.addRepo('/w', machineId)
    await reg.sessionStore.repos.addRepo('/w/nested', machineId)
    const root = '/w/nested/escape'
    void reg.modules.rpc.listDir({ machineId, root })
    void reg.modules.rpc.readFile({ machineId, root, path: `${root}/a` })
    void reg.modules.rpc.readAsset({ machineId, root, path: 'a.png' })
    void reg.modules.rpc.writeFile({ machineId, root, path: `${root}/a`, content: 'x' })
    const types = ['dirListRequest', 'fileReadRequest', 'fileAssetRequest', 'fileWriteRequest']
    await expect.poll(() => types.every((type) => daemon.some((m) => m.type === type))).toBe(true)
    for (const type of types) {
      const frame = daemon.find((m) => m.type === type) as { repoRoot?: string } | undefined
      expect(frame?.repoRoot, type).toBe('/w/nested')
    }
  })

  it('refuses a root under no registered repository without asking the daemon', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const machineId = reg.sessionStore.hostMachine!.id
    await reg.sessionStore.repos.addRepo('/w', machineId)
    const root = '/elsewhere'
    const refusal = 'root is not a known repository path'
    expect(await reg.modules.rpc.listDir({ machineId, root })).toMatchObject({
      ok: false,
      error: refusal,
    })
    expect(await reg.modules.rpc.readFile({ machineId, root, path: `${root}/a` })).toMatchObject({
      ok: false,
      error: refusal,
    })
    expect(await reg.modules.rpc.readAsset({ machineId, root, path: `${root}/a` })).toMatchObject({
      ok: false,
      error: refusal,
    })
    expect(
      await reg.modules.rpc.writeFile({ machineId, root, path: `${root}/a`, content: 'x' }),
    ).toMatchObject({ ok: false, error: refusal })
    expect(daemon.filter((m) => m.type.startsWith('file') || m.type === 'dirListRequest')).toEqual(
      [],
    )
  })

  // POD-7503: the git panel and file search name a folder by the caller's text too.
  it('hands a caller-rooted repo op its repository, and a server-record op none', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const machineId = reg.sessionStore.hostMachine!.id
    await reg.sessionStore.repos.addRepo('/w', machineId)
    void reg.modules.rpc.rootRepoOp('lsFiles', '/w/escape', undefined, machineId)
    void reg.modules.rpc.repoOp('statusProbe', '/worktrees/elsewhere', undefined, machineId)
    await expect.poll(() => daemon.filter((m) => m.type === 'repoOpRequest').length).toBe(2)
    const ops = daemon.filter((m) => m.type === 'repoOpRequest')
    expect(ops.find((m) => m.op === 'lsFiles')).toMatchObject({ cwd: '/w/escape', repoRoot: '/w' })
    expect(ops.find((m) => m.op === 'statusProbe')).not.toHaveProperty('repoRoot')
    expect(await reg.modules.rpc.rootRepoOp('lsFiles', '/elsewhere', undefined, machineId)).toEqual(
      { ok: false, output: 'root is not a known repository path' },
    )
  })

  // An older daemon drops `repoRoot` unseen and would follow the link, so nothing
  // root-addressed goes to it; a server-record op still does.
  it('refuses root-addressed requests to a daemon that cannot check them', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m), { caps: [CAP_SESSION_ACCESS] })
    const machineId = reg.sessionStore.hostMachine!.id
    await reg.sessionStore.repos.addRepo('/w', machineId)
    const root = '/w'
    const error = REPO_ROOT_UNCHECKED
    const rpc = reg.modules.rpc
    expect(await rpc.listDir({ machineId, root })).toMatchObject({ ok: false, error })
    expect(await rpc.readFile({ machineId, root, path: '/w/a' })).toMatchObject({
      ok: false,
      error,
    })
    expect(await rpc.readAsset({ machineId, root, path: 'a.png' })).toMatchObject({
      ok: false,
      error,
    })
    expect(await rpc.writeFile({ machineId, root, path: '/w/a', content: 'x' })).toMatchObject({
      ok: false,
      error,
    })
    expect(await rpc.rootRepoOp('logPanel', root, undefined, machineId)).toEqual({
      ok: false,
      output: error,
    })
    expect(daemon.filter((m) => 'repoRoot' in m)).toEqual([])
    void rpc.repoOp('statusProbe', root, undefined, machineId)
    await expect.poll(() => daemon.some((m) => m.type === 'repoOpRequest')).toBe(true)
  })

  it('never parks a root-addressed request for whichever daemon attaches next', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await assignHostMachine(reg.sessionStore)
    const machineId = reg.sessionStore.hostMachine!.id
    await reg.sessionStore.repos.addRepo('/w', machineId)
    expect(await reg.modules.rpc.listDir({ machineId, root: '/w' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no daemon is connected/),
    })
    expect(await reg.modules.rpc.rootRepoOp('lsFiles', '/w', undefined, machineId)).toMatchObject({
      ok: false,
      output: expect.stringMatching(/no daemon is connected/),
    })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m), { caps: [CAP_SESSION_ACCESS] })
    expect(daemon.filter((m) => 'repoRoot' in m)).toEqual([])
  })
})

/**
 * THE DURABLE SEND, AS THE DAEMON SEES IT.
 *
 * A queued row leaves the server as ONE `runtimeDurableSendRequest` keyed by
 * the queue row (`rowId` = `turnId` = the row id, 99ef2c33b "Daemon-owned
 * inbox delivery"), handed on asynchronously by the drain's contract branch
 * (`void forwardContractRows`, 358ad0ffb/81460a99b POD-4427/POD-4279). The
 * server never types an agent send and never waits on the agent (cfb9924a7
 * POD-4661): readiness is the daemon's delivery queue. Custody is the
 * `runtimeSendResult`; only the driver's `delivery` runtime event settles the
 * durable row (4bd403fed).
 */
type DurableSendRequest = Extract<ControlMessage, { type: 'runtimeDurableSendRequest' }>
const durableSends = (daemon: ControlMessage[], sessionId: SessionId): DurableSendRequest[] =>
  daemon.filter(
    (message): message is DurableSendRequest =>
      message.type === 'runtimeDurableSendRequest' && message.sessionId === sessionId,
  )
const durableSendsWith = (daemon: ControlMessage[], needle: string): DurableSendRequest[] =>
  daemon.filter(
    (message): message is DurableSendRequest =>
      message.type === 'runtimeDurableSendRequest' && message.text.includes(needle),
  )
/**
 * One durable row handed on: exactly one fresh write, and anything after it the
 * same row as a recovery. The queue insert changes the session record, and the
 * refresh of that record re-arms the drain (POD-7852). This fake daemon never
 * answers a forward, so that re-arm hands the row on again as a recovery, which
 * a real daemon answers by row id without typing it twice.
 */
const handedOnOnce = (sends: DurableSendRequest[], sessionId: SessionId): void => {
  const fresh = sends.filter((request) => !request.deliveryRecovery)
  expect(fresh).toHaveLength(1)
  for (const request of sends) {
    expect(request).toMatchObject({ sessionId, rowId: fresh[0]!.rowId })
  }
}
const ptyInputsWith = (daemon: ControlMessage[], needle: string) =>
  daemon.filter(
    (message) =>
      message.type === 'input' && Buffer.from(message.data, 'base64').toString().includes(needle),
  )
/** The driver's delivery outcome for one durable row, on the runtime stream. */
const deliveryEvent = (
  daemon: ControlMessage[],
  sessionId: SessionId,
  rowId: string,
  outcome: 'delivered' | 'failed' | 'dropped',
) => {
  const spawn = daemon.find(
    (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
      message.type === 'spawn' && message.sessionId === sessionId,
  )
  if (spawn?.observationGeneration === undefined) throw new Error('spawn was not fenced')
  return {
    type: 'runtimeEvent',
    deliveryId: `delivery-${rowId}`,
    sessionId,
    event: {
      t: 'delivery',
      rowId,
      outcome,
      at: '2026-01-01T00:00:01.000Z',
      provenance: 'live',
      cursor: { segmentId: `delivery-${sessionId}`, components: { seq: 1 } },
      observerGeneration: spawn.observationGeneration,
      turnEpoch: 0,
    },
  } as const
}

describe('runtime queue abandonment composition [POD-2202]', () => {
  /**
   * TEARDOWN KEEPS DURABLE WORK (99ef2c33b, POD-3742).
   *
   * This used to pin that a driver's teardown report dead-letters the message.
   * That was the design while the driver's queue owned the turn and its
   * `turnId` was the message id. A queued send is now a durable server row the
   * daemon only holds in custody: the delivery queue discards its custody on
   * stop/kill/hibernate ("Teardown discards delivery state, not durable work.
   * A new owner receives remaining rows again", harness delivery-queue.ts), and
   * a report naming that row (its `turnId` is the row id) must not erase it. The
   * report is still acknowledged, the row stays visibly queued, and the next
   * bind hands it on again as a RECOVERY — which the daemon fails visibly
   * rather than retyping.
   */
  it('a teardown report naming a durable row leaves it queued for the next owner', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        ...bind(sessionId),
      })

      const sent = await registry.modules.messages.send(
        registry.modules.sessions.serverWriter,
        {
          kind: 'superagent',
          attribution: {
            actor: actorAgent(asAgentIdentityId('superagent')),
            onBehalfOf: firstAdminMemberId(),
          },
          delegationRef: 'superagent',
        },
        {
          to: { kind: 'session', id: sessionId },
          body: 'lost during daemon restart',
          urgency: 'next-turn',
        },
      )
      expect(sent.message.deliveryStatus).toBe('dispatched')
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      const [request] = durableSends(daemon, sessionId)
      expect(request).toMatchObject({
        text: expect.stringContaining('lost during daemon restart'),
        deliveryRecovery: false,
      })
      expect(request!.turnId).toBe(request!.rowId)

      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'runtimeQueueDrainAbandoned',
        reportId: 'report-after-restart',
        sessionId,
        turnIds: [request!.turnId],
        reason: 'teardown',
      })

      expect(daemon).toContainEqual({
        type: 'runtimeQueueDrainAbandonedAck',
        reportId: 'report-after-restart',
      })
      expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
        deliveryStatus: 'dispatched',
      })
      expect(await registry.modules.sessions.hasQueuedMessage(sessionId, sent.message.id)).toBe(
        true,
      )

      // The next owner receives the row again — as a recovery, never a fresh write.
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        bind(sessionId),
      )
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(2))
      expect(durableSends(daemon, sessionId)[1]).toMatchObject({
        rowId: request!.rowId,
        deliveryRecovery: true,
      })
    } finally {
      await registry.dispose()
    }
  })
})

/**
 * POD-2291: the operator's first prompt into a fresh codex app-server session
 * showed "sending" and then vanished — no transcript entry, no error, no
 * dead-letter. The send rode the durable queue (correct: the session was still
 * `starting`), but the drain then "typed" it at a session with no PTY bridge:
 * the daemon discarded the bytes silently while this side marked the ledger row
 * delivered-via-injection. These pin the promise the drain now keeps: a queued
 * chat prompt to a server-family session delivers through the contract, or
 * stays visibly queued — it never becomes PTY bytes and never silently
 * disappears.
 */
describe('codex app-server first-prompt delivery [POD-2291]', () => {
  const codexBind = (sessionId: SessionId) =>
    ({
      ...bind(sessionId),
      cmd: 'codex app-server (codex-app-server)',
      agentKind: 'codex',
      driverId: 'codex-app-server',
    }) as const

  const sendFirstPrompt = async (registry: SessionRegistry, sessionId: SessionId) =>
    await registry.modules.messages.send(
      registry.modules.sessions.serverWriter,
      { kind: 'operator' },
      { to: { kind: 'session', id: sessionId }, body: 'first prompt', urgency: 'next-turn' },
    )

  it('a prompt sent during the starting window delivers through the contract — never as PTY bytes', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      // The spawn (version probe + handshake + thread mint) is still in
      // flight: the row rides the durable queue, visibly.
      const sent = await sendFirstPrompt(registry, sessionId)
      expect(sent.message.deliveryStatus).toBe('dispatched')

      // The server does not wait for the agent (cfb9924a7 POD-4661): the row is
      // handed to the daemon's delivery queue, whose readiness wait is its own.
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        codexBind(sessionId),
      )
      // Real timers on purpose: swapping in a fake clock around a full
      // SessionRegistry orphans its background intervals into whichever test
      // runs next.
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      const [request] = durableSends(daemon, sessionId)
      expect(request).toMatchObject({ text: expect.stringContaining('first prompt') })
      expect(ptyInputsWith(daemon, 'first prompt')).toEqual([])

      // Custody is not delivery: the row stays queued until the driver's
      // delivery event proves the turn landed.
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'runtimeSendResult',
        requestId: request!.requestId,
        sessionId,
        receipt: {
          outcome: 'queued',
          position: 1,
          deliveredAs: 'queue',
          at: '2026-01-01T00:00:00.000Z',
        },
      })
      expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
        deliveryStatus: 'dispatched',
      })
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        deliveryEvent(daemon, sessionId, request!.rowId, 'delivered'),
      )
      await vi.waitFor(async () =>
        expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
          deliveryStatus: 'confirmed',
        }),
      )
      expect(ptyInputsWith(daemon, 'first prompt')).toEqual([])
    } finally {
      await registry.dispose()
    }
  })

  it('a refused delivery leaves the row visibly queued — never delivered, never silently gone', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      const sent = await sendFirstPrompt(registry, sessionId)
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        codexBind(sessionId),
      )
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      const [request] = durableSends(daemon, sessionId)
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'runtimeSendResult',
        requestId: request!.requestId,
        sessionId,
        receipt: {
          outcome: 'refused',
          refusal: { reason: 'not_running', detail: 'the daemon dropped the handle' },
        },
      })
      // Give the refusal's continuation a real beat to run, then hold still:
      // the row must not move.
      await new Promise((resolve) => setTimeout(resolve, 250))

      // The row is still queued — the chat view keeps rendering its pending
      // bubble — and nothing ever typed PTY bytes at the bridgeless session.
      expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
        deliveryStatus: 'dispatched',
      })
      expect(await registry.modules.sessions.hasQueuedMessage(sessionId, sent.message.id)).toBe(
        true,
      )
      expect(ptyInputsWith(daemon, 'first prompt')).toEqual([])
    } finally {
      await registry.dispose()
    }
  })
})

/**
 * POD-2792: the same vanish as POD-2291, reached through the STOP BUTTON.
 *
 * `sessions.interrupt` went down the terminal path on every session, so for a
 * server-family one the daemon logged `discarding input bytes for a bridgeless
 * contract session` and the call had already answered `{ ok: true }`. Measured
 * on the opencode and codex headless arms: the turn kept generating (35 and 66
 * preview frames arrived AFTER the stop) while the product said it had worked.
 *
 * THESE ARE WIRING PINS AND THAT IS THE POINT. `inbox.test.ts` proves the branch
 * chooses the contract; only a test that composes the real registry proves the
 * PORT BEHIND IT IS CONNECTED — and an unwired port was the entire defect. Every
 * layer of this existed and passed its own tests: the driver implements
 * `interrupt()`, the daemon has a handler for the frame, the gateway has a
 * method that sends it. Nothing called it.
 */
describe('the stop button on a session with no terminal [POD-2792]', () => {
  const codexBind = (sessionId: SessionId) =>
    ({
      ...bind(sessionId),
      cmd: 'codex app-server (codex-app-server)',
      agentKind: 'codex',
      driverId: 'codex-app-server',
    }) as const

  const workingState = (sessionId: SessionId) =>
    ({
      sessionId,
      state: {
        phase: 'working',
        since: '2026-01-01T00:00:00.000Z',
        nativeSubagentCount: 0,
      },
    }) as const

  /** The `session.interrupt` machine commands waiting for the host machine (POD-7675). */
  const stopCommandsOf = async (registry: SessionRegistry, sessionId: SessionId) =>
    (
      await registry.sessionStore.machineCommands.waitingAbove(
        registry.sessionStore.hostMachine!.id,
        0,
        64,
      )
    ).filter(
      (row) =>
        row.kind === 'session.interrupt' &&
        (JSON.parse(row.bodyJson) as { sessionId?: string }).sessionId === sessionId,
    )

  it('makes the stop a machine command for the driver, and never types an abort key at a bridge that is not there', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        codexBind(sessionId),
      )
      await reportToServer(
        registry,
        registry.sessionStore.hostMachine!.id,
        'sessionAgentState',
        workingState(sessionId),
      )

      // `requested`, not `stopped`: the command exists; the daemon judges, stops and waits, and
      // reports the one result on the command (POD-7675).
      await expect(registry.modules.sessions.interruptTurn({ sessionId })).resolves.toEqual({
        ok: true,
        requested: 'protocol',
      })
      const [command] = await stopCommandsOf(registry, sessionId)
      expect(command).toMatchObject({
        kind: 'session.interrupt',
        partition: `session:${sessionId}`,
      })
      // NOT AN `input` FRAME. codex's abort key is Ctrl-C; typing it at a session
      // with no bridge is what the daemon threw away, and what this side called
      // a success. Nor the old request frame: stopping a turn is the command alone.
      expect(daemon.filter((message) => message.type === 'input')).toEqual([])
      expect(daemon.filter((message) => message.type === 'runtimeInterruptRequest')).toEqual([])
    } finally {
      await registry.dispose()
    }
  })

  // POD-4666: the server's phase view is not the authority on whether a turn is
  // running — only the daemon knows. A stop that arrives before the server has
  // seen `working` (a lagging projection, or a turn the server never heard
  // start) goes to the machine anyway, and the DAEMON's judgement is the result.
  it('hands the stop to the machine even before the server has seen it working', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      // Self-contained placement: the shared fixture registers no host machine
      // with agent execution, so createSession would refuse to place.
      await registry.sessionStore.machines.upsertMachine({
        id: registry.sessionStore.hostMachine!.id,
        name: 'Host',
        hostname: 'test',
        tokenHash: 'token',
        ownerUserId: firstAdminMemberId(),
        assignment: { server: true, agentExecution: true },
      })
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        codexBind(sessionId),
      )

      await expect(registry.modules.sessions.interruptTurn({ sessionId })).resolves.toEqual({
        ok: true,
        requested: 'protocol',
      })
      expect(await stopCommandsOf(registry, sessionId)).toHaveLength(1)
      expect(daemon.filter((message) => message.type === 'input')).toEqual([])
    } finally {
      await registry.dispose()
    }
  })
})

/**
 * POD-2327: the same vanish as POD-2291, reached through a VERSION-SKEW door.
 *
 * A daemon newer than this server binds a driver id no manifest here declares —
 * a renamed server driver, a brand-new one, the embedded driver whose id is
 * already written down. The drain's no-PTY test used to ask "is this id
 * server-family?", and an unknown id answers false, so the row went down the
 * PTY path at a session that has no bridge: the daemon warns and discards, this
 * side confirms the row, and the operator's message is gone.
 *
 * The driver ids below are SYNTHETIC AND DELIBERATELY UNKNOWN. They are not
 * placeholders for something to add to the manifests later — the point is that
 * the server cannot enumerate what a future daemon will bind, so the predicate
 * has to be right for ids it has never seen.
 */
describe('binds this build cannot classify fail toward keep-queued [POD-2327]', () => {
  /** No manifest declares this. That is the entire fixture. */
  const FUTURE_DRIVER = 'codex-app-server-v2'

  /** Omit `driverId` for a bind that carries no driver info. Agent rows still
   *  drain through the contract; driver presence only feeds the row's driven
   *  signal, never the route. */
  const contractBind = (sessionId: SessionId, driverId?: string) =>
    ({
      ...bind(sessionId),
      cmd: driverId ? `codex (${driverId})` : 'codex',
      agentKind: 'codex',
      ...(driverId === undefined ? {} : { driverId }),
    }) as const

  const sendPrompt = async (registry: SessionRegistry, sessionId: SessionId) =>
    await registry.modules.messages.send(
      registry.modules.sessions.serverWriter,
      { kind: 'operator' },
      { to: { kind: 'session', id: sessionId }, body: 'skewed prompt', urgency: 'next-turn' },
    )

  it('drains a queued row through the contract when bind reports a driver id this build has never heard of', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      const sent = await sendPrompt(registry, sessionId)
      expect(sent.message.deliveryStatus).toBe('dispatched')

      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        contractBind(sessionId, FUTURE_DRIVER),
      )
      // Real timers, for the reason the POD-2291 pins above give. The PTY
      // assertion sits inside the wait so a regression prints the typed bytes.
      await vi.waitFor(() => {
        expect(ptyInputsWith(daemon, 'skewed prompt')).toEqual([])
        expect(durableSends(daemon, sessionId)).toHaveLength(1)
      })
      expect(durableSends(daemon, sessionId)[0]?.text).toContain('skewed prompt')
      // Custody was never acknowledged, so nothing may call it delivered.
      expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
        deliveryStatus: 'dispatched',
      })
      expect(ptyInputsWith(daemon, 'skewed prompt')).toEqual([])
    } finally {
      await registry.dispose()
    }
  })

  it('leaves the row visibly queued when the unknown driver refuses — never delivered, never gone', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      const sent = await sendPrompt(registry, sessionId)
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        contractBind(sessionId, FUTURE_DRIVER),
      )
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      const [request] = durableSends(daemon, sessionId)
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'runtimeSendResult',
        requestId: request!.requestId,
        sessionId,
        receipt: {
          outcome: 'refused',
          refusal: { reason: 'not_running', detail: 'the daemon dropped the handle' },
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 250))

      expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
        deliveryStatus: 'dispatched',
      })
      expect(await registry.modules.sessions.hasQueuedMessage(sessionId, sent.message.id)).toBe(
        true,
      )
      expect(ptyInputsWith(daemon, 'skewed prompt')).toEqual([])
    } finally {
      await registry.dispose()
    }
  })

  /**
   * A BIND CARRIES NO CONTRACT FLAG ANY MORE (POD-4426/4427). Driver presence
   * is the driven signal, and agent rows forward through the gateway whether
   * or not a driver id arrived — so a bind with no driver id still drains
   * through the contract, never as PTY bytes.
   */
  it('drains through the contract when the bind carries NO driver id', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      const sent = await sendPrompt(registry, sessionId)
      expect(sent.message.deliveryStatus).toBe('dispatched')

      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        contractBind(sessionId),
      )
      await vi.waitFor(() => {
        expect(ptyInputsWith(daemon, 'skewed prompt')).toEqual([])
        expect(durableSends(daemon, sessionId)).toHaveLength(1)
      })
      expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
        deliveryStatus: 'dispatched',
      })
      expect(ptyInputsWith(daemon, 'skewed prompt')).toEqual([])
    } finally {
      await registry.dispose()
    }
  })

  /**
   * FINDING 4 OF THE POD-2291 REVIEW pinned the DIRECT chat-send path at a bound
   * session through production wiring. It used to be a refusal (`typeText`
   * would not type at a server-family session). Since 81460a99b (POD-4279)
   * every agent send queues: the durable row down the contract branch is the
   * only delivery, whatever the driver id says. What still matters — and is
   * what these pin — is that the text reaches the daemon through the contract
   * and never as PTY bytes.
   */
  it('a direct chat send at a bound server-family session rides the contract, in production wiring', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(
        reg.sessionStore.hostMachine!.id,
        contractBind(sessionId, 'codex-app-server'),
      )

      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId,
          text: 'typed at a server session',
        }),
      ).toEqual({ ok: true, queued: true })
      await vi.waitFor(() =>
        expect(durableSendsWith(daemon, 'typed at a server session')).toHaveLength(1),
      )
      expect(ptyInputsWith(daemon, 'typed at a server session')).toEqual([])
    } finally {
      await reg.dispose()
    }
  })

  it('a direct chat send at an UNKNOWN-driver session rides the contract too', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(
        reg.sessionStore.hostMachine!.id,
        contractBind(sessionId, FUTURE_DRIVER),
      )

      expect(
        await reg.modules.sessions.sendText({
          writer: reg.modules.sessions.serverWriter,
          sessionId,
          text: 'typed at a skewed session',
        }),
      ).toEqual({ ok: true, queued: true })
      await vi.waitFor(() =>
        expect(durableSendsWith(daemon, 'typed at a skewed session')).toHaveLength(1),
      )
      expect(ptyInputsWith(daemon, 'typed at a skewed session')).toEqual([])
    } finally {
      await reg.dispose()
    }
  })
})

describe('event-driven mail delivery wiring [POD-842]', () => {
  /**
   * THE WIRING IS WHAT THIS PINS, NOT THE LATENCY (POD-2837).
   *
   * Issue mail to an issue with a fresh session reaches that session's daemon
   * EXACTLY ONCE as a fresh write. It used to wait for the bind and then be
   * typed at the PTY after the composer window. Since 4bd403fed ("Preserve
   * durable delivery custody") a new session's rows are handed on from
   * admission, while it is still starting; since 358ad0ffb (POD-4427) the
   * server never types an agent send; and since cfb9924a7 (POD-4661) waiting
   * for readiness is the daemon's delivery queue, not the server's. The bind
   * re-forwards the row to whoever now owns the session, but only as a
   * RECOVERY of the same row id (the daemon's queue de-duplicates it by row id
   * and never retypes a recovery), so it is never a second fresh write.
   *
   * Fake timers, installed before the registry so the drain's own polling is
   * under this test's control, and `…Async` because the delivery path awaits.
   */
  it('delivers once when bind/live metadata makes queued issue mail eligible', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message), { repos: ['/repo'] })
      const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
        repoPath: '/repo',
        title: 'Mail target',
        startNow: false,
      })
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo',
        issueId: issue.id,
      })
      await runStarted(registry, sessionId)
      vi.useFakeTimers()
      const sent = await registry.modules.messages.send(
        registry.modules.sessions.serverWriter,
        {
          kind: 'superagent',
          attribution: {
            actor: actorAgent(asAgentIdentityId('superagent')),
            onBehalfOf: firstAdminMemberId(),
          },
          delegationRef: 'superagent',
        },
        { to: { kind: 'issue', id: issue.id }, body: 'deliver after bind' },
      )
      expect(sent.message.deliveryStatus).toBe('dispatched')
      await vi.advanceTimersByTimeAsync(1_000)
      const handedOn = () => durableSendsWith(daemon, 'deliver after bind')
      expect(handedOn()).toHaveLength(1)
      const [fresh] = handedOn()
      expect(fresh).toMatchObject({ sessionId, deliveryRecovery: false })

      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        bind(sessionId),
      )
      await registry.modules.messages.flushDeliveryTriggers()
      await vi.advanceTimersByTimeAsync(15_000)

      // One fresh write, ever. Anything after it is the same row, as a recovery.
      expect(handedOn().filter((request) => !request.deliveryRecovery)).toEqual([fresh])
      for (const request of handedOn()) {
        expect(request).toMatchObject({ sessionId, rowId: fresh!.rowId })
      }
      expect(ptyInputsWith(daemon, 'deliver after bind')).toEqual([])
    } finally {
      await registry.dispose()
      vi.useRealTimers()
    }
  })

  /**
   * THE DRAIN SURVIVES A PRINCIPAL IT CANNOT RESOLVE (POD-2838).
   *
   * `authorizeQueuedInputAtApply` is typed to return a VERDICT, and it used to
   * throw instead: an agent principal whose delegation names no live session
   * produces the empty capability `capabilityForSession` gives an unknown id,
   * and `resolvePrincipal` reads that as a human capability and raises. The
   * throw escaped `deliverNext` into `tick`, so the pass died with the row
   * neither delivered, nor removed, nor reported — the silent loss the durable
   * queue exists to prevent, reached through the guard meant to prevent it.
   * The mail test above is how it was found: every superagent send takes that
   * path, because `superagent` is a literal identity and not a session id.
   *
   * THE ASSERTION IS THE MECHANISM, not a proxy for it. A refusal that merely
   * dropped the bad row would look identical to a crash on the bad row alone —
   * so a legitimate row is queued BEHIND it, and the property is that the
   * second row still reaches the daemon (as a durable contract request since
   * 358ad0ffb, POD-4427 — it used to be PTY bytes). A dead pass cannot hand it on.
   */
  it('refuses an unresolvable delegation without killing the pass', async () => {
    vi.useFakeTimers()
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message))
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        bind(sessionId),
      )

      const ghost = 'sess_no_such_session'
      await registry.modules.sessions.queueText({
        writer: registry.modules.sessions.serverWriter,
        sessionId,
        text: 'from a session that is gone',
        principal: {
          kind: 'agent',
          principalRef: ghost,
          delegation: asDelegationRef(ghost),
          attribution: {
            actor: actorAgent(asAgentIdentityId(ghost)),
            onBehalfOf: firstAdminMemberId(),
          },
        },
      })
      await registry.modules.sessions.queueText({
        writer: registry.modules.sessions.serverWriter,
        sessionId,
        text: 'the row behind it',
        principal: {
          kind: 'user',
          principalRef: firstAdminMemberId(),
          delegation: null,
          attribution: { actor: actorUser(firstAdminMemberId()), onBehalfOf: firstAdminMemberId() },
        },
      })
      await vi.advanceTimersByTimeAsync(20_000)

      // Refused: an unresolvable principal carries no authority, so its text
      // never reaches the daemon.
      expect(durableSendsWith(daemon, 'from a session that is gone')).toEqual([])
      // And the pass lived: the row behind it was handed on.
      handedOnOnce(durableSendsWith(daemon, 'the row behind it'), sessionId)
      expect(ptyInputsWith(daemon, 'the row behind it')).toEqual([])
    } finally {
      await registry.dispose()
      vi.useRealTimers()
    }
  })

  /**
   * A WORKER'S QUEUED REPLY REACHES ITS COORDINATOR (POD-3226).
   *
   * The drain re-authorizes every row before typing it. It used to end with the
   * issue-EDIT scope gate, so a worker scoped to the child issue got
   * `confirm-required` for the coordinator's session on the parent issue and
   * the row was dead-lettered as "session no longer exists" — but only on this
   * queued path; an idle coordinator was typed into directly with no check, so
   * the same reply landed or died on timing. The unit test pins the verdict;
   * this pins the wiring: the row rides the real inbox, the real
   * `authorizeAtDrain`, and comes out of the daemon gateway as a durable
   * contract request (PTY input before 358ad0ffb, POD-4427).
   */
  it("delivers a child worker's queued reply to the coordinator on the parent issue", async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(registry, (message) => daemon.push(message), { repos: ['/repo'] })
      const parent = await registry.modules.issues.crud.create(
        registry.modules.issues.reports.store.serverWriter,
        {
          repoPath: '/repo',
          title: 'Epic',
          startNow: false,
        },
      )
      const child = await registry.modules.issues.crud.create(
        registry.modules.issues.reports.store.serverWriter,
        {
          repoPath: '/repo',
          title: 'Child',
          startNow: false,
          parentId: parent.id,
        },
      )
      const coordinator = (
        await started(
          registry,
          registry.modules.sessions.createSession({
            agentKind: 'claude-code',
            cwd: '/repo/.worktrees/epic',
            issueId: parent.id,
          }),
        )
      ).sessionId
      await runStarted(registry, coordinator)
      const worker = (
        await started(
          registry,
          registry.modules.sessions.createSession({
            agentKind: 'claude-code',
            cwd: '/repo/.worktrees/child',
            issueId: child.id,
            spawnedBy: `session:${coordinator}`,
          }),
        )
      ).sessionId
      await runStarted(registry, worker)
      await registry.gateway.routeDaemonFrame(
        registry.sessionStore.hostMachine!.id,
        bind(coordinator),
      )

      vi.useFakeTimers()
      await registry.modules.sessions.queueText({
        writer: registry.modules.sessions.serverWriter,
        sessionId: coordinator,
        text: 'reply from the child worker',
        principal: {
          kind: 'agent',
          principalRef: worker,
          delegation: asDelegationRef(worker),
          attribution: {
            actor: actorAgent(asAgentIdentityId(worker)),
            onBehalfOf: firstAdminMemberId(),
          },
        },
      })
      await vi.advanceTimersByTimeAsync(20_000)

      handedOnOnce(durableSendsWith(daemon, 'reply from the child worker'), coordinator)
      expect(ptyInputsWith(daemon, 'reply from the child worker')).toEqual([])
    } finally {
      await registry.dispose()
      vi.useRealTimers()
    }
  })

  describe('message startup recovery isolation [POD-842]', () => {
    it('keeps registry boot alive when the recovery job throws', async () => {
      const reconcile = vi
        .spyOn(MessageDeliveryService.prototype, 'reconcileQueued')
        .mockImplementationOnce(async () => {
          throw new Error('corrupt recovery row')
        })
      const logs = captureLogs()
      let registry: SessionRegistry | undefined
      try {
        const creating = SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
        await expect(creating).resolves.toBeInstanceOf(SessionRegistry)
        registry = await creating
        expect(logs.at('warn')).toContainEqual(
          expect.objectContaining({
            msg: expect.stringContaining('queued message startup recovery failed'),
            err: expect.objectContaining({ name: 'Error' }),
          }),
        )
      } finally {
        await registry?.dispose()
        reconcile.mockRestore()
        logs.restore()
      }
    })
  })
})

describe('pending interrupt retraction wiring', () => {
  it('propagates the wired pending cancellation write failure', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      await attachHostDaemon(registry, () => {})
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/repo',
      })
      await runStarted(registry, sessionId)
      const cancel = vi
        .spyOn(registry.modules.messages, 'cancelPendingOperatorMessage')
        .mockRejectedValueOnce(new Error('wired pending cancellation write failed'))
      await expect(
        registry.modules.sessions.interruptTurn({
          sessionId,
          principal: {
            kind: 'agent',
            principalRef: sessionId,
            delegation: asDelegationRef(sessionId),
            attribution: {
              actor: actorAgent(asAgentIdentityId(sessionId)),
              onBehalfOf: firstAdminMemberId(),
            },
          },
        }),
      ).rejects.toThrow('wired pending cancellation write failed')
      expect(cancel).toHaveBeenCalledWith(expect.anything(), sessionId, undefined)
    } finally {
      await registry.dispose()
    }
  })
})
