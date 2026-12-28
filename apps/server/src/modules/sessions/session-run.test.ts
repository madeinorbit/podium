/**
 * MAKING A PARKED SESSION RUN AGAIN IS ONE MACHINE COMMAND (POD-7680 part A), on the server.
 *
 * The fixture daemon plays the daemon's half (`test-support/session-run.ts`): it receives the
 * `session.run` command, asks for the start material over the link, binds and reports one
 * result. What these pin is the server's half: the command is created and nothing is waited for;
 * the setup is added at the hand-over from the data of that moment; no Git, conversation or
 * `spawn` frame is sent; the result settles the row, the folder and the desired state.
 */
import { asMachineId, firstAdminMemberId, type SessionId } from '@podium/model'
import { CAP_SESSION_ACCESS } from '@podium/protocol'
import { COMMAND_REASONS, sessionRunStatus } from '@podium/protocol/command-status'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  type SessionRunCommandBody,
} from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnPromptMessageId } from '../../message-ids'
import { reportToServer } from '../../test-support/machine-reports'
import { openParkCommands } from '../../test-support/park-commands'
import { seedRows } from '../../test-support/seed-rows'
import {
  completeRun,
  endFirstStart,
  firstStartRunId,
  nextRunCommand,
  pause,
  runCommandsSent,
  runStarted,
} from '../../test-support/session-run'
import { sealCredentialSecret } from '../credentials/vault'
import {
  cancelMachineCommand,
  expireDueCommands,
  getMachineCommand,
  type MachineCommandView,
} from '../machine-commands'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'
import {
  disposeOracles,
  makeOracle,
  type Oracle,
  stateMachineCommandMark,
  waitFor,
} from './oracle-support'
import { runCommandId } from './run-command'
import { createRunCommand } from './run-request'
import type { Session } from './session'
import { runFailureText, SessionRun, type SessionRunPorts } from './session-run'

afterEach(() => disposeOracles())

const RESUME = { kind: 'claude-session', value: 'native-1' } as const
const DAY_MS = 24 * 60 * 60 * 1000
const newSessionId = () => crypto.randomUUID() as SessionId

async function parkedSession(o: Oracle, cwd = '/p'): Promise<SessionId> {
  const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd })
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd,
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  // The daemon ends the first start once the session is bound (POD-7758).
  await endFirstStart(o.reg, o.machineId, o.daemon, sessionId)
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'sessionResumeRef',
    sessionId,
    resume: RESUME,
    confidence: 'exact',
  })
  await reportToServer(o.reg, o.machineId, 'sessionAgentState', {
    sessionId,
    state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
  })
  expect(await o.call.sessions.hibernate({ sessionId })).toEqual({ ok: true })
  o.daemon.length = 0
  return sessionId
}

const statusOf = async (o: Oracle, id: SessionId) =>
  (await o.reg.live.sessions.desiredStateOf(id))?.status

/** The frame a resume of the old design sent: `spawn` (its conversation placement request and
 *  its git request no longer exist, POD-8118, POD-8067). */
const oldWakeFrames = (frames: readonly ControlMessage[]) =>
  frames.filter((frame) => frame.type === 'spawn')

describe('a resume is one session.run command', () => {
  it('is created and answered at once; the daemon’s one result makes the session live', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)

    const answer = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    expect(answer).toMatchObject({ ok: true, requested: true })
    const command = await nextRunCommand(o.daemon, id)
    expect(command.id).toBe(answer.commandId)
    // The setup was added at the hand-over, and the row is starting from it.
    const body = command.body as SessionRunCommandBody
    expect(body.setup?.spawn).toMatchObject({ sessionId: id, resume: RESUME })
    expect(body.setup?.priorStatus).toBe('hibernated')
    expect(await statusOf(o, id)).toBe('starting')

    await completeRun(o.reg, o.machineId, o.daemon, command)
    await waitFor(async () => (await statusOf(o, id)) === 'live', 'the run to settle the row')
    expect(oldWakeFrames(o.daemon)).toEqual([])
    expect(runCommandsSent(o.daemon, id)).toHaveLength(1)
  })

  it('carries no secret and no instruction text in its row or its result', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    const command = await nextRunCommand(o.daemon, id)
    const run = await completeRun(o.reg, o.machineId, o.daemon, command)
    expect(run.material.ok).toBe(true)
    const row = await o.store.machineCommands.get(command.id)
    expect(row?.bodyJson).not.toMatch(/"access"|"instructions"|"secret"/)
    expect(row?.resultJson ?? '').not.toMatch(/"access"|"instructions"|"secret"/)
  })

  it('a second resume while the first is open returns the open command', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    const first = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    const second = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    expect(second).toMatchObject({ ok: true, requested: true, commandId: first.commandId })
  })

  it('builds the setup at the hand-over, not at creation', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    const answer = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    const stored = await getMachineCommand(o.store, answer.commandId!)
    // Only the wish is stored: the row is still parked, nothing was fenced or written.
    expect((stored?.body as SessionRunCommandBody).setup).toBeUndefined()
    expect(await statusOf(o, id)).toBe('hibernated')

    stateMachineCommandMark(o.reg, o.machineId, 0)
    const command = await nextRunCommand(o.daemon, id)
    expect((command.body as SessionRunCommandBody).setup).toBeDefined()
    expect(await statusOf(o, id)).toBe('starting')
  })

  it.each([
    'sleep-run',
    'lost-terminal',
  ])('restores a sandbox task before its first conversation on %s', async (wake) => {
    const o = await makeOracle({ runSessionRuns: false })
    await o.store.cloudMachines.insert({
      machineId: o.machineId,
      size: 'medium',
      purpose: 'sandbox',
      provider: null,
      madeForIssueId: null,
      createdByUserId: await firstAdminMemberId(o.store),
      createdAt: new Date().toISOString(),
    })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'opencode',
      machineId: o.machineId,
      cwd: '/p',
      initialPrompt: 'do the task',
    })
    const first = await nextRunCommand(o.daemon, id)
    // The creation prompt reached the old TUI but was never observed in
    // history. Its ledger row survives the unconfirmed delivery.
    const promptId = spawnPromptMessageId(id)
    expect(await o.store.sync.listQueuedMessages(id)).toMatchObject([
      { id: promptId, text: 'do the task' },
    ])
    await o.store.sync.deleteQueuedMessage(promptId)
    await o.store.messages.markUnknown(fixtureWriteScope(), promptId, id)
    await completeRun(o.reg, o.machineId, o.daemon, first)
    await waitFor(async () => (await statusOf(o, id)) === 'live', 'the first process to bind')
    o.daemon.length = 0
    if (wake === 'sleep-run') {
      await createRunCommand(o.store, {
        id: `session-run:${id}:sleep:1`,
        sessionId: id,
        machineId: o.machineId,
        cwd: '/p',
        wish: { origin: 'request' },
      })
    } else {
      await reportToServer(o.reg, o.machineId, 'sessionEnded', {
        sessionId: id,
        end: { kind: 'recovery-failed', reason: 'session not found' },
      })
    }
    const body = (await nextRunCommand(o.daemon, id)).body as SessionRunCommandBody
    expect(body.setup?.spawn.agentKind).toBe('opencode')
    expect(body.setup?.attachOnly).toBeUndefined()
    expect(body.setup?.spawn.resume).toBeUndefined()
    expect(await o.store.sync.listQueuedMessages(id)).toMatchObject([
      { id: promptId, sourceMessageId: promptId, text: 'do the task', attempts: 0 },
    ])
  })

  it('a failure before the daemon held the session puts the row back as it was', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    const command = await nextRunCommand(o.daemon, id)
    expect(await statusOf(o, id)).toBe('starting')
    await completeRun(o.reg, o.machineId, o.daemon, command, {
      fail: { step: 'work-folder', reason: 'worktree recreate failed: fatal: disk full' },
    })
    await waitFor(async () => (await statusOf(o, id)) === 'hibernated', 'the row to go back')
  })

  it('waits for an offline machine with no expiry, and runs once it connects', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    o.reg.gateway.detachDaemon(o.machineId)
    const answer = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    expect(answer).toMatchObject({ ok: true, requested: true, offline: true })
    // Thirty days later the command still waits (no start-by, so the sweep has nothing to do).
    await expireDueCommands(o.store, 100, { now: () => Date.now() + 30 * DAY_MS })
    expect((await getMachineCommand(o.store, answer.commandId!))?.state).toBe('waiting')
    expect(await statusOf(o, id)).toBe('hibernated')
  })
})

describe('a first start is one session.run command (POD-7758)', () => {
  const spawnFrames = (o: Oracle) => o.daemon.filter((frame) => frame.type === 'spawn')

  it('is written with the row; the daemon’s one result makes the session live, and no spawn frame is sent', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'opencode',
      cwd: '/p',
      initialPrompt: 'do the task',
    })
    // The command exists as soon as the row does: the create waited for nothing on the machine.
    const stored = await getMachineCommand(o.store, firstStartRunId(id))
    expect(stored).toMatchObject({ kind: 'session.run', partition: `session:${id}` })
    expect(await statusOf(o, id)).toBe('starting')

    const command = await nextRunCommand(o.daemon, id)
    expect(command.id).toBe(firstStartRunId(id))
    const body = command.body as SessionRunCommandBody
    expect(body.wish).toMatchObject({
      origin: 'first-start',
      firstStart: { initialPrompt: 'do the task' },
    })
    // The setup: no work-folder plan, no conversation plan without a resume, no former status.
    expect(body.setup?.spawn).toMatchObject({ sessionId: id, agentKind: 'opencode', cwd: '/p' })
    expect(body.setup?.workFolder).toBeUndefined()
    expect(body.setup?.conversation).toBeUndefined()
    expect(body.setup?.priorStatus).toBeUndefined()
    const row = await o.store.machineCommands.get(command.id)
    expect(row?.bodyJson).not.toMatch(/"access"|"instructions"|"secret"/)

    const run = await completeRun(o.reg, o.machineId, o.daemon, command)
    expect(run.material.ok).toBe(true)
    expect(run.start).toMatchObject({ sessionId: id, initialPrompt: 'do the task' })
    await waitFor(async () => (await statusOf(o, id)) === 'live', 'the run to settle the row')
    expect(spawnFrames(o)).toEqual([])
    expect(runCommandsSent(o.daemon, id)).toHaveLength(1)
  })

  it('a failure before the daemon held the session ends the row with the failure text', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    const command = await nextRunCommand(o.daemon, id)
    await completeRun(o.reg, o.machineId, o.daemon, command, {
      fail: { step: 'start', reason: 'spawn claude ENOENT' },
    })
    await waitFor(async () => (await statusOf(o, id)) === 'exited', 'the row to end')
    // The listing follows the row by the session follower (POD-8068): it is not waited for.
    await waitFor(
      async () => (await listedStatus(o, id)) === 'exited',
      'the listing to follow the row',
    )
    const listed = (await o.reg.live.sessions.listSessions(undefined, 'rpc')).find(
      (session) => session.sessionId === id,
    )
    expect(JSON.stringify(listed)).toContain('spawn claude ENOENT')
  })

  it('a failure after the daemon held the session leaves the row to the daemon’s reports', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    const command = await nextRunCommand(o.daemon, id)
    await completeRun(o.reg, o.machineId, o.daemon, command, {
      fail: { step: 'bound', reason: 'exited before it bound', held: true },
    })
    await waitFor(
      async () => (await getMachineCommand(o.store, command.id))?.state === 'failed',
      'the run to end',
    )
    await pause(20)
    expect(await statusOf(o, id)).toBe('starting')
  })

  it('waits for an offline machine with no expiry, and is handed over once it connects', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await expireDueCommands(o.store, 100, { now: () => Date.now() + 30 * DAY_MS })
    expect((await getMachineCommand(o.store, firstStartRunId(id)))?.state).toBe('waiting')
    expect(await statusOf(o, id)).toBe('starting')

    stateMachineCommandMark(o.reg, o.machineId, 0)
    const command = await nextRunCommand(o.daemon, id)
    expect(command.id).toBe(firstStartRunId(id))
    expect((command.body as SessionRunCommandBody).setup).toBeDefined()
  })

  it('a session that ended before the hand-over ends its run there, unsent', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    // The session ended before its machine came (POD-8068: no resident copy until the hand-over).
    await seedRows(
      o.store,
      async () =>
        await o.store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'exited' }, {}),
    )
    expect(await statusOf(o, id)).toBe('exited')
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await waitFor(
      async () => (await getMachineCommand(o.store, firstStartRunId(id)))?.state === 'failed',
      'the hand-over to end the run',
    )
    expect((await getMachineCommand(o.store, firstStartRunId(id)))?.reason).toBe('session-ended')
    expect(runCommandsSent(o.daemon, id)).toEqual([])
  })
})

describe('a first start, its acceptance (POD-7758)', () => {
  const rowOf = async (o: Oracle, id: SessionId) => await o.store.sessions.getSession(id)
  const listedOf = async (o: Oracle, id: SessionId) =>
    (await o.reg.live.sessions.listSessions(undefined, 'rpc')).find(
      (session) => session.sessionId === id,
    )

  it('1: the row and its command are one transaction: a failed command insert leaves no row', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = newSessionId()
    vi.spyOn(o.store.machineCommands, 'insert').mockRejectedValueOnce(
      new Error('the command insert failed'),
    )
    await expect(
      o.reg.live.sessions.createSession({ sessionId: id, agentKind: 'claude-code', cwd: '/p' }),
    ).rejects.toThrow('the command insert failed')
    expect(await rowOf(o, id)).toBeUndefined()
    expect(await getMachineCommand(o.store, firstStartRunId(id))).toBeUndefined()
    expect(runCommandsSent(o.daemon, id)).toEqual([])
  })

  it('1: …and a failed row write leaves no command', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = newSessionId()
    vi.spyOn(o.store.sessions, 'insertSession').mockRejectedValueOnce(
      new Error('the row write failed'),
    )
    await expect(
      o.reg.live.sessions.createSession({ sessionId: id, agentKind: 'claude-code', cwd: '/p' }),
    ).rejects.toThrow('the row write failed')
    expect(await rowOf(o, id)).toBeUndefined()
    expect(await getMachineCommand(o.store, firstStartRunId(id))).toBeUndefined()
    await pause(20)
    expect(runCommandsSent(o.daemon, id)).toEqual([])
  })

  it('4: no secret and no instruction text is in the command row or its result', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const owner = firstAdminMemberId()
    const credential = await o.store.credentials.insert({
      ownerUserId: owner,
      label: 'Work key',
      type: 'anthropic.api-key',
    })
    expect(await sealCredentialSecret(o.store, credential, 'sk-first-start-secret', 0)).toBe(1)
    await o.store.credentials.allowMachine(credential.id, o.machineId, owner)
    // The issue's instructions, as the start material prepares them.
    const ports = (
      o.reg.live.sessions.sessionRun as unknown as {
        ports: { instructionsForStart: (input: unknown) => Promise<unknown> }
      }
    ).ports
    ports.instructionsForStart = async () => ({
      instructions: [{ source: 'podium:workflow', content: 'the issue instruction text' }],
      commit: async () => {},
    })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
      credentialId: credential.id,
    })
    const command = await nextRunCommand(o.daemon, id)
    const run = await completeRun(o.reg, o.machineId, o.daemon, command)
    // The start material carried both, to the daemon only.
    expect(JSON.stringify(run.material)).toContain('sk-first-start-secret')
    expect(JSON.stringify(run.material)).toContain('the issue instruction text')
    await waitFor(
      async () => (await getMachineCommand(o.store, command.id))?.state === 'succeeded',
      'the run to end',
    )
    const row = await o.store.machineCommands.get(command.id)
    for (const text of [row?.bodyJson ?? '', row?.resultJson ?? '']) {
      expect(text).not.toContain('sk-first-start-secret')
      expect(text).not.toContain('the issue instruction text')
    }
    expect((command.body as SessionRunCommandBody).setup?.credential).toMatchObject({
      credentialId: credential.id,
    })
  })

  it('9: a link that drops after the hand-over, before the daemon stored the command: it is delivered again and starts; the row is not lost', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    const sent = await nextRunCommand(o.daemon, id)
    o.reg.gateway.detachDaemon(o.machineId)
    await pause(50)
    expect(await statusOf(o, id)).toBe('starting')

    o.daemon.length = 0
    await o.reg.gateway.attachDaemon(o.machineId, (m) => o.daemon.push(m), [
      CAP_SESSION_ACCESS,
      CAP_MACHINE_COMMANDS_V1,
    ])
    // The daemon never stored it: its mark is still the one before.
    stateMachineCommandMark(o.reg, o.machineId, 0)
    const again = await nextRunCommand(o.daemon, id)
    expect(again.id).toBe(sent.id)
    await completeRun(o.reg, o.machineId, o.daemon, again)
    await waitFor(async () => (await statusOf(o, id)) === 'live', 'the start after the reconnect')
    expect((await listedOf(o, id))?.status).toBe('live')
  })

  it('15: an owner who left before the hand-over ends the start with that refusal, unsent', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    const users = o.store.users as unknown as { get: (userId: string) => Promise<unknown> }
    const get = users.get.bind(users)
    const owner = (await rowOf(o, id))!.ownerUserId
    users.get = async (userId) => (userId === owner ? undefined : await get(userId))
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await waitFor(
      async () => (await getMachineCommand(o.store, firstStartRunId(id)))?.state === 'failed',
      'the run to end at the hand-over',
    )
    // The run is on the owner's behalf: the hand-over's recheck of their use refuses it.
    expect((await getMachineCommand(o.store, firstStartRunId(id)))?.reason).toBe('access-ended')
    users.get = get
    await waitFor(async () => (await statusOf(o, id)) === 'exited', 'the row to end')
    expect(JSON.stringify(await listedOf(o, id))).toContain(
      COMMAND_REASONS['access-ended'].replace('{machine}', 'the machine'),
    )
    expect(runCommandsSent(o.daemon, id)).toEqual([])
  })

  it('an owner who may not use the machine is refused at creation in the recheck’s words: no row, no command', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = newSessionId()
    ;(
      o.reg.machineCommands as unknown as {
        deps: { mayUseMachine: () => Promise<boolean> }
      }
    ).deps.mayUseMachine = async () => false
    await expect(
      o.reg.live.sessions.createSession({ sessionId: id, agentKind: 'claude-code', cwd: '/p' }),
    ).rejects.toThrow('no longer allowed to use this machine')
    expect(await rowOf(o, id)).toBeUndefined()
    expect(await getMachineCommand(o.store, firstStartRunId(id))).toBeUndefined()
    await pause(20)
    expect(runCommandsSent(o.daemon, id)).toEqual([])
  })

  it('15: a start cancelled before the hand-over ends the row as a failed start', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await cancelMachineCommand(o.store, firstStartRunId(id))
    await waitFor(async () => (await statusOf(o, id)) === 'exited', 'the row to end')
    expect(JSON.stringify(await listedOf(o, id))).toContain(COMMAND_REASONS['cancel-requested'])
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await pause(20)
    expect(runCommandsSent(o.daemon, id)).toEqual([])
  })

  it('8: a resume by conversation reference with no row is a first start that places the conversation', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { sessionId: id } = await o.reg.live.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/p',
      resume: RESUME,
      conversationId: 'native-1',
    })
    const command = await nextRunCommand(o.daemon, id)
    expect(command.id).toBe(firstStartRunId(id))
    const body = command.body as SessionRunCommandBody
    expect(body.wish).toMatchObject({ origin: 'first-start', firstStart: { resume: RESUME } })
    // The daemon puts the conversation where the credential's home finds it.
    expect(body.setup?.conversation).toMatchObject({
      sessionId: id,
      resume: RESUME,
      toHomeId: body.setup?.credential.homeId ?? 'default',
    })
    const run = await completeRun(o.reg, o.machineId, o.daemon, command)
    expect(run.start).toMatchObject({ sessionId: id, resume: RESUME })
    await waitFor(async () => (await statusOf(o, id)) === 'live', 'the run to settle the row')
    expect(o.daemon.filter((frame) => frame.type === 'spawn')).toEqual([])
  })
})

describe('the start material', () => {
  const ask = async (o: Oracle, commandId: string, sessionId: SessionId, requestId: string) => {
    await o.reg.gateway.routeDaemonFrame(o.machineId, {
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId,
      sessionId,
      cwd: '/p',
    })
    await waitFor(
      () =>
        o.daemon.some(
          (frame) => frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
        ),
      'the start material answer',
    )
    return o.daemon.find(
      (frame) => frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
    ) as Extract<ControlMessage, { type: 'sessionStartMaterial' }>
  }

  it('is refused for an unknown command, another session, another machine and an ended command', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    const other = await parkedSession(o, '/q')
    await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    const command = await nextRunCommand(o.daemon, id)

    expect(await ask(o, 'no-such-command', id, 'r1')).toMatchObject({
      ok: false,
      reason: 'no such run command',
    })
    expect(await ask(o, command.id, other, 'r2')).toMatchObject({
      ok: false,
      reason: 'the run command does not name this session',
    })
    // Another machine asks for this machine's command: refused, to that machine.
    await o.store.machines.upsertMachine({
      id: 'm-other',
      name: 'other',
      hostname: 'other',
      tokenHash: 'z',
      assignment: { server: false, agentExecution: true },
      ownerUserId: (await o.store.sessions.getSession(id))!.ownerUserId ?? null,
    })
    const elsewhere: ControlMessage[] = []
    await o.reg.gateway.attachDaemon(asMachineId('m-other'), (m) => elsewhere.push(m))
    await o.reg.gateway.routeDaemonFrame(asMachineId('m-other'), {
      type: 'sessionStartMaterialRequest',
      requestId: 'r3',
      commandId: command.id,
      sessionId: id,
      cwd: '/p',
    })
    await waitFor(
      () => elsewhere.some((frame) => frame.type === 'sessionStartMaterial'),
      'the answer to the other machine',
    )
    expect(elsewhere.find((frame) => frame.type === 'sessionStartMaterial')).toMatchObject({
      ok: false,
      reason: 'the run command is not this machine’s',
    })
    expect(JSON.stringify(elsewhere)).not.toContain('"access"')
    await completeRun(o.reg, o.machineId, o.daemon, command)
    await waitFor(
      async () => (await getMachineCommand(o.store, command.id))?.state === 'succeeded',
      'the run to end',
    )
    expect(await ask(o, command.id, id, 'r4')).toMatchObject({
      ok: false,
      reason: 'the run command has ended',
    })
  })
})

describe('the desired state (decisions 8 and 9)', () => {
  it('a running wish is acknowledged by the run’s end, not by its request', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    const revision = (await o.reg.live.sessions.desiredStateOf(id))?.lifecycle.revision
    appliedReply(
      await submit(
        o,
        envelope(
          'records.session.edit',
          { id, patch: { desired: 'running' }, expectedRevision: revision },
          'run-1',
        ),
      ),
    )
    const pass = await o.reg.live.sessionLifecycleController.reconcile(id)
    expect(pass).toMatchObject({ kind: 'waiting', why: 'running' })
    const command = await nextRunCommand(o.daemon, id)
    await completeRun(o.reg, o.machineId, o.daemon, command)
    await waitFor(async () => {
      const state = await o.reg.live.sessions.desiredStateOf(id)
      return (
        state?.status === 'live' && state.lifecycle.observedRevision === state.lifecycle.revision
      )
    }, 'the run to acknowledge the wish')
  })
})

/** Writes the desired state as the operator, with the current revision, and runs one pass. */
async function wish(o: Oracle, id: SessionId, desired: 'running' | 'hibernated', tag: string) {
  const revision = (await o.reg.live.sessions.desiredStateOf(id))?.lifecycle.revision
  appliedReply(
    await submit(
      o,
      envelope(
        'records.session.edit',
        { id, patch: { desired }, expectedRevision: revision },
        `wish-${tag}`,
      ),
    ),
  )
  return await o.reg.live.sessionLifecycleController.reconcile(id)
}

/** The status the session listing shows: the resident copy where there is one. */
const listedStatus = async (o: Oracle, id: SessionId) =>
  (await o.reg.live.sessions.listSessions(undefined, 'rpc')).find(
    (session) => session.sessionId === id,
  )?.status

const lifecycleOf = async (o: Oracle, id: SessionId) =>
  (await o.reg.live.sessions.desiredStateOf(id))!.lifecycle

async function bind(o: Oracle, id: SessionId, cwd = '/p'): Promise<void> {
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'bind',
    sessionId: id,
    cmd: 'claude',
    cwd,
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
}

describe('the observed revision is set by the result', () => {
  it('stays behind while the daemon runs, and equals the revision with no failure once it reports', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    await wish(o, id, 'running', 'observed')
    const command = await nextRunCommand(o.daemon, id)
    // Handed over, not finished: the wish is not yet observed.
    const during = await lifecycleOf(o, id)
    expect(during.observedRevision).toBeLessThan(during.revision)
    await completeRun(o.reg, o.machineId, o.daemon, command)
    await waitFor(async () => {
      const after = await lifecycleOf(o, id)
      return after.observedRevision === after.revision
    }, 'the result to set the observed revision')
    expect((await lifecycleOf(o, id)).failure).toBeNull()
  })

  it('a start that fails after the daemon held the session carries the command’s failure text', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    await wish(o, id, 'running', 'held-fail')
    const command = await nextRunCommand(o.daemon, id)
    await completeRun(o.reg, o.machineId, o.daemon, command, {
      fail: { step: 'bound', reason: 'the agent exited before it bound', held: true },
      bind: false,
    })
    // The row ends as today, by the daemon's own report of the exit.
    await reportToServer(o.reg, o.machineId, 'sessionEnded', {
      sessionId: id,
      observerGeneration: (command.body as SessionRunCommandBody).setup!.spawn
        .observationGeneration!,
      end: { kind: 'exited', code: 1 },
    })
    await waitFor(async () => {
      const after = await lifecycleOf(o, id)
      return after.observedRevision === after.revision && after.failure !== null
    }, 'the failure to be observed')
    expect((await lifecycleOf(o, id)).failure?.reason).toContain('the agent exited before it bound')
    expect(await statusOf(o, id)).toBe('exited')
  })
})

describe('a link that drops', () => {
  it('after the bind and before the result: the result arrives after the reconnect, nothing is lost', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    await wish(o, id, 'running', 'link-drop')
    const command = await nextRunCommand(o.daemon, id)
    await bind(o, id)
    await waitFor(async () => (await statusOf(o, id)) === 'live', 'the bind')
    // Exercise an explicit follower consumer at the run-end seam (POD-8283).
    const run = o.reg.live.sessions.sessionRun
    const followUp = run.followUp.bind(run)
    const following = vi.spyOn(run, 'followUp').mockImplementation(async (ended) => {
      await o.reg.sessionFollower.catchUp(ended.sessionId)
      await followUp(ended)
    })
    o.reg.gateway.detachDaemon(o.machineId)
    await pause(20)
    await o.reg.gateway.attachDaemon(o.machineId, (m) => o.daemon.push(m), [
      CAP_SESSION_ACCESS,
      CAP_MACHINE_COMMANDS_V1,
    ])
    stateMachineCommandMark(o.reg, o.machineId, command.seq)
    // The daemon's stored result goes out on the new link.
    await reportToServer(o.reg, o.machineId, 'machineCommandResult', {
      epoch: command.epoch,
      id: command.id,
      state: 'succeeded',
      result: { cwd: '/p' },
    } as never)
    await waitFor(() => following.mock.calls.length > 0, 'the run-end follower catch-up')
    await following.mock.results[0]!.value
    await waitFor(async () => {
      const after = await lifecycleOf(o, id)
      return after.observedRevision === after.revision
    }, 'the result to be observed')
    expect((await getMachineCommand(o.store, command.id))?.state).toBe('succeeded')
    expect(await statusOf(o, id)).toBe('live')
    expect((await lifecycleOf(o, id)).failure).toBeNull()
    following.mockRestore()
  })
})

describe('refusals at the hand-over', () => {
  it.each([
    'unknown-session',
    'session-moved',
    'session-archived',
    'not-allowed',
    'no-resume-ref',
    'not-running',
    'invalid-body',
  ] as const)('refuses the hand-over with the reason name %s', async (reason) => {
    const sessionId = newSessionId()
    const machineId = asMachineId('machine')
    const session = {
      sessionId,
      machineId,
      ownerUserId: firstAdminMemberId(),
      status: 'hibernated',
      agentKind: 'claude-code',
      resume: reason === 'no-resume-ref' ? undefined : RESUME,
      neverBound: false,
    } as unknown as Session
    const run = new SessionRun({
      sessions: new Map([[sessionId, session]]),
      store: {
        sessions: {
          getSession: async () =>
            reason === 'unknown-session'
              ? undefined
              : {
                  machineId: reason === 'session-moved' ? asMachineId('other-machine') : machineId,
                  archived: reason === 'session-archived',
                  cwd: '/project',
                  // The hand-over decides on the row's status (POD-8667), parked here.
                  status: 'hibernated',
                },
        },
        users: { get: async () => (reason === 'not-allowed' ? undefined : {}) },
      },
    } as unknown as SessionRunPorts)
    const command = {
      machineId,
      body:
        reason === 'invalid-body'
          ? {}
          : {
              sessionId,
              wish: { origin: 'request', ...(reason === 'not-running' ? { replace: true } : {}) },
            },
    } as MachineCommandView
    await expect(run.handOver(command)).rejects.toMatchObject({ reason })
  })

  it('a member who lost the machine ends the run access-ended, unsent, and the wish carries it', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    await wish(o, id, 'running', 'access')
    const run = await o.reg.live.sessions.sessionRun.openRun(id)
    expect(run).toBeDefined()
    ;(
      o.reg.machineCommands as unknown as {
        deps: { mayUseMachine: () => Promise<boolean> }
      }
    ).deps.mayUseMachine = async () => false
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await waitFor(
      async () => (await getMachineCommand(o.store, run!.id))?.state === 'failed',
      'the run to end at the hand-over',
    )
    expect(await getMachineCommand(o.store, run!.id)).toMatchObject({ reason: 'access-ended' })
    expect(runCommandsSent(o.daemon, id)).toEqual([])
    expect(await statusOf(o, id)).toBe('hibernated')
    await waitFor(async () => {
      const after = await lifecycleOf(o, id)
      return after.observedRevision === after.revision && after.failure !== null
    }, 'the refusal to be observed')
    expect((await lifecycleOf(o, id)).failure?.reason).toBe(
      runFailureText({ state: 'failed', reason: 'access-ended' }),
    )
  })

  it('a session archived before the hand-over ends the run with that refusal, unsent', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    const answer = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    expect(answer).toMatchObject({ ok: true, requested: true })
    await seedRows(
      o.store,
      async () =>
        await o.store.sessions.updateColumns(fixtureWriteScope(), id, { archived: true }, {}),
    )
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await waitFor(async () => {
      const state = (await getMachineCommand(o.store, answer.commandId!))?.state
      return state === 'failed' || state === 'cancelled'
    }, 'the run to end at the hand-over')
    const ended = await getMachineCommand(o.store, answer.commandId!)
    expect(ended?.reason).toBe('session-archived')
    expect(runCommandsSent(o.daemon, id)).toEqual([])
    expect(await statusOf(o, id)).toBe('hibernated')
  })

  it('an owner who left ends the run with a named refusal, unsent', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    const answer = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    const users = o.store.users as unknown as { get: (userId: string) => Promise<unknown> }
    const get = users.get.bind(users)
    const owner = (await o.store.sessions.getSession(id))!.ownerUserId
    users.get = async (userId) => (userId === owner ? undefined : await get(userId))
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await waitFor(
      async () => (await getMachineCommand(o.store, answer.commandId!))?.state === 'failed',
      'the run to end at the hand-over',
    )
    const ended = await getMachineCommand(o.store, answer.commandId!)
    expect(ended?.reason).not.toBe('prepare-failed')
    expect(ended?.reason).toBe('not-allowed')
    expect(runCommandsSent(o.daemon, id)).toEqual([])
    expect(await statusOf(o, id)).toBe('hibernated')
  })
})

describe('a newer wish', () => {
  it('cancels a run still waiting for an offline machine at once; nothing starts when it connects', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    o.reg.gateway.detachDaemon(o.machineId)
    expect(await wish(o, id, 'running', 'offline')).toMatchObject({
      kind: 'waiting',
      why: 'offline',
    })
    const run = await o.reg.live.sessions.sessionRun.openRun(id)
    expect(run).toBeDefined()
    await wish(o, id, 'hibernated', 'offline-park')
    expect((await getMachineCommand(o.store, run!.id))?.state).toBe('cancelled')
    expect(await statusOf(o, id)).toBe('hibernated')

    await o.reg.gateway.attachDaemon(o.machineId, (m) => o.daemon.push(m), [
      CAP_SESSION_ACCESS,
      CAP_MACHINE_COMMANDS_V1,
    ])
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await pause(50)
    expect(runCommandsSent(o.daemon, id)).toEqual([])
    expect(o.daemon.filter((frame) => frame.type === 'spawn')).toEqual([])
    expect(await statusOf(o, id)).toBe('hibernated')
  })

  it('cancels a run the daemon took but has not started; no process starts', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    await wish(o, id, 'running', 'taken')
    const command = await nextRunCommand(o.daemon, id)
    expect(await wish(o, id, 'hibernated', 'taken-park')).toMatchObject({
      kind: 'waiting',
      why: 'cancelling',
    })
    await waitFor(
      () =>
        o.daemon.some((frame) => frame.type === 'machineCommandCancel' && frame.id === command.id),
      'the cancel to reach the daemon',
    )
    // The daemon had not reached the start step, so it ends the command cancelled.
    await reportToServer(o.reg, o.machineId, 'machineCommandResult', {
      epoch: command.epoch,
      id: command.id,
      state: 'cancelled',
      reason: 'cancelled before the start step',
      result: {},
    } as never)
    await waitFor(
      async () => (await getMachineCommand(o.store, command.id))?.state === 'cancelled',
      'the run to end cancelled',
    )
    await waitFor(async () => (await statusOf(o, id)) === 'hibernated', 'the row to go back')
    expect(o.daemon.filter((frame) => frame.type === 'spawn')).toEqual([])
  })

  it('lets a run in the middle finish and bind, then parks the session', async () => {
    const o = await makeOracle()
    const id = await parkedSession(o)
    await wish(o, id, 'running', 'middle')
    await runStarted(o.reg, id)
    expect(o.daemon.filter((frame) => frame.type === 'spawn')).toHaveLength(1)
    await wish(o, id, 'hibernated', 'middle-park')
    expect(await statusOf(o, id)).toBe('starting')
    await bind(o, id)
    await waitFor(async () => {
      const state = await o.reg.live.sessions.desiredStateOf(id)
      return (
        state?.status === 'hibernated' &&
        state.lifecycle.observedRevision === state.lifecycle.revision
      )
    }, 'the session to be parked after its start')
    expect(o.daemon.filter((frame) => frame.type === 'spawn')).toHaveLength(1)
  })

  it('a running wish twice while a run is open makes no second command', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    await wish(o, id, 'running', 'twice-1')
    const first = await o.reg.live.sessions.sessionRun.openRun(id)
    await wish(o, id, 'running', 'twice-2')
    const second = await o.reg.live.sessions.sessionRun.openRun(id)
    expect(second?.id).toBe(first?.id)
    stateMachineCommandMark(o.reg, o.machineId, 0)
    await nextRunCommand(o.daemon, id)
    await pause(20)
    expect(runCommandsSent(o.daemon, id)).toHaveLength(1)
  })
})

describe('a wake cancels a park (POD-7756)', () => {
  it('a wake that follows no park cancels a park still waiting', async () => {
    const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
    const id = await parkedSession(o)
    const [parkId] = await openParkCommands(o.store, id, o.machineId)
    const answer = await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    expect(answer).toMatchObject({ ok: true, requested: true })
    expect((await getMachineCommand(o.store, parkId!))?.state).toBe('cancelled')
    expect(await openParkCommands(o.store, id, o.machineId)).toEqual([])
  })
})

describe('a restart is one session.run command (POD-7759)', () => {
  async function liveSession(o: Oracle, cwd = '/p'): Promise<SessionId> {
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd })
    await o.reg.gateway.routeDaemonFrame(o.machineId, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd,
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    await endFirstStart(o.reg, o.machineId, o.daemon, sessionId)
    await o.reg.gateway.routeDaemonFrame(o.machineId, {
      type: 'sessionResumeRef',
      sessionId,
      resume: RESUME,
      confidence: 'exact',
    })
    o.daemon.length = 0
    return sessionId
  }

  it('is asked for a live session and handed over with the former status live; its start is its own transition', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await liveSession(o)
    const answer = await o.reg.live.issueSessionLifecycle.resurrectSession({
      sessionId: id,
      replace: true,
    })
    expect(answer).toMatchObject({ ok: true, requested: true })
    const command = await nextRunCommand(o.daemon, id)
    const body = command.body as SessionRunCommandBody
    expect(body.wish).toMatchObject({ replace: true })
    expect(body.setup?.priorStatus).toBe('live')
    expect(body.setup?.workFolder).toBeUndefined()
    expect(body.setup?.spawn.binding?.transitionId).toBe(`restart:${command.id}`)
    expect(await statusOf(o, id)).toBe('starting')
    expect(oldWakeFrames(o.daemon)).toEqual([])
    expect(o.daemon.filter((frame) => frame.type === 'kill')).toEqual([])
  })

  it.each([
    'source',
    'target',
  ] as const)('starts a live handoff session on the %s instead of attaching', async (role) => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await liveSession(o)
    const peer = asMachineId('handoff-peer')
    const binding = {
      transitionId: `adopt:mov_00000000-0000-4000-8000-000000000001:${role}-launch`,
      machineAccess: 'allowed' as const,
      transferId: 'mov_00000000-0000-4000-8000-000000000001',
      role,
      fromMachineId: role === 'source' ? o.machineId : peer,
      toMachineId: role === 'target' ? o.machineId : peer,
    }
    await createRunCommand(o.store, {
      id: runCommandId.forTransition(id, binding.transitionId),
      sessionId: id,
      machineId: o.machineId,
      cwd: '/p',
      wish: { origin: 'request', adoptedBinding: binding },
    })
    const body = (await nextRunCommand(o.daemon, id)).body as SessionRunCommandBody
    expect(body.setup?.attachOnly).toBeUndefined()
    expect(body.setup?.priorStatus).toBe('live')
    expect(body.setup?.spawn.adoptedBinding).toEqual(binding)
    expect(body.setup?.spawn.binding).toBeUndefined()
    expect(await statusOf(o, id)).toBe('starting')
  })

  it('in-turn puts the row back live; a failure after the stop parks it hibernated', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await liveSession(o)
    const report = async (state: 'failed', reason: string, result: object) => {
      await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id, replace: true })
      const command = await nextRunCommand(o.daemon, id, {
        after: runCommandsSent(o.daemon, id).length,
      })
      await reportToServer(o.reg, o.machineId, 'machineCommandResult', {
        epoch: command.epoch,
        id: command.id,
        state,
        reason,
        result,
      } as never)
      await waitFor(
        async () => (await getMachineCommand(o.store, command.id))?.state === state,
        'the restart to end',
      )
    }
    await report('failed', 'in-turn', { step: 'stop', oldStopped: false })
    await waitFor(async () => (await statusOf(o, id)) === 'live', 'the row to be live again')
    // The resident copy the next restart reads follows the row (POD-8068).
    await waitFor(async () => (await listedStatus(o, id)) === 'live', 'the copy to be live again')
    await report('failed', 'the old process did not confirm its end', {
      step: 'stop',
      oldStopped: true,
    })
    await waitFor(async () => (await statusOf(o, id)) === 'hibernated', 'the row to park')
  })

  it('a resume of a parked session is no restart: replace is refused for a row that is not live', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const id = await parkedSession(o)
    expect(
      await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id, replace: true }),
    ).toMatchObject({ ok: false, reason: 'the session is hibernated' })
    expect(await o.reg.live.sessions.sessionRun.openRun(id)).toBeUndefined()
  })

  it('16: a wish to park while a restart runs: the restart finishes, then the session is parked', async () => {
    const o = await makeOracle()
    const id = await liveSession(o)
    await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id, replace: true })
    await runStarted(o.reg, id)
    expect(o.daemon.filter((frame) => frame.type === 'spawn')).toHaveLength(1)
    await wish(o, id, 'hibernated', 'restart-park')
    await bind(o, id)
    await waitFor(async () => {
      const state = await o.reg.live.sessions.desiredStateOf(id)
      return (
        state?.status === 'hibernated' &&
        state.lifecycle.observedRevision === state.lifecycle.revision
      )
    }, 'the session to be parked after its restart')
    const run = await o.reg.live.sessions.sessionRun.newestRun(id)
    expect(run?.state).toBe('succeeded')
    expect(o.daemon.filter((frame) => frame.type === 'spawn')).toHaveLength(1)
  })
})

describe('runFailureText', () => {
  it.each([
    ['session-archived', 'The session is archived. Restore it, then start it again.'],
    ['no-resume-ref', 'The session has no saved conversation to resume. Start a new session.'],
    [
      'session-moved',
      'The session moved to another machine. Start it again on its current machine.',
    ],
    ['unknown-session', 'The session no longer exists. Start a new session.'],
    [
      'not-allowed',
      'You may no longer start this session with its login. Check your workspace access and choose an available login, then try again.',
    ],
    ['not-running', 'The session is no longer running, so it was not restarted. Start it again.'],
    [
      'session-ended',
      'The session ended before its start reached the machine. Start a new session.',
    ],
    [
      'invalid-selection',
      'The selected model or effort is unavailable. Choose another selection and start the session again.',
    ],
    [
      'work-folder-unavailable',
      'The session’s work folder is unavailable. Check its repository and worktree, then try again.',
    ],
    ['invalid-body', 'The server built a command the machine cannot take. Report this as a bug.'],
    ['body-too-large', 'The command was too large to send to the machine. Report this as a bug.'],
    [
      'prepare-failed',
      'The server could not prepare the command for the machine. Try again, and report it if it happens again.',
    ],
    [
      'access-ended',
      'The person who asked may no longer use the machine, so it was not sent. Nothing was done.',
    ],
  ])('looks up the declared reason %s for a person', (reason, text) => {
    expect(runFailureText({ state: 'failed', reason })).toBe(text)
  })

  it.each([
    [
      'expired',
      'start-by-passed',
      'Too late: the machine did not connect in time. Nothing was done. Try again once it is online.',
    ],
    ['cancelled', 'cancel-requested', 'Cancelled before it started. Nothing was done.'],
    [
      'unknown',
      'daemon-history-replaced',
      'The machine lost its command history (its database was replaced). It may or may not have done this; check, then try again.',
    ],
    [
      'unknown',
      'machine-deleted',
      'The machine was removed from the workspace before it reported back.',
    ],
  ] as const)('uses the shared text for %s / %s', (state, reason, text) => {
    expect(runFailureText({ state, reason })).toBe(text)
  })

  it('uses declared fallbacks when an end has no named reason, and keeps daemon failure detail', () => {
    expect(runFailureText({ state: 'unknown', reason: null })).toBe(
      'The machine lost the start. Check whether the session is running before trying again.',
    )
    expect(runFailureText({ state: 'expired', reason: null })).toBe(
      runFailureText({ state: 'expired', reason: 'start-by-passed' }),
    )
    expect(runFailureText({ state: 'cancelled', reason: 'cancelled before the start step' })).toBe(
      'The session start was cancelled. Start it again when you are ready.',
    )
    expect(runFailureText({ state: 'cancelled', reason: null })).toBe(
      sessionRunStatus.reasons['start-cancelled'],
    )
    expect(runFailureText({ state: 'failed', reason: null })).toBe(
      sessionRunStatus.reasons['start-failed'],
    )
    expect(runFailureText({ state: 'failed', reason: 'spawn claude ENOENT' })).toBe(
      'spawn claude ENOENT',
    )
  })
})
