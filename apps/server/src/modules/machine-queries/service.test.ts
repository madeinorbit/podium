/**
 * The machine query service (POD-8022) with the test kind `test.echo`, over fake links: the order
 * of `ask`, each refusal of the closed list, and that nothing outlives a query. The relay
 * (POD-8030) over a fake pipe and a fake `machine_links`: the asker's branch, the link holder's
 * side, and two services joined by an in-memory pipe. Live control (POD-8123): every test counts
 * the frames the machine got, under a time-out, a dropped link and a lost answer on each hop.
 */
import { asMachineId, asUserId, type MachineId } from '@podium/model'
import {
  MACHINE_QUERY_IN_FLIGHT_PER_MACHINE,
  MACHINE_QUERY_KINDS,
  machineQueryKind,
  TEST_CONTROL,
  TEST_ECHO_QUERY,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import '../fleet/dir-browse'
import '../checkouts/query'
import '../desktop/live-control'
import '../desktop/sign-ins'
import type { MachineLinkRow } from '../../store/machine-links'
import {
  configureWorkspaceRates,
  DEFAULT_WORKSPACE_RATES,
  resetWorkspaceRates,
  WorkspaceRateLimiter,
} from '../../workspace-rates'
import '../files/asset-query'
import '../files/machine-queries'
import '../git/queries'
import '../inference/codex-query'
import '../machines/login-queries'
import '../sandbox-git/setting'
import '../machines/refresh-query'
import '../machines/small-queries'
import '../memory/lake'
import '../sessions/context-reads'
import '../sessions/snapshot-query'
import '../sessions/transcript-read'
import '../usage-summary'
import {
  createMachineQueryKinds,
  type MayAskInput,
  machineQueryKinds,
  type ServerQueryKind,
} from './kinds'
import { PipeBroken, type RelayCall, type RelayResult } from './pipe'
import { MachineQueryRefused } from './refusal'
import {
  CONTROL_MAY_HAVE_HAPPENED,
  type HolderRead,
  MachineQueryService,
  type MachineQueryServiceDeps,
  RELAY_MARGIN_MS,
} from './service'

const LAPTOP = asMachineId('laptop')
const MEMBER = asUserId('user:ada')
const WORKSPACE = 'ws-1'
const SELF = 'holder-self'
const OTHER = 'holder-other'

/** A fake `machine_links`: one row per machine, released only where the holder matches. */
function fakeLinks(initial: readonly MachineLinkRow[] = []) {
  const rows = new Map<MachineId, MachineLinkRow>(initial.map((row) => [row.machineId, row]))
  return {
    rows,
    of: vi.fn(async (machineId: MachineId) => rows.get(machineId)),
    release: vi.fn(async (machineId: MachineId, holder: string) => {
      if (rows.get(machineId)?.holder === holder) rows.delete(machineId)
    }),
  }
}

const rowOf = (holder: string, address = `unix:/run/${holder}.sock`): MachineLinkRow => ({
  machineId: LAPTOP,
  holder,
  address,
  attachedAt: 1,
})

/** A fake pipe: every call is recorded and answered by `answer`. */
function fakePipe(
  answer: (call: RelayCall, signal: AbortSignal) => Promise<RelayResult> = async () => ({
    held: false,
  }),
) {
  const state = { private: true, answer }
  const calls: { address: string; call: RelayCall; signal: AbortSignal }[] = []
  return {
    state,
    calls,
    call: vi.fn(async (address: string, call: RelayCall, options: { signal: AbortSignal }) => {
      calls.push({ address, call, signal: options.signal })
      return await state.answer(call, options.signal)
    }),
    privateTo: vi.fn(() => state.private),
  }
}

const SECRET_QUERY = machineQueryKind({
  kind: 'test.secret',
  request: z.object({}),
  answer: z.object({ ok: z.boolean() }),
  timeoutMs: 1_000,
  askedBy: ['server'],
  secret: true,
})

/** A kind whose link must also have accepted a capability of its own (POD-8027). */
const GUARDED_QUERY = machineQueryKind({
  kind: 'test.guarded',
  request: z.object({}),
  answer: z.object({ ok: z.boolean() }),
  timeoutMs: 1_000,
  askedBy: ['server'],
  secret: true,
})

function harness(
  options: {
    mayAsk?: () => void
    rows?: readonly MachineLinkRow[]
    pipe?: ReturnType<typeof fakePipe>
    prepare?: Partial<ServerQueryKind<typeof TEST_ECHO_QUERY>>
    holderReads?: MachineQueryServiceDeps['holderReads']
    workspaceId?: string
  } = {},
) {
  const kinds = createMachineQueryKinds()
  kinds.define({ kind: TEST_ECHO_QUERY, mayAsk: options.mayAsk ?? (() => {}), ...options.prepare })
  kinds.define({ kind: SECRET_QUERY })
  kinds.define({ kind: GUARDED_QUERY, linkCapability: 'test.guard.v1' })
  kinds.define({ kind: TEST_CONTROL })
  const offers = new Set<string>()
  const links = new Map<MachineId, object>([[LAPTOP, { name: 'first link' }]])
  const supports = new Set<MachineId>([LAPTOP])
  const sent: { machineId: MachineId; message: ControlMessage }[] = []
  const unsafe = { reason: undefined as string | undefined }
  const linkRows = fakeLinks(options.rows)
  const pipe = options.pipe ?? fakePipe()
  const service = new MachineQueryService({
    store: {} as never,
    kinds,
    ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    link: (machineId) => links.get(machineId),
    linkSupports: (machineId) => supports.has(machineId),
    linkOffers: (machineId, capability) => supports.has(machineId) && offers.has(capability),
    send: (machineId, message) => {
      if (!links.has(machineId)) return false
      sent.push({ machineId, message })
      return true
    },
    links: linkRows,
    relay: { holder: SELF, workspaceId: WORKSPACE, pipe },
    secretLinkUnsafe: async () => unsafe.reason,
    access: {
      machines: {
        capabilityRejection: async () => undefined,
        machineName: async () => 'laptop',
      } as never,
      mayUseMachine: async () => true,
    },
    ...(options.holderReads ? { holderReads: options.holderReads } : {}),
  })
  const queries = () => sent.filter((s) => s.message.type === 'machineQuery')
  const lastQueryId = (): string => {
    const last = queries().at(-1)?.message
    if (last?.type !== 'machineQuery') throw new Error('nothing was asked')
    return last.id
  }
  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(MachineQueryRefused)
    return error as MachineQueryRefused
  }
  return {
    service,
    links,
    supports,
    sent,
    queries,
    lastQueryId,
    refusal,
    unsafe,
    offers,
    linkRows,
    pipe,
  }
}

describe('asking a machine', () => {
  it('discards server fields before access and preparation, and sends the server value', async () => {
    const seen: unknown[] = []
    const { service, queries, lastQueryId } = harness({
      prepare: {
        serverFields: ['serverText'],
        mayAsk: ({ request }) => {
          seen.push(request.serverText)
        },
        forMachine: (request) => {
          seen.push(request.serverText)
          return { ...request, serverText: 'server value' }
        },
      },
    })
    const request = { text: 'hello', serverText: { forged: true } }
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, request as never, { member: MEMBER })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    expect(seen).toEqual([undefined, undefined])
    const message = queries()[0]!.message
    expect(message).toMatchObject({ request: { text: 'hello', serverText: 'server value' } })
    expect(request.serverText).toEqual({ forged: true })
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: true,
      answer: { text: (message as { request: { serverText: string } }).request.serverText },
    })
    await expect(asked).resolves.toEqual({ text: 'server value' })
  })

  it('prepares server asks too, and rejects an invalid prepared request without sending', async () => {
    const { service, sent, refusal } = harness({
      prepare: { forMachine: () => ({ text: 7 }) as never },
    })
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'hello' }))).reason).toBe(
      'invalid',
    )
    expect(sent).toEqual([])
  })
  it('sends one frame and answers with the parsed answer', async () => {
    const { service, queries, lastQueryId } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'hello' })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    expect(queries()[0]?.message).toEqual({
      type: 'machineQuery',
      id: expect.any(String),
      kind: 'test.echo',
      request: { text: 'hello' },
      timeoutMs: TEST_ECHO_QUERY.timeoutMs,
    })
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: true,
      answer: { text: 'hello' },
    })
    await expect(asked).resolves.toEqual({ text: 'hello' })
    expect(service.inFlight).toBe(0)
  })

  it('refuses a kind the server does not define', async () => {
    const { service, refusal } = harness()
    const other = machineQueryKind({ ...TEST_ECHO_QUERY, kind: 'test.other' })
    expect((await refusal(service.ask(other, LAPTOP, { text: '' }))).reason).toBe('unknown-kind')
  })

  it('refuses a request that does not fit, before anything else', async () => {
    const { service, refusal, sent } = harness()
    const refused = await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: 7 } as never))
    expect(refused.reason).toBe('invalid')
    expect(sent).toHaveLength(0)
  })

  it("refuses a member the kind's access check refuses", async () => {
    const { service, refusal, sent } = harness({
      mayAsk: () => {
        throw new MachineQueryRefused('forbidden', 'You may not do this on laptop.')
      },
    })
    const refused = await refusal(
      service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }, { member: MEMBER }),
    )
    expect(refused).toMatchObject({
      reason: 'forbidden',
      message: 'You may not do this on laptop.',
    })
    expect(sent).toHaveLength(0)
  })

  it('refuses a member a kind for the server only', async () => {
    const { service, refusal } = harness()
    const refused = await refusal(service.ask(SECRET_QUERY, LAPTOP, {}, { member: MEMBER }))
    expect(refused.reason).toBe('forbidden')
  })

  it('a link that did not accept machine queries: machine-too-old', async () => {
    const { service, supports, refusal, sent } = harness()
    supports.clear()
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-too-old',
    )
    expect(sent).toHaveLength(0)
  })

  it(`refuses busy over ${MACHINE_QUERY_IN_FLIGHT_PER_MACHINE} queries on one machine`, async () => {
    const { service, queries, refusal } = harness()
    const waiting = Array.from({ length: MACHINE_QUERY_IN_FLIGHT_PER_MACHINE }, () =>
      service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }).catch(() => undefined),
    )
    await vi.waitFor(() => expect(queries()).toHaveLength(MACHINE_QUERY_IN_FLIGHT_PER_MACHINE))
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe('busy')
    service.close()
    await Promise.all(waiting)
    expect(service.inFlight).toBe(0)
  })

  it("refuses workspace-rate-limited over the workspace's query rate, sending nothing (POD-8459)", async () => {
    let now = 0
    // 1 a second: a burst of 4.
    const limiter = new WorkspaceRateLimiter({
      rates: { ...DEFAULT_WORKSPACE_RATES, machineQueries: 1 },
      now: () => now,
    })
    configureWorkspaceRates(limiter)
    const { service, queries, refusal } = harness({ workspaceId: WORKSPACE })
    const waiting = Array.from({ length: 4 }, () =>
      service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }).catch(() => undefined),
    )
    await vi.waitFor(() => expect(queries()).toHaveLength(4))
    const refused = await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))
    expect(refused.reason).toBe('workspace-rate-limited')
    expect(queries()).toHaveLength(4)
    expect(limiter.refused.machineQueries).toBe(1)
    // Another workspace's queries are its own.
    expect(limiter.admit('ws-2', 'machineQueries')).toBe(true)
    // A second later one more goes out.
    now = 1_000
    void service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }).catch(() => undefined)
    await vi.waitFor(() => expect(queries()).toHaveLength(5))
    service.close()
    await Promise.all(waiting)
  })

  it('a secret kind never crosses a link judged unsafe', async () => {
    const { service, unsafe, refusal, sent } = harness()
    unsafe.reason = 'the link is not encrypted'
    const refused = await refusal(service.ask(SECRET_QUERY, LAPTOP, {}))
    expect(refused).toMatchObject({ reason: 'unsafe-link', message: 'the link is not encrypted' })
    expect(sent).toHaveLength(0)
  })

  it("a kind's own link capability: a link without it is machine-too-old, nothing sent", async () => {
    const { service, offers, unsafe, refusal, sent, queries, lastQueryId } = harness()
    // Checked before the secret judgement: an old daemon is too old whatever its link.
    unsafe.reason = 'the link is not encrypted'
    expect((await refusal(service.ask(GUARDED_QUERY, LAPTOP, {}))).reason).toBe('machine-too-old')
    expect(sent).toHaveLength(0)
    offers.add('test.guard.v1')
    expect((await refusal(service.ask(GUARDED_QUERY, LAPTOP, {}))).reason).toBe('unsafe-link')
    expect(sent).toHaveLength(0)
    unsafe.reason = undefined
    const asked = service.ask(GUARDED_QUERY, LAPTOP, {})
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: true,
      answer: { ok: true },
    })
    await expect(asked).resolves.toEqual({ ok: true })
  })

  it('the end of its link ends the query link-lost, at once', async () => {
    const { service, links, queries, refusal } = harness()
    const link = links.get(LAPTOP) as object
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    service.linkEnded(LAPTOP, { name: 'another link' })
    expect(service.inFlight).toBe(1)
    service.linkEnded(LAPTOP, link)
    expect((await refusal(asked)).reason).toBe('link-lost')
    expect(service.inFlight).toBe(0)
  })

  it('drops an answer from another machine or another link, and keeps waiting', async () => {
    const { service, links, queries, lastQueryId } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'mine' })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    const id = lastQueryId()
    const answer = { type: 'machineQueryAnswer' as const, id, ok: true, answer: { text: 'theirs' } }
    service.onAnswer(asMachineId('other'), answer)
    // The same machine on a newer link: not the link the query went out on.
    const first = links.get(LAPTOP) as object
    links.set(LAPTOP, { name: 'second link' })
    service.onAnswer(LAPTOP, answer)
    expect(service.inFlight).toBe(1)
    links.set(LAPTOP, first)
    service.onAnswer(LAPTOP, { ...answer, answer: { text: 'mine' } })
    await expect(asked).resolves.toEqual({ text: 'mine' })
  })

  it('drops a late or unknown answer silently', () => {
    const { service } = harness()
    expect(() =>
      service.onAnswer(LAPTOP, {
        type: 'machineQueryAnswer',
        id: '6f1c2a4e-1b7d-4c55-9a3e-2d8f0b6c7e91',
        ok: true,
        answer: { text: '' },
      }),
    ).not.toThrow()
  })

  it('an answer that does not fit the kind: invalid', async () => {
    const { service, queries, lastQueryId, refusal } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: true,
      answer: { text: 3 },
    })
    expect((await refusal(asked)).reason).toBe('invalid')
  })

  it('an answer over the kind bound: result-too-large', async () => {
    const { service, queries, lastQueryId, refusal } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: true,
      answer: { text: '', padding: 'x'.repeat(2_000) },
    })
    expect((await refusal(asked)).reason).toBe('result-too-large')
  })

  it("passes the daemon's refusal through, with its message", async () => {
    const { service, queries, lastQueryId, refusal } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: false,
      reason: 'failed',
      message: 'No such folder',
    })
    expect(await refusal(asked)).toMatchObject({ reason: 'failed', message: 'No such folder' })
  })

  it('cancels: the caller gets cancelled and the daemon a best-effort cancel', async () => {
    const { service, queries, sent, refusal } = harness()
    const abort = new AbortController()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }, { signal: abort.signal })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    abort.abort()
    expect((await refusal(asked)).reason).toBe('cancelled')
    expect(sent.map((s) => s.message.type)).toEqual(['machineQuery', 'machineQueryCancel'])
    expect(service.inFlight).toBe(0)
  })

  it('times out at the time limit and cancels on the daemon', async () => {
    const { service, sent, refusal } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }, { timeoutMs: 10 })
    expect((await refusal(asked)).reason).toBe('timeout')
    expect(sent.map((s) => s.message.type)).toEqual(['machineQuery', 'machineQueryCancel'])
  })

  it('never takes a time limit longer than the kind', async () => {
    const { service, queries } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }, { timeoutMs: 999_999 })
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    expect(queries()[0]?.message).toMatchObject({ timeoutMs: TEST_ECHO_QUERY.timeoutMs })
    service.close()
    await asked.catch(() => undefined)
  })
})

describe('nothing outlives a query', () => {
  it('idle, the service holds no timer and asks nothing of its dependencies for 5 s', async () => {
    vi.useFakeTimers()
    try {
      const links = { of: vi.fn(), release: vi.fn() }
      const pipe = { call: vi.fn(), privateTo: vi.fn() }
      const deps = {
        link: vi.fn(),
        linkSupports: vi.fn(),
        send: vi.fn(),
        secretLinkUnsafe: vi.fn(),
        mayUseMachine: vi.fn(),
        of: links.of,
        release: links.release,
        call: pipe.call,
        privateTo: pipe.privateTo,
      }
      const service = new MachineQueryService({
        link: deps.link,
        linkSupports: deps.linkSupports,
        send: deps.send,
        secretLinkUnsafe: deps.secretLinkUnsafe,
        links,
        relay: { holder: SELF, workspaceId: WORKSPACE, pipe },
        access: { machines: {} as never, mayUseMachine: deps.mayUseMachine },
        store: {} as never,
      })
      // One query answered first, so the idle state is the one after real use.
      const { service: used, lastQueryId } = harness()
      const asked = used.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'hi' })
      await vi.waitFor(() => lastQueryId())
      used.onAnswer(LAPTOP, {
        type: 'machineQueryAnswer',
        id: lastQueryId(),
        ok: true,
        answer: { text: 'hi' },
      })
      await asked
      await vi.advanceTimersByTimeAsync(5_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(service.inFlight + used.inFlight).toBe(0)
      for (const dep of Object.values(deps)) expect(dep).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a machine offline is refused in well under 200 ms, keeps nothing, and its later link gets no frame', async () => {
    const { service, links, refusal, sent } = harness()
    const link = links.get(LAPTOP)
    links.clear()
    const started = performance.now()
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-offline',
    )
    expect(performance.now() - started).toBeLessThan(200)
    expect(service.inFlight).toBe(0)
    // The daemon connects later: the service holds nothing for it to be sent.
    links.set(LAPTOP, link as object)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(sent).toHaveLength(0)
  })

  it('a server that stops ends every waiting query at once', async () => {
    const { service, lastQueryId, refusal } = harness()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'hi' })
    await vi.waitFor(() => lastQueryId())
    service.close()
    expect((await refusal(asked)).reason).toBe('link-lost')
    expect(service.inFlight).toBe(0)
  })
})

describe('dir.browse access', () => {
  function browseService(mayUse: boolean, rejection?: string) {
    const sent: ControlMessage[] = []
    const capabilityRejection = vi.fn(async () => rejection)
    const link = {}
    const service = new MachineQueryService({
      store: { cloudMachines: { get: async () => undefined } } as never,
      link: () => link,
      linkSupports: () => true,
      send: (_machineId, message) => {
        sent.push(message)
        return true
      },
      links: fakeLinks(),
      secretLinkUnsafe: async () => undefined,
      access: {
        machines: { capabilityRejection, machineName: async () => 'laptop' } as never,
        mayUseMachine: async () => mayUse,
      },
    })
    return { service, sent, capabilityRejection }
  }

  it('refuses a member who may not use the machine, and asks it nothing (a gap the old browse query had)', async () => {
    const { service, sent, capabilityRejection } = browseService(false)
    const error = await service
      .ask(MACHINE_QUERY_KINDS.dirBrowse, LAPTOP, {}, { member: MEMBER })
      .then(
        () => undefined,
        (e: unknown) => e,
      )
    expect(error).toBeInstanceOf(MachineQueryRefused)
    expect(error).toMatchObject({
      reason: 'forbidden',
      // Named by the id asked about, not the record: no existence oracle.
      message: "you do not have access to browse directories on machine 'laptop'",
    })
    // Asked before anything else, so the refusal says nothing about the machine's state.
    expect(capabilityRejection).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })

  it('refuses a machine that runs no daemon with words that say so (POD-2700)', async () => {
    const { service, sent } = browseService(true, 'no-daemon')
    const error = await service
      .ask(MACHINE_QUERY_KINDS.dirBrowse, LAPTOP, {}, { member: MEMBER })
      .then(
        () => undefined,
        (e: unknown) => e,
      )
    expect(error).toMatchObject({ reason: 'forbidden' })
    expect((error as Error).message).toContain('runs no Podium daemon')
    expect(sent).toHaveLength(0)
  })

  it('leaves a presence rejection to the route', async () => {
    const { service, sent } = browseService(true, 'offline')
    const asked = service.ask(MACHINE_QUERY_KINDS.dirBrowse, LAPTOP, {}, { member: MEMBER })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    service.close()
    await asked.catch(() => undefined)
  })

  it('asks for a member who may use the machine', async () => {
    const { service, sent } = browseService(true)
    const asked = service.ask(MACHINE_QUERY_KINDS.dirBrowse, LAPTOP, {}, { member: MEMBER })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    service.close()
    await asked.catch(() => undefined)
  })

  it('server code asks without a member check', async () => {
    const { service, sent } = browseService(false)
    const asked = service.ask(MACHINE_QUERY_KINDS.dirBrowse, LAPTOP, {})
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    service.close()
    await asked.catch(() => undefined)
  })
})

describe("the server's kinds", () => {
  it('defines every declared kind', () => {
    for (const kind of Object.values(MACHINE_QUERY_KINDS)) {
      expect(machineQueryKinds.get(kind.kind)?.kind, kind.kind).toBe(kind)
    }
  })

  it('refuses a member kind without an access check, and a kind defined twice', () => {
    const kinds = createMachineQueryKinds()
    expect(() => kinds.define({ kind: TEST_ECHO_QUERY })).toThrow()
    kinds.define({ kind: TEST_ECHO_QUERY, mayAsk: () => {} })
    expect(() => kinds.define({ kind: TEST_ECHO_QUERY, mayAsk: () => {} })).toThrow()
  })
})

describe('the relay: asking without a link here (POD-8030)', () => {
  /** The asker: no link to the laptop in this process. */
  function asker(options: Parameters<typeof harness>[0] = {}) {
    const h = harness(options)
    h.links.clear()
    return h
  }

  it('no row: machine-offline in well under 200 ms, one read and no call', async () => {
    const { service, refusal, linkRows, pipe } = asker()
    const started = performance.now()
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-offline',
    )
    expect(performance.now() - started).toBeLessThan(200)
    expect(linkRows.of).toHaveBeenCalledTimes(1)
    expect(pipe.call).not.toHaveBeenCalled()
  })

  it("passes the query to the row's address and answers with the parsed answer", async () => {
    const pipe = fakePipe(async () => ({ ok: true, answer: { text: 'over there' } }))
    const { service } = asker({ rows: [rowOf(OTHER)], pipe })
    const answer = await service.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'hi' }, { member: MEMBER })
    expect(answer).toEqual({ text: 'over there' })
    expect(pipe.calls).toHaveLength(1)
    expect(pipe.calls[0]).toMatchObject({
      address: `unix:/run/${OTHER}.sock`,
      call: {
        workspaceId: WORKSPACE,
        machineId: LAPTOP,
        kind: 'test.echo',
        request: { text: 'hi' },
        timeoutMs: TEST_ECHO_QUERY.timeoutMs,
        member: MEMBER,
      },
    })
    expect(service.inFlight).toBe(0)
  })

  it("passes the link holder's refusal through, with its message", async () => {
    const pipe = fakePipe(async () => ({ ok: false, reason: 'busy', message: 'Too many.' }))
    const { service, refusal } = asker({ rows: [rowOf(OTHER)], pipe })
    expect(await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).toMatchObject({
      reason: 'busy',
      message: 'Too many.',
    })
  })

  it('measures and parses the answer in the asking process too', async () => {
    const pipe = fakePipe(async () => ({ ok: true, answer: { text: 3 } }))
    const { service, refusal } = asker({ rows: [rowOf(OTHER)], pipe })
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'invalid',
    )
    pipe.state.answer = async () => ({ ok: true, answer: { text: '', padding: 'x'.repeat(2_000) } })
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'result-too-large',
    )
  })

  it("a row of this process's own (left over): deleted, machine-offline, no call", async () => {
    const { service, refusal, linkRows, pipe } = asker({ rows: [rowOf(SELF)] })
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-offline',
    )
    expect(linkRows.rows.size).toBe(0)
    expect(pipe.call).not.toHaveBeenCalled()
  })

  it('a process answers at the address but holds no link: the row is deleted, machine-offline', async () => {
    const { service, refusal, linkRows } = asker({ rows: [rowOf(OTHER)] })
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-offline',
    )
    expect(linkRows.release).toHaveBeenCalledWith(LAPTOP, OTHER)
    expect(linkRows.rows.size).toBe(0)
  })

  it('a row replaced in between is not deleted: only where the holder is the one read', async () => {
    const replaced = rowOf('holder-newer')
    const h = asker({ rows: [rowOf(OTHER)] })
    // While the call is out, a daemon reconnects to a third process and replaces the row.
    h.pipe.state.answer = async () => {
      h.linkRows.rows.set(LAPTOP, replaced)
      return { held: false }
    }
    expect((await h.refusal(h.service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-offline',
    )
    expect(h.linkRows.release).toHaveBeenCalledWith(LAPTOP, OTHER)
    expect(h.linkRows.rows.get(LAPTOP)).toBe(replaced)
  })

  it('the pipe cannot be opened or breaks: link-lost, at once, and the row stays', async () => {
    const pipe = fakePipe(async () => {
      throw new PipeBroken('connect ECONNREFUSED')
    })
    const { service, refusal, linkRows } = asker({ rows: [rowOf(OTHER)], pipe })
    const started = performance.now()
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'link-lost',
    )
    expect(performance.now() - started).toBeLessThan(200)
    expect(linkRows.release).not.toHaveBeenCalled()
    expect(linkRows.rows.size).toBe(1)
  })

  it('a secret kind over a pipe that is not private: unsafe-link, nothing sent', async () => {
    const pipe = fakePipe(async () => ({ ok: true, answer: { ok: true } }))
    pipe.state.private = false
    const { service, refusal } = asker({ rows: [rowOf(OTHER, 'http://10.0.0.2:18790')], pipe })
    expect((await refusal(service.ask(SECRET_QUERY, LAPTOP, {}))).reason).toBe('unsafe-link')
    expect(pipe.call).not.toHaveBeenCalled()
    // Over a private pipe it goes.
    pipe.state.private = true
    await expect(service.ask(SECRET_QUERY, LAPTOP, {})).resolves.toEqual({ ok: true })
    expect(pipe.call).toHaveBeenCalledTimes(1)
  })

  it("a link holder that hangs: timeout at the kind's limit plus the margin, and the call closes", async () => {
    const pipe = fakePipe(
      (_call, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    )
    const { service, refusal } = asker({ rows: [rowOf(OTHER)], pipe })
    const started = performance.now()
    const refused = await refusal(
      service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }, { timeoutMs: 20 }),
    )
    expect(refused.reason).toBe('timeout')
    expect(performance.now() - started).toBeGreaterThanOrEqual(RELAY_MARGIN_MS)
    expect(pipe.calls[0]?.signal.aborted).toBe(true)
  })

  it('the caller goes away: cancelled, and the call closes', async () => {
    const pipe = fakePipe(
      (_call, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    )
    const { service, refusal } = asker({ rows: [rowOf(OTHER)], pipe })
    const abort = new AbortController()
    const asked = service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }, { signal: abort.signal })
    await vi.waitFor(() => expect(pipe.calls).toHaveLength(1))
    abort.abort()
    expect((await refusal(asked)).reason).toBe('cancelled')
    expect(pipe.calls[0]?.signal.aborted).toBe(true)
  })
})

describe("the relay: the link holder's side (POD-8030)", () => {
  const call = (overrides: Partial<RelayCall> = {}): RelayCall => ({
    workspaceId: WORKSPACE,
    machineId: LAPTOP,
    kind: 'test.echo',
    request: { text: 'hi' },
    timeoutMs: 1_000,
    ...overrides,
  })

  it('rechecks member access on every call without preparing the request again', async () => {
    let allowed = true
    const mayAsk = vi.fn(async (input: MayAskInput<typeof TEST_ECHO_QUERY>) => {
      expect(input.member).toBe(MEMBER)
      expect(input.machineId).toBe(LAPTOP)
      expect(input.request).toEqual({ text: 'hi', serverText: 'prepared by asker' })
      if (!allowed) throw new MachineQueryRefused('forbidden', 'Access was revoked.')
    })
    const forMachine = vi.fn(() => ({ text: 'prepared twice' }))
    const { service, queries, lastQueryId } = harness({
      prepare: { serverFields: ['serverText'], mayAsk, forMachine },
    })
    const relayed = call({
      member: MEMBER,
      request: { text: 'hi', serverText: 'prepared by asker' },
    })
    const answer = service.answerRelayed(relayed, new AbortController().signal)
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    expect(queries()[0]?.message).toMatchObject({ request: relayed.request })
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: true,
      answer: { text: 'hi' },
    })
    await expect(answer).resolves.toEqual({ ok: true, answer: { text: 'hi' } })
    allowed = false
    await expect(
      service.answerRelayed(relayed, new AbortController().signal),
    ).resolves.toMatchObject({ ok: false, reason: 'forbidden', message: 'Access was revoked.' })
    expect(mayAsk).toHaveBeenCalledTimes(2)
    expect(forMachine).not.toHaveBeenCalled()
    expect(queries()).toHaveLength(1)
    expect(service.inFlight).toBe(0)
  })

  it('refuses a relayed member when the holder has no member access dependencies', async () => {
    const h = harness()
    const deps = (h.service as unknown as { deps: MachineQueryServiceDeps }).deps
    const service = new MachineQueryService({ ...deps, access: undefined })
    await expect(
      service.answerRelayed(call({ member: MEMBER }), new AbortController().signal),
    ).resolves.toMatchObject({ ok: false, reason: 'forbidden' })
    expect(h.sent).toHaveLength(0)
  })

  it.each([
    SECRET_QUERY,
    TEST_CONTROL,
  ])('refuses a relayed member for the server-only kind $kind before dispatch', async (spec) => {
    const { service, sent } = harness()
    await expect(
      service.answerRelayed(
        call({
          kind: spec.kind,
          request: spec === SECRET_QUERY ? {} : { text: 'hi' },
          member: MEMBER,
          callId: '00000000-0000-4000-8000-000000000001',
        }),
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ ok: false, reason: 'forbidden' })
    expect(sent).toHaveLength(0)
  })

  it('refuses a server relay for a member-only kind', async () => {
    const spec = machineQueryKind({
      kind: 'test.member-only',
      request: z.object({}),
      answer: z.object({}),
      timeoutMs: 1_000,
      askedBy: ['member'],
    })
    const h = harness()
    const deps = (h.service as unknown as { deps: MachineQueryServiceDeps }).deps
    const kinds = createMachineQueryKinds()
    const mayAsk = vi.fn()
    kinds.define({ kind: spec, mayAsk })
    const service = new MachineQueryService({ ...deps, kinds })
    await expect(
      service.answerRelayed(call({ kind: spec.kind, request: {} }), new AbortController().signal),
    ).resolves.toMatchObject({ ok: false, reason: 'forbidden' })
    expect(mayAsk).not.toHaveBeenCalled()
    expect(h.sent).toHaveLength(0)
  })

  it('runs the query over its own link and answers it', async () => {
    const { service, queries, lastQueryId } = harness()
    const answered = service.answerRelayed(call(), new AbortController().signal)
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    expect(queries()[0]?.message).toMatchObject({ kind: 'test.echo', timeoutMs: 1_000 })
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: lastQueryId(),
      ok: true,
      answer: { text: 'hi' },
    })
    await expect(answered).resolves.toEqual({ ok: true, answer: { text: 'hi' } })
  })

  it('never passes a query on: without the link it answers held false and calls nobody', async () => {
    const { service, links, pipe, linkRows } = harness({ rows: [rowOf(OTHER)] })
    links.clear()
    await expect(service.answerRelayed(call(), new AbortController().signal)).resolves.toEqual({
      held: false,
    })
    expect(linkRows.of).not.toHaveBeenCalled()
    expect(pipe.call).not.toHaveBeenCalled()
  })

  it("another workspace's call: held false", async () => {
    const { service, sent } = harness()
    await expect(
      service.answerRelayed(call({ workspaceId: 'ws-2' }), new AbortController().signal),
    ).resolves.toEqual({ held: false })
    expect(sent).toHaveLength(0)
  })

  it('the call closes: the query ends, the daemon is told to cancel, and nothing stays', async () => {
    const { service, queries, sent } = harness()
    const closed = new AbortController()
    const answered = service.answerRelayed(call(), closed.signal)
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    closed.abort()
    await expect(answered).resolves.toMatchObject({ ok: false, reason: 'cancelled' })
    expect(sent.map((s) => s.message.type)).toEqual(['machineQuery', 'machineQueryCancel'])
    expect(service.inFlight).toBe(0)
  })

  it('applies the in-flight bound of this process', async () => {
    const { service, queries } = harness()
    const waiting = Array.from({ length: MACHINE_QUERY_IN_FLIGHT_PER_MACHINE }, () =>
      service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }).catch(() => undefined),
    )
    await vi.waitFor(() => expect(queries()).toHaveLength(MACHINE_QUERY_IN_FLIGHT_PER_MACHINE))
    await expect(
      service.answerRelayed(call(), new AbortController().signal),
    ).resolves.toMatchObject({ ok: false, reason: 'busy' })
    service.close()
    await Promise.all(waiting)
  })

  it("cuts a longer time limit to the kind's", async () => {
    const { service, queries } = harness()
    const answered = service.answerRelayed(
      call({ timeoutMs: 120_000 }),
      new AbortController().signal,
    )
    await vi.waitFor(() => expect(queries()).toHaveLength(1))
    expect(queries()[0]?.message).toMatchObject({ timeoutMs: TEST_ECHO_QUERY.timeoutMs })
    service.close()
    await answered
  })

  it('a secret kind over a link judged unsafe is refused there', async () => {
    const { service, unsafe, sent } = harness()
    unsafe.reason = 'the link is not encrypted'
    await expect(
      service.answerRelayed(
        call({ kind: 'test.secret', request: {} }),
        new AbortController().signal,
      ),
    ).resolves.toEqual({ ok: false, reason: 'unsafe-link', message: 'the link is not encrypted' })
    expect(sent).toHaveLength(0)
  })
})

describe('the relay between two services (POD-8030)', () => {
  /** Two processes joined by an in-memory pipe: `here` holds the laptop's link, `asking` not. */
  function pair(
    options: {
      holderHasLink?: boolean
      prepare?: Partial<ServerQueryKind<typeof TEST_ECHO_QUERY>>
    } = {},
  ) {
    const rows = fakeLinks([rowOf('holder-here', 'unix:/run/here.sock')])
    const holder = harness(options.prepare ? { prepare: options.prepare } : {})
    if (options.holderHasLink === false) holder.links.clear()
    const holderDeps = (holder.service as unknown as { deps: MachineQueryServiceDeps }).deps
    const holderService = new MachineQueryService({
      ...holderDeps,
      links: rows,
      relay: { holder: 'holder-here', workspaceId: WORKSPACE, pipe: fakePipe() },
    })
    const toHolder = fakePipe(
      async (relayed, signal) => await holderService.answerRelayed(relayed, signal),
    )
    const asking = new MachineQueryService({
      kinds: holderDeps.kinds,
      link: () => undefined,
      linkSupports: () => false,
      send: () => false,
      links: rows,
      relay: { holder: 'holder-asking', workspaceId: WORKSPACE, pipe: toHolder },
      secretLinkUnsafe: async () => undefined,
      store: {} as never,
    })
    return { holder, holderService, asking, rows, toHolder }
  }

  it('the asker gets the answer of the holder link', async () => {
    const { holder, holderService, asking } = pair()
    const asked = asking.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'relayed' })
    await vi.waitFor(() => expect(holder.queries()).toHaveLength(1))
    holderService.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: (holder.queries()[0]?.message as { id: string }).id,
      ok: true,
      answer: { text: 'relayed' },
    })
    await expect(asked).resolves.toEqual({ text: 'relayed' })
    expect(holderService.inFlight).toBe(0)
  })

  it('the asker prepares once; the holder keeps the server fields and prepares nothing', async () => {
    const forMachine = vi.fn((request: { text: string }) => ({
      ...request,
      serverText: 'server value',
    }))
    const { holder, holderService, asking } = pair({
      prepare: { serverFields: ['serverText'], forMachine },
    })
    const asked = asking.ask(TEST_ECHO_QUERY, LAPTOP, {
      text: 'relayed',
      serverText: 'forged',
    } as never)
    await vi.waitFor(() => expect(holder.queries()).toHaveLength(1))
    expect(holder.queries()[0]?.message).toMatchObject({
      request: { text: 'relayed', serverText: 'server value' },
    })
    expect(forMachine).toHaveBeenCalledTimes(1)
    expect(forMachine.mock.calls[0]?.[0]).toEqual({ text: 'relayed' })
    holderService.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: (holder.queries()[0]?.message as { id: string }).id,
      ok: true,
      answer: { text: 'server value' },
    })
    await expect(asked).resolves.toEqual({ text: 'server value' })
  })

  it('both lack the link: held false, the row goes, machine-offline, and nobody passes it on', async () => {
    const { asking, rows, holder } = pair({ holderHasLink: false })
    const error = await asking.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }).catch((e: unknown) => e)
    expect(error).toMatchObject({ reason: 'machine-offline' })
    expect(rows.rows.size).toBe(0)
    expect(holder.sent).toHaveLength(0)
  })
})

describe('small query access', () => {
  function smallService({ use = true, manage = false, linked = true } = {}) {
    const sent: ControlMessage[] = []
    const link = {}
    const service = new MachineQueryService({
      link: () => (linked ? link : undefined),
      linkSupports: () => true,
      send: (_id, frame) => {
        sent.push(frame)
        return true
      },
      links: { of: async () => undefined, release: async () => {} },
      secretLinkUnsafe: async () => undefined,
      mayManageMachine: async () => manage,
      access: {
        mayUseMachine: async () => use,
        machines: { capabilityRejection: async () => undefined, machineName: async () => 'laptop' },
      },
      store: {
        repos: { listRepoPaths: async () => ['/registered'] },
        checkouts: {
          ofMachine: async () => [
            { root: '/registered', path: '/registered-worktree' },
            { root: '/foreign', path: '/foreign-worktree' },
          ],
        },
      } as never,
    })
    return { service, sent }
  }

  it('home inspection requires manage even when the member holds use', async () => {
    const { service, sent } = smallService()
    await expect(
      service.ask(
        MACHINE_QUERY_KINDS.harnessHomeInfo,
        LAPTOP,
        { harness: 'codex' },
        { member: MEMBER },
      ),
    ).rejects.toMatchObject({ reason: 'forbidden' })
    expect(sent).toEqual([])
  })

  it('changes require use and disclose nothing about an inaccessible machine', async () => {
    const { service, sent } = smallService({ use: false })
    await expect(
      service.ask(
        MACHINE_QUERY_KINDS.harnessChanges,
        LAPTOP,
        { harness: 'codex' },
        { member: MEMBER },
      ),
    ).rejects.toMatchObject({ reason: 'forbidden' })
    expect(sent).toEqual([])
  })

  it('discards caller roots and sends only this machine’s registered roots and worktrees', async () => {
    const { service, sent } = smallService()
    const answer = service
      .ask(
        MACHINE_QUERY_KINDS.hostMemoryBreakdown,
        LAPTOP,
        { roots: ['/private'] },
        { member: MEMBER },
      )
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      type: 'machineQuery',
      kind: 'host.memory-breakdown',
      request: { roots: ['/registered', '/registered-worktree'] },
    })
    service.close()
    await answer
  })

  it.each([
    [MACHINE_QUERY_KINDS.githubStatus, {}],
    [MACHINE_QUERY_KINDS.githubList, {}],
    [MACHINE_QUERY_KINDS.hostMemoryBreakdown, {}],
    [MACHINE_QUERY_KINDS.harnessHomeInfo, { harness: 'codex' }],
    [MACHINE_QUERY_KINDS.harnessChanges, { harness: 'codex' }],
  ] as const)('%s refuses offline at once without sending', async (kind, request) => {
    const { service, sent } = smallService({ linked: false, manage: true })
    const started = Date.now()
    await expect(service.ask(kind, LAPTOP, request, { member: MEMBER })).rejects.toMatchObject({
      reason: 'machine-offline',
    })
    expect(Date.now() - started).toBeLessThan(200)
    expect(sent).toEqual([])
    expect(service.inFlight).toBe(0)
  })
})

/** The frames of `test.control` a fake link got, in order. */
function controlFrames(sent: readonly { message: ControlMessage }[]) {
  return sent
    .map((s) => s.message)
    .filter(
      (m): m is Extract<ControlMessage, { type: 'machineQuery' }> =>
        m.type === 'machineQuery' && m.kind === TEST_CONTROL.kind,
    )
}

describe('live control: sent at most once (POD-8123)', () => {
  it('sends one numbered frame and returns the answer', async () => {
    const { service, sent } = harness()
    const acted = service.act(TEST_CONTROL, LAPTOP, { text: 'click' })
    await vi.waitFor(() => expect(controlFrames(sent)).toHaveLength(1))
    const frame = controlFrames(sent)[0]!
    expect(frame.seq).toBe(1)
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: true,
      answer: { text: 'done' },
    })
    await expect(acted).resolves.toEqual({ status: 'answered', answer: { text: 'done' } })
    expect(service.inFlight).toBe(0)
  })

  it('a time-out after the send is unknown: one frame, no cancel, nothing sent again', async () => {
    const { service, sent } = harness()
    const outcome = await service.act(TEST_CONTROL, LAPTOP, { text: 'click' }, { timeoutMs: 20 })
    expect(outcome).toEqual({ status: 'unknown', message: CONTROL_MAY_HAVE_HAPPENED })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent.map((s) => s.message.type)).toEqual(['machineQuery'])
    expect(service.inFlight).toBe(0)
  })

  it('the caller going away after the send is unknown, and no cancel follows', async () => {
    const { service, sent } = harness()
    const caller = new AbortController()
    const acted = service.act(TEST_CONTROL, LAPTOP, { text: 'click' }, { signal: caller.signal })
    await vi.waitFor(() => expect(controlFrames(sent)).toHaveLength(1))
    caller.abort()
    await expect(acted).resolves.toMatchObject({ status: 'unknown' })
    expect(sent.map((s) => s.message.type)).toEqual(['machineQuery'])
  })

  it('the link drops after the send: unknown at once; the new link gets nothing, and numbers from 1', async () => {
    const { service, sent, links } = harness()
    const acted = service.act(TEST_CONTROL, LAPTOP, { text: 'click' })
    await vi.waitFor(() => expect(controlFrames(sent)).toHaveLength(1))
    const first = links.get(LAPTOP)!
    links.set(LAPTOP, { name: 'second link' })
    service.linkEnded(LAPTOP, first)
    await expect(acted).resolves.toMatchObject({ status: 'unknown' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The daemon received one action; nothing was sent after the reconnect.
    expect(controlFrames(sent)).toHaveLength(1)
    const next = service.act(TEST_CONTROL, LAPTOP, { text: 'next' })
    await vi.waitFor(() => expect(controlFrames(sent)).toHaveLength(2))
    expect(controlFrames(sent)[1]?.seq).toBe(1)
    service.close()
    await next
  })

  it("the daemon's handler running out of time is unknown; its refusal is a refusal", async () => {
    const { service, sent, refusal } = harness()
    const timedOut = service.act(TEST_CONTROL, LAPTOP, { text: 'a' })
    await vi.waitFor(() => expect(controlFrames(sent)).toHaveLength(1))
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: controlFrames(sent)[0]!.id,
      ok: false,
      reason: 'timeout',
    })
    await expect(timedOut).resolves.toMatchObject({ status: 'unknown' })
    const failed = service.act(TEST_CONTROL, LAPTOP, { text: 'b' })
    await vi.waitFor(() => expect(controlFrames(sent)).toHaveLength(2))
    service.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: controlFrames(sent)[1]!.id,
      ok: false,
      reason: 'failed',
      message: 'No such window.',
    })
    expect(await refusal(failed)).toMatchObject({ reason: 'failed', message: 'No such window.' })
    expect(controlFrames(sent)).toHaveLength(2)
  })

  it('machine offline: refused at once; nothing sent, nothing passed on, no row written', async () => {
    const { service, sent, links, linkRows, pipe, refusal } = harness()
    links.clear()
    expect(await refusal(service.act(TEST_CONTROL, LAPTOP, { text: 'click' }))).toMatchObject({
      reason: 'machine-offline',
    })
    expect(sent).toHaveLength(0)
    expect(pipe.calls).toHaveLength(0)
    expect(linkRows.rows.size).toBe(0)
    expect(service.inFlight).toBe(0)
  })

  it('a query kind is not acted, and a control kind is not asked', async () => {
    const { service, sent, refusal } = harness()
    expect(await refusal(service.act(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).toMatchObject({
      reason: 'unknown-kind',
    })
    expect(await refusal(service.ask(TEST_CONTROL, LAPTOP, { text: '' }))).toMatchObject({
      reason: 'unknown-kind',
    })
    expect(sent).toHaveLength(0)
  })
})

describe('live control over the relay: never a second send (POD-8123)', () => {
  /**
   * Two processes: the holder has the laptop's link; `asking` has none and calls the holder over
   * `toHolder`, whose behaviour a test replaces to lose an answer on one hop.
   */
  function relayed() {
    const rows = fakeLinks([rowOf('holder-here', 'unix:/run/here.sock')])
    const holder = harness()
    const holderDeps = (holder.service as unknown as { deps: MachineQueryServiceDeps }).deps
    const holderService = new MachineQueryService({
      ...holderDeps,
      links: rows,
      relay: { holder: 'holder-here', workspaceId: WORKSPACE, pipe: fakePipe() },
    })
    const toHolder = fakePipe(
      async (call, signal) => await holderService.answerRelayed(call, signal),
    )
    const asker = (pipe = toHolder, name = 'holder-asking') =>
      new MachineQueryService({
        kinds: holderDeps.kinds,
        link: () => undefined,
        linkSupports: () => false,
        send: () => false,
        links: rows,
        relay: { holder: name, workspaceId: WORKSPACE, pipe },
        secretLinkUnsafe: async () => undefined,
        store: {} as never,
      })
    return { holder, holderService, toHolder, asking: asker(), asker, rows }
  }

  it("reaches the machine once through the holder, and the holder's answer comes back", async () => {
    const { holder, holderService, asking, toHolder } = relayed()
    const acted = asking.act(TEST_CONTROL, LAPTOP, { text: 'click' })
    await vi.waitFor(() => expect(controlFrames(holder.sent)).toHaveLength(1))
    const frame = controlFrames(holder.sent)[0]!
    // The call names its id, and the frame goes out under it.
    expect(toHolder.calls[0]?.call.callId).toBe(frame.id)
    holderService.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: true,
      answer: { text: 'done' },
    })
    await expect(acted).resolves.toEqual({ status: 'answered', answer: { text: 'done' } })
    expect(toHolder.calls).toHaveLength(1)
  })

  it('the answer lost between the holder and the asker: unknown, one frame', async () => {
    const { holder, holderService, asking, toHolder } = relayed()
    toHolder.state.answer = async (call, signal) => {
      void holderService.answerRelayed(call, signal)
      await vi.waitFor(() => expect(controlFrames(holder.sent)).toHaveLength(1))
      throw new PipeBroken('the connection was reset', { code: 'ECONNRESET' })
    }
    const outcome = await asking.act(TEST_CONTROL, LAPTOP, { text: 'click' })
    expect(outcome).toEqual({ status: 'unknown', message: CONTROL_MAY_HAVE_HAPPENED })
    expect(toHolder.calls).toHaveLength(1)
    expect(controlFrames(holder.sent)).toHaveLength(1)
    holderService.close()
  })

  it("the machine's answer lost between the machine and the holder: unknown, one frame", async () => {
    const { holder, asking, toHolder } = relayed()
    const outcome = await asking.act(TEST_CONTROL, LAPTOP, { text: 'click' }, { timeoutMs: 30 })
    expect(outcome).toMatchObject({ status: 'unknown' })
    expect(toHolder.calls).toHaveLength(1)
    expect(controlFrames(holder.sent)).toHaveLength(1)
    expect(holder.sent.map((s) => s.message.type)).toEqual(['machineQuery'])
  })

  it('a pipe that never reached the holder is a refusal: nothing was sent', async () => {
    const { holder, asking, toHolder, refusal } = { ...relayed(), refusal: harness().refusal }
    toHolder.state.answer = async () => {
      throw new PipeBroken('connect refused', { code: 'ECONNREFUSED' })
    }
    expect(await refusal(asking.act(TEST_CONTROL, LAPTOP, { text: 'click' }))).toMatchObject({
      reason: 'link-lost',
    })
    expect(holder.sent).toHaveLength(0)
  })

  it('a busy listener asks the caller to try again and leaves the link alone', async () => {
    const { asking, toHolder, rows, holder } = relayed()
    toHolder.state.answer = async () => ({ ok: false, reason: 'busy' })
    for (const call of [
      () => asking.ask(TEST_ECHO_QUERY, LAPTOP, { text: 'read' }),
      () => asking.act(TEST_CONTROL, LAPTOP, { text: 'click' }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        reason: 'busy',
        message: expect.stringContaining('Try again'),
      })
    }
    expect(toHolder.calls).toHaveLength(2)
    expect(rows.release).not.toHaveBeenCalled()
    expect(holder.sent).toHaveLength(0)
  })

  it('the same call passed to the holder twice is sent once; the second is unknown', async () => {
    const { holder, holderService, asking, toHolder } = relayed()
    let second: Promise<RelayResult> | undefined
    toHolder.state.answer = async (call, signal) => {
      const first = holderService.answerRelayed(call, signal)
      second = holderService.answerRelayed(call, signal)
      return await first
    }
    const acted = asking.act(TEST_CONTROL, LAPTOP, { text: 'click' })
    await vi.waitFor(() => expect(controlFrames(holder.sent)).toHaveLength(1))
    await expect(second).resolves.toEqual({ unknown: true, message: CONTROL_MAY_HAVE_HAPPENED })
    holderService.onAnswer(LAPTOP, {
      type: 'machineQueryAnswer',
      id: controlFrames(holder.sent)[0]!.id,
      ok: true,
      answer: { text: 'done' },
    })
    await expect(acted).resolves.toMatchObject({ status: 'answered' })
    expect(controlFrames(holder.sent)).toHaveLength(1)
  })

  it('actions of two askers in two processes and the holder itself are numbered in one line, none dropped', async () => {
    const { holder, holderService, asking, asker } = relayed()
    const other = asker(undefined, 'holder-other-api')
    const outcomes = [
      asking.act(TEST_CONTROL, LAPTOP, { text: 'a1' }),
      other.act(TEST_CONTROL, LAPTOP, { text: 'b1' }),
      holderService.act(TEST_CONTROL, LAPTOP, { text: 'm1' }),
      asking.act(TEST_CONTROL, LAPTOP, { text: 'a2' }),
      other.act(TEST_CONTROL, LAPTOP, { text: 'b2' }),
    ]
    await vi.waitFor(() => expect(controlFrames(holder.sent)).toHaveLength(5))
    const frames = controlFrames(holder.sent)
    expect(frames.map((f) => f.seq)).toEqual([1, 2, 3, 4, 5])
    // One asker's actions arrive in the order it asked them.
    const texts = frames.map((f) => (f.request as { text: string }).text)
    expect(texts.indexOf('a1')).toBeLessThan(texts.indexOf('a2'))
    expect(texts.indexOf('b1')).toBeLessThan(texts.indexOf('b2'))
    for (const frame of frames) {
      holderService.onAnswer(LAPTOP, {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: { text: (frame.request as { text: string }).text, seq: frame.seq },
      })
    }
    const answers = await Promise.all(outcomes)
    expect(answers.map((a) => a.status)).toEqual(Array(5).fill('answered'))
    expect(controlFrames(holder.sent)).toHaveLength(5)
  })
})

describe('a holder read (POD-8123)', () => {
  const READ = machineQueryKind({
    kind: 'test.holder-read',
    request: z.object({ key: z.string() }),
    answer: z.object({ value: z.string().nullable() }),
    timeoutMs: 1_000,
    askedBy: ['server'],
  })
  const held: HolderRead = {
    spec: READ,
    answer: (request) => ({ value: (request as { key: string }).key === 'k' ? 'v' : null }),
  }

  it('refuses a relayed member before reading a server-only holder answer', async () => {
    const answer = vi.fn(held.answer)
    const { service, sent } = harness({
      holderReads: (kind) => (kind === READ.kind ? { spec: READ, answer } : undefined),
    })
    await expect(
      service.answerRelayed(
        {
          workspaceId: WORKSPACE,
          machineId: LAPTOP,
          kind: READ.kind,
          request: { key: 'k' },
          timeoutMs: 1_000,
          member: MEMBER,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ ok: false, reason: 'forbidden' })
    expect(answer).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })

  it("is answered from the link holder's memory, here and through the pipe; the machine is not asked", async () => {
    const rows = fakeLinks([rowOf('holder-here', 'unix:/run/here.sock')])
    const holder = harness({ holderReads: (kind) => (kind === READ.kind ? held : undefined) })
    expect(await holder.service.readHolder(READ, LAPTOP, { key: 'k' })).toEqual({ value: 'v' })
    const holderDeps = (holder.service as unknown as { deps: MachineQueryServiceDeps }).deps
    const holderService = new MachineQueryService({
      ...holderDeps,
      links: rows,
      relay: { holder: 'holder-here', workspaceId: WORKSPACE, pipe: fakePipe() },
    })
    const asking = new MachineQueryService({
      kinds: holderDeps.kinds,
      link: () => undefined,
      linkSupports: () => false,
      send: () => false,
      links: rows,
      relay: {
        holder: 'holder-asking',
        workspaceId: WORKSPACE,
        pipe: fakePipe(async (call, signal) => await holderService.answerRelayed(call, signal)),
      },
      secretLinkUnsafe: async () => undefined,
      store: {} as never,
    })
    expect(await asking.readHolder(READ, LAPTOP, { key: 'k' })).toEqual({ value: 'v' })
    expect(await asking.readHolder(READ, LAPTOP, { key: 'other' })).toEqual({ value: null })
    expect(holder.sent).toHaveLength(0)
  })

  it('a process holding the link that keeps no such read refuses it; no row is no answer', async () => {
    const { service, refusal, links } = harness()
    expect(await refusal(service.readHolder(READ, LAPTOP, { key: 'k' }))).toMatchObject({
      reason: 'unknown-kind',
    })
    links.clear()
    expect(await refusal(service.readHolder(READ, LAPTOP, { key: 'k' }))).toMatchObject({
      reason: 'machine-offline',
    })
  })
})

afterEach(() => resetWorkspaceRates())
