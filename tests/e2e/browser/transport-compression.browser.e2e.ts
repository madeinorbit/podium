import { expect, test } from '@playwright/test'
import { CAP_SYNC_HTTP_V1, CLIENT_WIRE_VERSION } from '@podium/protocol'
import { liveDialUrl, liveWhereUrl, parseLiveTarget } from '../../../packages/runtime/src/workspace-target'
import { openHome, RELAY } from './_harness'

test('desktop and mobile browser clients negotiate the native compressed socket', async ({
  page,
  isMobile,
}) => {
  await openHome(page)
  if (isMobile) await expect(page.getByRole('tab', { name: 'Work', exact: true })).toBeVisible()
  else await expect(page.locator('.desktop-shell')).toBeVisible()

  const where = await page.request.get(liveWhereUrl({ serverUrl: RELAY, use: 'client' }))
  const target = parseLiveTarget(await where.json())
  if (!target) throw new Error('The live directory returned no client target')
  const proof = await page.evaluate(
    ({ url, wireVersion, cap }) =>
      new Promise<{ extensions: string; messageType: string }>((resolve, reject) => {
        const socket = new WebSocket(url)
        const timeout = window.setTimeout(() => {
          socket.close()
          reject(new Error('browser compression probe timed out'))
        }, 10_000)
        socket.onerror = () => reject(new Error('browser compression probe failed'))
        socket.onopen = () => {
          socket.send(JSON.stringify({
            type: 'hello', clientId: '', wireVersion, caps: [cap],
            viewport: { cols: 80, rows: 24, dpr: 1 },
          }))
          socket.send(JSON.stringify({ type: 'ping' }))
        }
        socket.onmessage = (event) => {
          const message = JSON.parse(String(event.data)) as { type?: string }
          if (message.type !== 'pong') return
          window.clearTimeout(timeout)
          const extensions = socket.extensions
          socket.close()
          resolve({ extensions, messageType: message.type })
        }
      }),
    {
      url: liveDialUrl(`${RELAY}/client?v=${CLIENT_WIRE_VERSION}&cap=${CAP_SYNC_HTTP_V1}`, target),
      wireVersion: CLIENT_WIRE_VERSION,
      cap: CAP_SYNC_HTTP_V1,
    },
  )

  expect(proof.extensions).toContain('permessage-deflate')
  expect(proof.messageType).toBe('pong')
})
