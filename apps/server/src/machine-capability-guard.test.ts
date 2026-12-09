/**
 * THE GUARD IS AT THE ACTION, NOT THE PICKER (POD-2700).
 *
 * The reported failure was a repo screen pinned to the server-only coordinator.
 * Filtering the dropdown fixes the screen; it does not fix the hole, because a
 * stale tab, a CLI, or a raw tRPC call reaches the same RPC with the same
 * machine id and the row lands anyway. So these tests call the actions
 * DIRECTLY, with a machine that structurally cannot do the job, and assert both
 * halves of the evidence standard:
 *
 *   1. it refuses, and
 *   2. it refuses FOR THAT REASON — the message names the machine and says it
 *      runs no daemon, rather than dying of some incidental error that would
 *      also fail on a perfectly capable machine.
 *
 * The second half is the one worth writing down. A test that only asserts
 * `rejects` passes just as happily when the guard is deleted and the call dies
 * of "no daemon answered" 35 seconds later, which is precisely the confusing
 * failure this work replaces.
 */
import { asMachineId, firstAdminMemberId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import { RepoRegistry } from './repo-registry'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { probeStatements } from './store/executor/statement-probe'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { openTestStore } from './test-support/open-test-store'

/**
 * A fleet with exactly the shape of the sandbox that broke: a coordinator that
 * runs the server and no daemon, and one ordinary machine that runs a daemon.
 */
async function fleet() {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  // The coordinator row, stamped `server` by boot exactly as production does.
  const coordinator = asMachineId(await registry.modules.machines.ensureHostMachine('source'))
  await store.machines.upsertMachine({
    id: 'laptop',
    name: 'mango',
    hostname: 'mango.local',
    tokenHash: 'h',
    ownerUserId: firstAdminMemberId(),
    // Enrollment assigns agent execution; the durable `daemon` component is that
    // assignment (a bare upsert defaults to no components at all).
    assignment: { server: false, agentExecution: true },
  })
  const laptop = asMachineId('laptop')
  // A daemon attaching is what records the durable `daemon` component.
  // Held so a test can drop exactly this socket: `detach` ignores a send that is
  // not the registered one (a superseded socket must not evict a fresh one).
  const laptopMessages: ControlMessage[] = []
  const laptopSocket = (message: ControlMessage): void => {
    laptopMessages.push(message)
  }
  await registry.gateway.attachDaemon(laptop, laptopSocket, [CAP_MACHINE_QUERIES_V1])
  vi.spyOn(registry.modules.rpc, 'scanRepos').mockResolvedValue({
    repositories: [],
    diagnostics: [],
  })
  const repos = new RepoRegistry(registry, store)

  return {
    registry,
    repos,
    coordinator,
    laptop,
    laptopMessages,
    /** Take the laptop's daemon offline WITHOUT retracting its component. */
    dropLaptopDaemon: (): void => {
      registry.modules.machines.detach(laptop, laptopSocket)
    },
    call: appRouter.createCaller({
      registry,
      repos,
      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    }),
  }
}

/** The refusal must name the machine AND the axis — see the header. */
function expectNoDaemonRefusal(error: unknown, name: string): void {
  const message = error instanceof Error ? error.message : String(error)
  expect(message).toContain(name)
  expect(message).toContain('runs no Podium daemon')
}

describe('the component fact', () => {
  it('marks the coordinator server-only and the daemon host repo-capable', async () => {
    const { call, coordinator, laptop } = await fleet()
    const machines = await call.machines.list()
    expect(machines.find((m) => m.id === coordinator)?.components).toEqual(['server'])
    expect(machines.find((m) => m.id === laptop)?.components).toEqual(['daemon'])
  })

  it('an explicit agent assignment adds daemon capability and attachment preserves it', async () => {
    const { registry, coordinator } = await fleet()
    await registry.sessionStore.machines.addMachineComponent(coordinator, 'daemon')
    await registry.gateway.attachDaemon(coordinator, () => {})
    const machine = (await registry.modules.machines.listMachines()).find(
      (m) => m.id === coordinator,
    )
    expect(machine?.components).toEqual(['server', 'daemon'])
    // And it is then perfectly able to host a repo — the fact is about the box,
    // not about being the coordinator.
    await expect(
      registry.modules.machines.requireRepoHostStructure(coordinator),
    ).resolves.toBeUndefined()
  })
})

describe('repo actions refuse a machine that runs no daemon', () => {
  it('repos.add refuses the coordinator, and says why', async () => {
    const { call, coordinator } = await fleet()
    await expect(call.repos.add({ path: '/work/project', machineId: coordinator })).rejects.toThrow(
      /runs no Podium daemon/,
    )
    try {
      await call.repos.add({
        path: '/work/project',
        machineId: coordinator,
      })
      expect.unreachable('repos.add accepted the server-only coordinator')
    } catch (error) {
      expectNoDaemonRefusal(error, 'source')
    }
  })

  it('repos.add still accepts a machine that runs a daemon, ONLINE OR NOT', async () => {
    const { call, laptop, registry, dropLaptopDaemon } = await fleet()
    await call.repos.add({ path: '/work/project', machineId: laptop })
    expect(await registry.sessionStore.repos.listRepoPaths(laptop)).toContain('/work/project')
    // The gate that matters is DURABLE, not live: dropping the socket must not
    // retract a repo host, or "offline" and "incapable" have been collapsed again.
    dropLaptopDaemon()
    expect(registry.modules.machines.hasDaemon(laptop)).toBe(false)
    await call.repos.add({ path: '/home/mgw/src/other', machineId: laptop })
    expect(await registry.sessionStore.repos.listRepoPaths(laptop)).toContain('/home/mgw/src/other')
  })

  it('repos.addMany reports the refusal per path rather than swallowing it', async () => {
    const { call, coordinator } = await fleet()
    const result = await call.repos.addMany({ paths: ['/a/one', '/a/two'], machineId: coordinator })
    expect(result.failed).toHaveLength(2)
    expectNoDaemonRefusal(new Error(result.failed[0]?.message ?? ''), 'source')
  })

  it('dir.browse refuses the coordinator at once instead of timing out on a daemon that is not there', async () => {
    const { call, coordinator, registry } = await fleet()
    const send = vi.spyOn(registry.modules.machines, 'toMachine')
    const result = await call.machineQueries.ask({
      machineId: coordinator,
      kind: 'dir.browse',
      request: {},
    })
    // The member's `use` is asked first (POD-8022), as machine commands ask it; the server-only
    // coordinator is not a machine the operator holds `use` of, so it is refused before any
    // machine fact is read.
    // The no-daemon words for a usable machine are pinned in machine-queries/service.test.ts.
    expect(result).toMatchObject({
      ok: false,
      reason: 'forbidden',
      message: `you do not have access to browse directories on machine '${coordinator}'`,
    })
    expect(send).not.toHaveBeenCalled()
  })
})

/** Wait until a quiet 100 ms passes with no statement on the store. */
async function settleAttach(registry: SessionRegistry): Promise<void> {
  let last = performance.now()
  const stop = probeStatements(registry.sessionStore as never, () => {
    last = performance.now()
  })
  try {
    while (performance.now() - last < 100) await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    stop()
  }
}

/** The one frame a machine query sends, found among what the laptop received. */
function sentQuery(messages: readonly ControlMessage[]) {
  const frame = messages.find((message) => message.type === 'machineQuery')
  if (frame?.type !== 'machineQuery') throw new Error('the named machine was not asked')
  return frame
}

describe('folder browsing is the dir.browse machine query (POD-8022)', () => {
  it.each([
    undefined,
    {},
    { kind: 'dir.browse', request: { path: '/work/projects' } },
  ])('rejects input without machineId before any machine lookup or send: %j', async (input) => {
    const { call, registry } = await fleet()
    const capabilityRejection = vi.spyOn(registry.modules.machines, 'capabilityRejection')
    const send = vi.spyOn(registry.modules.machines, 'toMachine')
    // A cached client or a raw request can omit fields the current types require.
    await expect(call.machineQueries.ask(input as never)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: { name: 'ZodError' },
    })
    expect(capabilityRejection).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    {},
    { path: '/work/projects', includeHidden: true },
    { path: '~', includeHidden: false },
  ])('gets the listing from the named machine with the requested options: %j', async (request) => {
    const { call, registry, laptop, laptopMessages } = await fleet()
    const listing = {
      path: '/work/projects',
      homePath: '/work',
      parentPath: '/work',
      entries: [{ name: 'project', path: '/work/projects/project', isRepo: true }],
      isRepo: false,
    }
    const asked = call.machineQueries.ask({ machineId: laptop, kind: 'dir.browse', request })
    await expect.poll(() => laptopMessages.some((m) => m.type === 'machineQuery')).toBe(true)
    const frame = sentQuery(laptopMessages)
    expect(frame).toEqual({
      type: 'machineQuery',
      id: expect.any(String),
      kind: 'dir.browse',
      request,
      timeoutMs: 20_000,
    })
    await registry.gateway.routeDaemonFrame(laptop, {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: true,
      answer: listing,
    })
    await expect(asked).resolves.toEqual({ ok: true, answer: listing })
    expect(registry.modules.machineQueries.inFlight).toBe(0)
  })

  it('answers the daemon failure with its own sentence', async () => {
    const { call, registry, laptop, laptopMessages } = await fleet()
    const asked = call.machineQueries.ask({ machineId: laptop, kind: 'dir.browse', request: {} })
    await expect.poll(() => laptopMessages.some((m) => m.type === 'machineQuery')).toBe(true)
    await registry.gateway.routeDaemonFrame(laptop, {
      type: 'machineQueryAnswer',
      id: sentQuery(laptopMessages).id,
      ok: false,
      reason: 'failed',
      message: 'could not open directory',
    })
    await expect(asked).resolves.toEqual({
      ok: false,
      reason: 'failed',
      message: 'could not open directory',
    })
  })

  it('refuses at once, never queued, when the machine has no link', async () => {
    const { call, laptop, laptopMessages, dropLaptopDaemon } = await fleet()
    dropLaptopDaemon()
    const result = await call.machineQueries.ask({
      machineId: laptop,
      kind: 'dir.browse',
      request: {},
    })
    expect(result).toMatchObject({ ok: false, reason: 'machine-offline' })
    expect(laptopMessages.some((m) => m.type === 'machineQuery')).toBe(false)
  })

  it('an offline machine is refused within 200 ms, and its daemon connecting later gets no query', async () => {
    const { call, registry, laptop, dropLaptopDaemon } = await fleet()
    dropLaptopDaemon()
    const started = performance.now()
    const result = await call.machineQueries.ask({
      machineId: laptop,
      kind: 'dir.browse',
      request: {},
    })
    expect(performance.now() - started).toBeLessThan(200)
    expect(result).toMatchObject({ ok: false, reason: 'machine-offline' })
    expect(registry.modules.machineQueries.inFlight).toBe(0)
    const later: ControlMessage[] = []
    await registry.gateway.attachDaemon(laptop, (m) => later.push(m), [CAP_MACHINE_QUERIES_V1])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(later.some((m) => m.type === 'machineQuery')).toBe(false)
  })

  it.each([
    'dir.browse',
    'file.read',
    'file.list',
  ] as const)('a successful %s asks without writing a server statement', async (kind) => {
    const { call, registry, laptop, laptopMessages } = await fleet()
    await registry.sessionStore.repos.addRepo('/work', laptop)
    // The attach in `fleet()` records availability after it returns; let that land first.
    await settleAttach(registry)
    const writes: string[] = []
    const stop = probeStatements(registry.sessionStore as never, (observation) => {
      // The raw seam declares no intent; a select there is still a read.
      if (observation.intent === 'read') return
      if (observation.intent === 'undeclared' && /^\s*select\b/i.test(observation.sql)) return
      writes.push(observation.sql)
    })
    try {
      const request =
        kind === 'file.read'
          ? { root: '/work', path: '/work/a' }
          : kind === 'file.list'
            ? { root: '/work' }
            : {}
      const asked = call.machineQueries.ask({ machineId: laptop, kind, request })
      await expect.poll(() => laptopMessages.some((m) => m.type === 'machineQuery')).toBe(true)
      await registry.gateway.routeDaemonFrame(laptop, {
        type: 'machineQueryAnswer',
        id: sentQuery(laptopMessages).id,
        ok: true,
        answer:
          kind === 'file.read'
            ? { ok: true, path: '/work/a', content: 'hello' }
            : kind === 'file.list'
              ? { ok: true, path: '/work', entries: [] }
              : { path: '/work', homePath: '/work', parentPath: '/', entries: [] },
      })
      await expect(asked).resolves.toMatchObject({ ok: true })
    } finally {
      stop()
    }
    // Joined, so a failure names the statements.
    expect(writes.join('\n')).toBe('')
  })

  it('refuses a link that did not accept machine queries as too old', async () => {
    const { call, registry, laptop } = await fleet()
    await registry.gateway.attachDaemon(laptop, () => {}, [])
    const result = await call.machineQueries.ask({
      machineId: laptop,
      kind: 'dir.browse',
      request: {},
    })
    expect(result).toMatchObject({ ok: false, reason: 'machine-too-old' })
  })

  it('ends the query link-lost when its link closes', async () => {
    const { call, laptop, laptopMessages, dropLaptopDaemon } = await fleet()
    const asked = call.machineQueries.ask({ machineId: laptop, kind: 'dir.browse', request: {} })
    await expect.poll(() => laptopMessages.some((m) => m.type === 'machineQuery')).toBe(true)
    dropLaptopDaemon()
    await expect(asked).resolves.toMatchObject({ ok: false, reason: 'link-lost' })
  })

  it('refuses a kind the server does not define', async () => {
    const { call, laptop } = await fleet()
    await expect(
      call.machineQueries.ask({ machineId: laptop, kind: 'no.such', request: {} }),
    ).resolves.toMatchObject({ ok: false, reason: 'unknown-kind' })
  })
})

describe('inventory and model probes use machine queries', () => {
  const probes = [
    {
      kind: MACHINE_QUERY_KINDS.machineRefresh,
      request: { what: ['inventory'] },
      answer: { changed: false },
    },
    {
      kind: MACHINE_QUERY_KINDS.refreshModelCatalog,
      request: {},
      answer: { byAgent: { codex: [{ value: 'model', label: 'Model' }] } },
    },
  ]

  it.each(probes)('$kind.kind refuses offline at once with no command, job or write', async ({
    kind,
    request,
  }) => {
    const { call, registry, laptop, laptopMessages, dropLaptopDaemon } = await fleet()
    dropLaptopDaemon()
    await settleAttach(registry)
    const writes: string[] = []
    const stop = probeStatements(registry.sessionStore as never, (observation) => {
      if (observation.intent === 'read' || /^\s*select\b/i.test(observation.sql)) return
      writes.push(observation.sql)
    })
    try {
      const started = performance.now()
      await expect(
        call.machineQueries.ask({ machineId: laptop, kind: kind.kind, request }),
      ).resolves.toMatchObject({ ok: false, reason: 'machine-offline' })
      expect(performance.now() - started).toBeLessThan(200)
    } finally {
      stop()
    }
    expect(writes.join('\n')).toBe('')
    expect(registry.modules.machineQueries.inFlight).toBe(0)
    const later: ControlMessage[] = []
    await registry.gateway.attachDaemon(laptop, (frame) => later.push(frame), [
      CAP_MACHINE_QUERIES_V1,
    ])
    expect(
      later.some((frame) => frame.type === 'machineQuery' || frame.type === 'machineCommand'),
    ).toBe(false)
    expect(laptopMessages.some((frame) => frame.type === 'machineQuery')).toBe(false)
    await registry.dispose()
  })

  it('a restart drops an in-flight inventory query and a new ask succeeds without replay', async () => {
    const { call, registry, laptop, laptopMessages } = await fleet()
    const input = {
      machineId: laptop,
      kind: MACHINE_QUERY_KINDS.machineRefresh.kind,
      request: { what: ['inventory'] },
    }
    const pending = call.machineQueries.ask(input)
    const refused = expect(pending).resolves.toMatchObject({ ok: false, reason: 'link-lost' })
    await expect
      .poll(() => laptopMessages.some((frame) => frame.type === 'machineQuery'))
      .toBe(true)
    await registry.dispose()
    await refused
    const second = await SessionRegistry.create(registry.sessionStore, undefined, {
      instanceId: 'default',
    })
    const frames: ControlMessage[] = []
    await second.gateway.attachDaemon(laptop, (frame) => frames.push(frame), [
      CAP_MACHINE_QUERIES_V1,
    ])
    expect(
      frames.some((frame) => frame.type === 'machineQuery' || frame.type === 'machineCommand'),
    ).toBe(false)
    const secondCall = appRouter.createCaller({
      registry: second,
      repos: new RepoRegistry(second, second.sessionStore),
      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })
    const again = secondCall.machineQueries.ask(input)
    await expect.poll(() => frames.some((frame) => frame.type === 'machineQuery')).toBe(true)
    await second.gateway.routeDaemonFrame(laptop, {
      type: 'machineQueryAnswer',
      id: sentQuery(frames).id,
      ok: true,
      answer: { changed: false },
    })
    await expect(again).resolves.toEqual({ ok: true, answer: { changed: false } })
    await second.dispose()
  })

  it.each(probes)('$kind.kind returns the typed answer with zero write statements', async ({
    kind,
    request,
    answer,
  }) => {
    const { call, registry, laptop, laptopMessages } = await fleet()
    await settleAttach(registry)
    const writes: string[] = []
    const stop = probeStatements(registry.sessionStore as never, (observation) => {
      if (observation.intent === 'read' || /^\s*select\b/i.test(observation.sql)) return
      writes.push(observation.sql)
    })
    try {
      const pending = call.machineQueries.ask({ machineId: laptop, kind: kind.kind, request })
      await expect
        .poll(() => laptopMessages.some((frame) => frame.type === 'machineQuery'))
        .toBe(true)
      const frame = sentQuery(laptopMessages)
      expect(frame).toMatchObject({ kind: kind.kind, request })
      await registry.gateway.routeDaemonFrame(laptop, {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer,
      })
      await expect(pending).resolves.toEqual({ ok: true, answer })
      expect(registry.modules.machineQueries.inFlight).toBe(0)
    } finally {
      stop()
    }
    expect(writes.join('\n')).toBe('')
    await registry.dispose()
  })
})

describe('issue homing refuses a machine that can never hold the worktree', () => {
  it('issues.create refuses to home an issue on the coordinator', async () => {
    const { registry, coordinator, repos } = await fleet()
    await repos.add(repos.serverWriter, '/work/project', asMachineId('laptop'))
    await expect(
      registry.modules.issues.crud.create(registry.modules.issues.reports.store.serverWriter, {
        title: 'homed wrongly',
        repoPath: '/work/project',
        machineId: coordinator,
        startNow: false,
      }),
    ).rejects.toThrow(/runs no Podium daemon/)
  })
})

describe('offline is not incapable', () => {
  it('an offline daemon host is refused for a LIVE action with different words', async () => {
    try {
      vi.useFakeTimers()
      const { registry, laptop, coordinator, dropLaptopDaemon } = await fleet()
      dropLaptopDaemon()
      vi.advanceTimersByTime(30_001)
      const machines = registry.modules.machines
      // Same requirement, same call, two machines — and two different sentences.
      let offlineMessage = ''
      let incapableMessage = ''
      try {
        await machines.requireRepoHost(laptop)
      } catch (e) {
        offlineMessage = e instanceof Error ? e.message : String(e)
      }
      try {
        await machines.requireRepoHost(coordinator)
      } catch (e) {
        incapableMessage = e instanceof Error ? e.message : String(e)
      }
      expect(offlineMessage).toContain('offline')
      expect(offlineMessage).not.toContain('runs no Podium daemon')
      expect(incapableMessage).toContain('runs no Podium daemon')
      expect(incapableMessage).not.toContain('offline')
    } finally {
      vi.useRealTimers()
    }
  })
})
