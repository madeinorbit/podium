import { askMachine } from '@podium/client-core/machine-queries'
/** Release witnesses added after the owning tasks: actual caller/root resolution
 * for MU-08, disabled module callers, and MU-30 on a machine shared both ways. */
import {
  asIssueId,
  asMachineId,
  asMutationId,
  asSessionId,
  mintDeviceId,
  resolveMachinePath,
  type UsageBucketWire,
  type UsageSourceWire,
} from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { endCommandAsMachine } from './test-support/machine-command-end'
import { seedSessionRow } from './test-support/session-row-seed'
import {
  MEMBERS,
  REPO_PATH,
  startTwoMemberInstance,
  type TwoMemberInstance,
} from './test-support/two-member-instance'

let f: TwoMemberInstance
beforeAll(async () => {
  f = await startTwoMemberInstance()
}, 60_000)
afterAll(async () => await f?.close())
afterEach(() => vi.restoreAllMocks())
const registry = () => f.handle.registry

/**
 * `machineId` answers `usage.read` with `usage` (POD-8163). The usage summary asks the first
 * agent machine with a live link that the machine rows list, so `machineId` is listed first;
 * every other query is asked as before.
 */
function answerUsageFrom(
  machineId: string,
  usage: { hostname: string; buckets: UsageBucketWire[]; sources?: UsageSourceWire[] },
) {
  const machines = registry().sessionStore.machines
  const list = machines.listMachines.bind(machines)
  vi.spyOn(machines, 'listMachines').mockImplementation(async (...args) => {
    const all = await list(...args)
    return [
      ...all.filter((machine) => machine.id === machineId),
      ...all.filter((machine) => machine.id !== machineId),
    ]
  })
  const queries = registry().services.machineQueries
  const ask = queries.ask.bind(queries)
  return vi
    .spyOn(queries, 'ask')
    .mockImplementation((async (kind: { kind: string }, ...rest: unknown[]) =>
      kind.kind === MACHINE_QUERY_KINDS.usageRead.kind
        ? usage
        : await (ask as (...args: unknown[]) => Promise<unknown>)(kind, ...rest)) as never)
}

describe('direct file effects preserve private sessions and machine roots', () => {
  it('refuses foreign sessions, foreign machines and roots registered only elsewhere', async () => {
    const bob = (await f.as('bob')).trpc
    const store = registry().sessionStore
    await store.repos.addRepo('/alice-only-effect-root', f.machines.alice)
    const cases = [
      {
        target: { kind: 'session' as const, id: f.sessions.alice },
        input: { sessionId: f.sessions.alice, path: 'private.txt', content: 'foreign' },
      },
      {
        target: { kind: 'machine' as const, id: f.machines.alice },
        input: {
          machineId: f.machines.alice,
          root: REPO_PATH,
          path: 'private.txt',
          content: 'foreign',
        },
      },
      {
        target: { kind: 'machine' as const, id: f.machines.bob },
        input: {
          machineId: f.machines.bob,
          root: '/alice-only-effect-root',
          path: 'private.txt',
          content: 'foreign',
        },
      },
    ]
    for (const { target, input } of cases) {
      const id = mintDeviceId('eff_')
      const reply = await bob.sync.submit.mutate({
        mutationId: asMutationId(mintDeviceId('mut_')),
        command: 'effects.create',
        version: 1,
        input: { id, kind: 'file.write', target, input },
      })
      expect.soft(reply.outcome).toBe('rejected')
      expect.soft(await store.effects.get(id)).toBeUndefined()
      expect.soft(await store.machineCommands.get(`effect:${id}`)).toBeUndefined()
    }
  })

  it('permits Bob to save his own session through the same direct effect entry', async () => {
    const bob = (await f.as('bob')).trpc
    const id = mintDeviceId('eff_')
    const input = { sessionId: f.sessions.bob, path: 'own-effect.txt', content: 'Bob owns this' }
    const reply = await bob.sync.submit.mutate({
      mutationId: asMutationId(mintDeviceId('mut_')),
      command: 'effects.create',
      version: 1,
      input: { id, kind: 'file.write', target: { kind: 'session', id: f.sessions.bob }, input },
    })
    expect(reply.outcome).toBe('applied')
    const store = registry().sessionStore
    expect(await store.effects.get(id)).toMatchObject({
      createdBy: MEMBERS.bob.id,
      status: 'pending',
    })
    // The command for Bob's machine; the text is a staged file, not part of the body.
    const command = await store.machineCommands.get(`effect:${id}`)
    expect(command).toMatchObject({ machineId: f.machines.bob, kind: 'file.write' })
    expect(command!.bodyJson).not.toContain(input.content)
    expect(await store.machineCommandFiles.get(`effect:${id}`, 'text')).toMatchObject({
      size: input.content.length,
    })
  })
})

it('a disabled explicit owner cannot create a session through the module', async () => {
  const disabledSessionId = asSessionId('disabled-release-owner')
  const create = (ownerUserId: typeof MEMBERS.bob.id) =>
    registry().modules.sessions.createSession({
      ownerUserId,
      agentKind: 'shell',
      cwd: '/wt/release-owner-check',
      machineId: f.machines.bob,
      ...(ownerUserId === MEMBERS.carol.id ? { sessionId: disabledSessionId } : {}),
    })
  // An active explicit owner is still accepted on the same machine/path.
  await expect(create(MEMBERS.bob.id)).resolves.toHaveProperty('sessionId')
  const before = f.daemonFrames(f.machines.bob).filter((frame) => frame.type === 'spawn').length
  await expect(create(MEMBERS.carol.id)).rejects.toThrow(/disabled|active member/i)
  expect(await registry().sessionStore.sessions.getSession(disabledSessionId)).toBeUndefined()
  expect(f.daemonFrames(f.machines.bob).filter((frame) => frame.type === 'spawn')).toHaveLength(
    before,
  )
})

describe('MU-08: real raw-git and file routes resolve the actor and the checkout', () => {
  it('admin Alice cannot write Bob’s session; Bob’s session resolves to his cwd/machine', async () => {
    const alice = (await f.as('alice')).trpc
    const bob = (await f.as('bob')).trpc
    const input = { sessionId: f.sessions.bob, path: 'review.txt', content: 'hello' }
    await expect(alice.files.write.mutate(input)).rejects.toThrow(/not found/i)
    // A save is a `file.write` command for the session's machine; its text is not in the body.
    const writes = async (who: 'alice' | 'bob') =>
      await registry().sessionStore.machineCommands.openOfKind(f.machines[who], 'file.write')
    // Saves an earlier test of this file left open are not this one.
    const earlier = new Set((await writes('bob')).map((c) => c.id))
    const aliceBefore = await writes('alice')
    const pending = bob.files.write.mutate(input)
    const mine = async () => (await writes('bob')).filter((c) => !earlier.has(c.id))
    await vi.waitFor(async () => expect(await mine()).toHaveLength(1))
    const [command] = await mine()
    const session = await registry().sessionStore.sessions.getSession(f.sessions.bob)
    expect(JSON.parse(command!.bodyJson)).toEqual({
      sessionId: f.sessions.bob,
      cwd: session!.cwd,
      path: resolveMachinePath(session!.cwd, input.path),
      size: input.content.length,
    })
    expect(await writes('alice')).toEqual(aliceBefore)
    await endCommandAsMachine(registry().sessionStore, command!.id, {
      state: 'succeeded',
      result: { baseHash: '1:5' },
    })
    await expect(pending).resolves.toEqual({ ok: true, baseHash: '1:5' })
  })

  it('a use grantee can read git; unrelated members and unknown roots are refused', async () => {
    const alice = (await f.as('alice')).trpc
    const bob = (await f.as('bob')).trpc
    const request = { op: 'statusProbe' as const, cwd: REPO_PATH }
    const ask = () => askMachine(bob, MACHINE_QUERY_KINDS.gitRead, f.machines.alice, request)
    await expect(ask()).rejects.toThrow(/not found/i)
    await expect(
      askMachine(alice, MACHINE_QUERY_KINDS.gitRead, f.machines.alice, request),
    ).resolves.toMatchObject({ ok: true })
    await alice.machines.share.mutate({
      id: f.machines.alice,
      grantee: MEMBERS.bob.id,
      verb: 'use',
      acknowledgeSharedMachine: true,
    })
    try {
      await expect(ask()).resolves.toMatchObject({ ok: true })
      await expect(
        askMachine(bob, MACHINE_QUERY_KINDS.gitRead, f.machines.alice, {
          ...request,
          cwd: '/unregistered',
        }),
      ).rejects.toThrow(/known repository/i)
      await expect(
        askMachine(bob, MACHINE_QUERY_KINDS.gitRead, asMachineId('unknown'), request),
      ).rejects.toThrow(/not found/i)
      await expect(
        bob.files.write.mutate({ sessionId: f.sessions.alice, path: 'a', content: 'no' }),
      ).rejects.toThrow(/not found/i)
    } finally {
      await alice.machines.unshare.mutate({
        id: f.machines.alice,
        grantee: MEMBERS.bob.id,
        verb: 'use',
      })
    }
  })

  it('pins git and search to the named machine through authorization and dispatch', async () => {
    const bob = (await f.as('bob')).trpc
    const defaults = vi.spyOn(registry().modules.machines, 'defaultMachine')
    const root = '/bob-git-query-checkout'
    await registry().sessionStore.repos.addRepo(root, f.machines.bob)
    const before = f.daemonFrames(f.machines.alice).length
    expect(
      await askMachine(bob, MACHINE_QUERY_KINDS.gitRead, f.machines.bob, {
        op: 'statusProbe',
        cwd: root,
      }),
    ).toMatchObject({ ok: true })
    expect(
      await askMachine(bob, MACHINE_QUERY_KINDS.fileSearch, f.machines.bob, {
        cwd: root,
        query: '',
        limit: 5,
      }),
    ).toEqual({ paths: ['fixture.txt'] })
    expect(defaults).not.toHaveBeenCalled()
    expect(f.daemonFrames(f.machines.alice)).toHaveLength(before)
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.gitRead, f.machines.alice, { op: 'log', cwd: root }),
    ).rejects.toThrow(/not found/i)
  })
})

describe('MU-30: usage belongs to the run owner on a shared OS account', () => {
  const bucket = (model: string): UsageBucketWire => ({
    hour: new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString(),
    model,
    inputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    messages: 1,
  })

  it('shared task totals include both humans while session lines and hourly usage stay personal after reassignment', async () => {
    const alice = (await f.as('alice')).trpc
    const bob = (await f.as('bob')).trpc
    const task = (await alice.issues.create.mutate({
      repoPath: REPO_PATH,
      title: 'Shared accounting witness',
      startNow: false,
    })) as { id: string }
    const machineId = f.machines.alice
    await alice.machines.share.mutate({
      id: machineId,
      grantee: MEMBERS.bob.id,
      verb: 'use',
      acknowledgeSharedMachine: true,
    })
    const ids = { alice: f.sessions.alice, bob: f.sessions.bobOnAliceTask }
    const sources: Array<UsageSourceWire & { windowBuckets: UsageBucketWire[] }> = []
    for (const who of ['alice', 'bob'] as const) {
      const row = await registry().sessionStore.sessions.getSession(ids[who])
      if (!row) throw new Error('missing fixture session')
      const nativeId = `shared-accounting-${who}`
      const path = `/transcripts/${nativeId}.jsonl`
      await seedSessionRow(registry().sessionStore, fixtureWriteScope(), {
        ...row,
        machineId,
        issueId: asIssueId(task.id),
        resumeKind: 'claude-code',
        resumeValue: nativeId,
      })
      await registry().sessionStore.conversations.registry.ensure({
        machineId,
        nativeId,
        providerId: 'claude-code',
        path,
      })
      const b = bucket(`shared-${who}-model`)
      sources.push({
        path,
        harness: 'claude-code',
        scannedBytes: 1,
        firstTsMs: Date.now(),
        lastTsMs: Date.now(),
        models: [b],
        windowModels: [b],
        windowBuckets: [b],
      })
    }
    vi.spyOn(registry().modules.machines, 'defaultMachine').mockResolvedValue(machineId)
    answerUsageFrom(machineId, {
      hostname: machineId,
      buckets: sources.flatMap((source) => source.windowBuckets),
      sources,
    })
    try {
      for (const client of [alice, bob]) await client.usage.summary.query()
      for (const who of ['alice', 'bob'] as const) {
        const client = who === 'alice' ? alice : bob
        const costs = await client.cost.task.query({ issueId: task.id })
        expect(costs.own.models.map((model) => model.model).sort()).toEqual([
          'shared-alice-model',
          'shared-bob-model',
        ])
        expect(costs.sessions.map((session) => session.sessionId)).toEqual([ids[who]])
        const totals = JSON.stringify(costs.own)
        for (const privateValue of [
          MEMBERS.alice.id,
          MEMBERS.bob.id,
          ...sources.map((source) => source.path),
        ])
          expect(totals).not.toContain(privateValue)
      }
      await alice.issues.update.mutate({
        id: task.id,
        patch: { assignee: MEMBERS.bob.id },
      } as never)
      for (const who of ['alice', 'bob'] as const) {
        const client = who === 'alice' ? alice : bob
        expect((await client.usage.summary.query()).buckets.map((b) => b.model)).toEqual([
          `shared-${who}-model`,
        ])
        expect(
          (await client.cost.task.query({ issueId: task.id })).sessions.map(
            (session) => session.sessionId,
          ),
        ).toEqual([ids[who]])
      }
    } finally {
      await alice.machines.unshare.mutate({ id: machineId, grantee: MEMBERS.bob.id, verb: 'use' })
    }
  })

  it.each([
    'alice',
    'bob',
  ] as const)('both members see only their run usage on %s’s machine', async (host) => {
    const other = host === 'alice' ? 'bob' : 'alice'
    const machineId = f.machines[host]
    const hostClient = (await f.as(host)).trpc
    await hostClient.machines.share.mutate({
      id: machineId,
      grantee: MEMBERS[other].id,
      verb: 'use',
      acknowledgeSharedMachine: true,
    })
    vi.spyOn(registry().modules.machines, 'defaultMachine').mockResolvedValue(machineId)
    const sources: Array<UsageSourceWire & { windowBuckets: UsageBucketWire[] }> = []
    for (const who of ['alice', 'bob'] as const) {
      const sessionId = f.sessions[who]
      const row = await registry().sessionStore.sessions.getSession(sessionId)
      if (!row) throw new Error('missing fixture session')
      const nativeId = `${host}-${who}-usage`
      const path = `/transcripts/${nativeId}.jsonl`
      await seedSessionRow(registry().sessionStore, fixtureWriteScope(), {
        ...row,
        machineId,
        resumeKind: 'claude-code',
        resumeValue: nativeId,
      })
      await registry().sessionStore.conversations.registry.ensure({
        machineId,
        nativeId,
        providerId: 'claude-code',
        path,
      })
      const b = bucket(`${who}-only-model`)
      sources.push({
        path,
        harness: 'claude-code' as const,
        scannedBytes: 1,
        firstTsMs: Date.now(),
        lastTsMs: Date.now(),
        models: [b],
        windowModels: [b],
        windowBuckets: [b],
      })
    }
    // A native transcript with no Podium run owner must not be assigned to a grantee/custodian.
    sources.push({
      ...sources[0]!,
      path: '/transcripts/unattributed.jsonl',
      windowBuckets: [bucket('unattributed-model')],
    })
    const answering = answerUsageFrom(machineId, {
      hostname: machineId,
      buckets: sources.flatMap((source) => source.windowBuckets),
      sources,
    })
    try {
      for (const who of ['alice', 'bob'] as const) {
        const usage = await (await f.as(who)).trpc.usage.summary.query()
        expect(usage.buckets.map((b) => b.model)).toEqual([`${who}-only-model`])
        expect(usage).not.toHaveProperty('sources')
      }
      // The original owner still spends under their own identity after reassignment.
      await hostClient.issues.update.mutate({
        id: f.tasks[host],
        patch: { assignee: MEMBERS[other].id },
      } as never)
      expect((await hostClient.usage.summary.query()).buckets.map((b) => b.model)).toEqual([
        `${host}-only-model`,
      ])
    } finally {
      answering.mockRestore()
      await hostClient.machines.unshare.mutate({
        id: machineId,
        grantee: MEMBERS[other].id,
        verb: 'use',
      })
    }
  })

  it('an older daemon’s aggregate without source buckets is never disclosed on a multi-member instance', async () => {
    answerUsageFrom(f.machines.bob, {
      hostname: f.machines.bob,
      buckets: [bucket('another-person')],
    })
    vi.spyOn(registry().modules.machines, 'defaultMachine').mockResolvedValue(f.machines.bob)
    const response = await (await f.as('bob')).trpc.usage.summary
      .query()
      .catch((error: Error) => error.message)
    expect(response).toMatch(/upgrade.*daemon|daemon.*upgrade/i)
  })

  it('disabling the other member does not make their historical machine usage public', async () => {
    const store = registry().sessionStore
    await f.handle.identity.memberships.disable({
      memberId: MEMBERS.bob.id,
      actor: { memberId: MEMBERS.alice.id },
    })
    answerUsageFrom(f.machines.alice, {
      hostname: f.machines.alice,
      buckets: [bucket('disabled-bob-history')],
    })
    try {
      await expect((await f.as('alice')).trpc.usage.summary.query()).rejects.toThrow(
        /upgrade.*daemon|daemon.*upgrade/i,
      )
    } finally {
      await f.handle.identity.memberships.enable({
        memberId: MEMBERS.bob.id,
        actor: { memberId: MEMBERS.alice.id },
      })
    }
  })
})
