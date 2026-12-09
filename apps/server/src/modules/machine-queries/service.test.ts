/**
 * The machine query service (POD-8022) with the test kind `test.echo`, over fake links: the order
 * of `ask`, each refusal of the closed list, and that nothing outlives a query.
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
import '../files/machine-queries'
import { createMachineQueryKinds, machineQueryKinds, type ServerQueryKind } from './kinds'
import { MachineQueryRefused } from './refusal'
import { MachineQueryService } from './service'

const LAPTOP = asMachineId('laptop')
const MEMBER = asUserId('user:ada')

const SECRET_QUERY = machineQueryKind({
  kind: 'test.secret',
  request: z.object({}),
  answer: z.object({ ok: z.boolean() }),
  timeoutMs: 1_000,
  askedBy: ['server'],
  secret: true,
})

function harness(
  options: {
    mayAsk?: () => void
    connectedSomewhere?: boolean
    prepare?: Partial<ServerQueryKind<typeof TEST_ECHO_QUERY>>
  } = {},
) {
  const kinds = createMachineQueryKinds()
  kinds.define({ kind: TEST_ECHO_QUERY, mayAsk: options.mayAsk ?? (() => {}), ...options.prepare })
  kinds.define({ kind: SECRET_QUERY })
  const links = new Map<MachineId, object>([[LAPTOP, { name: 'first link' }]])
  const supports = new Set<MachineId>([LAPTOP])
  const sent: { machineId: MachineId; message: ControlMessage }[] = []
  const unsafe = { reason: undefined as string | undefined }
  const service = new MachineQueryService({
    store: {} as never,
    kinds,
    link: (machineId) => links.get(machineId),
    linkSupports: (machineId) => supports.has(machineId),
    send: (machineId, message) => {
      if (!links.has(machineId)) return false
      sent.push({ machineId, message })
      return true
    },
    daemonConnectedSomewhere: async () => options.connectedSomewhere,
    secretLinkUnsafe: async () => unsafe.reason,
    machines: {
      capabilityRejection: async () => undefined,
      machineName: async () => 'laptop',
    } as never,
    mayUseMachine: async () => true,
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
  return { service, links, supports, sent, queries, lastQueryId, refusal, unsafe }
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

  it('no link here, no daemon connected anywhere: machine-offline, at once', async () => {
    const { service, links, refusal, sent } = harness({ connectedSomewhere: false })
    links.clear()
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-offline',
    )
    expect(sent).toHaveLength(0)
  })

  it('no link here, the availability cannot be read: machine-offline', async () => {
    const { service, links, refusal } = harness({ connectedSomewhere: undefined })
    links.clear()
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'machine-offline',
    )
  })

  it('no link here, a daemon connected to another process: not-linked-here', async () => {
    const { service, links, refusal } = harness({ connectedSomewhere: true })
    links.clear()
    expect((await refusal(service.ask(TEST_ECHO_QUERY, LAPTOP, { text: '' }))).reason).toBe(
      'not-linked-here',
    )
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
      const deps = {
        link: vi.fn(),
        linkSupports: vi.fn(),
        send: vi.fn(),
        daemonConnectedSomewhere: vi.fn(),
        secretLinkUnsafe: vi.fn(),
        mayUseMachine: vi.fn(),
      }
      const service = new MachineQueryService({
        ...deps,
        machines: {} as never,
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
    const { service, links, refusal, sent } = harness({ connectedSomewhere: false })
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
      daemonConnectedSomewhere: async () => true,
      secretLinkUnsafe: async () => undefined,
      machines: { capabilityRejection, machineName: async () => 'laptop' } as never,
      mayUseMachine: async () => mayUse,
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
