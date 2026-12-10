import { memberFacts } from '../../store/fixtures/test-support'
/**
 * SessionStart seams that mutation found silent after the POD-1396 extract
 * (POD-1433). Both rules predate the cut and moved with the code; neither had
 * an assertion that would fail if inverted/disabled.
 *
 *   1. create(): the active starter owns the session, including when it sits
 *      on another person's task; an authenticated binding determines the human.
 *   2. spawn(): refuse a client-supplied sessionId that already maps to a live
 *      Session. Without the guard the registry overwrites the live object and
 *      orphans its PTY/daemon binding.
 */

import { asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { type ControlMessage, FIRST_START_PROMPT_MAX_BYTES } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runAgentCli } from '../../../../cli/src/agent-cli'
import { failureNoticeId, spawnPromptMessageId } from '../../message-ids'
import { SessionRegistry } from '../../relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { reportInventoryToServer } from '../../test-support/daemon-inventory'
import {
  answerHeldAsSurvivors,
  attachHostDaemon,
  grantMachineUse,
} from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { deliveredTurns } from '../../test-support/session-deliver'
import { firstStartRunId, runEnded, runStarted, started } from '../../test-support/session-run'

const registries: SessionRegistry[] = []

afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

async function makeRegistry(
  store?: SessionStore,
): Promise<{ reg: SessionRegistry; daemon: ControlMessage[] }> {
  store ??= await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'test-host',
    hostname: 'test-host',
    tokenHash: 'test',
    ownerUserId: await firstAdminMemberId(store),
    assignment: { server: true, agentExecution: true },
  })
  for (const path of ['/r', '/proj']) await store.repos.addRepo(path, store.hostMachine!.id)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  await attachHostDaemon(reg, (m) => {
    daemon.push(m)
    // POD-4302: hibernate parks on confirmed process retirement. The fixture
    // daemon answers the lifecycle request with a measured confirmation so the
    // driver-selection tests pin revival without waiting out the 10s RPC timeout.
    if (m.type === 'runtimeLifecycleRequest')
      void reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'runtimeLifecycleResult',
        requestId: m.requestId,
        sessionId: m.sessionId,
        result: { ok: true, retirement: 'confirmed' },
      })
  })
  return { reg, daemon }
}

function spawns(daemon: ControlMessage[]) {
  return daemon.filter((m): m is Extract<ControlMessage, { type: 'spawn' }> => m.type === 'spawn')
}

describe('SessionStart: a session is its starter’s, whatever task it is on (POD-6283)', () => {
  // Design §2.3: the task a session sits on does not change who owns it. Without
  // this assertion, letting the task owner win again stays green.
  it('createSession on another person’s task lands on the starter, in the row and the binding', async () => {
    const issueOwner = asUserId('user:issue-owner')
    const starter = asUserId('user:starter')
    expect(issueOwner).not.toBe(starter)
    expect(starter).not.toBe(firstAdminMemberId())

    const { reg, daemon } = await makeRegistry()
    for (const id of [issueOwner, starter]) {
      await memberFacts(reg.sessionStore).create(
        {
          id,
          displayName: id,
          role: 'member',
          createdAt: new Date(0).toISOString(),
          disabledAt: null,
        },
        'fixture-hash',
      )
    }
    // The starter's session runs on the host: they use it (POD-7758).
    await grantMachineUse(reg.sessionStore, reg.sessionStore.hostMachine!.id, starter)
    const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Owned issue',
      startNow: false,
      ownerUserId: issueOwner,
    })
    expect((await reg.sessionStore.issues.getIssue(issue.id))?.ownerUserId).toBe(issueOwner)

    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/.worktrees/a',
      issueId: issue.id,
      ownerUserId: starter,
    })
    await runStarted(reg, sessionId)

    const row = (await reg.sessionStore.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(row?.ownerUserId).toBe(starter)
    expect(row?.createdBy?.onBehalfOf).toBe(starter)

    // create() feeds one ownership answer into the daemon binding as well.
    await runStarted(reg, sessionId)
    const frame = spawns(daemon).at(-1)
    expect(frame?.sessionId).toBe(sessionId)
    expect(frame?.binding?.principal).toEqual({ kind: 'user', userId: starter })
  })

  it('a binding’s on-behalf-of human wins over a requested owner', async () => {
    const { reg } = await makeRegistry()
    const human = asUserId('user:binding-human')
    const requested = asUserId('user:requested')
    for (const id of [human, requested]) {
      await memberFacts(reg.sessionStore).create(
        {
          id,
          displayName: id,
          role: 'member',
          createdAt: new Date(0).toISOString(),
          disabledAt: null,
        },
        'fixture-hash',
      )
    }
    // The session is the binding human's, on the host: they use it (POD-7758).
    await grantMachineUse(reg.sessionStore, reg.sessionStore.hostMachine!.id, human)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r',
      ownerUserId: requested,
      binding: { principal: { kind: 'user', userId: human } },
    })
    await runStarted(reg, sessionId)
    expect(
      (await reg.sessionStore.sessions.loadSessions()).find((r) => r.id === sessionId)?.ownerUserId,
    ).toBe(human)
  })
})

describe('SessionStart: creation-owned first prompt', () => {
  it('hands OpenCode initial work to its startup prompt without a duplicate queue row', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/proj',
      initialPrompt: 'hello',
    })

    await runStarted(reg, sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({ sessionId, initialPrompt: 'hello' })
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toEqual([])
    expect((await reg.sessionStore.sessions.loadDrafts())[sessionId]).toBeUndefined()
  })

  it('queues a non-argv Cursor prompt with an empty composer', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'cursor',
      cwd: '/proj',
      initialPrompt: 'hello',
    })
    await runStarted(reg, sessionId)

    const queued = await reg.sessionStore.sync.listQueuedMessages(sessionId)
    expect(queued.map((row) => row.text)).toEqual(['hello'])
    const session = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (item) => item.sessionId === sessionId,
    )
    expect(session?.draftUpdatedAt).toBeUndefined()
    expect((await reg.sessionStore.sessions.loadDrafts())[sessionId]).toBeUndefined()
    await runStarted(reg, sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({ sessionId })
    expect(spawns(daemon).at(-1)).not.toHaveProperty('initialPrompt')
  })

  it('queues an argv prompt longer than a run command carries (POD-7758)', async () => {
    const { reg, daemon } = await makeRegistry()
    const long = 'x'.repeat(FIRST_START_PROMPT_MAX_BYTES + 1)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/proj',
      initialPrompt: long,
    })
    await runStarted(reg, sessionId)
    const queued = await reg.sessionStore.sync.listQueuedMessages(sessionId)
    expect(queued.map((row) => row.text)).toEqual([long])
    const command = await reg.sessionStore.machineCommands.get(firstStartRunId(sessionId))
    expect(command?.bodyJson).not.toContain(long)
    await runStarted(reg, sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({ sessionId })
    expect(spawns(daemon).at(-1)).not.toHaveProperty('initialPrompt')
    // Delivered as a message: a new session takes input from admission, so its `session.deliver`
    // follows the run command in the session's partition, whether before or after the bind.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'opencode',
      cwd: '/proj',
      agentKind: 'opencode',
      geometry: { cols: 80, rows: 24 },
    })
    // A `session.deliver` command whose text is a command file the daemon reads (POD-8062).
    await vi.waitFor(async () =>
      expect(
        (await deliveredTurns(reg, reg.sessionStore.hostMachine!.id, daemon, sessionId)).map(
          (turn) => turn.text,
        ),
      ).toEqual([long]),
    )
  })

  it('carries an argv prompt at the limit in the wish, to the process as its argument (POD-7758)', async () => {
    const { reg, daemon } = await makeRegistry()
    // At the limit: its JSON text, quotes included, is exactly the limit.
    const prompt = 'y'.repeat(FIRST_START_PROMPT_MAX_BYTES - 2)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/proj',
      initialPrompt: prompt,
    })
    await runStarted(reg, sessionId)
    const command = await reg.sessionStore.machineCommands.get(firstStartRunId(sessionId))
    expect(JSON.parse(command!.bodyJson).wish.firstStart.initialPrompt).toBe(prompt)
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toEqual([])
    expect(spawns(daemon).at(-1)).toMatchObject({ sessionId, initialPrompt: prompt })
  })
})

describe('resolved runtime driver projection', () => {
  it('publishes the actual driver, sends the selected driver on reattach, and clears a stale request', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex app-server (codex-app-server)',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
      driverId: 'codex-app-server',
      requestedDriverId: 'opencode-server',
    })

    const degraded = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (session) => session.sessionId === sessionId,
    )
    expect(degraded).toMatchObject({
      status: 'live',
      driverId: 'codex-app-server',
      requestedDriverId: 'opencode-server',
    })

    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    daemon.length = 0
    await attachHostDaemon(reg, (message) => daemon.push(message))
    await answerHeldAsSurvivors(reg, daemon, [sessionId])

    const reattach = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'reattach' }> =>
        message.type === 'reattach' && message.sessionId === sessionId,
    )
    expect(reattach?.requestedDriverId).toBe('codex-app-server')

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex app-server (codex-app-server)',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
      driverId: 'codex-app-server',
    })

    const recovered = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (session) => session.sessionId === sessionId,
    )
    expect(recovered).toMatchObject({
      status: 'live',
      driverId: 'codex-app-server',
    })
    expect(recovered?.requestedDriverId).toBe('opencode-server')
  })
})

describe('Claude SDK continuity projection', () => {
  it('carries the persisted selected driver and exact resume ref through reload and resurrection', async () => {
    const store = await openTestStore(':memory:')
    const { reg, daemon } = await makeRegistry(store)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
      requestedDriverId: 'claude-sdk',
    })
    await runStarted(reg, sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({ sessionId, requestedDriverId: 'claude-sdk' })

    const resume = { kind: 'claude-session', value: 'claude-sdk-resume' } as const
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'Claude Agent SDK (embedded)',
      cwd: '/proj',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
      driverId: 'claude-sdk',
      requestedDriverId: 'claude-pty',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume,
      confidence: 'exact',
    })
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
    })

    expect(
      (await store.sessions.loadSessions()).find((row) => row.id === sessionId)?.selectedDriverId,
    ).toBe('claude-sdk')
    expect(
      (await store.sessions.loadSessions()).find((row) => row.id === sessionId)?.requestedDriverId,
    ).toBe('claude-sdk')
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    await reg.dispose()
    const reloaded = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reloaded)
    daemon.length = 0
    await attachHostDaemon(reloaded, (message) => {
      daemon.push(message)
      // Same confirmed-retirement fixture as makeRegistry: hibernate below must
      // not wait out the 10s lifecycle timeout on the reloaded registry.
      if (message.type === 'runtimeLifecycleRequest')
        void reloaded.gateway.routeDaemonFrame(reloaded.sessionStore.hostMachine!.id, {
          type: 'runtimeLifecycleResult',
          requestId: message.requestId,
          sessionId: message.sessionId,
          result: { ok: true, retirement: 'confirmed' },
        })
    })
    await answerHeldAsSurvivors(reloaded, daemon, [sessionId])
    const reattach = daemon.find(
      (message): message is Extract<ControlMessage, { type: 'reattach' }> =>
        message.type === 'reattach' && message.sessionId === sessionId,
    )
    expect(reattach).toMatchObject({ sessionId, resume, requestedDriverId: 'claude-sdk' })

    daemon.length = 0
    expect(await reloaded.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    daemon.length = 0
    await expect(
      reloaded.modules.issueSessionLifecycle.resurrectSession({ sessionId }),
    ).resolves.toMatchObject({
      ok: true,
    })
    await runStarted(reloaded, sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({
      sessionId,
      resume,
      requestedDriverId: 'claude-sdk',
    })
  })
})
describe('legacy selected-driver lifecycle compatibility', () => {
  it('reattaches a reloaded legacy headless row with its selected concrete driver', async () => {
    const store = await openTestStore(':memory:')
    const first = await makeRegistry(store)
    const { sessionId } = await first.reg.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/proj',
    })
    await runStarted(first.reg, sessionId)
    await first.reg.gateway.routeDaemonFrame(first.reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'opencode',
      cwd: '/proj',
      agentKind: 'opencode',
      geometry: { cols: 80, rows: 24 },
    })
    // The first start ends with the bind (POD-7758); an open one would own the row across the reload.
    await runEnded(first.reg, sessionId)
    await first.reg.gateway.routeDaemonFrame(first.reg.sessionStore.hostMachine!.id, {
      type: 'driverSelected',
      sessionId,
      driverId: 'opencode-server',
    })
    expect((await store.sessions.loadSessions()).at(-1)).toMatchObject({
      selectedDriverId: 'opencode-server',
      requestedDriverId: null,
    })
    first.reg.gateway.detachDaemon(first.reg.sessionStore.hostMachine!.id)
    await first.reg.dispose()

    const reloaded = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reloaded)
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reloaded, (message) => daemon.push(message))
    await answerHeldAsSurvivors(reloaded, daemon, [sessionId])
    expect(
      daemon.find((message) => message.type === 'reattach' && message.sessionId === sessionId),
    ).toMatchObject({ requestedDriverId: 'opencode-server' })
  })

  it('revives a reloaded legacy headless row with its selected concrete driver', async () => {
    const store = await openTestStore(':memory:')
    const { reg, daemon } = await makeRegistry(store)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'opencode',
      cwd: '/proj',
      agentKind: 'opencode',
      geometry: { cols: 80, rows: 24 },
      driverId: 'opencode-server',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'opencode-session', value: 'legacy-revival' },
      confidence: 'exact',
    })
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
    })
    expect((await store.sessions.loadSessions()).at(-1)?.requestedDriverId).toBeNull()
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    daemon.length = 0
    await expect(
      reg.modules.issueSessionLifecycle.resurrectSession({ sessionId }),
    ).resolves.toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({
      sessionId,
      requestedDriverId: 'opencode-server',
    })
  })

  it('lets explicit requested configuration override a degraded selected driver', async () => {
    const store = await openTestStore(':memory:')
    const { reg, daemon } = await makeRegistry(store)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/proj',
      requestedDriverId: 'opencode-server',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'opencode',
      cwd: '/proj',
      agentKind: 'opencode',
      geometry: { cols: 80, rows: 24 },
      driverId: 'generic-pty',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'opencode-session', value: 'legacy-resume' },
      confidence: 'exact',
    })
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
    })
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    daemon.length = 0
    await expect(
      reg.modules.issueSessionLifecycle.resurrectSession({ sessionId }),
    ).resolves.toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({
      sessionId,
      requestedDriverId: 'opencode-server',
    })
  })

  it('does not turn a legacy selected terminal driver into an explicit request', async () => {
    const store = await openTestStore(':memory:')
    const first = await makeRegistry(store)
    const { sessionId } = await first.reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/proj',
    })
    await runStarted(first.reg, sessionId)
    await first.reg.gateway.routeDaemonFrame(first.reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    })
    // The first start ends with the bind (POD-7758); an open one would own the row across the reload.
    await runEnded(first.reg, sessionId)
    await first.reg.gateway.routeDaemonFrame(first.reg.sessionStore.hostMachine!.id, {
      type: 'driverSelected',
      sessionId,
      driverId: 'generic-pty',
    })
    first.reg.gateway.detachDaemon(first.reg.sessionStore.hostMachine!.id)
    await first.reg.dispose()

    const reloaded = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reloaded)
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reloaded, (message) => daemon.push(message))
    await answerHeldAsSurvivors(reloaded, daemon, [sessionId])
    expect(
      daemon.find((message) => message.type === 'reattach' && message.sessionId === sessionId),
    ).not.toHaveProperty('requestedDriverId')
  })
})

describe('SessionStart: live session-id collision guard', () => {
  // Property is survival of the first live session, not merely that an error is thrown.
  it('refusing a live sessionId leaves the first session live and bound (not only throws)', async () => {
    const sessionId = asSessionId('client-supplied-id')
    const { reg, daemon } = await makeRegistry()

    await started(
      reg,
      reg.modules.sessions.createSession({
        agentKind: 'shell',
        cwd: '/proj',
        sessionId,
        title: 'first',
      }),
    )
    await runStarted(reg, sessionId)
    // Bind so the session is live — the silent-overwrite harm is orphaning a
    // bound PTY/daemon mapping, not merely losing the error path.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'bash',
      cwd: '/proj',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })

    const first = (await reg.sessionStore.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(first).toBeDefined()
    const durableLabel = first!.durableLabel
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.status,
    ).toBe('live')
    expect(spawns(daemon).filter((m) => m.sessionId === sessionId)).toHaveLength(1)

    await expect(
      reg.modules.sessions.createSession({
        agentKind: 'shell',
        cwd: '/other',
        sessionId,
        title: 'clobber attempt',
      }),
    ).rejects.toThrow(/refusing to reuse an existing session id/)

    // First session still the only occupant of that id — not overwritten.
    const after = (await reg.sessionStore.sessions.loadSessions()).filter((r) => r.id === sessionId)
    expect(after).toHaveLength(1)
    expect(after[0]?.durableLabel).toBe(durableLabel)
    expect(after[0]?.cwd).toBe('/proj')
    expect(after[0]?.title).toBe('first')
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.status,
    ).toBe('live')
    // No second spawn frame — an overwrite would re-fire spawn for the same id.
    expect(spawns(daemon).filter((m) => m.sessionId === sessionId)).toHaveLength(1)
  })
})

describe('non-picker driver requests', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('CLI agent spawn requests the advertised headed driver', async () => {
    const { reg, daemon } = await makeRegistry()
    const machineId = reg.sessionStore.hostMachine!.id
    await reportInventoryToServer(reg, machineId, {
      os: 'linux',
      arch: 'x64',
      tools: [],
      agents: [{ kind: 'codex', installed: true, login: { state: 'in' } }],
      runtimeDrivers: [
        { harness: 'codex', id: 'codex-app-server', family: 'server' },
        { harness: 'claude-code', id: 'claude-pty', family: 'terminal' },
        { harness: 'codex', id: 'codex-pty', family: 'terminal' },
      ],
    })
    const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/proj',
      title: 'CLI contract request',
      startNow: false,
      defaultAgent: 'codex',
      machineId,
    })
    const output = await runAgentCli(
      ['spawn', '--issue', issue.id, '--prompt', 'hello', '--json'],
      {
        messages: {
          spawnAgent: {
            mutate: (input) =>
              reg.modules.messageGate.dispatch(
                {
                  workspaceId: SELF_HOSTED_WORKSPACE_ID,
                  role: 'admin',
                  scope: { kind: 'all' },
                  actorUser: firstAdminMemberId(),
                  onBehalfOf: firstAdminMemberId(),
                },
                undefined,
                'spawnAgent',
                input,
              ),
          },
          awaitAgent: { mutate: async () => undefined },
        },
        sessions: { status: { query: async () => undefined } },
      },
    )
    const {
      data: { sessionId },
    } = JSON.parse(output)
    await runStarted(reg, sessionId)
    const frame = spawns(daemon).find((m) => m.sessionId === sessionId)
    expect(frame).toMatchObject({ agentKind: 'codex', requestedDriverId: 'codex-pty' })
    const row = await reg.sessionStore.sessions.getSession(sessionId)
    expect(row?.requestedDriverId).toBe('codex-pty')
  })

  it('refuses a missing headed driver instead of silently spawning legacy', async () => {
    const { reg, daemon } = await makeRegistry()
    await expect(
      reg.modules.sessions.createSession({
        cwd: '/proj',
        agentKind: 'codex',
        requestTerminalDriver: true,
      }),
    ).rejects.toThrow('no advertised terminal runtime driver for codex')
    expect(spawns(daemon)).toEqual([])
  })

  it('preserves explicit driver choices and shell exemptions', async () => {
    const { reg, daemon } = await makeRegistry()
    const agent = await reg.modules.sessions.createSession({
      cwd: '/proj',
      agentKind: 'codex',
      requestTerminalDriver: true,
      requestedDriverId: 'codex-app-server',
    })
    await runStarted(reg, agent.sessionId)
    expect(spawns(daemon).at(-1)?.requestedDriverId).toBe('codex-app-server')
    const shell = await reg.modules.sessions.createSession({
      cwd: '/proj',
      agentKind: 'shell',
      requestTerminalDriver: true,
    })
    await runStarted(reg, shell.sessionId)
    expect(spawns(daemon).at(-1)).toMatchObject({ sessionId: shell.sessionId })
    expect(spawns(daemon).at(-1)).not.toHaveProperty('requestedDriverId')
  })
})

describe('driver admission recovery diagnosis', () => {
  it.each([
    { selectedDriverId: undefined, requestedDriverId: undefined },
    { selectedDriverId: 'generic-pty', requestedDriverId: undefined },
    { selectedDriverId: 'generic-pty', requestedDriverId: 'codex-app-server' },
  ] as const)('keeps an old row ($selectedDriverId / $requestedDriverId) headed and persists a failed reconnect reason', async ({
    selectedDriverId,
    requestedDriverId,
  }) => {
    const store = await openTestStore(':memory:')
    const first = await makeRegistry(store)
    const { sessionId } = await first.reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/proj',
    })
    await runStarted(first.reg, sessionId)
    await first.reg.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: '/proj',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
      ...(selectedDriverId ? { driverId: selectedDriverId } : {}),
      ...(requestedDriverId ? { requestedDriverId } : {}),
    })
    expect(await store.sessions.getSession(sessionId)).toMatchObject({
      requestedDriverId: requestedDriverId ?? null,
      selectedDriverId: selectedDriverId ?? null,
    })
    first.reg.gateway.detachDaemon(store.hostMachine!.id)
    await first.reg.dispose()

    const reloaded = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reloaded)
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reloaded, (message) => daemon.push(message))
    await answerHeldAsSurvivors(reloaded, daemon, [sessionId])
    const reattach = daemon.find(
      (message) => message.type === 'reattach' && message.sessionId === sessionId,
    )
    if (requestedDriverId) {
      // One field: a degraded row sends the terminal SELECTED id, not the
      // server preference — otherwise the daemon's no-journal refusal fires.
      expect(reattach).toMatchObject({ requestedDriverId: selectedDriverId })
    } else {
      expect(reattach).not.toHaveProperty('requestedDriverId')
    }
    expect(reattach).not.toHaveProperty('runtimeContract')
    const reason = 'terminal driver could not establish a handle; retry this session'
    await reloaded.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'reattachFailed',
      sessionId,
      reason,
    })
    expect(
      (await reloaded.modules.sessions.listSessions(undefined, 'rpc')).find(
        (session) => session.sessionId === sessionId,
      ),
    ).toMatchObject({
      status: 'exited',
      spawnFailure: reason,
    })
    expect(await store.sessions.getSession(sessionId)).toMatchObject({
      spawnFailure: reason,
      selectedDriverId: selectedDriverId ?? null,
    })
  })
})

// POD-4778: a task from a parent session is that parent's message. When the
// child's machine never types it, the parent — who is waiting on the child —
// is told, through the same inbox → ledger path as any queued message.
describe('SessionStart: a parent session spawns with a task', () => {
  it("stores the task as the parent's message, and a failure tells the parent", async () => {
    const { reg } = await makeRegistry()
    const parent = await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/proj' })
    await runStarted(reg, parent.sessionId)
    const child = await reg.modules.sessions.createSession({
      agentKind: 'cursor',
      cwd: '/proj',
      initialPrompt: 'your task',
      spawnedBy: `session:${parent.sessionId}`,
    })
    await runStarted(reg, child.sessionId)
    const promptId = spawnPromptMessageId(child.sessionId)
    expect(child.promptMessageId).toBe(promptId)
    expect(await reg.sessionStore.messages.getMessage(promptId)).toMatchObject({
      fromKind: 'agent',
      fromSession: parent.sessionId,
      toKind: 'session',
      toId: child.sessionId,
      deliveryStatus: 'dispatched',
      deliveredTo: child.sessionId,
    })
    const queued = await reg.sessionStore.sync.listQueuedMessages(child.sessionId)
    expect(queued).toEqual([
      expect.objectContaining({ id: promptId, sourceMessageId: promptId, inputOrigin: 'mail' }),
    ])

    await reg.modules.sessions.inbox.deliveryOutcome(child.sessionId, {
      rowId: promptId,
      outcome: 'failed',
      reason: 'agent not accepting input',
      cause: 'not-accepting-input',
    })

    expect((await reg.sessionStore.messages.getMessage(promptId))?.deliveryStatus).toBe('failed')
    const notice = await reg.sessionStore.messages.getMessage(failureNoticeId(promptId))
    expect(notice).toMatchObject({ toKind: 'session', toId: parent.sessionId, fromName: 'steward' })
    expect(notice?.body).toContain(`the child session ${child.sessionId} has no task`)
  })

  // POD-4846 replaced "no message": a person's task is their own message.
  it('a person’s spawn stores the task as their message, typed as their own words', async () => {
    const { reg } = await makeRegistry()
    const child = await reg.modules.sessions.createSession({
      agentKind: 'cursor',
      cwd: '/proj',
      initialPrompt: 'your task',
    })
    await runStarted(reg, child.sessionId)
    const promptId = spawnPromptMessageId(child.sessionId)
    expect(child.promptMessageId).toBe(promptId)
    expect(await reg.sessionStore.messages.getMessage(promptId)).toMatchObject({
      fromKind: 'operator',
      attribution: { actor: { kind: 'user' } },
      toKind: 'session',
      toId: child.sessionId,
      body: 'your task',
      deliveryStatus: 'dispatched',
      deliveredTo: child.sessionId,
    })
    const queued = await reg.sessionStore.sync.listQueuedMessages(child.sessionId)
    expect(queued).toEqual([
      expect.objectContaining({ sourceMessageId: promptId, text: 'your task' }),
    ])
    // Not agent mail: a failure is the person's to see, as it always was.
    expect(queued[0]?.inputOrigin).not.toBe('mail')

    await reg.modules.sessions.inbox.deliveryOutcome(child.sessionId, {
      rowId: queued[0]?.id ?? '',
      outcome: 'failed',
      reason: 'agent not accepting input',
      cause: 'not-accepting-input',
    })

    expect((await reg.sessionStore.messages.getMessage(promptId))?.deliveryStatus).toBe('failed')
    // Reported by the prompt-failed attention, not by mail.
    expect(await reg.sessionStore.messages.getMessage(failureNoticeId(promptId))).toBeNull()
  })
})

/** POD-2156: every agent start gets a task so it has a sidebar row; shells
 *  stay task-less. The rule lives once in SessionStart.create. */
describe('SessionStart: the task an agent start joins', () => {
  const owner = firstAdminMemberId()
  const issueOf = async (reg: SessionRegistry, sessionId: string) =>
    (await reg.sessionStore.sessions.getSession(asSessionId(sessionId)))?.issueId ?? undefined
  const drafts = async (reg: SessionRegistry) =>
    (await reg.sessionStore.issues.listIssueRows()).filter((row) => row.draft)

  it('an explicit issue wins over the task that owns the cwd', async () => {
    const { reg } = await makeRegistry()
    const owning = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Owns cwd',
      startNow: false,
    })
    await reg.issues.crud.update(reg.issues.reports.store.serverWriter, owning.id, {
      worktreePath: '/r/.worktrees/a',
    })
    const chosen = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Chosen',
      startNow: false,
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/r/.worktrees/a',
      issueId: chosen.id,
      ownerUserId: owner,
    })
    await runStarted(reg, sessionId)
    expect(await issueOf(reg, sessionId)).toBe(chosen.id)
  })

  it('an agent started in a task worktree joins that task and makes no draft', async () => {
    const { reg } = await makeRegistry()
    const owning = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Owns cwd',
      startNow: false,
    })
    await reg.issues.crud.update(reg.issues.reports.store.serverWriter, owning.id, {
      worktreePath: '/r/.worktrees/a',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/r/.worktrees/a/src',
      ownerUserId: owner,
    })
    await runStarted(reg, sessionId)
    expect(await issueOf(reg, sessionId)).toBe(owning.id)
    expect(await drafts(reg)).toEqual([])
  })

  it('an agent outside every task gets its own draft; a shell there stays task-less', async () => {
    const { reg } = await makeRegistry()
    const agent = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/r',
      ownerUserId: owner,
    })
    await runStarted(reg, agent.sessionId)
    const shell = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r',
      ownerUserId: owner,
    })
    await runStarted(reg, shell.sessionId)
    const [draft] = await drafts(reg)
    expect(await issueOf(reg, agent.sessionId)).toBe(draft?.id)
    expect(await issueOf(reg, shell.sessionId)).toBeUndefined()
    expect(await drafts(reg)).toHaveLength(1)
  })

  it('an agent in no known repo stays task-less', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/elsewhere',
      ownerUserId: owner,
    })
    await runStarted(reg, sessionId)
    expect(await issueOf(reg, sessionId)).toBeUndefined()
    expect(await drafts(reg)).toEqual([])
  })

  it('a start that fails before its session exists leaves no draft behind', async () => {
    const { reg } = await makeRegistry()
    // No inventory advertises a headed codex driver, so start() throws after the draft exists.
    await expect(
      reg.modules.sessions.createSession({
        agentKind: 'codex',
        cwd: '/r',
        ownerUserId: owner,
        requestTerminalDriver: true,
      }),
    ).rejects.toThrow('no advertised terminal runtime driver')
    expect(await drafts(reg)).toEqual([])
  })
})
