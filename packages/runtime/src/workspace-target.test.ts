import { describe, expect, it } from 'vitest'
import {
  CONNECT_TOKEN_INVALID,
  dialsWithoutDirectory,
  type LiveAsk,
  LiveDialPolicy,
  type LiveTarget,
  liveDialUrl,
  liveWhereUrl,
  parseLiveTarget,
  resolveLive,
  WORKSPACE_HOLDER_UNREACHABLE,
} from './workspace-target'

const TARGET: LiveTarget = {
  workspaceId: 'ws_1',
  slot: 'm2',
  base: 'https://podium.example/live/m2',
  token: 'tok',
  expiresInMs: 60_000,
}

const answer = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? 'not json' : JSON.stringify(body), { status, headers })

const html = (status: number) =>
  new Response('<!doctype html><title>Podium</title>', {
    status,
    headers: { 'content-type': 'text/html' },
  })

/** The resolver's dependencies for one scripted answer. */
const with_ = (response: Response | Error) => ({
  fetch: async () => {
    if (response instanceof Error) throw response
    return response
  },
})

describe('the directory request', () => {
  it('asks the public origin, whatever scheme the caller holds', () => {
    expect(
      liveWhereUrl({
        serverUrl: 'wss://podium.example/client?v=9',
        use: 'client',
        workspace: 'acme',
      }),
    ).toBe('https://podium.example/live/where?workspace=acme&use=client')
    expect(
      liveWhereUrl({
        serverUrl: 'ws://127.0.0.1:7777',
        use: 'daemon',
        avoid: 'm1',
        workspace: 'ws_1',
      }),
    ).toBe('http://127.0.0.1:7777/live/where?workspace=ws_1&use=daemon&avoid=m1')
  })

  it("carries a daemon's wire window", () => {
    expect(
      liveWhereUrl({
        serverUrl: 'https://podium.example',
        use: 'daemon',
        workspace: 'ws_1',
        wire: { v: 12, vmin: 10 },
      }),
    ).toBe('https://podium.example/live/where?workspace=ws_1&use=daemon&v=12&vmin=10')
  })

  it('omits the workspace on a self-hosted server that names its one workspace', () => {
    expect(liveWhereUrl({ serverUrl: 'http://box:7777', use: 'machine' })).toBe(
      'http://box:7777/live/where?use=machine',
    )
  })

  it('reads only a whole answer', () => {
    expect(parseLiveTarget(TARGET)).toEqual(TARGET)
    expect(parseLiveTarget({ ...TARGET, token: '' })).toBeUndefined()
    expect(parseLiveTarget({ ...TARGET, base: 'ftp://x' })).toBeUndefined()
    expect(parseLiveTarget({ ...TARGET, expiresInMs: '60' })).toBeUndefined()
    expect(parseLiveTarget('nope')).toBeUndefined()
  })

  it('sorts the answers a caller acts on', async () => {
    const ask = { serverUrl: 'https://podium.example', use: 'client' as const, workspace: 'acme' }
    expect(await resolveLive(ask, with_(answer(200, TARGET)))).toEqual({ ok: true, target: TARGET })
    expect(
      await resolveLive(ask, with_(answer(404, { error: 'workspace_not_found' }))),
    ).toMatchObject({ ok: false, refusal: 'not-found' })
    // A server without the directory: its 404 is not the directory's JSON, or the web shell.
    expect(await resolveLive(ask, with_(html(404)))).toMatchObject({
      ok: false,
      refusal: 'server-too-old',
      status: 404,
    })
    expect(await resolveLive(ask, with_(html(200)))).toMatchObject({
      ok: false,
      refusal: 'server-too-old',
      status: 200,
    })
    expect(await resolveLive(ask, with_(answer(404, { error: 'not_found' })))).toMatchObject({
      ok: false,
      refusal: 'server-too-old',
    })
    expect(
      await resolveLive(ask, with_(answer(410, { error: 'workspace_deleted' }))),
    ).toMatchObject({
      ok: false,
      refusal: 'deleted',
    })
    expect(
      await resolveLive(
        ask,
        with_(answer(403, { error: 'workspace_suspended', reason: 'billing' })),
      ),
    ).toMatchObject({ ok: false, refusal: 'suspended', body: { reason: 'billing' } })
    expect(
      await resolveLive(
        ask,
        with_(answer(426, { error: 'daemon_update_required', updateGrant: {} })),
      ),
    ).toMatchObject({ ok: false, refusal: 'update-required', body: { updateGrant: {} } })
    expect(await resolveLive(ask, with_(answer(401, { error: 'unauthorized' })))).toMatchObject({
      ok: false,
      refusal: 'unauthorized',
    })
    expect(
      await resolveLive(ask, with_(answer(503, { error: 'unavailable' }, { 'retry-after': '2' }))),
    ).toMatchObject({ ok: false, refusal: 'unavailable', retryAfterMs: 2000 })
    // A server without the directory answers its web shell or a bare 404: older than the app.
    expect(await resolveLive(ask, with_(answer(404)))).toMatchObject({
      ok: false,
      refusal: 'server-too-old',
    })
    expect(await resolveLive(ask, with_(answer(200)))).toMatchObject({
      ok: false,
      refusal: 'server-too-old',
    })
    // A directory answer it cannot read is not that: an ordinary backoff.
    expect(await resolveLive(ask, with_(answer(200, { slot: 'm1' })))).toMatchObject({
      ok: false,
      refusal: 'unavailable',
    })
    expect(await resolveLive(ask, with_(new Error('ECONNREFUSED')))).toMatchObject({
      ok: false,
      refusal: 'unavailable',
      error: 'ECONNREFUSED',
    })
  })

  it('carries the caller credential headers', async () => {
    let seen: Headers | undefined
    await resolveLive(
      { serverUrl: 'https://podium.example', use: 'daemon', workspace: 'ws_1' },
      {
        headers: async () => ({ 'podium-machine-proof': 'p' }),
        fetch: async (_url, init) => {
          seen = new Headers(init.headers)
          return answer(200, TARGET)
        },
      },
    )
    expect(seen?.get('podium-machine-proof')).toBe('p')
  })
})

describe('a machine and a server without a directory', () => {
  const machine: LiveAsk = { serverUrl: 'wss://podium.example', use: 'machine' }
  const answered = async (reply: Response | Error) => {
    const resolution = await resolveLive(machine, with_(reply))
    if (resolution.ok) throw new Error('the directory gave an address')
    return resolution
  }

  it('dials plainly on what such a server says for the unknown path', async () => {
    for (const reply of [
      answer(404, { error: 'not_found' }),
      html(200),
      // v0.4.0 asks everybody on /live/* to sign in, which no directory asks of a machine.
      answer(401, { error: 'unauthorized' }),
      answer(400, { error: 'https_required' }),
    ]) {
      const refusal = await answered(reply)
      expect(dialsWithoutDirectory(refusal, undefined)).toBe(true)
      expect(dialsWithoutDirectory(refusal, 'ws_1')).toBe(false)
    }
  })

  it("does not on any of a directory's own refusals", async () => {
    for (const reply of [
      answer(404, { error: 'workspace_not_found' }),
      answer(400, { error: 'live_where_invalid' }),
      answer(410, { error: 'workspace_deleted' }),
      answer(403, { error: 'workspace_suspended' }),
      answer(426, { error: 'daemon_update_required' }),
      answer(503, { error: 'live_directory_unconfigured' }),
      answer(401, { error: 'invalid_connect_token' }),
      new Error('ECONNREFUSED'),
    ])
      expect(dialsWithoutDirectory(await answered(reply), undefined)).toBe(false)
  })
})

describe('the dial address', () => {
  it('appends the live path and today query to the opaque base, with the id and the token', () => {
    expect(
      liveDialUrl('wss://podium.example/client?v=9&vmin=8&workspace=acme&member=u1&cap=x', TARGET),
    ).toBe('wss://podium.example/live/m2/client?v=9&vmin=8&workspace=ws_1&member=u1&cap=x&t=tok')
  })

  it('maps http to ws for a self-hosted base with no slot segment', () => {
    expect(
      liveDialUrl('ws://box:7777/daemon', { ...TARGET, base: 'http://box:7777', slot: 'local' }),
    ).toBe('ws://box:7777/daemon?workspace=ws_1&t=tok')
  })
})

describe('the wait and avoid table (section 6)', () => {
  it('4504 redials at once twice in a row, then backs off; never avoids', () => {
    const policy = new LiveDialPolicy()
    const held = { opened: true, code: 4504 }
    expect(policy.ended(held, 'm1')).toEqual({ wait: 'now' })
    expect(policy.ended(held, 'm1')).toEqual({ wait: 'now' })
    expect(policy.ended(held, 'm1')).toEqual({ wait: 'backoff' })
    policy.established()
    expect(policy.ended(held, 'm1')).toEqual({ wait: 'now' })
  })

  it('4503 workspace_moved and 1012 spread; workspace_loading backs off', () => {
    const policy = new LiveDialPolicy()
    expect(policy.ended({ opened: true, code: 4503, reason: 'workspace_moved' }, 'm1')).toEqual({
      wait: 'spread',
    })
    expect(policy.ended({ opened: true, code: 1012 }, 'm1')).toEqual({ wait: 'spread' })
    expect(policy.ended({ opened: true, code: 4503, reason: 'workspace_loading' }, 'm1')).toEqual({
      wait: 'backoff',
    })
    expect(policy.ended({ opened: false, status: 503, error: 'workspace_loading' }, 'm1')).toEqual({
      wait: 'backoff',
    })
  })

  it('a dial that failed before its socket opened avoids the slot just tried', () => {
    const policy = new LiveDialPolicy()
    for (const end of [
      { opened: false },
      { opened: false, code: 1006 },
      { opened: false, status: 502 },
      { opened: false, status: 503 },
      { opened: false, status: 503, error: 'server_at_capacity' },
      { opened: false, status: 503, error: WORKSPACE_HOLDER_UNREACHABLE },
    ])
      expect(policy.ended(end, 'm1')).toEqual({ wait: 'backoff', avoid: 'm1' })
  })

  it('a bad token redials at once once, then backs off, without avoid', () => {
    const policy = new LiveDialPolicy()
    const bad = { opened: false, status: 401, error: CONNECT_TOKEN_INVALID }
    expect(policy.ended(bad, 'm1')).toEqual({ wait: 'now' })
    expect(policy.ended(bad, 'm1')).toEqual({ wait: 'backoff' })
    policy.established()
    expect(policy.ended(bad, 'm1')).toEqual({ wait: 'now' })
  })

  it('member and limit closes keep their own handling, without avoid', () => {
    const policy = new LiveDialPolicy()
    for (const code of [4401, 4403, 4429, 4430, 4431, 4451, 4410])
      expect(policy.ended({ opened: true, code }, 'm1')).toEqual({ wait: 'backoff' })
    // A link lost after it opened says nothing against its slot.
    expect(policy.ended({ opened: true, code: 1006 }, 'm1')).toEqual({ wait: 'backoff' })
    for (const status of [403, 404, 410, 426])
      expect(policy.ended({ opened: false, status }, 'm1')).toEqual({ wait: 'backoff' })
  })
})
