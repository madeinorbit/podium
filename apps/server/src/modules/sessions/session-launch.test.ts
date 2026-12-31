/**
 * STARTING A SESSION AS A `session.launch` EFFECT RECORD (POD-6398).
 *
 * Driven through the REAL composed server (`makeOracle`) over `sync.submit`:
 * `effects.create` with kind `session.launch` and the device-minted session id
 * as its target; the effects runner launches it when a daemon can take it, and
 * every assertion reads back the effect record, the session row and the frames
 * the daemon was sent.
 */

import { draftLaunchEffect } from '@podium/client-core/spawn-agent'
import {
  ACCESS_REFUSAL_MESSAGES,
  asIssueId,
  asSessionId,
  asUserId,
  BUILTIN_HARNESS_KINDS,
  type CredentialId,
  type EffectRecordWire,
  firstAdminMemberId,
  mintDeviceId,
  type SessionId,
} from '@podium/model'
import { commandStatusText } from '@podium/protocol/command-status'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { failureNoticeId } from '../../message-ids'
import { memberFacts } from '../../store/fixtures/test-support'
import { reportInventoryToServer } from '../../test-support/daemon-inventory'
import { settledEffects } from '../../test-support/effects'
import { attachCommandDaemon } from '../../test-support/host-daemon'
import {
  accepted,
  firstStartRunId,
  runCommandsSent,
  runStarted,
} from '../../test-support/session-run'
import { appliedReply, changeRows, envelope, submit } from '../sync-write/outbox-test-support'
import { disposeOracles, makeOracle, type Oracle, waitFor } from './oracle-support'
import { SESSION_LAUNCH_KIND, sessionLaunchKind } from './session-launch-kind'

afterEach(() => disposeOracles())

const newSessionId = () => crypto.randomUUID() as SessionId

const launchEnvelope = (
  effectId: string,
  sessionId: SessionId,
  input: Record<string, unknown>,
  m: string,
) =>
  envelope(
    'effects.create',
    { id: effectId, kind: SESSION_LAUNCH_KIND, target: { kind: 'session', id: sessionId }, input },
    m,
  )

const spawns = (o: Oracle, id: SessionId) =>
  o.daemon.filter((m) => m.type === 'spawn' && (m as { sessionId?: string }).sessionId === id)

/** The process starts of a session's runs, once its first start reached the fixture daemon. */
const started = async (o: Oracle, id: SessionId) => {
  await runStarted(o.reg, id)
  return spawns(o, id)
}

const effectOf = async (o: Oracle, id: string) => await o.store.effects.get(id)

async function settled(o: Oracle, id: string) {
  await waitFor(async () => {
    const status = (await effectOf(o, id))?.status
    return status !== undefined && status !== 'pending' && status !== 'running'
  }, `effect ${id} to settle`)
  return await effectOf(o, id)
}

/** The oracle's daemon again, as it attached it, with its inventory report. */
async function reattach(o: Oracle): Promise<void> {
  const machineId = o.reg.sessionStore.hostMachine!.id
  await attachCommandDaemon(o.reg, machineId, (msg: ControlMessage) => {
    o.daemon.push(msg)
  })
  await reportInventoryToServer(o.reg, machineId, {
    os: 'linux',
    arch: 'x64',
    agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
      kind,
      installed: true,
      login: { state: 'in' as const },
    })),
    tools: [],
  })
}

describe('a session.launch effect', () => {
  it('starts the session under the device id once a daemon can take it, and succeeds', async () => {
    const o = await makeOracle()
    const effectId = mintDeviceId('eff_')
    const sessionId = newSessionId()

    appliedReply(
      await submit(
        o,
        launchEnvelope(
          effectId,
          sessionId,
          { agentKind: 'claude-code', cwd: '/p', initialPrompt: 'secret plan' },
          'l-1',
        ),
      ),
    )
    const row = await settled(o, effectId)

    expect(row?.status).toBe('succeeded')
    expect(await started(o, sessionId)).toHaveLength(1)
    expect(await o.reg.live.sessions.sessionRowExists(sessionId)).toBe(true)
    // The feed carries where it starts, never the first prompt.
    const fed = (await changeRows(o)).filter(
      (r) => r.entity === 'effect' && r.entityId === effectId,
    )
    expect(fed.length).toBeGreaterThan(0)
    for (const r of fed) expect(String(r.payload)).not.toContain('secret plan')
  })

  it('a replayed create (same mutationId) spawns once', async () => {
    const o = await makeOracle()
    const effectId = mintDeviceId('eff_')
    const sessionId = newSessionId()
    const env = launchEnvelope(effectId, sessionId, { agentKind: 'claude-code', cwd: '/p' }, 'l-1')
    appliedReply(await submit(o, env))
    await settled(o, effectId)

    expect(appliedReply(await submit(o, env)).replayed).toBe(true)
    await settledEffects(o.store, o.reg.live.effects?.runner)

    expect(await started(o, sessionId)).toHaveLength(1)
  })

  it('a record run again for the same new session id (after a restart) makes one row, one command and one process (POD-7758)', async () => {
    const o = await makeOracle()
    const effectId = mintDeviceId('eff_')
    const sessionId = newSessionId()
    appliedReply(
      await submit(
        o,
        launchEnvelope(effectId, sessionId, { agentKind: 'claude-code', cwd: '/p' }, 'l-1'),
      ),
    )
    const record = await settled(o, effectId)
    expect(record?.status).toBe('succeeded')
    expect(await started(o, sessionId)).toHaveLength(1)

    // The record's run again, and its recovery, as a restarted server would run them.
    const inserts = vi.spyOn(o.store.machineCommands, 'insert')
    const executor = o.reg.live.effects.executors.get(SESSION_LAUNCH_KIND)!
    const ctx = {
      record: record!,
      input: sessionLaunchKind.input.parse(record!.input),
      stage: async () => {},
      cancelRequested: async () => false,
      signal: new AbortController().signal,
      stopped: new AbortController().signal,
    }
    expect(await executor.run(ctx)).toMatchObject({ status: 'succeeded' })
    expect(await executor.recover!(ctx)).toMatchObject({ status: 'succeeded' })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(inserts).not.toHaveBeenCalled()
    expect(
      (await o.reg.live.sessions.listSessions(undefined, 'rpc')).filter(
        (session) => session.sessionId === sessionId,
      ),
    ).toHaveLength(1)
    expect(await o.store.machineCommands.get(firstStartRunId(sessionId))).toBeDefined()
    expect(runCommandsSent(o.daemon, sessionId)).toHaveLength(1)
    expect(spawns(o, sessionId)).toHaveLength(1)
  })

  it('waits pending while no daemon is attached, starts on the attach, and a second attach never spawns again', async () => {
    const o = await makeOracle()
    o.reg.gateway.detachDaemon(o.reg.sessionStore.hostMachine!.id)
    const effectId = mintDeviceId('eff_')
    const sessionId = newSessionId()

    appliedReply(
      await submit(
        o,
        launchEnvelope(effectId, sessionId, { agentKind: 'claude-code', cwd: '/p' }, 'l-1'),
      ),
    )
    await o.reg.live.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.live.effects?.runner)
    expect(await effectOf(o, effectId)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(spawns(o, sessionId)).toHaveLength(0)

    await reattach(o)
    expect((await settled(o, effectId))?.status).toBe('succeeded')
    expect(await started(o, sessionId)).toHaveLength(1)

    o.reg.gateway.detachDaemon(o.reg.sessionStore.hostMachine!.id)
    await reattach(o)
    await o.reg.live.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.live.effects?.runner)
    expect(await started(o, sessionId)).toHaveLength(1)
  })

  it('a launch whose writer lost use of its machine before the attach fails and starts nothing', async () => {
    const o = await makeOracle()
    const host = o.reg.sessionStore.hostMachine!.id
    o.reg.gateway.detachDaemon(host)
    const effectId = mintDeviceId('eff_')
    const sessionId = newSessionId()
    appliedReply(
      await submit(
        o,
        launchEnvelope(
          effectId,
          sessionId,
          { agentKind: 'claude-code', cwd: '/p', machineId: host },
          'l-1',
        ),
      ),
    )

    const other = asUserId('mem_launch_other')
    await memberFacts(o.store).create(
      {
        id: other,
        displayName: 'Other',
        role: 'member',
        createdAt: '2026-11-04T00:00:00.000Z',
        disabledAt: null,
      },
      'test-only',
    )
    await o.reg.live.machines.transferMachineOwnership(host, other, firstAdminMemberId())
    await reattach(o)

    expect(await settled(o, effectId)).toMatchObject({
      status: 'failed',
      error: { code: 'refused', message: 'no longer allowed to use this machine' },
    })
    expect(spawns(o, sessionId)).toHaveLength(0)
  })

  it('a launch whose machine stays away waits for it without a deadline (POD-7758)', async () => {
    let clock = Date.parse('2026-11-04T10:00:00.000Z')
    const o = await makeOracle({ now: () => clock })
    o.reg.gateway.detachDaemon(o.reg.sessionStore.hostMachine!.id)
    const effectId = mintDeviceId('eff_')
    const sessionId = newSessionId()
    appliedReply(
      await submit(
        o,
        launchEnvelope(effectId, sessionId, { agentKind: 'claude-code', cwd: '/p' }, 'l-1'),
      ),
    )
    expect((await effectOf(o, effectId))?.deadlineAt).toBeUndefined()

    // A month later the record still waits for its machine: nothing expired it, nothing ran.
    clock += 30 * 24 * 60 * 60 * 1000
    await o.reg.live.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.live.effects?.runner)

    expect(await effectOf(o, effectId)).toMatchObject({ status: 'pending' })
    expect(spawns(o, sessionId)).toHaveLength(0)
    expect(await o.reg.live.sessions.sessionRowExists(sessionId)).toBe(false)
  })

  it('refuses a target that is not a new session id', async () => {
    const o = await makeOracle()
    const reply = await submit(
      o,
      launchEnvelope(
        mintDeviceId('eff_'),
        'not-a-uuid' as SessionId,
        { agentKind: 'claude-code', cwd: '/p' },
        'l-1',
      ),
    )
    expect(reply.outcome).toBe('rejected')
  })

  it('refused for its credential, the record names the refusal by its code, with its sentence', async () => {
    const o = await makeOracle()
    const effectId = mintDeviceId('eff_')
    const sessionId = newSessionId()
    appliedReply(
      await submit(
        o,
        launchEnvelope(
          effectId,
          sessionId,
          {
            agentKind: 'claude-code',
            cwd: '/p',
            credentialId: 'cred_00000000-0000-4000-8000-00000000dead',
          },
          'l-1',
        ),
      ),
    )
    const row = await settled(o, effectId)
    expect(row?.status).toBe('failed')
    // The client reads the code (credential management §9), never the sentence.
    expect(row?.error).toEqual({
      code: 'credential:not-found',
      message: ACCESS_REFUSAL_MESSAGES['not-found'],
    })
    expect(spawns(o, sessionId)).toHaveLength(0)
    expect(await o.reg.live.sessions.sessionRowExists(sessionId)).toBe(false)
  })

  /**
   * POD-7069. A start refused for its credential never gets a session row, so
   * every device paints the session from this record alone. The record the feed
   * carries must name the credential chosen, or the header chip shows nothing.
   */
  it('refused for its credential, the record the feed carries still names the credential', async () => {
    const o = await makeOracle()
    await o.store.repos.addRepo('/p', o.store.hostMachine!.id)
    const sessionId = newSessionId()
    const credentialId = 'cred_00000000-0000-4000-8000-00000000dead' as CredentialId
    // The composer's own start: the effect the web queues on Start.
    const create = draftLaunchEffect({
      effectId: mintDeviceId('eff_'),
      sessionId,
      issueId: asIssueId(mintDeviceId('iss_')),
      target: { path: '/p', repoPath: '/p', machineId: o.store.hostMachine!.id },
      agentKind: 'claude-code',
      credentialId,
    })
    appliedReply(await submit(o, envelope('effects.create', create, 'l-1')))
    const row = await settled(o, create.id)
    expect(row?.status).toBe('failed')
    expect(row?.error).toMatchObject({ code: 'credential:not-found' })
    expect(await o.reg.live.sessions.sessionRowExists(sessionId)).toBe(false)

    // What a device reads: the newest feed change of the record.
    const fed = (await changeRows(o)).filter(
      (r) => r.entity === 'effect' && r.entityId === create.id,
    )
    const last = fed.at(-1)?.payload
    const record = (typeof last === 'string' ? JSON.parse(last) : last) as EffectRecordWire
    expect(record.effect.status).toBe('failed')
    expect(record.input).toMatchObject({ credentialId })
  })
})

describe('a pending wake launch (POD-8401)', () => {
  async function pendingWake() {
    const o = await makeOracle()
    await o.store.repos.addRepo('/wake', o.machineId)
    const issue = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/wake',
      title: 'Wake cancellation',
      defaultAgent: 'claude-code',
      startNow: false,
    })
    o.reg.gateway.detachDaemon(o.machineId)
    const sent = await o.call.messages.send({
      to: issue.id,
      body: 'Do not lose or requeue this wake',
      lifecycle: 'wake',
    })
    await waitFor(
      async () => (await o.store.messages.getMessage(sent.id))?.deliveryStatus === 'dispatched',
      'the wake to reach its durable launch',
    )
    const message = (await o.store.messages.getMessage(sent.id))!
    const sessionId = asSessionId(message.deliveredTo!)
    const launch = await o.store.effects.newestOnTarget(
      SESSION_LAUNCH_KIND,
      { kind: 'session', id: sessionId },
      'active',
    )
    expect(launch).toMatchObject({
      status: 'pending',
      attempts: 0,
      input: { spawnAgent: { wakeMessageId: sent.id } },
    })
    expect(await o.store.sync.listQueuedMessages(sessionId)).toEqual([])
    return { o, messageId: sent.id, sessionId, launch: launch! }
  }

  it('cancelling before the executor starts settles the dispatched wake', async () => {
    const { o, messageId, sessionId, launch } = await pendingWake()
    const reply = appliedReply(
      await submit(o, envelope('effects.cancel', { id: launch.id }, 'cancel-wake-launch')),
    )
    expect(reply.result).toMatchObject({ status: 'cancelled' })
    expect(await o.store.messages.getMessage(messageId)).toMatchObject({
      deliveryStatus: 'failed',
      deliveredTo: sessionId,
    })
    expect(await o.store.messages.getMessage(failureNoticeId(messageId))).not.toBeNull()
    appliedReply(await submit(o, envelope('effects.cancel', { id: launch.id }, 'cancel-again')))
    expect(
      await o.store.events.listEventsSince(0, {
        kinds: ['message.dead_letter'],
        subject: messageId,
        limit: 10,
      }),
    ).toHaveLength(1)
    await reattach(o)
    await settledEffects(o.store, o.reg.live.effects.runner)
    expect(await o.store.sessions.getSession(sessionId)).toBeUndefined()
    expect(await o.store.sync.listQueuedMessages(sessionId)).toEqual([])
    expect(spawns(o, sessionId)).toEqual([])
  })

  it('retracting before the spawn starts cancels the wake and never queues it', async () => {
    const { o, messageId, sessionId } = await pendingWake()
    const reply = await o.call.messages.cancel({ id: messageId })
    expect(reply).toMatchObject({ id: messageId })
    await waitFor(
      async () => (await o.store.messages.getMessage(messageId))?.deliveryStatus === 'cancelled',
      'the wake retract to settle before the machine reconnects',
    )
    await reattach(o)
    await settledEffects(o.store, o.reg.live.effects.runner)
    expect(await o.store.messages.getMessage(messageId)).toMatchObject({
      deliveryStatus: 'cancelled',
    })
    expect(await o.store.sync.listQueuedMessages(sessionId)).toEqual([])
    expect(await o.store.sessions.getSession(sessionId)).toBeUndefined()
    expect(await o.store.machineCommands.get(firstStartRunId(sessionId))).toBeUndefined()
    expect(spawns(o, sessionId)).toEqual([])
  })

  it('rolling back cancellation keeps the launch and wake pending and delivers no failure notice', async () => {
    const { o, messageId, sessionId, launch } = await pendingWake()
    const messages = o.reg.services.messages as unknown as {
      attemptDelivery: (...args: unknown[]) => Promise<unknown>
    }
    const delivery = vi.spyOn(messages, 'attemptDelivery')
    const writer = o.reg.live.sessions.serverWriter
    await expect(
      writer.commit({
        write: async (scope) => {
          await o.store.effects.requestCancel(scope, launch.id, Date.now())
          await o.reg.services.messages.onWakeSpawnFailed(
            messageId,
            sessionId,
            'its start was cancelled',
            writer,
          )
          throw new Error('roll back cancellation')
        },
      }),
    ).rejects.toThrow('roll back cancellation')
    expect(await effectOf(o, launch.id)).toMatchObject({
      status: 'pending',
      cancelRequested: false,
    })
    expect(await o.store.messages.getMessage(messageId)).toMatchObject({
      deliveryStatus: 'dispatched',
    })
    expect(await o.store.messages.getMessage(failureNoticeId(messageId))).toBeNull()
    expect(
      await o.store.events.listEventsSince(0, {
        kinds: ['message.dead_letter', 'message.needs_attention'],
        subject: messageId,
        limit: 10,
      }),
    ).toEqual([])
    expect(delivery).not.toHaveBeenCalled()
  })

  it('a retract after the executor starts still prevents the first turn and session from committing', async () => {
    const { o, messageId, sessionId, launch } = await pendingWake()
    const create = o.reg.live.sessions.createSession.bind(o.reg.live.sessions)
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    let reached!: () => void
    const atStart = new Promise<void>((resolve) => {
      reached = resolve
    })
    const paused = vi
      .spyOn(o.reg.live.sessions, 'createSession')
      .mockImplementation(async (input) => {
        reached()
        await waiting
        return await create(input)
      })
    const attaching = reattach(o)
    try {
      await atStart
      expect(await effectOf(o, launch.id)).toMatchObject({ status: 'running' })
      expect(await o.call.messages.cancel({ id: messageId })).toMatchObject({ id: messageId })
      await waitFor(
        async () => (await o.store.messages.getMessage(messageId))?.deliveryStatus === 'cancelled',
        'the wake retract to settle while its start is paused',
      )
    } finally {
      release()
      await attaching
      paused.mockRestore()
    }
    await settled(o, launch.id)
    expect(await o.store.messages.getMessage(messageId)).toMatchObject({
      deliveryStatus: 'cancelled',
    })
    expect(await o.store.sessions.getSession(sessionId)).toBeUndefined()
    expect(await o.store.sync.listQueuedMessages(sessionId)).toEqual([])
    expect(await o.store.machineCommands.get(firstStartRunId(sessionId))).toBeUndefined()
    expect(spawns(o, sessionId)).toEqual([])
  })
})

describe('sessions.create is an adapter onto the effect', () => {
  it('answers at once with its session.launch record, which starts the session (POD-8365)', async () => {
    const o = await makeOracle()
    const sessionId = newSessionId()

    const result = accepted(
      await o.callAtOnce.sessions.create({ agentKind: 'claude-code', cwd: '/p', sessionId }),
    )

    expect(result).toEqual({ sessionId, effectId: expect.stringMatching(/^eff_/) })
    expect((await settled(o, result.effectId))?.status).toBe('succeeded')
    expect(await started(o, sessionId)).toHaveLength(1)
    const launches = (await changeRows(o)).filter(
      (r) => r.entity === 'effect' && String(r.payload).includes(sessionId),
    )
    expect(launches.length).toBeGreaterThan(0)
  })

  it('starts and filed tasks of one project at the same moment each get their own number (POD-9620)', async () => {
    const o = await makeOracle()
    await o.store.repos.addRepo('/p', o.store.hostMachine!.id)
    const launches = Array.from({ length: 4 }, () => ({
      effectId: mintDeviceId('eff_'),
      sessionId: newSessionId(),
      issueId: asIssueId(`iss_${crypto.randomUUID()}`),
    }))
    const { crud, reports } = o.reg.issues

    const [filed] = await Promise.all([
      Promise.all(
        ['a', 'b', 'c', 'd'].map(
          async (title) =>
            await crud.create(reports.store.serverWriter, {
              repoPath: '/p',
              title,
              startNow: false,
            }),
        ),
      ),
      ...launches.map(async ({ effectId, sessionId, issueId }) =>
        appliedReply(
          await submit(
            o,
            launchEnvelope(
              effectId,
              sessionId,
              {
                agentKind: 'claude-code',
                cwd: '/p',
                draftIssue: { repoPath: '/p', issueId },
                initialPrompt: 'work on it',
              },
              `l-${effectId}`,
            ),
          ),
        ),
      ),
    ])

    for (const { effectId } of launches) {
      expect(await settled(o, effectId)).toMatchObject({ status: 'succeeded' })
    }
    const drafts = await Promise.all(
      launches.map(async ({ issueId }) => await o.store.issues.getIssue(issueId)),
    )
    const seqs = [...filed.map((issue) => issue.seq), ...drafts.map((issue) => issue?.seq ?? 0)]
    expect(seqs.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it("a legacy create's browser files are held, named by id in the record, and land on the draft", async () => {
    // LEGACY(remove-after: 2027-01): pre-chat-upload web clients (POD-6601).
    const o = await makeOracle()
    // The draft task is filed in a repo the host reports.
    await o.store.repos.addRepo('/p', o.store.hostMachine!.id)
    const sessionId = newSessionId()

    await o.call.sessions.create({
      agentKind: 'claude-code',
      cwd: '/p',
      sessionId,
      draftIssue: { repoPath: '/p' },
      draftArtifacts: [
        { id: 'att-1', filename: 'mock.png', mimeType: 'image/png', dataBase64: 'UE5H' },
      ],
    })

    expect(await started(o, sessionId)).toHaveLength(1)
    const launch = await o.store.effects.newestOnTarget(
      SESSION_LAUNCH_KIND,
      { kind: 'session', id: sessionId },
      'succeeded',
    )
    expect(launch?.input).toMatchObject({
      draftArtifactUploads: [{ id: 'att-1', uploadId: expect.any(String) }],
    })
    // The record, and every feed change, carry the held id, never the bytes.
    expect(JSON.stringify(launch?.input)).not.toContain('UE5H')
    expect((await changeRows(o)).some((r) => String(r.payload).includes('UE5H'))).toBe(false)
    const draft = (await o.reg.issues.reports.list('/p')).find((issue) => issue.draft)
    expect(draft?.panel?.artifacts).toEqual([
      expect.objectContaining({ path: 'attachments/att-1/mock.png', title: 'mock.png' }),
    ])
    // The held copy has done its job.
    const held = (launch?.input as { draftArtifactUploads: { uploadId: string }[] })
      .draftArtifactUploads[0]?.uploadId as string
    expect(await o.reg.services.pendingUploads.meta(held)).toBeUndefined()
  })

  it('with its machine offline it answers at once; the record waits pending, reads as waiting for that machine, and the attach starts it once', async () => {
    // The request never asks whether a machine is online (POD-8161) and never waits on the
    // record (POD-8365): it writes the record, and the machine process runs it when a daemon can
    // take it. A reader shows the wait from the machine's saved online value.
    const o = await makeOracle()
    const host = o.reg.sessionStore.hostMachine!
    await o.store.repos.addRepo('/p', host.id)
    o.reg.gateway.detachDaemon(host.id)
    await waitFor(
      async () => (await o.store.machines.getMachine(host.id))?.availability?.daemon === false,
      'the saved offline value',
    )
    const sessionId = newSessionId()

    const answer = accepted(
      await o.callAtOnce.sessions.create({
        agentKind: 'claude-code',
        cwd: '/p',
        sessionId,
        machineId: host.id,
        draftIssue: { repoPath: '/p' },
        initialPrompt: 'Queue this task',
      }),
    )
    expect(answer).toEqual({ sessionId, effectId: expect.any(String) })
    await o.reg.live.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.live.effects?.runner)
    expect(await effectOf(o, answer.effectId)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(spawns(o, sessionId)).toHaveLength(0)
    const read = await o.call.effects.wait({ id: answer.effectId, waitMs: 0 })
    expect(read).toMatchObject({
      record: { kind: SESSION_LAUNCH_KIND, effect: { status: 'pending' } },
      machineName: expect.any(String),
    })
    expect(read.machineOnline).toBe(false)
    expect(
      commandStatusText(undefined, {
        kind: read.record.kind,
        status: read.record.effect.status,
        cancelRequested: read.record.cancelRequested,
        machineOnline: read.machineOnline,
        machineName: read.machineName,
      }).line,
    ).toBe(`Waiting for ${read.machineName} (offline)`)

    await reattach(o)
    expect((await settled(o, answer.effectId))?.status).toBe('succeeded')
    expect(await started(o, sessionId)).toHaveLength(1)
    expect((await o.reg.issues.reports.list('/p')).filter((issue) => issue.draft)).toHaveLength(1)
  })
})
