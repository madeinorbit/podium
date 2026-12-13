import { asSessionId, type SessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { createAgentRelayHub, startAgentRelayServer } from './agent-relay'

describe('agent relay hub', () => {
  it('passes plan-limit detail through to the CLI without reducing it to a string', async () => {
    let requestId: string | undefined
    const hub = createAgentRelayHub((message) => {
      if (message.type === 'agentRelayRequest') requestId = message.requestId
    })
    const pending = hub.relay({
      sessionId: asSessionId('s1'),
      router: 'issues',
      proc: 'panelApply',
    })
    if (!requestId) throw new Error('No relay request')
    const planLimit = {
      code: 'plan_limit_reached' as const,
      limit: 'storedBytes' as const,
      allowed: 5_000_000_000,
      current: 4_250_000_000,
    }
    hub.onResult({
      requestId,
      ok: false,
      error: 'Plan limit reached',
      planLimit,
      canUpgrade: false,
    })
    expect(await pending).toEqual({
      ok: false,
      error: 'Plan limit reached',
      planLimit,
      canUpgrade: false,
    })
  })
  it('sends an agentRelayRequest and resolves on the matching result', async () => {
    const sent: any[] = []
    const hub = createAgentRelayHub((m) => sent.push(m))
    const p = hub.relay({
      sessionId: asSessionId('s1'),
      router: 'issues',
      proc: 'ready',
      input: { repoPath: '/r' },
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('agentRelayRequest')
    expect(sent[0].sessionId).toBe('s1')
    expect(hub.pendingCount()).toBe(1)
    hub.onResult({ requestId: sent[0].requestId, ok: true, result: 'DATA' })
    expect(await p).toEqual({ ok: true, result: 'DATA' })
    expect(hub.pendingCount()).toBe(0)
  })

  it('ignores an unknown or duplicate/late result', async () => {
    const sent: any[] = []
    const hub = createAgentRelayHub((m) => sent.push(m))
    const p = hub.relay({ sessionId: asSessionId('s1'), router: 'issues', proc: 'ready' })
    hub.onResult({ requestId: 'nope', ok: true, result: 'x' }) // unknown → ignored
    hub.onResult({ requestId: sent[0].requestId, ok: false, error: 'boom' })
    const r = await p
    expect(r).toEqual({ ok: false, error: 'boom' })
    hub.onResult({ requestId: sent[0].requestId, ok: true, result: 'late' }) // late → no throw, no effect
    expect(hub.pendingCount()).toBe(0)
  })

  it('times out with ok:false when no result arrives', async () => {
    vi.useFakeTimers()
    const hub = createAgentRelayHub(() => {}, { timeoutMs: 1000 })
    const p = hub.relay({ sessionId: asSessionId('s1'), router: 'issues', proc: 'ready' })
    vi.advanceTimersByTime(1001)
    const r = await p
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/timed out/)
    vi.useRealTimers()
  })

  // [POD-854] The urgency-gated blocking send holds messages.send open server-side
  // up to 90s; the loopback relay must OUTLAST that or the CLI throws before the
  // gate returns its honest disposition and the sender resends (duplicate delivery).
  it('gives a blocking proc (messages.send) the longer timeout, not the 30s default', async () => {
    vi.useFakeTimers()
    const sent: { requestId: string }[] = []
    const hub = createAgentRelayHub((m) => sent.push(m as { requestId: string }), {
      timeoutMs: 1000,
      blockingTimeoutMs: 5000,
    })
    const p = hub.relay({
      sessionId: asSessionId('s1'),
      router: 'messages',
      proc: 'send',
      input: {},
    })
    // Past the NORMAL 1000ms timeout — a normal proc would already be dead here.
    vi.advanceTimersByTime(1001)
    // A blocking proc is still pending, so its result still lands.
    hub.onResult({ requestId: sent[0]!.requestId, ok: true, result: { disposition: 'accepted' } })
    expect(await p).toMatchObject({ ok: true, result: { disposition: 'accepted' } })
    vi.useRealTimers()
  })

  it('a non-blocking proc still times out at the 30s default (discrimination)', async () => {
    vi.useFakeTimers()
    const hub = createAgentRelayHub(() => {}, { timeoutMs: 1000, blockingTimeoutMs: 5000 })
    const p = hub.relay({ sessionId: asSessionId('s1'), router: 'issues', proc: 'ready' })
    vi.advanceTimersByTime(1001)
    expect((await p).error).toMatch(/timed out/)
    vi.useRealTimers()
  })

  it('a blocking proc still times out at the longer bound (never hangs)', async () => {
    vi.useFakeTimers()
    const hub = createAgentRelayHub(() => {}, { timeoutMs: 1000, blockingTimeoutMs: 5000 })
    const p = hub.relay({ sessionId: asSessionId('s1'), router: 'messages', proc: 'send' })
    vi.advanceTimersByTime(5001)
    expect((await p).error).toMatch(/timed out/)
    vi.useRealTimers()
  })
})

describe('agent relay server', () => {
  // POD-1229: a taken port used to fail daemon startup, which cost the machine
  // everything else the daemon does. Move the relay and report it instead.
  it('falls back to an ephemeral port when the stable one is taken, and reports the conflict', async () => {
    const first = await startAgentRelayServer({ port: 0, relay: async () => ({ ok: true }) })
    try {
      const second = await startAgentRelayServer({
        port: first.port,
        relay: async () => ({ ok: true, result: 'served' }),
      })
      try {
        expect(second.port).not.toBe(first.port)
        expect(second.portConflict).toEqual({
          preferredPort: first.port,
          boundPort: second.port,
          detail: expect.stringContaining(String(first.port)),
        })
        const res = await fetch(second.endpointFor(asSessionId('s1')), {
          method: 'POST',
          body: JSON.stringify({ proc: 'ready' }),
        })
        expect(await res.json()).toEqual({ ok: true, result: 'served' })
      } finally {
        await second.close()
      }
    } finally {
      await first.close()
    }
  })

  it('POST /session/<sessionId> relays and returns the result', async () => {
    const seen: any[] = []
    const srv = await startAgentRelayServer({
      port: 0,
      relay: async (req) => {
        seen.push(req)
        return { ok: true, result: `ran ${req.proc}` }
      },
    })
    try {
      // endpointFor emits the current /session/ path — the variable handed to a
      // shell says "session", so the URL it names must too (the path is what a
      // human reads to infer what authority the relay carries).
      expect(srv.endpointFor(asSessionId('sX'))).toMatch(/\/session\/sX$/)
      const res = await fetch(srv.endpointFor(asSessionId('sX')), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proc: 'ready', input: { repoPath: '/r' } }),
      })
      const body = await res.json()
      expect(body).toEqual({ ok: true, result: 'ran ready' })
      expect(seen[0]).toMatchObject({ sessionId: 'sX', router: 'issues', proc: 'ready' })
    } finally {
      await srv.close()
    }
  })

  // Read-side tolerance: a session spawned before a rename keeps POSTing to the
  // path baked into its env at spawn time, and a daemon redeploy must not strand
  // it. Every historical prefix stays served even though endpointFor only ever
  // emits the current one. Dropping an arm here breaks every live session at the
  // next restart — the failure this arm exists to prevent.
  it.each([
    'issue',
    'agent',
    'session',
  ])('POST /%s/<sessionId> routes to the same relay handler', async (prefix) => {
    const seen: any[] = []
    const srv = await startAgentRelayServer({
      port: 0,
      relay: async (req) => {
        seen.push(req)
        return { ok: true, result: `ran ${req.proc}` }
      },
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/${prefix}/sLegacy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proc: 'ready', input: { repoPath: '/r' } }),
      })
      const body = await res.json()
      expect(res.status).toBe(200)
      expect(body).toEqual({ ok: true, result: 'ran ready' })
      expect(seen[0]).toMatchObject({ sessionId: 'sLegacy', router: 'issues', proc: 'ready' })
    } finally {
      await srv.close()
    }
  })

  // The prefix and the optional `/open` group are orthogonal in the regex, so
  // they cannot break independently — but the live case worth asserting rather
  // than inferring is the LEGACY one: a session spawned before a rename has the
  // old prefix baked into its env, so its browser shim POSTs `/agent/<sid>/open`
  // after the redeploy that lands the rename.
  it.each([
    'issue',
    'agent',
    'session',
  ])('POST /%s/<sessionId>/open captures the raw URL without entering the command relay', async (prefix) => {
    const opened: Array<{ sessionId: SessionId; url: string }> = []
    let relayCalls = 0
    const srv = await startAgentRelayServer({
      port: 0,
      openUrl: (sessionId, url) => {
        opened.push({ sessionId, url })
        return { ok: true }
      },
      relay: async () => {
        relayCalls++
        return { ok: true }
      },
    })
    try {
      const url =
        'https://auth.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcallback'
      const response = await fetch(`http://127.0.0.1:${srv.port}/${prefix}/sOpen/open`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: url,
      })
      expect(response.status).toBe(202)
      expect(opened).toEqual([{ sessionId: 'sOpen', url }])
      expect(relayCalls).toBe(0)
    } finally {
      await srv.close()
    }
  })

  it('rejects a non-POST or bad path with 404', async () => {
    const srv = await startAgentRelayServer({ port: 0, relay: async () => ({ ok: true }) })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/nope`, { method: 'GET' })
      expect(res.status).toBe(404)
    } finally {
      await srv.close()
    }
  })

  // Regression for the null-body crash: JSON.parse('null') returns null, and the old
  // `if (!body.proc)` guard dereferenced null → TypeError inside the `req.on('end')`
  // listener → uncaughtException → the daemon process exits (local crash-loop DoS).
  it('returns 400 for a null JSON body and stays up (crash regression)', async () => {
    let relayCalls = 0
    const srv = await startAgentRelayServer({
      port: 0,
      relay: async () => {
        relayCalls++
        return { ok: true, result: 'ok' }
      },
    })
    try {
      const res = await fetch(srv.endpointFor(asSessionId('sX')), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ ok: false, error: 'missing proc' })
      expect(relayCalls).toBe(0)
      // Server must still be alive and serving after the malformed request.
      const res2 = await fetch(srv.endpointFor(asSessionId('sX')), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proc: 'ready' }),
      })
      expect(res2.status).toBe(200)
      expect(await res2.json()).toEqual({ ok: true, result: 'ok' })
      expect(relayCalls).toBe(1)
    } finally {
      await srv.close()
    }
  })

  it.each([
    ['[]'],
    ['42'],
    ['"str"'],
    ['true'],
  ])('returns 400 for a non-object JSON body %s', async (payload) => {
    const srv = await startAgentRelayServer({ port: 0, relay: async () => ({ ok: true }) })
    try {
      const res = await fetch(srv.endpointFor(asSessionId('sX')), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ ok: false, error: 'missing proc' })
    } finally {
      await srv.close()
    }
  })

  // Contract: a rejected relay is reported as a 200 with {ok:false, error} (not an HTTP 5xx),
  // so the CLI always parses a structured result rather than a transport failure.
  it('returns 200 {ok:false,error} when the relay rejects', async () => {
    const srv = await startAgentRelayServer({
      port: 0,
      relay: async () => {
        throw new Error('boom')
      },
    })
    try {
      const res = await fetch(srv.endpointFor(asSessionId('sX')), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proc: 'ready' }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: false, error: 'boom' })
    } finally {
      await srv.close()
    }
  })

  it('rejects an over-cap body with 413', async () => {
    let relayCalls = 0
    const srv = await startAgentRelayServer({
      port: 0,
      relay: async () => {
        relayCalls++
        return { ok: true }
      },
    })
    try {
      const huge = 'x'.repeat(1024 * 1024 + 1024) // > 1 MB cap
      const res = await fetch(srv.endpointFor(asSessionId('sX')), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proc: 'ready', input: huge }),
      })
      expect(res.status).toBe(413)
      expect(relayCalls).toBe(0)
    } finally {
      await srv.close()
    }
  })
})
