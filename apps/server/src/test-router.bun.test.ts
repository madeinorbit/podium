import { expect, test } from 'bun:test'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import { liveDial } from './test-support/live-dial'
import { TestRouter } from './test-support/many-workspaces/router'

test.each([
  'workspace_held_elsewhere',
  'holder_not_answering',
])('a daemon close with a %s holder hint corrects the route without an HTTP probe', async (reason) => {
  const visited: string[] = []
  const upstreams: WebSocketServer[] = []
  const router = new TestRouter()
  const closeReason = JSON.stringify({ reason, holder: 'holder-1' })
  try {
    for (const name of ['first', 'second']) {
      const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
      upstreams.push(upstream)
      upstream.on('connection', (socket) => {
        visited.push(name)
        if (name === 'first') socket.close(4504, closeReason)
        else {
          socket.send(JSON.stringify({ type: 'peerHelloOk' }))
          socket.close(1000, 'admitted')
        }
      })
      await once(upstream, 'listening')
    }
    router.setPools({
      machines: upstreams.map((upstream, index) => ({
        name: index === 0 ? 'first' : 'second',
        holderId: `holder-${index}`,
        url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      })),
      apis: [],
      syncs: [],
    })
    router.listen()
    router.pin('ws', 'first')
    const dial = async () => {
      const socket = new WebSocket(
        liveDial(`${router.url.replace('http:', 'ws:')}/daemon?workspace=ws`),
      )
      const [code, why] = await once(socket, 'close')
      return { code, reason: why.toString() }
    }
    expect(await dial()).toEqual({ code: 4504, reason: closeReason })
    expect(router.table().get('ws')).toBe('second')
    expect(await dial()).toEqual({ code: 1000, reason: 'admitted' })
    expect(visited).toEqual(['first', 'second'])
  } finally {
    await router.close()
    for (const upstream of upstreams) {
      for (const socket of upstream.clients) socket.terminate()
      await new Promise<void>((resolve, reject) =>
        upstream.close((error) => (error ? reject(error) : resolve())),
      )
    }
  }
})

test.each([
  ['workspace_loading', 'first'],
  ['workspace_moved', 'second'],
] as const)('a %s close sends the retry to %s', async (reason, next) => {
  const visited: string[] = []
  const upstreams: WebSocketServer[] = []
  const router = new TestRouter()
  try {
    for (const name of ['first', 'second']) {
      const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
      upstreams.push(upstream)
      upstream.on('connection', (socket) => {
        visited.push(name)
        if (visited.length === 1) socket.close(4503, reason)
        else {
          socket.send(JSON.stringify({ type: 'welcome' }))
          socket.close(1000, 'admitted')
        }
      })
      await once(upstream, 'listening')
    }
    router.setPools({
      machines: upstreams.map((upstream, index) => ({
        name: index === 0 ? 'first' : 'second',
        holderId: `holder-${index}`,
        url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      })),
      apis: [],
      syncs: [],
    })
    router.listen()
    const dial = async () => {
      const socket = new WebSocket(
        liveDial(`${router.url.replace('http:', 'ws:')}/client?workspace=ws`),
      )
      const [code, why] = await once(socket, 'close')
      return { code, reason: why.toString() }
    }
    expect(await dial()).toEqual({ code: 4503, reason })
    expect(router.table().get('ws')).toBe(reason === 'workspace_loading' ? 'first' : undefined)
    expect(await dial()).toEqual({ code: 1000, reason: 'admitted' })
    expect(visited).toEqual(['first', next])
    expect(router.table().get('ws')).toBe(next)
  } finally {
    await router.close()
    for (const upstream of upstreams) {
      for (const socket of upstream.clients) socket.terminate()
      await new Promise<void>((resolve, reject) =>
        upstream.close((error) => (error ? reject(error) : resolve())),
      )
    }
  }
})
