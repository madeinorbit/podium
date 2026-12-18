/**
 * THE PIPE BETWEEN SERVER PROCESSES (POD-8030) over real Bun sockets: the local adapter's Unix
 * socket, the network adapter's internal listener and its secret, a call that closes, a listener
 * that is gone, and the settings a deployment gives.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId, asWorkspaceId } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../fleet/dir-browse'
import { runtimeCounters } from '../../runtime-health'
import { resetWorkspaceActivity, workspaceActivityFigures } from '../../workspace-activity'
import {
  HOLDS_PIPE_PATH,
  type HoldsAnswer,
  type HoldsCall,
  INTERNAL_ENCRYPTED_ENV,
  INTERNAL_LISTEN_ENV,
  INTERNAL_MAX_IN_FLIGHT_ENV,
  INTERNAL_MAX_IN_FLIGHT_PER_WORKSPACE_ENV,
  INTERNAL_SECRET_ENV,
  INTERNAL_SECRET_PREVIOUS_ENV,
  INTERNAL_URL_ENV,
  type LinkHolderPipe,
  linkHolderPipeFor,
  MACHINE_QUERY_PIPE_PATH,
  networkLinkHolderPipe,
  PIPE_SECRET_HEADER,
  PIPE_WORKSPACE_HEADER,
  PipeBroken,
  type RelayCall,
  type RelayHandler,
  type RelayResult,
  resolveLinkHolderPipeSettings,
  socketLinkHolderPipe,
} from './pipe'
import { MachineQueryService } from './service'

const SECRET = 's'.repeat(40)
const CALL: RelayCall = {
  workspaceId: 'ws-1',
  machineId: 'laptop' as RelayCall['machineId'],
  kind: 'test.echo',
  request: { text: 'hi' },
  timeoutMs: 1_000,
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  resetWorkspaceActivity()
})

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pod-pipe-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A listener's `holds` answer: it holds nothing live. */
const notHeld =
  (holder: string) =>
  (_call: HoldsCall): HoldsAnswer => ({ holder, loaded: false })

function closing<T extends LinkHolderPipe>(pipe: T): T {
  cleanups.push(async () => await pipe.close())
  return pipe
}

describe('the local adapter', () => {
  it('counts round-trip latency, busy answers, typed timeouts and aborted timeouts once', async () => {
    const dir = stateDir()
    const holder = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'health-holder' }))
    await holder.listen(async (call) => {
      const request = call.request as { outcome: string }
      if (request.outcome === 'slow') await new Promise((resolve) => setTimeout(resolve, 100))
      return request.outcome === 'busy'
        ? { ok: false, reason: 'busy' }
        : { ok: false, reason: 'timeout' }
    }, notHeld('health-holder'))
    const caller = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'health-caller' }))
    const before = runtimeCounters.figures().pipe
    await caller.call(
      holder.address as string,
      { ...CALL, request: { outcome: 'busy' } },
      { signal: new AbortController().signal },
    )
    await caller.call(
      holder.address as string,
      { ...CALL, request: { outcome: 'timeout' } },
      { signal: new AbortController().signal },
    )
    await expect(
      caller.call(
        holder.address as string,
        { ...CALL, request: { outcome: 'slow' } },
        { signal: AbortSignal.timeout(20) },
      ),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
    await caller.holds(
      holder.address as string,
      { workspaceId: CALL.workspaceId as never, holder: 'health-holder' },
      { signal: new AbortController().signal },
    )
    const after = runtimeCounters.figures().pipe
    expect(after.latencyMs.count).toBe(before.latencyMs.count + 4)
    expect(after.busy).toBe(before.busy + 1)
    expect(after.timeouts).toBe(before.timeouts + 2)
    expect(after.latencyMs.totalMs).toBeGreaterThan(before.latencyMs.totalMs)
  })

  it('passes one call over a Unix socket that only its user may open, and the answer back', async () => {
    const dir = stateDir()
    const holder = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    const received: RelayCall[] = []
    await holder.listen(async (call) => {
      received.push(call)
      return { ok: true, answer: { text: 'there' } }
    }, notHeld('a'))
    expect(holder.address).toMatch(/^unix:.*pipe\.sock$/)
    const path = (holder.address as string).slice('unix:'.length)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const caller = socketLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const result = await caller.call(holder.address as string, CALL, {
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ ok: true, answer: { text: 'there' } })
    expect(received).toEqual([CALL])
    expect(caller.privateTo(holder.address as string)).toBe(true)
  })

  it('two consecutive builds: fields of the next build are dropped, its new reasons read as failed (POD-8484)', async () => {
    const dir = stateDir()
    const holder = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    const received: RelayCall[] = []
    const answers: unknown[] = [
      { ok: true, answer: { text: 'there' }, servedBy: 'next' },
      { ok: false, reason: 'quota-spent', message: 'Not now.' },
      { held: false, until: 5 },
    ]
    await holder.listen(
      async (call) => {
        received.push(call)
        return answers[received.length - 1] as RelayResult
      },
      (call) => ({ holder: 'a', loaded: call.workspaceId === 'ws-1', since: 1 }) as never,
    )
    const caller = socketLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const address = holder.address as string
    const signal = new AbortController().signal
    // The next build's call: one field more. The holder reads the call without it.
    const nextCall = { ...CALL, priority: 'high' } as RelayCall
    await expect(caller.call(address, nextCall, { signal })).resolves.toEqual({
      ok: true,
      answer: { text: 'there' },
    })
    expect(received[0]).toEqual(CALL)
    await expect(caller.call(address, nextCall, { signal })).resolves.toEqual({
      ok: false,
      reason: 'failed',
      message: 'Not now.',
    })
    await expect(caller.call(address, nextCall, { signal })).resolves.toEqual({ held: false })
    await expect(
      caller.holds(address, { workspaceId: 'ws-1', holder: 'b', asOf: 2 } as never, { signal }),
    ).resolves.toEqual({ holder: 'a', loaded: true })
  })

  it('a second live process over the same state folder takes a socket of its own', async () => {
    const dir = stateDir()
    const first = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'first-holder' }))
    const second = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'second-holder' }))
    await first.listen(async () => ({ held: false }), notHeld('first-holder'))
    await second.listen(async () => ({ held: false }), notHeld('second-holder'))
    expect(second.address).not.toBe(first.address)
  })

  it('closing the call aborts the handler', async () => {
    const dir = stateDir()
    const holder = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    let aborted!: () => void
    const handlerAborted = new Promise<void>((resolve) => {
      aborted = resolve
    })
    let started!: () => void
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    await holder.listen(
      (_call, signal) =>
        new Promise((resolve) => {
          started()
          signal.addEventListener(
            'abort',
            () => {
              aborted()
              resolve({ ok: false, reason: 'cancelled' })
            },
            { once: true },
          )
        }),
      notHeld('a'),
    )
    const close = new AbortController()
    const calling = socketLinkHolderPipe({ stateDir: dir, holder: 'b' })
      .call(holder.address as string, CALL, { signal: close.signal })
      .catch((error: unknown) => error)
    await handlerStarted
    close.abort(new Error('the caller went away'))
    await handlerAborted
    expect(await calling).toMatchObject({ message: 'the caller went away' })
    expect(holder.inFlight.size).toBe(0)
  })

  it('a listener that is gone: PipeBroken, at once', async () => {
    const dir = stateDir()
    const holder = socketLinkHolderPipe({ stateDir: dir, holder: 'a' })
    await holder.listen(async () => ({ held: false }), notHeld('a'))
    const address = holder.address as string
    await holder.close()
    const caller = socketLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const started = performance.now()
    await expect(
      caller.call(address, CALL, { signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(PipeBroken)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('a listener that dies in the middle of a call: PipeBroken, not a wait', async () => {
    const dir = stateDir()
    const holder = socketLinkHolderPipe({ stateDir: dir, holder: 'a' })
    let started!: () => void
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    await holder.listen(
      () =>
        new Promise(() => {
          started()
        }),
      notHeld('a'),
    )
    const calling = socketLinkHolderPipe({ stateDir: dir, holder: 'b' }).call(
      holder.address as string,
      CALL,
      { signal: new AbortController().signal },
    )
    await handlerStarted
    await holder.close()
    await expect(calling).rejects.toBeInstanceOf(PipeBroken)
  })

  it('on Windows: a loopback port that refuses a call without its secret', async () => {
    const holder = closing(
      socketLinkHolderPipe({ stateDir: stateDir(), holder: 'a', platform: 'win32' }),
    )
    await holder.listen(async () => ({ ok: true, answer: 1 }), notHeld('a'))
    expect(holder.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const bare = await fetch(`${holder.address}${MACHINE_QUERY_PIPE_PATH}`, {
      method: 'POST',
      body: JSON.stringify(CALL),
    })
    expect(bare.status).toBe(401)
    const child = socketLinkHolderPipe({
      stateDir: stateDir(),
      holder: 'b',
      platform: 'win32',
      secret: holder.secret as string,
    })
    await expect(
      child.call(holder.address as string, CALL, { signal: new AbortController().signal }),
    ).resolves.toEqual({ ok: true, answer: 1 })
  })
})

describe('the holds question (POD-8180)', () => {
  it('the listener answers with its own id from its holds handler', async () => {
    const dir = stateDir()
    const holder = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    const asked: HoldsCall[] = []
    await holder.listen(
      async () => ({ held: false }),
      (call) => {
        asked.push(call)
        return { holder: 'process-a', loaded: call.workspaceId === 'ws-live' }
      },
    )
    const caller = socketLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const ask = (workspaceId: string) =>
      caller.holds(
        holder.address as string,
        { workspaceId, holder: 'process-a' },
        { signal: new AbortController().signal },
      )
    expect(await ask('ws-live')).toEqual({ holder: 'process-a', loaded: true })
    expect(await ask('ws-other')).toEqual({ holder: 'process-a', loaded: false })
    expect(asked.map((call) => call.workspaceId)).toEqual(['ws-live', 'ws-other'])
  })

  it('a socket nobody listens on is gone: PipeBroken with gone, at once', async () => {
    const dir = stateDir()
    const holder = socketLinkHolderPipe({ stateDir: dir, holder: 'a' })
    await holder.listen(async () => ({ held: false }), notHeld('a'))
    const address = holder.address as string
    await holder.close()
    const caller = socketLinkHolderPipe({ stateDir: dir, holder: 'b' })
    const error = await caller
      .holds(address, { workspaceId: 'ws', holder: 'a' }, { signal: new AbortController().signal })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PipeBroken)
    expect((error as PipeBroken).gone).toBe(true)
  })

  it('a port nobody listens on is gone; a wrong secret is broken but not gone', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const caller = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    const refused = await caller
      .holds(
        `http://127.0.0.1:${port}`,
        { workspaceId: 'ws', holder: 'a' },
        { signal: new AbortController().signal },
      )
      .catch((caught: unknown) => caught)
    expect(refused).toBeInstanceOf(PipeBroken)
    expect((refused as PipeBroken).gone).toBe(true)

    const pipe = closing(
      networkLinkHolderPipe({
        listen: { hostname: '127.0.0.1', port },
        advertise: `http://127.0.0.1:${port}`,
        secret: SECRET,
        encrypted: false,
      }),
    )
    await pipe.listen(async () => ({ held: false }), notHeld('network'))
    const wrong = await networkLinkHolderPipe({ secret: 'w'.repeat(40), encrypted: false })
      .holds(
        pipe.address as string,
        { workspaceId: 'ws', holder: 'network' },
        { signal: new AbortController().signal },
      )
      .catch((caught: unknown) => caught)
    expect(wrong).toBeInstanceOf(PipeBroken)
    expect((wrong as PipeBroken).gone).toBe(false)
    await expect(
      caller.holds(
        pipe.address as string,
        { workspaceId: 'ws', holder: 'network' },
        { signal: new AbortController().signal },
      ),
    ).resolves.toEqual({ holder: 'network', loaded: false })
  })
})

describe('the ready and release calls (POD-9106)', () => {
  it('the directory asks a slot whether it takes workspaces; the take asks a holder to let go', async () => {
    const dir = stateDir()
    const holder = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    const released: HoldsCall[] = []
    await holder.listen(async () => ({ held: false }), notHeld('process-a'), {
      ready: () => ({ holder: 'process-a', ready: true, takes: false }),
      release: async (call) => {
        released.push(call)
        return { holder: 'process-a', released: true }
      },
    })
    const caller = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'b' }))
    const signal = new AbortController().signal
    expect(await caller.ready?.(holder.address as string, { signal })).toEqual({
      holder: 'process-a',
      ready: true,
      takes: false,
    })
    expect(
      await caller.release?.(
        holder.address as string,
        { workspaceId: 'ws-live', holder: 'process-a' },
        { signal },
      ),
    ).toEqual({ holder: 'process-a', released: true })
    expect(released).toEqual([{ workspaceId: 'ws-live', holder: 'process-a' }])
  })

  it('a listener without the handlers refuses both, so the caller reads it as not ready', async () => {
    const dir = stateDir()
    const holder = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'a' }))
    await holder.listen(async () => ({ held: false }), notHeld('process-a'))
    const caller = closing(socketLinkHolderPipe({ stateDir: dir, holder: 'b' }))
    const signal = new AbortController().signal
    await expect(caller.ready?.(holder.address as string, { signal })).rejects.toThrow()
    await expect(
      caller.release?.(holder.address as string, { workspaceId: 'w', holder: 'a' }, { signal }),
    ).rejects.toThrow()
  })
})

describe('the network adapter', () => {
  async function listening(
    query: RelayHandler = async () => ({ ok: true, answer: 'yes' }),
    secret = SECRET,
    previousSecret?: string,
  ) {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const pipe = closing(
      networkLinkHolderPipe({
        listen: { hostname: '127.0.0.1', port },
        advertise: `http://127.0.0.1:${port}`,
        secret,
        ...(previousSecret === undefined ? {} : { previousSecret }),
        encrypted: false,
      }),
    )
    await pipe.listen(query, notHeld('network'))
    return pipe
  }

  it('refuses a relayed member who may not use the machine at the holder', async () => {
    const machineId = asMachineId('laptop')
    const member = asUserId('member:pipe')
    const link = {}
    const mayUseMachine = vi.fn(async () => false)
    const send = vi.fn(() => false)
    const service = new MachineQueryService({
      store: {} as never,
      link: (id) => (id === machineId ? link : undefined),
      linkSupports: () => true,
      send,
      links: { of: async () => undefined, release: async () => {} },
      secretLinkUnsafe: async () => undefined,
      access: {
        machines: {
          capabilityRejection: async () => undefined,
          machineName: async () => 'laptop',
        },
        mayUseMachine,
      },
    })
    cleanups.push(() => service.close())
    const holder = await listening((call, signal) => service.answerRelayed(call, signal))
    const caller = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    await expect(
      caller.call(
        holder.address as string,
        { ...CALL, machineId, member, kind: MACHINE_QUERY_KINDS.dirBrowse.kind, request: {} },
        { signal: new AbortController().signal },
      ),
    ).resolves.toMatchObject({ ok: false, reason: 'forbidden' })
    expect(mayUseMachine).toHaveBeenCalledWith(member, machineId)
    expect(send).not.toHaveBeenCalled()
  })

  /** Fill exactly eight slots per workspace. The test decides when the slow calls finish. */
  async function holding(count: number) {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let ready!: () => void
    const full = new Promise<void>((resolve) => {
      ready = resolve
    })
    let started = 0
    const pipe = await listening(async () => {
      if (++started <= count) {
        if (started === count) ready()
        await pending
      }
      return { ok: true, answer: 'yes' }
    })
    const caller = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    const address = pipe.address as string
    const ask = (call: RelayCall) =>
      caller.call(address, call, { signal: new AbortController().signal })
    const slow = Array.from({ length: count }, (_, index) =>
      ask({ ...CALL, workspaceId: `ws-${1 + Math.floor(index / 8)}` }),
    )
    cleanups.push(async () => {
      release()
      await Promise.all(slow)
    })
    await full
    return { pipe, caller, address, ask, release, slow }
  }

  const busy = (workspaceId: string) =>
    workspaceActivityFigures(asWorkspaceId(workspaceId))?.pipeBusy ?? 0

  it('refuses a ninth query while another workspace still runs', async () => {
    const { ask, release, slow, pipe } = await holding(8)
    expect(await ask(CALL)).toEqual({ ok: false, reason: 'busy' })
    expect(await ask({ ...CALL, workspaceId: 'ws-2' })).toEqual({ ok: true, answer: 'yes' })
    expect([...pipe.inFlight]).toEqual([['ws-1', 8]])
    expect(busy('ws-1')).toBe(1)
    expect(busy('ws-2')).toBe(0)
    release()
    await Promise.all(slow)
    expect(pipe.inFlight.size).toBe(0)
    expect(busy('ws-1')).toBe(1)
    expect(await ask(CALL)).toEqual({ ok: true, answer: 'yes' })
  })

  it('answers holds within 100 ms with 64 calls in flight and refuses another workspace', async () => {
    const { caller, address, ask, pipe } = await holding(64)
    const started = performance.now()
    const answer = await caller.holds(
      address,
      { workspaceId: CALL.workspaceId, holder: 'network' },
      { signal: new AbortController().signal },
    )
    const elapsed = performance.now() - started
    expect(answer).toEqual({ holder: 'network', loaded: false })
    expect(elapsed).toBeLessThan(100)
    expect(await ask({ ...CALL, workspaceId: 'ws-9' })).toEqual({ ok: false, reason: 'busy' })
    expect([...pipe.inFlight.values()]).toEqual(Array(8).fill(8))
    expect(busy('ws-1')).toBe(0)
    expect(busy('ws-9')).toBe(1)
  })

  it('shares the limit with live control and refuses before parsing a query body', async () => {
    const { ask, address } = await holding(8)
    expect(await ask({ ...CALL, callId: crypto.randomUUID() })).toEqual({
      ok: false,
      reason: 'busy',
    })
    const post = (secret: string) =>
      fetch(`${address}${MACHINE_QUERY_PIPE_PATH}`, {
        method: 'POST',
        headers: { [PIPE_WORKSPACE_HEADER]: CALL.workspaceId, [PIPE_SECRET_HEADER]: secret },
        body: '{',
      })
    expect((await post('incorrect')).status).toBe(401)
    expect(await (await post(SECRET)).json()).toEqual({ ok: false, reason: 'busy' })
    expect(busy('ws-1')).toBe(2)
  })

  it('releases slots after invalid bodies, mismatched workspaces and handler errors', async () => {
    let dispatched = 0
    const pipe = await listening(async () => {
      dispatched++
      throw new Error('test handler failed')
    })
    const post = (body: string) =>
      fetch(`${pipe.address}${MACHINE_QUERY_PIPE_PATH}`, {
        method: 'POST',
        headers: { [PIPE_WORKSPACE_HEADER]: CALL.workspaceId, [PIPE_SECRET_HEADER]: SECRET },
        body,
      })
    expect((await post('{')).status).toBe(400)
    expect((await post(JSON.stringify({ ...CALL, workspaceId: 'ws-2' }))).status).toBe(400)
    expect((await post(JSON.stringify(CALL))).status).toBe(500)
    expect(dispatched).toBe(1)
    expect(pipe.inFlight.size).toBe(0)
  })

  it('refuses a call without the secret or with a wrong one (401)', async () => {
    const pipe = await listening()
    const url = `${pipe.address}${MACHINE_QUERY_PIPE_PATH}`
    const post = (headers: Record<string, string>) =>
      fetch(url, {
        method: 'POST',
        headers: { ...headers, [PIPE_WORKSPACE_HEADER]: CALL.workspaceId },
        body: JSON.stringify(CALL),
      })
    expect((await post({})).status).toBe(401)
    expect((await post({ [PIPE_SECRET_HEADER]: 'x'.repeat(40) })).status).toBe(401)
    expect((await post({ [PIPE_SECRET_HEADER]: SECRET.slice(1) })).status).toBe(401)
    expect((await post({ [PIPE_SECRET_HEADER]: SECRET })).status).toBe(200)
    const noWorkspace = await fetch(url, {
      method: 'POST',
      headers: { [PIPE_SECRET_HEADER]: SECRET },
      body: JSON.stringify(CALL),
    })
    expect(noWorkspace.status).toBe(400)
  })

  it('a caller with the secret gets the answer; another path is 404', async () => {
    const pipe = await listening()
    const caller = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    await expect(
      caller.call(pipe.address as string, CALL, { signal: new AbortController().signal }),
    ).resolves.toEqual({ ok: true, answer: 'yes' })
    const other = await fetch(`${pipe.address}/trpc`, {
      headers: { [PIPE_SECRET_HEADER]: SECRET },
    })
    expect(other.status).toBe(404)
  })

  const oldSecret = 'a'.repeat(32)
  const newSecret = 'b'.repeat(40)
  for (const { phase, secret, previousSecret, accepted } of [
    {
      phase: 'expand acceptance while sending old',
      secret: oldSecret,
      previousSecret: newSecret,
      accepted: [oldSecret, newSecret],
    },
    {
      phase: 'switch callers to new',
      secret: newSecret,
      previousSecret: oldSecret,
      accepted: [oldSecret, newSecret],
    },
    {
      phase: 'drop old',
      secret: newSecret,
      previousSecret: undefined,
      accepted: [newSecret],
    },
  ]) {
    it(`rotation: ${phase}; accepts the right secrets and sends current only`, async () => {
      const pipe = await listening(undefined, secret, previousSecret)
      for (const sent of [oldSecret, newSecret, 'c'.repeat(40), 'short', undefined]) {
        for (const path of [MACHINE_QUERY_PIPE_PATH, HOLDS_PIPE_PATH]) {
          const response = await fetch(`${pipe.address}${path}`, {
            method: 'POST',
            headers: {
              ...(sent === undefined ? {} : { [PIPE_SECRET_HEADER]: sent }),
              ...(path === MACHINE_QUERY_PIPE_PATH
                ? { [PIPE_WORKSPACE_HEADER]: CALL.workspaceId }
                : {}),
            },
            body: JSON.stringify(
              path === HOLDS_PIPE_PATH ? { workspaceId: 'ws-1', holder: 'network' } : CALL,
            ),
          })
          expect(response.status).toBe(sent !== undefined && accepted.includes(sent) ? 200 : 401)
          await response.text()
        }
      }

      const caller = networkLinkHolderPipe({
        secret,
        ...(previousSecret === undefined ? {} : { previousSecret }),
        encrypted: false,
      })
      const currentOnly = await listening(undefined, secret)
      const options = { signal: new AbortController().signal }
      const holds = { workspaceId: 'ws-1', holder: 'network' }
      await expect(caller.call(currentOnly.address as string, CALL, options)).resolves.toEqual({
        ok: true,
        answer: 'yes',
      })
      await expect(caller.holds(currentOnly.address as string, holds, options)).resolves.toEqual({
        holder: 'network',
        loaded: false,
      })
      if (previousSecret !== undefined) {
        const previousOnly = await listening(undefined, previousSecret)
        await expect(caller.call(previousOnly.address as string, CALL, options)).rejects.toThrow(
          '401',
        )
        await expect(caller.holds(previousOnly.address as string, holds, options)).rejects.toThrow(
          '401',
        )
      }
    })
  }

  it('a caller with the wrong secret gets PipeBroken', async () => {
    const pipe = await listening()
    const caller = networkLinkHolderPipe({ secret: 'w'.repeat(40), encrypted: false })
    await expect(
      caller.call(pipe.address as string, CALL, { signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(PipeBroken)
  })

  it('private only over https, loopback, or a path the deployment declares encrypted', () => {
    const plain = networkLinkHolderPipe({ secret: SECRET, encrypted: false })
    expect(plain.privateTo('http://10.0.0.2:18790')).toBe(false)
    expect(plain.privateTo('https://10.0.0.2:18790')).toBe(true)
    expect(plain.privateTo('http://127.0.0.1:18790')).toBe(true)
    const declared = networkLinkHolderPipe({ secret: SECRET, encrypted: true })
    expect(declared.privateTo('http://10.0.0.2:18790')).toBe(true)
  })
})

describe('the settings', () => {
  it('none set: the local adapter, nothing to configure', () => {
    expect(resolveLinkHolderPipeSettings({}, true)).toBeUndefined()
    expect(linkHolderPipeFor({ env: {}, listens: true, stateDir: '/tmp', holder: 'a' }).kind).toBe(
      'local',
    )
  })

  it('a machine process needs its listen address, its advertised address and the secret', () => {
    expect(() => resolveLinkHolderPipeSettings({ [INTERNAL_SECRET_ENV]: SECRET }, true)).toThrow(
      INTERNAL_LISTEN_ENV,
    )
    expect(() =>
      resolveLinkHolderPipeSettings(
        { [INTERNAL_LISTEN_ENV]: '0.0.0.0:18790', [INTERNAL_URL_ENV]: 'http://a:18790' },
        true,
      ),
    ).toThrow(INTERNAL_SECRET_ENV)
    expect(() =>
      resolveLinkHolderPipeSettings(
        { [INTERNAL_SECRET_ENV]: 'short', [INTERNAL_LISTEN_ENV]: '0.0.0.0:1' },
        true,
      ),
    ).toThrow(INTERNAL_SECRET_ENV)
    expect(
      resolveLinkHolderPipeSettings(
        {
          [INTERNAL_SECRET_ENV]: SECRET,
          [INTERNAL_LISTEN_ENV]: '0.0.0.0:18790',
          [INTERNAL_URL_ENV]: 'http://machine-1.internal:18790/',
          [INTERNAL_ENCRYPTED_ENV]: 'true',
        },
        true,
      ),
    ).toEqual({
      listen: { hostname: '0.0.0.0', port: 18790 },
      limits: { total: 64, perWorkspace: 8 },
      advertise: 'http://machine-1.internal:18790',
      secret: SECRET,
      encrypted: true,
    })
  })

  it('reads listener limits at startup and refuses invalid values by name', () => {
    const env = {
      [INTERNAL_SECRET_ENV]: SECRET,
      [INTERNAL_LISTEN_ENV]: '127.0.0.1:18790',
      [INTERNAL_URL_ENV]: 'http://127.0.0.1:18790',
      [INTERNAL_MAX_IN_FLIGHT_ENV]: '10',
      [INTERNAL_MAX_IN_FLIGHT_PER_WORKSPACE_ENV]: '2',
    }
    expect(resolveLinkHolderPipeSettings(env, true)?.limits).toEqual({ total: 10, perWorkspace: 2 })
    for (const key of [INTERNAL_MAX_IN_FLIGHT_ENV, INTERNAL_MAX_IN_FLIGHT_PER_WORKSPACE_ENV]) {
      for (const value of ['0', '-1', '1.5', 'many']) {
        expect(() => resolveLinkHolderPipeSettings({ ...env, [key]: value }, true)).toThrow(key)
      }
    }
  })

  it('a process that only calls needs only the secret', () => {
    expect(resolveLinkHolderPipeSettings({ [INTERNAL_SECRET_ENV]: SECRET }, false)).toEqual({
      secret: SECRET,
      encrypted: false,
    })
  })

  it('accepts a distinct previous secret of at least 32 characters on listeners and callers', () => {
    const previousSecret = 'p'.repeat(32)
    for (const listens of [false, true]) {
      expect(
        resolveLinkHolderPipeSettings(
          {
            [INTERNAL_SECRET_ENV]: SECRET,
            [INTERNAL_SECRET_PREVIOUS_ENV]: previousSecret,
            [INTERNAL_LISTEN_ENV]: '127.0.0.1:18790',
            [INTERNAL_URL_ENV]: 'http://127.0.0.1:18790',
          },
          listens,
        ),
      ).toMatchObject({ secret: SECRET, previousSecret, encrypted: false })
    }
  })

  it('refuses a short or equal previous secret at boot, without printing its value', () => {
    for (const listens of [false, true]) {
      for (const previousSecret of ['p'.repeat(31), SECRET]) {
        const env = {
          [INTERNAL_SECRET_ENV]: SECRET,
          [INTERNAL_SECRET_PREVIOUS_ENV]: previousSecret,
        }
        expect(() => resolveLinkHolderPipeSettings(env, listens)).toThrow(
          INTERNAL_SECRET_PREVIOUS_ENV,
        )
        expect(() => resolveLinkHolderPipeSettings(env, listens)).not.toThrow(previousSecret)
      }
    }
  })

  it('a previous secret alone needs the current one instead of falling back to the local pipe', () => {
    expect(() =>
      resolveLinkHolderPipeSettings({ [INTERNAL_SECRET_PREVIOUS_ENV]: SECRET }, false),
    ).toThrow(INTERNAL_SECRET_ENV)
  })

  it('refuses a malformed listen address, advertised address or encrypted flag', () => {
    const base = { [INTERNAL_SECRET_ENV]: SECRET, [INTERNAL_URL_ENV]: 'http://a:1' }
    expect(() =>
      resolveLinkHolderPipeSettings({ ...base, [INTERNAL_LISTEN_ENV]: 'nope' }, true),
    ).toThrow(INTERNAL_LISTEN_ENV)
    expect(() =>
      resolveLinkHolderPipeSettings(
        { ...base, [INTERNAL_LISTEN_ENV]: '0.0.0.0:1', [INTERNAL_URL_ENV]: 'ftp://a' },
        true,
      ),
    ).toThrow(INTERNAL_URL_ENV)
    expect(() =>
      resolveLinkHolderPipeSettings(
        { [INTERNAL_SECRET_ENV]: SECRET, [INTERNAL_ENCRYPTED_ENV]: 'yes' },
        false,
      ),
    ).toThrow(INTERNAL_ENCRYPTED_ENV)
  })
})
