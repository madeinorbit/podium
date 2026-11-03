/**
 * BOUNDED REQUEST BODIES (POD-6332, security review F6).
 *
 * The real provider in Hono over a real migrated store (test-support.ts). Each
 * body is a pull stream that counts the chunks it hands out, so a test sees
 * how much of an oversized body was read before the refusal, and whether the
 * read was cancelled rather than drained to its end.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { type Harness, ISSUER, openHarness } from './test-support'

let h: Harness | undefined

afterEach(async () => {
  await h?.close()
  h = undefined
})

const KIB = 1024

interface Probe {
  stream: ReadableStream<Uint8Array>
  /** Chunks handed to the reader so far. */
  pulled: number
  /** The stream reached its end (every chunk read). */
  ended: boolean
  cancelled: boolean
}

/**
 * A body of `chunks` chunks of `size` bytes, handed out one per pull. With
 * `hang`, the stream gives its chunks and then never ends.
 */
function probe(chunks: number, size: number, fill = 0x61, hang = false): Probe {
  const p: Probe = { stream: undefined as never, pulled: 0, ended: false, cancelled: false }
  p.stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (p.pulled >= chunks) {
          if (hang) return await new Promise<void>(() => undefined)
          p.ended = true
          controller.close()
          return
        }
        p.pulled += 1
        controller.enqueue(new Uint8Array(size).fill(fill))
      },
      cancel() {
        p.cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  return p
}

async function post(
  harness: Harness,
  path: string,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Promise<Response> {
  return await harness.app.request(`${ISSUER}${path}`, {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  } as RequestInit)
}

describe('provider bodies (F6)', () => {
  it('cancels an undeclared-length register body as soon as it crosses 64 KiB', async () => {
    h = await openHarness()
    // 320 KiB in 16 KiB chunks: the bound is crossed on the fifth chunk.
    const body = probe(20, 16 * KIB)
    const res = await post(h, '/oauth/register', body.stream, {
      'content-type': 'application/json',
    })
    expect(res.status).toBe(413)
    expect(await res.json()).toMatchObject({ error: 'invalid_request' })
    expect(body.pulled).toBeLessThanOrEqual(6)
    expect(body.ended).toBe(false)
    expect(body.cancelled).toBe(true)
  })

  it('cancels a token body whose Content-Length is falsely small', async () => {
    h = await openHarness()
    const body = probe(20, 16 * KIB, 0x3d)
    const res = await post(h, '/oauth/token', body.stream, {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': '32',
    })
    expect(res.status).toBe(413)
    expect(body.pulled).toBeLessThanOrEqual(6)
    expect(body.ended).toBe(false)
    expect(body.cancelled).toBe(true)
  })

  it('refuses a declared Content-Length over the bound without reading any of the body', async () => {
    h = await openHarness()
    const body = probe(20, 16 * KIB)
    const res = await post(h, '/oauth/register', body.stream, {
      'content-type': 'application/json',
      'content-length': String(320 * KIB),
    })
    expect(res.status).toBe(413)
    expect(body.pulled).toBe(0)
    expect(body.ended).toBe(false)
  })

  it('gives up on a body that never ends once the read deadline passes', async () => {
    h = await openHarness({ bodyReadTimeoutMs: 50 })
    const body = probe(1, 16, 0x61, true)
    const res = await post(h, '/oauth/token', body.stream, {
      'content-type': 'application/x-www-form-urlencoded',
    })
    expect(res.status).toBe(408)
    expect(await res.json()).toMatchObject({ error: 'invalid_request' })
    expect(body.cancelled).toBe(true)
  })

  it('still hands a small streamed body to the provider in full', async () => {
    h = await openHarness()
    const json = JSON.stringify({
      client_name: 'Streamed',
      redirect_uris: ['https://registered.example/cb'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
    const bytes = new TextEncoder().encode(json)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 10))
        controller.enqueue(bytes.subarray(10))
        controller.close()
      },
    })
    const res = await post(h, '/oauth/register', stream, { 'content-type': 'application/json' })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ client_name: 'Streamed' })
  })
})

describe('consent form bodies (F6)', () => {
  const formHeaders = {
    'content-type': 'application/x-www-form-urlencoded',
    origin: ISSUER,
    'sec-fetch-site': 'same-origin',
  }

  /** A harness that counts how often the login cookie is resolved. */
  async function countingHarness(overrides: { bodyReadTimeoutMs?: number } = {}) {
    const calls = { resolvePerson: 0 }
    const harness = await openHarness({
      ...overrides,
      resolvePerson: async () => {
        calls.resolvePerson += 1
        return undefined
      },
    })
    h = harness
    return { harness, calls }
  }

  it('refuses an oversized unauthenticated form for an unknown uid before any cookie or CSRF work', async () => {
    const { harness, calls } = await countingHarness()
    // 64 KiB in 4 KiB chunks against the 8 KiB form bound.
    const body = probe(16, 4 * KIB, 0x61)
    const res = await post(harness, '/oauth/interaction/no-such-uid', body.stream, formHeaders)
    expect(res.status).toBe(413)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(body.pulled).toBeLessThanOrEqual(4)
    expect(body.ended).toBe(false)
    expect(body.cancelled).toBe(true)
    expect(calls.resolvePerson).toBe(0)
  })

  it('refuses a form whose Content-Length is falsely small', async () => {
    const { harness, calls } = await countingHarness()
    const body = probe(16, 4 * KIB, 0x61)
    const res = await post(harness, '/oauth/interaction/no-such-uid', body.stream, {
      ...formHeaders,
      'content-length': '40',
    })
    expect(res.status).toBe(413)
    expect(body.pulled).toBeLessThanOrEqual(4)
    expect(body.cancelled).toBe(true)
    expect(calls.resolvePerson).toBe(0)
  })

  it('refuses a declared oversized form without reading it', async () => {
    const { harness, calls } = await countingHarness()
    const body = probe(16, 4 * KIB, 0x61)
    const res = await post(harness, '/oauth/interaction/no-such-uid', body.stream, {
      ...formHeaders,
      'content-length': String(64 * KIB),
    })
    expect(res.status).toBe(413)
    expect(body.pulled).toBe(0)
    expect(calls.resolvePerson).toBe(0)
  })

  it('gives up on a form that never finishes arriving once the read deadline passes', async () => {
    const { harness, calls } = await countingHarness({ bodyReadTimeoutMs: 50 })
    const body = probe(1, 16, 0x61, true)
    const res = await post(harness, '/oauth/interaction/no-such-uid', body.stream, formHeaders)
    expect(res.status).toBe(408)
    expect(body.cancelled).toBe(true)
    expect(calls.resolvePerson).toBe(0)
  })

  it('reads a small form for an unknown uid and answers that the request expired', async () => {
    const { harness } = await countingHarness()
    const res = await harness.app.request(`${ISSUER}/oauth/interaction/no-such-uid`, {
      method: 'POST',
      headers: formHeaders,
      body: new URLSearchParams({ decision: 'allow', csrf: 'x' }),
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('expired')
  })
})
