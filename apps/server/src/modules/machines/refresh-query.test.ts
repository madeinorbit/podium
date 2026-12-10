/** Inventory/model refresh queries: live answers, immediate offline refusal, and no saved work. */
import { asMachineId, firstAdminMemberId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { RepoRegistry } from '../../repo-registry'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { probeStatements } from '../../store/executor/statement-probe'
import { OPERATOR, permissiveFixturePrincipal } from '../../test-support/capabilities'
import { openTestStore } from '../../test-support/open-test-store'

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
  const actualQueryAsk = registry.modules.machineQueries.ask.bind(registry.modules.machineQueries)
  vi.spyOn(registry.modules.machineQueries, 'ask').mockImplementation(
    async (kind, machineId, request, options) =>
      kind.kind === 'checkout.scan'
        ? { repositories: [], diagnostics: [] }
        : await actualQueryAsk(kind, machineId, request, options),
  )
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

describe('inventory and model probes use machine queries', () => {
  const probes = [
    {
      kind: MACHINE_QUERY_KINDS.machineRefresh,
      request: { what: ['checkouts'] },
      answer: { changed: false },
    },
    {
      kind: MACHINE_QUERY_KINDS.machineRefresh,
      request: { what: ['inventory'] },
      answer: { changed: false },
    },
    {
      kind: MACHINE_QUERY_KINDS.machineRefresh,
      request: { what: ['models'] },
      answer: { changed: true },
    },
    {
      kind: MACHINE_QUERY_KINDS.machineRefresh,
      request: { what: ['quota'] },
      answer: { changed: false },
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
