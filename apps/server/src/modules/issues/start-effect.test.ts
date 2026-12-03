/**
 * FILING A TASK AND STARTING ITS FIRST AGENT AS AN `issue.start` EFFECT (POD-6410).
 *
 * Through the composed server (`makeOracle`) over `sync.submit`: `effects.create`
 * of kind `issue.start`, its target the device-minted issue id, its input the
 * create's fields plus the device-minted session id. Every assertion reads back
 * the record, the issue and session rows, and the spawn frames the daemon got.
 */

import {
  asUserId,
  BUILTIN_HARNESS_KINDS,
  firstAdminMemberId,
  type IssueId,
  mintDeviceId,
  type SessionId,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { memberFacts } from '../../store/fixtures/test-support'
import { settledEffects } from '../../test-support/effects'
import { attachCommandDaemon, confirmingRetirement } from '../../test-support/host-daemon'
import { runStarted } from '../../test-support/session-run'
import { disposeOracles, makeOracle, type Oracle, waitFor } from '../sessions/oracle-support'
import { appliedReply, changeRows, envelope, submit } from '../sync-write/outbox-test-support'
import { ISSUE_START_DEADLINE_MS, ISSUE_START_KIND } from './start-effect'

afterEach(() => disposeOracles())

const newSessionId = () => crypto.randomUUID() as SessionId
const newIssueId = () => mintDeviceId('iss_') as IssueId

async function oracle(opts?: Parameters<typeof makeOracle>[0]): Promise<Oracle> {
  const o = await makeOracle(opts)
  await o.store.repos.addRepo('/p', o.machineId)
  await reportInventory(o)
  return o
}

/** What the daemon can run: every built-in harness, installed and logged in. */
async function reportInventory(o: Oracle): Promise<void> {
  const machineId = o.machineId
  await o.reg.gateway.routeDaemonFrame(machineId, {
    type: 'inventoryReport',
    machineId,
    inventory: {
      os: 'linux',
      arch: 'x64',
      agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
        kind,
        installed: true,
        login: { state: 'in' as const },
      })),
      tools: [],
      // Issue start asks for a headed driver; a real daemon advertises it.
      runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
    },
  })
}

const startEnvelope = (
  effectId: string,
  issueId: string,
  input: Record<string, unknown>,
  m: string,
) =>
  envelope(
    'effects.create',
    { id: effectId, kind: ISSUE_START_KIND, target: { kind: 'issue', id: issueId }, input },
    m,
  )

const task = (sessionId: SessionId, extra: Record<string, unknown> = {}) => ({
  repoPath: '/p',
  title: 'Fix the login',
  description: 'a private description',
  sessionId,
  defaultAgent: 'claude-code',
  ...extra,
})

const spawns = (o: Oracle, id: SessionId) =>
  o.daemon.filter((m) => m.type === 'spawn' && (m as { sessionId?: string }).sessionId === id)

/** The process starts of a session, once its first start's run reached the daemon (POD-7758). */
const started = async (o: Oracle, id: SessionId) => {
  await runStarted(o.reg, id)
  return spawns(o, id)
}

const issueRow = async (o: Oracle, id: string) => await o.reg.modules.issues.reports.getMeta(id)

async function settled(o: Oracle, id: string) {
  await waitFor(async () => {
    const status = (await o.store.effects.get(id))?.status
    return status !== undefined && status !== 'pending' && status !== 'running'
  }, `effect ${id} to settle`)
  return await o.store.effects.get(id)
}

/** The oracle's own daemon detached and back, as a fresh attach with its inventory. */
async function reattach(o: Oracle): Promise<void> {
  const machineId = o.machineId
  o.reg.gateway.detachDaemon(machineId)
  await attachCommandDaemon(
    o.reg,
    machineId,
    confirmingRetirement(o.reg, machineId, (msg: ControlMessage) => {
      o.daemon.push(msg)
      if (msg.type === 'repoOpRequest') {
        void o.reg.gateway.routeDaemonFrame(machineId, {
          type: 'repoOpResult',
          requestId: msg.requestId,
          ok: true,
          output: '',
        })
      }
    }),
  )
  await reportInventory(o)
}

describe('an issue.start effect', () => {
  it('files the issue and starts its agent under the device ids, once', async () => {
    const o = await oracle()
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()

    appliedReply(await submit(o, startEnvelope(effectId, issueId, task(sessionId), 's-1')))
    const record = await settled(o, effectId)
    expect(record?.error).toBeUndefined()

    expect(record).toMatchObject({ status: 'succeeded', result: { issueId, sessionId } })
    expect(await issueRow(o, issueId)).toMatchObject({ id: issueId, title: 'Fix the login' })
    expect(await o.reg.modules.sessions.sessionRowExists(sessionId)).toBe(true)
    expect(await started(o, sessionId)).toHaveLength(1)
  })

  it('files it at its priority and moves it to the chosen stage once started (POD-6421)', async () => {
    const o = await oracle()
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()
    appliedReply(
      await submit(
        o,
        startEnvelope(effectId, issueId, task(sessionId, { priority: 1, stage: 'review' }), 's-1'),
      ),
    )
    expect(await settled(o, effectId)).toMatchObject({
      status: 'succeeded',
      result: { issueId, sessionId },
    })
    expect((await settled(o, effectId))?.result).not.toHaveProperty('stageRefused')
    expect(await issueRow(o, issueId)).toMatchObject({ priority: 1, stage: 'review' })
    expect(await started(o, sessionId)).toHaveLength(1)
  })

  it('without a stage the started task reads In progress', async () => {
    const o = await oracle()
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    appliedReply(await submit(o, startEnvelope(effectId, issueId, task(newSessionId()), 's-1')))
    expect((await settled(o, effectId))?.status).toBe('succeeded')
    expect(await issueRow(o, issueId)).toMatchObject({ stage: 'in_progress' })
  })

  it('refuses a stage that is not a board lane before anything is recorded', async () => {
    const o = await oracle()
    const reply = await submit(
      o,
      startEnvelope(
        mintDeviceId('eff_'),
        newIssueId(),
        task(newSessionId(), { stage: 'shipping' }),
        's-1',
      ),
    )
    expect(reply.outcome).toBe('rejected')
  })

  it('a replayed create (same mutationId) files once and spawns once', async () => {
    const o = await oracle()
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()
    const env = startEnvelope(effectId, issueId, task(sessionId), 's-1')
    appliedReply(await submit(o, env))
    await settled(o, effectId)

    expect(appliedReply(await submit(o, env)).replayed).toBe(true)
    await o.reg.modules.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.modules.effects?.runner)

    expect(await started(o, sessionId)).toHaveLength(1)
    const listed = await o.call.issues.list({})
    expect(listed.filter((i: { id: string }) => i.id === issueId)).toHaveLength(1)
  })

  it('waits pending with no daemon, runs on the attach, and a second attach never runs it again', async () => {
    const o = await oracle()
    const host = o.machineId
    o.reg.gateway.detachDaemon(host)
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()

    appliedReply(
      await submit(
        o,
        startEnvelope(effectId, issueId, task(sessionId, { machineId: host }), 's-1'),
      ),
    )
    await o.reg.modules.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.modules.effects?.runner)
    expect(await o.store.effects.get(effectId)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(await issueRow(o, issueId)).toBeNull()

    await reattach(o)
    expect((await settled(o, effectId))?.status).toBe('succeeded')
    expect(await started(o, sessionId)).toHaveLength(1)

    await reattach(o)
    await o.reg.modules.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.modules.effects?.runner)
    expect(await started(o, sessionId)).toHaveLength(1)
  })

  it('a writer who lost use of the machine before the attach files nothing and starts nothing', async () => {
    const o = await oracle()
    const host = o.machineId
    o.reg.gateway.detachDaemon(host)
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()
    appliedReply(
      await submit(
        o,
        startEnvelope(effectId, issueId, task(sessionId, { machineId: host }), 's-1'),
      ),
    )

    const other = asUserId('mem_start_other')
    await memberFacts(o.store).create(
      {
        id: other,
        displayName: 'Other',
        role: 'member',
        createdAt: '2026-11-05T00:00:00.000Z',
        disabledAt: null,
      },
      'test-only',
    )
    await o.reg.modules.machines.transferMachineOwnership(host, other, firstAdminMemberId())
    await reattach(o)

    expect(await settled(o, effectId)).toMatchObject({
      status: 'failed',
      error: { code: 'refused', message: 'no longer allowed to use this machine' },
    })
    expect(await issueRow(o, issueId)).toBeNull()
    expect(spawns(o, sessionId)).toHaveLength(0)
  })

  it('the create is checked at act time: a parent deleted before the run files nothing', async () => {
    const o = await oracle()
    const writer = asUserId('mem_start_writer')
    await memberFacts(o.store).create(
      {
        id: writer,
        displayName: 'Writer',
        role: 'member',
        createdAt: '2026-11-05T00:00:00.000Z',
        disabledAt: null,
      },
      'test-only',
    )
    const parentId = newIssueId()
    // Each person starts on their own machine's native login.
    await o.reg.modules.machines.transferMachineOwnership(o.machineId, writer, firstAdminMemberId())
    await reportInventory(o)
    await o.call.issues.create({ id: parentId, repoPath: '/p', title: 'parent', startNow: false })
    o.reg.gateway.detachDaemon(o.machineId)
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()
    const { reply } = await o.reg.modules.syncWrite.submitDetailed(
      startEnvelope(effectId, issueId, task(sessionId, { parentId }), 's-1'),
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, writer, 'member'),
      'trpc',
    )
    appliedReply(reply)

    await o.call.issues.delete({ id: parentId })
    await reattach(o)

    expect(await settled(o, effectId)).toMatchObject({
      status: 'failed',
      error: { code: 'refused', message: expect.stringContaining('unknown parent') },
    })
    expect(await issueRow(o, issueId)).toBeNull()
    expect(spawns(o, sessionId)).toHaveLength(0)
  })

  it('a human member files a shared task and starts their own session', async () => {
    const o = await oracle()
    const writer = asUserId('mem_start_member')
    await memberFacts(o.store).create(
      {
        id: writer,
        displayName: 'Member',
        role: 'member',
        createdAt: '2026-11-05T00:00:00.000Z',
        disabledAt: null,
      },
      'test-only',
    )
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()
    // Each person starts on their own machine's native login.
    await o.reg.modules.machines.transferMachineOwnership(o.machineId, writer, firstAdminMemberId())
    await reportInventory(o)
    const { reply } = await o.reg.modules.syncWrite.submitDetailed(
      startEnvelope(effectId, issueId, task(sessionId), 's-1'),
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, writer, 'member'),
      'trpc',
    )
    appliedReply(reply)

    expect(await settled(o, effectId)).toMatchObject({
      status: 'succeeded',
      result: { issueId, sessionId },
    })
    expect(await issueRow(o, issueId)).toMatchObject({
      id: issueId,
      stage: 'in_progress',
    })
    expect((await o.store.sessions.getSession(sessionId))?.ownerUserId).toBe(writer)
    expect(await started(o, sessionId)).toHaveLength(1)
  })

  it("a human member's chosen stage applies to the task they start", async () => {
    const o = await oracle()
    const writer = asUserId('mem_start_staged')
    await memberFacts(o.store).create(
      {
        id: writer,
        displayName: 'Member',
        role: 'member',
        createdAt: '2026-11-05T00:00:00.000Z',
        disabledAt: null,
      },
      'test-only',
    )
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    // Each person starts on their own machine's native login.
    await o.reg.modules.machines.transferMachineOwnership(o.machineId, writer, firstAdminMemberId())
    await reportInventory(o)
    const { reply } = await o.reg.modules.syncWrite.submitDetailed(
      startEnvelope(effectId, issueId, task(newSessionId(), { stage: 'planning' }), 's-1'),
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, writer, 'member'),
      'trpc',
    )
    appliedReply(reply)
    expect(await settled(o, effectId)).toMatchObject({ status: 'succeeded', result: { issueId } })
    expect(await issueRow(o, issueId)).toMatchObject({ stage: 'planning' })
  })

  it('a start that fails after filing keeps the issue, and the failure is on its record', async () => {
    const o = await oracle()
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    const sessionId = newSessionId()
    const workflow = o.reg.modules.issues.gitWorkflow
    const start = workflow.start
    workflow.start = async () => {
      throw new Error('no harness on that machine')
    }
    try {
      appliedReply(await submit(o, startEnvelope(effectId, issueId, task(sessionId), 's-1')))
      expect(await settled(o, effectId)).toMatchObject({
        status: 'failed',
        target: { kind: 'issue', id: issueId },
        error: { code: 'start-failed', message: 'no harness on that machine' },
      })
    } finally {
      workflow.start = start
    }
    expect(await issueRow(o, issueId)).toMatchObject({ id: issueId })
    expect(spawns(o, sessionId)).toHaveLength(0)
  })

  it('a start whose machine stays away past its deadline expires and files nothing', async () => {
    let clock = Date.parse('2026-11-05T10:00:00.000Z')
    const o = await oracle({ now: () => clock })
    o.reg.gateway.detachDaemon(o.machineId)
    const effectId = mintDeviceId('eff_')
    const issueId = newIssueId()
    appliedReply(await submit(o, startEnvelope(effectId, issueId, task(newSessionId()), 's-1')))

    clock += ISSUE_START_DEADLINE_MS + 1
    await o.reg.modules.effects?.runner.sweep()
    await settledEffects(o.store, o.reg.modules.effects?.runner)

    expect(await o.store.effects.get(effectId)).toMatchObject({ status: 'expired' })
    expect(await issueRow(o, issueId)).toBeNull()
  })

  it('refuses an id that is not a new D4 issue id, or one an issue already holds', async () => {
    const o = await oracle()
    const bad = await submit(
      o,
      startEnvelope(mintDeviceId('eff_'), 'POD-12', task(newSessionId()), 's-1'),
    )
    expect(bad.outcome).toBe('rejected')

    const taken = newIssueId()
    await o.call.issues.create({ id: taken, repoPath: '/p', title: 'taken', startNow: false })
    const sessionId = newSessionId()
    const effectId = mintDeviceId('eff_')
    const reply = await submit(o, startEnvelope(effectId, taken, task(sessionId), 's-2'))
    if (reply.outcome === 'applied') {
      // Allowed to read as a command on the existing issue, but never a start.
      expect((await settled(o, effectId))?.error?.code).toBe('conflict')
    }
    expect(spawns(o, sessionId)).toHaveLength(0)
    expect(await issueRow(o, taken)).toMatchObject({ title: 'taken' })
  })

  it('the feed carries the start without its description', async () => {
    const o = await oracle()
    const effectId = mintDeviceId('eff_')
    appliedReply(
      await submit(o, startEnvelope(effectId, newIssueId(), task(newSessionId()), 's-1')),
    )
    await settled(o, effectId)
    const fed = (await changeRows(o)).filter(
      (r) => r.entity === 'effect' && r.entityId === effectId,
    )
    expect(fed.length).toBeGreaterThan(0)
    for (const r of fed) expect(String(r.payload)).not.toContain('a private description')
  })
})
