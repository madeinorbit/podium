import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it } from 'vitest'
import { probeWorkspaceRefusal } from './workspace-link-state'

it('reads a missing workspace from the daemon upgrade without confusing a suspension or an outage', async () => {
  const seen: { url?: string; authorization?: string }[] = []
  let answer = { status: 404, error: 'workspace_not_found' }
  const server = createServer()
  server.on('upgrade', (request, socket) => {
    seen.push({ url: request.url, authorization: request.headers.authorization })
    if (answer.status === 101) {
      const accept = createHash('sha1')
        .update(
          String(request.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11',
        )
        .digest('base64')
      socket.end(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      return
    }
    const body = JSON.stringify({ error: answer.error })
    socket.end(
      `HTTP/1.1 ${answer.status} Refused\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/daemon?workspace=ws-a`
  try {
    expect(await probeWorkspaceRefusal(endpoint)).toBe('not-found')
    answer = { status: 410, error: 'workspace_deleted' }
    expect(await probeWorkspaceRefusal(endpoint)).toBe('deleted')
    for (const [status, error] of [
      [404, 'not_found'],
      [503, 'workspace_loading'],
      [101, 'workspace_suspended'],
    ] as const) {
      answer = { status, error }
      expect(await probeWorkspaceRefusal(endpoint)).toBeUndefined()
    }
    expect(seen).toHaveLength(5)
    expect(
      seen.every(
        (request) =>
          request.url === '/daemon?workspace=ws-a' && request.authorization === undefined,
      ),
    ).toBe(true)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  expect(await probeWorkspaceRefusal(endpoint)).toBeUndefined()
})
