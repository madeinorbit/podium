import { describe, expect, it, vi } from 'vitest'
import { workspaceFetch } from './workspace-fetch'

describe('workspace fetch', () => {
  const local = [
    '127.0.0.1',
    '10.0.0.1',
    '10.255.255.255',
    '172.31.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.100.100.200',
    '168.63.129.16',
    '0.0.0.0',
    '[::1]',
    '[::ffff:127.0.0.1]',
    '[fd00::1]',
    '[fe80::1]',
    '[64:ff9b::a00:1]',
  ]

  it('refuses private literals and hostnames with any private answer before sending', async () => {
    const send = vi.fn(async () => new Response())
    for (const host of local) {
      const guarded = workspaceFetch('hosted', send, async () => [
        '1.1.1.1',
        host.replace(/[[\]]/g, ''),
      ])
      for (const url of [`http://${host}/`, 'https://provider.example.com']) {
        await expect(guarded(url)).rejects.toThrow('public address')
      }
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('fails closed on missing DNS, ambiguous protocols or credentials', async () => {
    const send = vi.fn(async () => new Response())
    const guarded = workspaceFetch('hosted', send, async () => [])
    for (const url of [
      'https://missing.example.com',
      'file:///path',
      'https://user@provider.example.com',
    ])
      await expect(guarded(url)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })

  it('pins the checked address, preserves authority and refuses redirects', async () => {
    const resolve = vi.fn(async () => ['1.1.1.1'])
    const send = vi.fn(async (_url: string, _init?: RequestInit) => new Response('ok'))
    const call = workspaceFetch('hosted', send, resolve)
    await call('https://provider.example.com:8443/models?q=1', {
      method: 'POST',
      body: 'test',
      redirect: 'follow',
    })
    expect(resolve).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('https://1.1.1.1:8443/models?q=1')
    expect(new Headers(init?.headers).get('host')).toBe('provider.example.com:8443')
    expect(init).toMatchObject({
      method: 'POST',
      body: 'test',
      redirect: 'error',
      tls: { serverName: 'provider.example.com' },
    })
  })

  it('leaves local destinations and DNS to the self-hosted transport', async () => {
    const send = vi.fn(async () => new Response('ok'))
    const resolve = vi.fn(async () => ['127.0.0.1'])
    const call = workspaceFetch('self-hosted', send, resolve)
    for (const host of [...local, 'local.example.com']) {
      const url = `http://${host}/models`
      await call(url)
      expect(send).toHaveBeenLastCalledWith(url)
    }
    expect(resolve).not.toHaveBeenCalled()
  })
})
