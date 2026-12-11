/**
 * THE ISSUE COMMANDS THAT ACT ON MACHINES OR GIT, ON THE ONE WRITE PATH
 * (POD-6603, ADR 12 D2/D9).
 *
 * Start, add a session or a shell, stop, clean up, refresh the assistant,
 * answer the Tray's question and the git actions: each command's write is
 * an effect record, created through `effects.create` on `sync.submit`.
 * For each: the record arrives through `sync.submit` with its provenance and a
 * receipt at the head; a replay answers the recorded result and runs nothing;
 * tasks remain shared with members independently of issue grant edges. The
 * old route is an adapter onto `effects.create`, and none is left in the
 * direct-write census. With no daemon to run it, the old command still takes
 * the record path: no process can tell from its own links whether a machine is
 * connected, so the work's own checks decide (a cleanup with nothing to do
 * answers before the record).
 */

import { asMachineId, asUserId, firstAdminMemberId, mintDeviceId } from '@podium/model'
import type { SyncSubmitInput } from '@podium/protocol'
import type { AnyProcedure } from '@trpc/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { memberFacts } from '../../store/fixtures/test-support'
import { settledEffects } from '../../test-support/effects'
import { endOfStart } from '../../test-support/session-run'
import type { RouteMeta } from '../../trpc'
import { getMachineCommand } from '../machine-commands'
import {
  disposeOracles,
  makeOracle as makeBareOracle,
  type Oracle,
  waitFor,
} from '../sessions/oracle-support'
import { appliedReply, envelope, head, rowsOf, submit } from '../sync-write/outbox-test-support'
import { DIRECT_WRITES } from '../write-routes/direct'
import { ISSUE_EFFECT_RECORD_COMMANDS } from './work-effects'

afterEach(() => disposeOracles())

const OFFLINE = asMachineId('mach_offline_6603')

async function makeOracle() {
  const o = await makeBareOracle({ offlineMachines: [{ id: OFFLINE, name: 'Away' }] })
  await o.store.repos.addRepo('/r', o.machineId)
  return o
}

/** The fixture's own writes (setup, not the commands under test). */
const w = (o: Oracle) => o.reg.issues.reports.store.serverWriter

async function newIssue(o: Oracle, title: string) {
  const issue = await o.reg.issues.crud.create(w(o), { repoPath: '/r', title, startNow: false })
  const slug = title.replace(/\W+/g, '-')
  // Started, so a session or a shell has a worktree to join.
  await o.reg.issues.crud.update(w(o), issue.id, {
    worktreePath: `/r/.worktrees/${slug}`,
    branch: `issue/${slug}`,
  })
  return issue
}

interface CommandCase {
  /** The record's kind. */
  readonly kind: string
  /** The record's input. */
  readonly input: () => Record<string, unknown>
}

const sessionId = () => ({ sessionId: crypto.randomUUID() })

/** Every issue command whose write is an effect record, with its record. */
const CASES: Readonly<Record<string, CommandCase>> = {
  start: { kind: 'issue.begin', input: sessionId },
  addSession: { kind: 'issue.addSession', input: sessionId },
  addShell: { kind: 'issue.addSession', input: () => ({ shell: true, ...sessionId() }) },
  stop: { kind: 'issue.stop', input: () => ({}) },
  cleanup: { kind: 'issue.cleanup', input: () => ({}) },
  refreshAssistant: { kind: 'issue.assistant', input: () => ({}) },
  answerQuestion: { kind: 'session.answer', input: () => ({ via: 'issue', text: 'yes' }) },
  action: { kind: 'issue.merge', input: () => ({}) },
}

const recordEnvelope = (
  name: string,
  issueId: string,
  effectId: string,
  mutationId: string,
): SyncSubmitInput => {
  const c = CASES[name] as CommandCase
  return envelope(
    'effects.create',
    { id: effectId, kind: c.kind, target: { kind: 'issue', id: issueId }, input: c.input() },
    mutationId,
  )
}

async function settled(o: Oracle, id: string) {
  await waitFor(async () => {
    const status = (await o.store.effects.get(id))?.status
    return status !== undefined && status !== 'pending' && status !== 'running'
  }, `effect ${id} to settle`)
  await settledEffects(o.store, o.reg.modules.effects?.runner)
  return await o.store.effects.get(id)
}

async function member(o: Oracle, id: string) {
  const user = asUserId(id)
  await memberFacts(o.store).create({
    id: user,
    displayName: id,
    email: null,
    role: 'member',
    createdAt: new Date().toISOString(),
    disabledAt: null,
  })
  return user
}

const grant = (issueId: string, grantee: string) => ({
  resourceKind: 'issue' as const,
  resourceId: issueId,
  grantee: asUserId(grantee),
  verb: 'write' as const,
  owner: firstAdminMemberId(),
  visibility: 'personal' as const,
  createdAt: new Date().toISOString(),
  actorKind: 'user' as const,
  actorId: firstAdminMemberId(),
  onBehalfOf: firstAdminMemberId(),
})

describe('the cases cover every effect-record issue command', () => {
  it('one case per command, none in the direct-write census, its route on effects.create', () => {
    expect(Object.keys(CASES).sort()).toEqual([...ISSUE_EFFECT_RECORD_COMMANDS].sort())
    const procedures = appRouter._def.procedures as unknown as Record<string, AnyProcedure>
    for (const name of ISSUE_EFFECT_RECORD_COMMANDS) {
      expect(Object.hasOwn(DIRECT_WRITES, `issues.${name}`), name).toBe(false)
      expect(procedures[`issues.${name}`]?._def.meta as RouteMeta, name).toEqual({
        registration: 'effects.create',
        path: 'sync',
      })
    }
    expect(Object.keys(DIRECT_WRITES).filter((name) => name.startsWith('issues.'))).toEqual([])
  })
})

// A cleanup and a git action are machine commands with no server executor to watch: their
// records are covered by their own suites (`worktree-removal-commands.test.ts`,
// `issue-git-commands.test.ts`, POD-8067).
describe.each(
  Object.keys(CASES).filter((name) => name !== 'cleanup' && name !== 'action'),
)('issues.%s on sync.submit', (name) => {
  it('provenance, the receipt at the head, and a replay runs nothing', async () => {
    const o = await makeOracle()
    const issue = await newIssue(o, `${name} on path`)
    const effectId = mintDeviceId('eff_')
    const env = recordEnvelope(name, issue.id, effectId, `m-${name}-path`)
    const executor = o.reg.modules.effects?.executors.get(CASES[name]?.kind as string)
    const run = vi.spyOn(executor as NonNullable<typeof executor>, 'run')

    const reply = appliedReply(await submit(o, env))
    expect(reply.replayed).not.toBe(true)
    const rows = await rowsOf(o, env.mutationId)
    const record = rows.filter((row) => row.entityId === effectId)
    expect(record.length).toBeGreaterThan(0)
    for (const row of record) expect(row.causationId).toBe(env.mutationId)
    const newest = Math.max(...record.map((row) => row.seq))
    expect(reply.receipt.seq).toBeGreaterThanOrEqual(newest)
    expect(reply.receipt.seq).toBeLessThanOrEqual(await head(o))

    const first = await settled(o, effectId)
    expect(first?.attempts).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    const written = (await rowsOf(o, env.mutationId)).length

    const replay = appliedReply(await submit(o, env))
    expect(replay.replayed).toBe(true)
    expect(JSON.stringify(replay.result ?? null)).toBe(JSON.stringify(reply.result ?? null))
    await settledEffects(o.store, o.reg.modules.effects?.runner)
    expect(run).toHaveBeenCalledTimes(1)
    expect((await o.store.effects.get(effectId))?.attempts).toBe(1)
    expect((await rowsOf(o, env.mutationId)).length).toBe(written)
  })

  it('shared-task admission and replay do not depend on issue grant edges', async () => {
    const o = await makeOracle()
    const issue = await newIssue(o, `${name} shared`)
    const user = await member(o, `usr_member_${name}_6603`)
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member')
    const asMember = (env: SyncSubmitInput) =>
      o.reg.modules.syncWrite.submit(env, principal, 'trpc')
    const executor = o.reg.modules.effects?.executors.get(CASES[name]?.kind as string)
    const run = vi.spyOn(executor as NonNullable<typeof executor>, 'run')

    // Workspace tasks are shared; a grant is neither needed nor a second gate.
    const before = recordEnvelope(name, issue.id, mintDeviceId('eff_'), `m-${name}-0`)
    appliedReply(await asMember(before))
    await settledEffects(o.store, o.reg.modules.effects?.runner)
    expect(run).toHaveBeenCalledTimes(1)

    await o.store.grants.upsert(grant(issue.id, user))
    const granted = recordEnvelope(name, issue.id, mintDeviceId('eff_'), `m-${name}-1`)
    appliedReply(await asMember(granted))
    await settledEffects(o.store, o.reg.modules.effects?.runner)
    expect(run).toHaveBeenCalledTimes(2)

    await o.store.grants.remove('issue', issue.id, user, 'write')
    const replay = appliedReply(await asMember(granted))
    expect(replay.replayed).toBe(true)
    await settledEffects(o.store, o.reg.modules.effects?.runner)
    expect(run).toHaveBeenCalledTimes(2)

    const fresh = recordEnvelope(name, issue.id, mintDeviceId('eff_'), `m-${name}-2`)
    appliedReply(await asMember(fresh))
    await settledEffects(o.store, o.reg.modules.effects?.runner)
    expect(run).toHaveBeenCalledTimes(3)

    // Shared does not mean arbitrary: an absent task is refused before creation.
    const missingId = mintDeviceId('eff_')
    const missing = await asMember(recordEnvelope(name, 'missing-task', missingId, `m-${name}-3`))
    if (name === 'answerQuestion') {
      // This adapter targets the asking session, not the shared task. Its
      // handler resolves that session; an absent task must settle without delivery.
      appliedReply(missing)
      expect(await settled(o, missingId)).toMatchObject({
        status: 'failed',
        error: { code: 'NOT_FOUND', message: 'unknown issue missing-task' },
      })
      expect(run).toHaveBeenCalledTimes(4)
    } else {
      expect(missing).toMatchObject({ outcome: 'rejected', refusal: { kind: 'target-not-found' } })
      expect(await o.store.effects.get(missingId)).toBeUndefined()
      expect(run).toHaveBeenCalledTimes(3)
    }
  })
})

describe('issues.cleanup as a machine command', () => {
  it('keeps provenance and the receipt while an offline machine waits; replay creates one command', async () => {
    const o = await makeOracle()
    await o.store.repos.addRepo('/r', OFFLINE)
    const issue = await newIssue(o, 'Cleanup waits')
    await o.reg.issues.crud.update(w(o), issue.id, { machineId: OFFLINE, stage: 'done' })
    const id = mintDeviceId('eff_')
    const env = recordEnvelope('cleanup', issue.id, id, 'cleanup-durable')
    const first = appliedReply(await submit(o, env))
    const command = await getMachineCommand(o.store, `effect:${id}`)
    expect(command).toMatchObject({
      kind: 'issue.cleanup',
      state: 'waiting',
      handedOver: false,
      onBehalfOf: firstAdminMemberId(),
    })
    const changes = (await rowsOf(o, env.mutationId)).filter((row) => row.entityId === id)
    expect(changes.length).toBeGreaterThan(0)
    expect(changes.every((row) => row.causationId === env.mutationId)).toBe(true)
    expect(first.receipt.seq).toBeGreaterThanOrEqual(Math.max(...changes.map((row) => row.seq)))
    expect(appliedReply(await submit(o, env)).replayed).toBe(true)
    expect(
      (await o.store.machineCommands.openOfKind(OFFLINE, 'issue.cleanup')).map((row) => row.id),
    ).toEqual([command!.id])
    expect(o.reg.modules.effects?.executors.get('issue.cleanup')).toBeUndefined()
  })

  it('accepts a shared issue for a member without a grant edge', async () => {
    const o = await makeOracle()
    const issue = await newIssue(o, 'Shared cleanup')
    await o.reg.issues.crud.update(w(o), issue.id, { stage: 'done' })
    const user = await member(o, 'usr_cleanup_member')
    await o.store.grants.upsert({
      ...grant(o.machineId, user),
      resourceKind: 'machine',
      verb: 'use',
    })
    const id = mintDeviceId('eff_')
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member')
    appliedReply(
      await o.reg.modules.syncWrite.submit(
        recordEnvelope('cleanup', issue.id, id, 'cleanup-member'),
        principal,
        'trpc',
      ),
    )
    expect(await getMachineCommand(o.store, `effect:${id}`)).toMatchObject({
      onBehalfOf: user,
      kind: 'issue.cleanup',
    })
  })
})

describe('with no daemon to run it, the old command takes the record path and the work decides', () => {
  const pinnedAway = async (o: Oracle, title: string, started: boolean) => {
    const issue = started
      ? await newIssue(o, title)
      : await o.reg.issues.crud.create(w(o), { repoPath: '/r', title, startNow: false })
    await o.reg.issues.crud.update(w(o), issue.id, { machineId: OFFLINE })
    return issue
  }

  /** The record path taken, its record settled: none is left active on the issue. */
  const recordPath = (o: Oracle) => {
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    return async (name: keyof typeof CASES, issueId: string, records = 1) => {
      expect(entry.mock.calls.map(([input]) => input.command)).toEqual(
        Array(records).fill('effects.create'),
      )
      expect(
        await o.store.effects.newestOnTarget(
          CASES[name]?.kind as string,
          { kind: 'issue', id: issueId },
          'active',
        ),
      ).toBeUndefined()
    }
  }

  /** The record path and the work, watched: neither may run. */
  const watch = (o: Oracle) => {
    const workflow = o.reg.issues.gitWorkflow
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const work = [
      vi.spyOn(workflow, 'start'),
      vi.spyOn(workflow, 'addSession'),
      vi.spyOn(workflow, 'addShell'),
      vi.spyOn(workflow, 'cleanup'),
    ]
    return async (name: keyof typeof CASES, issueId: string) => {
      expect(entry).not.toHaveBeenCalled()
      for (const spy of work) expect(spy).not.toHaveBeenCalled()
      expect(
        await o.store.effects.newestOnTarget(
          CASES[name]?.kind as string,
          { kind: 'issue', id: issueId },
          'active',
        ),
      ).toBeUndefined()
    }
  }

  const closeIt = async (o: Oracle, id: string) =>
    await o.reg.issues.crud.update(w(o), id, { stage: 'done', closedReason: 'done' })

  it.each([
    'start',
    'addSession',
  ] as const)('%s of an agent on a machine that never advertised a driver: refused on the record path, naming the machine', async (name) => {
    const o = await makeOracle()
    const issue = await pinnedAway(o, `${name} away`, true)
    const recorded = recordPath(o)

    // It answers at once with its record (POD-8365), which ends with the refusal.
    const answer = (await o.callAtOnce.issues[name]({ id: issue.id })) as unknown as {
      effectId: string
    }

    expect(await endOfStart(o.reg, answer.effectId)).toMatchObject({
      status: 'failed',
      error: {
        code: 'PRECONDITION_FAILED',
        message: expect.stringContaining(`machine ${OFFLINE} has no advertised`),
      },
    })
    await recorded(name, issue.id)
  })

  it('addShell needs no driver: accepted on the record path', async () => {
    const o = await makeOracle()
    const issue = await pinnedAway(o, 'addShell away', true)
    const recorded = recordPath(o)

    expect(await o.call.issues.addShell({ id: issue.id })).toMatchObject({ id: issue.id })
    await recorded('addShell', issue.id)
  })

  it('creates a session on no machine but the pinned one: a refused start none, a shell one there', async () => {
    const o = await makeOracle()
    const issue = await pinnedAway(o, 'nowhere else', true)
    const all = async () => await o.store.sessions.sessionsUnderPath('/')
    const before = new Set((await all()).map((row) => row.id))
    const created = async () =>
      (await all())
        .filter((row) => !before.has(row.id))
        .map((row) => ({ agentKind: row.agentKind, machineId: row.machineId }))

    await expect(o.call.issues.start({ id: issue.id })).rejects.toThrow(
      `machine ${OFFLINE} has no advertised`,
    )
    expect(await created()).toEqual([])

    // The canary: an accepted command's session is seen, and it is on the pinned machine.
    await o.call.issues.addShell({ id: issue.id })
    expect(await created()).toEqual([{ agentKind: 'shell', machineId: OFFLINE }])
  })

  it('a start of an already-started issue stays a no-op: its projection', async () => {
    const o = await makeOracle()
    const issue = await pinnedAway(o, 'started away', true)
    const wt = (await o.reg.issues.reports.get(issue.id))?.worktreePath as string
    await o.reg.modules.sessions.createSession({ cwd: wt, agentKind: 'shell', issueId: issue.id })
    const recorded = recordPath(o)

    const answer = await o.call.issues.start({ id: issue.id })

    expect(answer).toMatchObject({ id: issue.id, worktreePath: wt })
    await recorded('start', issue.id)
    // An explicit model asks for what the no-op will not do: refused, as always.
    await expect(o.call.issues.start({ id: issue.id, defaultModel: 'opus' })).rejects.toThrow(
      'is already started',
    )
  })

  it("a cleanup with nothing to do answers its own `ok: false`, not the machine's", async () => {
    const o = await makeOracle()
    const open = await pinnedAway(o, 'open away', true)
    const bare = await pinnedAway(o, 'bare away', false)
    await closeIt(o, bare.id)
    const nothingRan = watch(o)

    expect(await o.call.issues.cleanup({ id: open.id })).toMatchObject({
      ok: false,
      output: expect.stringContaining('is still open'),
      issue: { id: open.id },
    })
    expect(await o.call.issues.cleanup({ id: bare.id })).toMatchObject({
      ok: false,
      output: expect.stringContaining('nothing to clean up'),
    })
    await nothingRan('cleanup', open.id)
    await nothingRan('cleanup', bare.id)
  })

  it("a session on an issue never started answers the command's own refusal first", async () => {
    const o = await makeOracle()
    const issue = await pinnedAway(o, 'not started away', false)
    const recorded = recordPath(o)
    await expect(o.call.issues.addSession({ id: issue.id })).rejects.toThrow('issue not started')
    await expect(o.call.issues.addShell({ id: issue.id })).rejects.toThrow('issue not started')
    await recorded('addSession', issue.id, 2)
  })

  it('a stop needs no daemon: it takes the record path', async () => {
    const o = await makeOracle()
    // Never started: no worktree to free on the machine that is away.
    const issue = await pinnedAway(o, 'stop away', false)
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    await o.call.issues.stop({ id: issue.id })
    expect(entry.mock.calls[0]?.[0].command).toBe('effects.create')
  })
})
