/**
 * The machine query service (POD-8022) with the test kind `test.echo`, over fake links: the order
 * of `ask`, each refusal of the closed list, and that nothing outlives a query. The relay
 * (POD-8030) over a fake pipe and a fake `machine_links`: the asker's branch, the link holder's
 * side, and two services joined by an in-memory pipe.
 */
import { asMachineId, asUserId, type MachineId } from '@podium/model'
import {
  MACHINE_QUERY_IN_FLIGHT_PER_MACHINE,
  MACHINE_QUERY_KINDS,
  machineQueryKind,
  TEST_ECHO_QUERY,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import '../fleet/dir-browse'
import '../checkouts/query'
import '../desktop/sign-ins'
import type { MachineLinkRow } from '../../store/machine-links'
import '../files/asset-query'
import '../files/machine-queries'
import '../git/queries'
import '../inference/codex-query'
import '../machines/login-queries'
import '../machines/refresh-query'
import '../machines/small-queries'
import '../memory/lake'
import '../sessions/context-reads'
import '../sessions/snapshot-query'
import '../sessions/transcript-read'
import '../usage-summary'
import { createMachineQueryKinds, machineQueryKinds, type ServerQueryKind } from './kinds'
import { PipeBroken, type RelayCall, type RelayResult } from './pipe'
import { MachineQueryRefused } from './refusal'
import { MachineQueryService, type MachineQueryServiceDeps, RELAY_MARGIN_MS } from './service'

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
  } = {},
) {
  const kinds = createMachineQueryKinds()
  kinds.define({ kind: TEST_ECHO_QUERY, mayAsk: options.mayAsk ?? (() => {}), ...options.prepare })
  kinds.define({ kind: SECRET_QUERY })
  kinds.define({ kind: GUARDED_QUERY, linkCapability: 'test.guard.v1' })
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
      store: {} as never,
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
