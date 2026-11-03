/**
 * THE CIMD FETCH IS SSRF-SAFE (POD-6318 acceptance 10).
 *
 * Under Bun oidc-provider's own SSRF guard is inactive, so the provider's
 * `fetch` is `createPinnedFetch`. These tests drive it with an injected
 * resolver and an injected `https.request`, so they can see exactly where it
 * would connect, and prove a refused address never reaches a socket.
 */

import { EventEmitter } from 'node:events'
import type { LookupAddress } from 'node:dns'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  createPinnedFetch,
  type HttpsRequest,
  isRefusedAddress,
  RefusedFetchError,
} from './pinned-fetch'

/** A fake `https.request`: records its options and answers as told. */
function fakeRequest(
  answer: { status: number; headers?: Record<string, string>; body?: string } | 'hang',
) {
  const calls: Array<Record<string, unknown>> = []
  const destroyed: unknown[] = []
  const request = ((options: Record<string, unknown>, onResponse: (res: unknown) => void) => {
    calls.push(options)
    const req = new EventEmitter() as EventEmitter & {
      write(chunk: unknown): void
      end(): void
      destroy(err?: unknown): void
    }
    req.write = () => {}
    req.destroy = (err) => {
      destroyed.push(err)
      req.emit('error', err ?? new Error('destroyed'))
    }
    req.end = () => {
      if (answer === 'hang') return
      const res = Object.assign(new PassThrough(), {
        statusCode: answer.status,
        headers: answer.headers ?? {},
      })
      onResponse(res)
      res.end(answer.body ?? '')
    }
    return req
  }) as unknown as HttpsRequest
  return { request, calls, destroyed }
}

const resolvesTo =
  (...addresses: string[]) =>
  async (): Promise<LookupAddress[]> =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))

describe('isRefusedAddress', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '0.1.2.3',
    '100.64.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'febf::1',
    'fec0::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    'not-an-address',
  ])('refuses %s', (address) => {
    expect(isRefusedAddress(address)).toBe(true)
  })

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '172.15.255.255',
    '192.169.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    'ff:ff::1',
  ])('allows %s', (address) => {
    expect(isRefusedAddress(address)).toBe(false)
  })
})

describe('createPinnedFetch refuses before connecting', () => {
  // One test per refused class named in the brief.
  it.each([
    ['127.0.0.0/8 loopback', '127.0.0.1'],
    ['10/8 private', '10.20.30.40'],
    ['172.16/12 private', '172.20.0.5'],
    ['192.168/16 private', '192.168.0.10'],
    ['169.254/16 link-local (cloud metadata)', '169.254.169.254'],
    ['0/8 this network', '0.0.0.0'],
    ['::1 loopback', '::1'],
    ['fc00::/7 unique local', 'fd00::5'],
    ['fe80::/10 link-local', 'fe80::1234'],
    ['IPv4-mapped loopback', '::ffff:127.0.0.1'],
  ])('a host resolving to %s', async (_class, address) => {
    const fake = fakeRequest({ status: 200, body: '{}' })
    const fetch = createPinnedFetch({ resolve: resolvesTo(address), request: fake.request })
    await expect(fetch('https://client.example/client.json')).rejects.toBeInstanceOf(
      RefusedFetchError,
    )
    expect(fake.calls).toEqual([])
  })

  it('an IP literal in a refused range', async () => {
    const fake = fakeRequest({ status: 200 })
    const resolve = vi.fn(resolvesTo('8.8.8.8'))
    const fetch = createPinnedFetch({ resolve, request: fake.request })
    await expect(fetch('https://127.0.0.1/client.json')).rejects.toBeInstanceOf(RefusedFetchError)
    await expect(fetch('https://[::1]/client.json')).rejects.toBeInstanceOf(RefusedFetchError)
    expect(resolve).not.toHaveBeenCalled()
    expect(fake.calls).toEqual([])
  })

  it('a host with one public and one private address', async () => {
    const fake = fakeRequest({ status: 200 })
    const fetch = createPinnedFetch({
      resolve: resolvesTo('93.184.215.14', '10.0.0.1'),
      request: fake.request,
    })
    await expect(fetch('https://client.example/client.json')).rejects.toBeInstanceOf(
      RefusedFetchError,
    )
    expect(fake.calls).toEqual([])
  })

  it('a non-https URL, and credentials in the URL', async () => {
    const fake = fakeRequest({ status: 200 })
    const fetch = createPinnedFetch({ resolve: resolvesTo('93.184.215.14'), request: fake.request })
    await expect(fetch('http://client.example/client.json')).rejects.toBeInstanceOf(
      RefusedFetchError,
    )
    await expect(fetch('https://u:p@client.example/client.json')).rejects.toBeInstanceOf(
      RefusedFetchError,
    )
    expect(fake.calls).toEqual([])
  })

  it('a host that does not resolve', async () => {
    const fake = fakeRequest({ status: 200 })
    const fetch = createPinnedFetch({ resolve: async () => [], request: fake.request })
    await expect(fetch('https://client.example/client.json')).rejects.toBeInstanceOf(
      RefusedFetchError,
    )
  })
})

describe('createPinnedFetch connects to the address it checked', () => {
  it('resolves once and pins the socket to that address, verifying TLS against the name', async () => {
    const fake = fakeRequest({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
    })
    const resolve = vi.fn(resolvesTo('93.184.215.14'))
    const fetch = createPinnedFetch({ resolve, request: fake.request })
    const res = await fetch('https://client.example:8443/oauth/client.json?v=1', {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(resolve).toHaveBeenCalledTimes(1)
    const options = fake.calls[0]!
    expect(options).toMatchObject({
      hostname: 'client.example',
      servername: 'client.example',
      port: '8443',
      path: '/oauth/client.json?v=1',
      method: 'GET',
    })
    // A rebinding DNS answer cannot redirect the socket: lookup answers with the pin.
    const lookup = options.lookup as (h: string, o: object, cb: (...a: unknown[]) => void) => void
    const single = await new Promise<unknown[]>((r) => lookup('client.example', {}, (...a) => r(a)))
    expect(single).toEqual([null, '93.184.215.14', 4])
    const all = await new Promise<unknown[]>((r) =>
      lookup('client.example', { all: true }, (...a) => r(a)),
    )
    expect(all).toEqual([null, [{ address: '93.184.215.14', family: 4 }]])
  })

  it('does not follow a redirect: the 3xx comes back as it is', async () => {
    const fake = fakeRequest({ status: 302, headers: { location: 'https://169.254.169.254/' } })
    const fetch = createPinnedFetch({ resolve: resolvesTo('93.184.215.14'), request: fake.request })
    const res = await fetch('https://client.example/client.json', { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(fake.calls).toHaveLength(1)
  })

  it("keeps the provider's timeout: an aborted signal tears the request down", async () => {
    const fake = fakeRequest('hang')
    const fetch = createPinnedFetch({ resolve: resolvesTo('93.184.215.14'), request: fake.request })
    const controller = new AbortController()
    const pending = fetch('https://client.example/client.json', { signal: controller.signal })
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    controller.abort(new Error('timeout'))
    await expect(pending).rejects.toThrow('timeout')
    expect(fake.destroyed).toHaveLength(1)
    expect(fake.calls[0]?.signal).toBe(controller.signal)
  })
})
