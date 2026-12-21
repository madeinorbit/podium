/**
 * A LIVE SESSION'S CONTEXT READ END TO END (POD-8163): the `sessions.contextRead` procedure, the
 * server's row-based `SessionContextReads`, the `session.context-read` machine query through the
 * daemon's real query runner, and the reference driver. The link between them is played here:
 * it carries `machineQuery` and `machineQueryCancel` frames and the answers, and can be lost.
 */
import { randomUUID } from 'node:crypto'
import {
  asMachineId,
  asSessionId,
  asUserId,
  type ContextDetailResult,
  type ContextSummary,
} from '@podium/model'
import {
  type AnyMachineQueryKind,
  CAP_MACHINE_QUERIES_V1,
  MachineQueryMessage,
} from '@podium/protocol'
import type { DaemonMessage, SessionContextReadInput } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { machineQueryKinds } from '../apps/daemon/src/machine-queries/kinds'
import { MachineQueryRunner } from '../apps/daemon/src/machine-queries/runner'
import '../apps/daemon/src/runtime/context-reads'
import { userCommandPrincipal } from '../apps/server/src/command-principal'
import { queryProcedures } from '../apps/server/src/modules/derived-family'
import { MachineQueryRefused } from '../apps/server/src/modules/machine-queries'
import { SessionContextReads } from '../apps/server/src/modules/sessions/context-reads'
import { SESSION_QUERIES } from '../apps/server/src/modules/sessions/queries'
import { SELF_HOSTED_WORKSPACE_ID } from '../apps/server/src/self-hosted-workspace'
import { type Context, t } from '../apps/server/src/trpc'
import {
  createFakeServerDriver,
  resetFakeRuntime,
} from '../packages/harness/src/driver/testing/fake-driver'
import {
  testHarnessContext,
  testSessionTerms,
} from '../packages/harness/src/driver/testing/harness-context'
import { unsupported } from '../packages/harness/src/manifest'

const at = '2026-11-21T12:00:00.000Z'
const quantity = (value: number) => ({
  value,
  accuracy: 'reported' as const,
  source: 'invented observation',
})
const machineId = asMachineId('invented-context-machine')
const owner = asUserId('invented-owner')
const releases: (() => void | Promise<void>)[] = []
beforeEach(resetFakeRuntime)
afterEach(async () => {
  for (const release of releases.splice(0).reverse()) await release()
  vi.useRealTimers()
})

async function fixture(caps: readonly string[] = [CAP_MACHINE_QUERIES_V1]) {
  const driver = createFakeServerDriver()
  const handle = await driver.create({
    harness: 'invented-context-harness',
    ...testSessionTerms(),
    harnessContext: testHarnessContext({ kind: 'codex' }),
    selection: { auth: 'api-key', platform: 'linux', available: ['fake'] },
    workdir: '/tmp/invented-context',
    model: {},
    instructions: unsupported('No hidden channel'),
    mcpServers: unsupported('No extension channel'),
  })
  releases.push(() => handle.kill())
  const sample = {
    id: 'invented-sample',
    at,
    bindingVersion: 1,
    observerGeneration: 1,
    turnEpoch: 0,
    contextRevision: 1,
    nativeSessionId: handle.binding.resume?.value,
  }
  const summary: Extract<ContextSummary, { status: 'available' }> = {
    version: 1,
    status: 'available',
    sample,
    model: { modelId: 'invented-observed-model' },
    occupancy: { basis: 'current-context', usedTokens: quantity(20) },
  }
  const detail: ContextDetailResult = {
    version: 1,
    status: 'available',
    sample,
    lastRequest: { input: quantity(20), output: quantity(10) },
  }
  driver.control.contextObservation(handle.binding.sessionId, summary, detail)
  // The frames the server sent the daemon, by type.
  const frames: string[] = []
  let connected = true
  let owned = true
  let currentHandle: typeof handle | undefined = handle
  // THE LINK: the daemon's answers go back to the asker waiting on their id.
  const waiting = new Map<
    string,
    { resolve: (answer: unknown) => void; reject: (error: unknown) => void }
  >()
  const link = {
    send(message: DaemonMessage) {
      if (message.type !== 'machineQueryAnswer') throw new Error('Unexpected daemon frame')
      const waiter = waiting.get(message.id)
      waiting.delete(message.id)
      if (!waiter) return
      if (message.ok) waiter.resolve(message.answer)
      else waiter.reject(new MachineQueryRefused(message.reason ?? 'failed', message.message))
    },
  }
  // The daemon's bound drivers, as its query handler reads them.
  const agentRuntime = {
    handleFor: (id: string) => (id === handle.binding.sessionId ? currentHandle : undefined),
    capabilitiesFor: () => driver.capabilities(),
  }
  const runner = new MachineQueryRunner({
    kinds: machineQueryKinds,
    send: (message) => link.send(message),
    context: () => ({ agentRuntime }) as never,
  })
  /** The server's ask over the link, as `MachineQueryService.ask` does it. */
  const ask = async (
    kind: AnyMachineQueryKind,
    _machine: unknown,
    request: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => {
    if (!connected) throw new MachineQueryRefused('machine-offline')
    if (!caps.includes(CAP_MACHINE_QUERIES_V1)) throw new MachineQueryRefused('machine-too-old')
    const message = MachineQueryMessage.parse({
      type: 'machineQuery',
      id: randomUUID(),
      kind: kind.kind,
      request,
      timeoutMs: options?.timeoutMs ?? kind.timeoutMs,
    })
    return await new Promise((resolve, reject) => {
      waiting.set(message.id, {
        resolve: (answer) => resolve(kind.answer.parse(answer)),
        reject,
      })
      options?.signal?.addEventListener(
        'abort',
        () => {
          if (!waiting.delete(message.id)) return
          frames.push('machineQueryCancel')
          runner.onCancel({ type: 'machineQueryCancel', id: message.id })
          reject(new MachineQueryRefused('cancelled'))
        },
        { once: true },
      )
      frames.push(message.type)
      runner.onQuery(message)
    })
  }
  const store = {
    sessions: {
      getSession: vi.fn(async () =>
        owned ? { ownerUserId: owner, status: 'live', machineId } : undefined,
      ),
    },
  }
  const reads = new SessionContextReads({ store: store as never, queries: { ask } as never })
  const context = {
    workspace: {
      id: SELF_HOSTED_WORKSPACE_ID,
      store,
      services: {
        contextReads: reads,
        sessionHistory: { concurrency: async () => ({ peak: 0 }) },
        machines: {},
      },
      capabilities: {},
    },
    repos: {},
    machineQueries: () => ({ ask }),
    capability: {
      role: 'member',
      scope: { kind: 'owned', userId: owner },
      actorUser: owner,
      onBehalfOf: owner,
    },
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, owner, 'member'),
  } as unknown as Context
  const router = t.router({
    sessions: t.router(
      queryProcedures('sessions', {
        contextRead: SESSION_QUERIES.contextRead,
        legacy: SESSION_QUERIES.concurrencyHistory,
      }),
    ),
  })
  const input: SessionContextReadInput = {
    sessionId: handle.binding.sessionId,
    read: { intent: 'breakdown', sample, timeoutMs: 1000, maxRows: 16 },
  }
  const invoke = (request = input, signal?: AbortSignal) =>
    router.createCaller(context, { signal }).sessions.contextRead(request)
  const native = vi.spyOn(handle.context!, 'detail')
  const cheap = vi.spyOn(handle.context!, 'summary')
  const send = vi.spyOn(handle, 'send')
  const create = vi.spyOn(driver, 'create')
  const resume = vi.spyOn(driver, 'resume')
  return {
    driver,
    handle,
    sample,
    summary,
    detail,
    frames,
    input,
    invoke,
    legacy: () => router.createCaller(context).sessions.legacy(),
    native,
    cheap,
    send,
    create,
    resume,
    store,
    reads,
    link,
    agentRuntime,
    /** The link ends: every query on it is `link-lost`, and the daemon stops them. */
    disconnect: () => {
      connected = false
      for (const waiter of waiting.values()) waiter.reject(new MachineQueryRefused('link-lost'))
      waiting.clear()
      runner.linkDown()
    },
    deny: () => {
      owned = false
    },
    unbind: () => {
      currentHandle = undefined
    },
    publish(next: Extract<ContextSummary, { status: 'available' }>) {
      driver.control.contextObservation(handle.binding.sessionId, next, {
        ...detail,
        sample: next.sample,
      })
    },
  }
}
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('a context read through the session.context-read query and the reference driver', () => {
  it('never refreshes snapshots or summary probes when reading detail, including an old sample', async () => {
    const f = await fixture()
    const snapshot = vi.spyOn(f.handle, 'snapshot').mockImplementation(() => {
      throw new Error('A snapshot would refresh native telemetry')
    })
    expect(await f.invoke()).toMatchObject({ result: { status: 'available' } })
    const next = { ...f.summary, sample: { ...f.sample, id: 'native-newer-than-asked' } }
    f.publish(next)
    // The caller still asks for the old sample. The driver's cached detail preflight must
    // refuse it, rather than refreshing to discover it is old.
    expect(await f.invoke()).toMatchObject({ result: { status: 'superseded', sample: f.sample } })
    expect(snapshot).not.toHaveBeenCalled()
    expect(f.cheap).not.toHaveBeenCalled()
  })
  it('keeps existing two-argument query handlers working through the signal conduit', async () => {
    const f = await fixture()
    expect(await f.legacy()).toEqual({ peak: 0 })
    expect(f.frames).toEqual([])
  })
  it('refuses an answer naming a different session', async () => {
    const f = await fixture()
    const send = f.link.send.bind(f.link)
    vi.spyOn(f.link, 'send').mockImplementation((message) => {
      if (message.type === 'machineQueryAnswer' && message.ok)
        send({
          ...message,
          answer: { ...(message.answer as object), sessionId: asSessionId('another-session') },
        })
      else send(message)
    })
    expect(await f.invoke()).toMatchObject({
      result: { status: 'refused', reason: { code: 'wrong-session' } },
    })
  })
  it('declines a bound summary-only driver before native detail IO', async () => {
    const f = await fixture()
    vi.spyOn(f.agentRuntime, 'capabilitiesFor').mockReturnValue({
      ...f.driver.capabilities(),
      context: { supported: true, value: { summary: 'passive', detail: 'none' } },
    })
    expect(await f.invoke()).toMatchObject({ result: { status: 'unsupported' } })
    expect(f.native).not.toHaveBeenCalled()
  })
  it('routes explicit breakdown and cheap summary without generation, resume or summary replacement', async () => {
    const f = await fixture()
    expect(await f.invoke()).toEqual({ intent: 'breakdown', result: f.detail })
    expect(f.native).toHaveBeenCalledOnce()
    expect(f.native.mock.calls[0]?.[0]).toMatchObject({
      sample: f.sample,
      timeoutMs: 1000,
      maxRows: 16,
    })
    expect(
      await f.invoke({
        sessionId: f.input.sessionId,
        read: { intent: 'summary', timeoutMs: 1000 },
      }),
    ).toMatchObject({
      intent: 'summary',
      result: { status: 'observation', observation: { context: f.summary } },
    })
    expect(f.cheap).toHaveBeenCalledOnce()
    expect(f.send).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.resume).not.toHaveBeenCalled()
    expect(f.frames).toEqual(['machineQuery', 'machineQuery'])
  })
  it('two observers read on their own: cancelling one does not cancel the other', async () => {
    const f = await fixture()
    const first = deferred<ContextDetailResult>()
    const second = deferred<ContextDetailResult>()
    f.native.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const abort = new AbortController()
    const a = f.invoke(f.input, abort.signal)
    const b = f.invoke()
    await vi.waitFor(() => expect(f.native).toHaveBeenCalledTimes(2))
    abort.abort()
    expect(await a).toMatchObject({ result: { status: 'cancelled', sample: f.sample } })
    expect(f.native.mock.calls[1]?.[0].signal?.aborted).toBe(false)
    second.resolve(f.detail)
    expect(await b).toEqual({ intent: 'breakdown', result: f.detail })
    first.resolve(f.detail)
    expect(f.frames).toEqual(['machineQuery', 'machineQuery', 'machineQueryCancel'])
  })
  it('propagates cancellation through the query conduit and the cancel frame', async () => {
    const f = await fixture()
    const pending = deferred<ContextDetailResult>()
    f.native.mockReturnValueOnce(pending.promise)
    const abort = new AbortController()
    const result = f.invoke(f.input, abort.signal)
    await vi.waitFor(() => expect(f.native).toHaveBeenCalledOnce())
    abort.abort()
    expect(await result).toMatchObject({ result: { status: 'cancelled' } })
    await vi.waitFor(() => expect(f.native.mock.calls[0]?.[0].signal?.aborted).toBe(true))
    expect(f.frames).toContain('machineQueryCancel')
    pending.resolve(f.detail)
  })
  it('reads a later sample on its own while an earlier read is still out', async () => {
    const f = await fixture()
    const old = deferred<ContextDetailResult>()
    f.native.mockReturnValueOnce(old.promise)
    const a = f.invoke()
    await vi.waitFor(() => expect(f.native).toHaveBeenCalledOnce())
    const next = { ...f.summary, sample: { ...f.sample, id: 'later-sample' } }
    f.publish(next)
    const b = await f.invoke({
      ...f.input,
      read: { ...f.input.read, intent: 'breakdown', sample: next.sample, maxRows: 16 },
    })
    expect(b).toMatchObject({ result: { status: 'available', sample: next.sample } })
    old.resolve(f.detail)
    // The earlier read answers for the sample it asked about, never for the later one.
    expect(await a).toMatchObject({ result: { sample: f.sample } })
    expect(f.native).toHaveBeenCalledTimes(2)
  })
  it.each(['rebind', 'disconnect'] as const)('rejects an answer after %s', async (boundary) => {
    const f = await fixture()
    const old = deferred<ContextDetailResult>()
    f.native.mockReturnValueOnce(old.promise)
    const request = f.invoke()
    await vi.waitFor(() => expect(f.native).toHaveBeenCalledOnce())
    if (boundary === 'rebind') f.unbind()
    if (boundary === 'disconnect') f.disconnect()
    old.resolve(f.detail)
    expect(await request).toMatchObject({
      result: { status: boundary === 'disconnect' ? 'unavailable' : 'superseded' },
    })
  })
  it('denies a second observer before any frame and reauthorizes the first after IO', async () => {
    const f = await fixture()
    const old = deferred<ContextDetailResult>()
    f.native.mockReturnValueOnce(old.promise)
    const allowed = f.invoke()
    await vi.waitFor(() => expect(f.native).toHaveBeenCalledOnce())
    f.deny()
    expect(await f.invoke()).toMatchObject({
      result: { status: 'refused', reason: { code: 'unauthorized' } },
    })
    // The denied observer sent nothing.
    expect(f.frames).toEqual(['machineQuery'])
    old.resolve(f.detail)
    expect(await allowed).toMatchObject({
      result: { status: 'refused', reason: { code: 'unauthorized' } },
    })
    expect(f.native).toHaveBeenCalledOnce()
  })
  it('settles a daemon without machine queries as unsupported without sending a frame', async () => {
    const f = await fixture([])
    expect(await f.invoke()).toMatchObject({
      result: { status: 'unsupported', reason: { code: 'unsupported-peer' } },
    })
    expect(f.frames).toEqual([])
    expect(f.native).not.toHaveBeenCalled()
  })
  it('refuses unbounded input before any frame, and an old sample at the driver', async () => {
    const f = await fixture()
    await expect(
      f.invoke({
        ...f.input,
        read: { ...f.input.read, intent: 'breakdown', sample: f.sample, maxRows: 129 },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(f.frames).toEqual([])
    expect(f.native).not.toHaveBeenCalled()
    expect(
      await f.invoke({
        ...f.input,
        read: {
          ...f.input.read,
          intent: 'breakdown',
          sample: { ...f.sample, id: 'obsolete' },
          maxRows: 16,
        },
      }),
    ).toMatchObject({ result: { status: 'superseded' } })
  })
  it('refuses oversized normalized detail and permits a deliberate later retry', async () => {
    const f = await fixture()
    f.native.mockResolvedValueOnce({
      ...f.detail,
      lastRequest: { input: { ...quantity(20), source: 'x'.repeat(257) } },
    } as ContextDetailResult)
    expect(await f.invoke()).toMatchObject({
      result: { status: 'refused', reason: { code: 'invalid-response' } },
    })
    expect(await f.invoke()).toMatchObject({ result: { status: 'available' } })
  })
  it('bounds a nonresponding driver and aborts native work on timeout', async () => {
    const f = await fixture()
    const old = deferred<ContextDetailResult>()
    f.native.mockReturnValueOnce(old.promise)
    const result = f.invoke({ ...f.input, read: { ...f.input.read, timeoutMs: 40 } })
    await vi.waitFor(() => expect(f.native).toHaveBeenCalledOnce(), { interval: 1 })
    expect(await result).toMatchObject({
      result: { status: 'unavailable', reason: { code: 'timed-out' } },
    })
    await vi.waitFor(() => expect(f.native.mock.calls[0]?.[0].signal?.aborted).toBe(true))
    old.resolve(f.detail)
  })
  it('does not inspect or resume a dead headless/native process', async () => {
    const f = await fixture()
    vi.spyOn(f.handle, 'health').mockResolvedValue({ alive: false } as never)
    expect(await f.invoke()).toMatchObject({
      result: { status: 'unavailable', reason: { code: 'not-running' } },
    })
    expect(f.native).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
    expect(f.resume).not.toHaveBeenCalled()
  })
})
