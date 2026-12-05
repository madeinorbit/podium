import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { LinkProxy } from './link-proxy'

it('passes earlier receipts, then holds the target and both directions until restored', async () => {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  let proxy: LinkProxy | undefined
  let client: WebSocket | undefined
  try {
    await once(upstream, 'listening')
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('no upstream port')
    const connected = once(upstream, 'connection')
    proxy = await LinkProxy.start(`ws://127.0.0.1:${address.port}`)
    client = new WebSocket(`ws://127.0.0.1:${proxy.port}`)
    await once(client, 'open')
    const [peer] = (await connected) as [WebSocket]
    const down: string[] = []
    const up: string[] = []
    client.on('message', (data) => down.push(JSON.parse(data.toString()).type))
    peer.on('message', (data) => up.push(JSON.parse(data.toString()).type))
    const until = (assertion: () => void) => vi.waitFor(assertion, { timeout: 5_000, interval: 10 })

    proxy.stallWhen('down', (frame) => frame.type === 'target')
    peer.send(JSON.stringify({ type: 'older' }))
    await until(() => expect(down).toEqual(['older']))
    client.send(JSON.stringify({ type: 'older-receipt' }))
    await until(() => expect(up).toEqual(['older-receipt']))

    peer.send(JSON.stringify({ type: 'target' }))
    peer.send(JSON.stringify({ type: 'after-target' }))
    const link = proxy
    await until(() =>
      expect(link.holding('down').map((frame) => frame.type)).toEqual(['target', 'after-target']),
    )
    client.send(JSON.stringify({ type: 'during-stall' }))
    await until(() =>
      expect(link.holding('up').map((frame) => frame.type)).toEqual(['during-stall']),
    )
    expect(down).toEqual(['older'])
    expect(up).toEqual(['older-receipt'])

    proxy.restore()
    await until(() => expect(down).toEqual(['older', 'target', 'after-target']))
    await until(() => expect(up).toEqual(['older-receipt', 'during-stall']))
  } finally {
    client?.terminate()
    await proxy?.close()
    for (const peer of upstream.clients) peer.terminate()
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => (error ? reject(error) : resolve())),
    )
  }
}, 20_000)
