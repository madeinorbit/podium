/**
 * The loopback listener (credential management §11; epic Task 14, acceptance 4; POD-8189):
 * it takes the one return whose state hashes to the attempt's, hands over its query fields and
 * nothing else, and closes.
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { closeOauthLoopbacks, listenForOauthReturn } from './oauth-loopback'

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as { port: number }).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

const stateHash = createHash('sha256').update('FAKE-state').digest('hex')

afterEach(() => closeOauthLoopbacks())

describe('oauth loopback listener', () => {
  it('binds 127.0.0.1, takes only the return whose state hashes to the attempt’s, once, and closes', async () => {
    const port = await freePort()
    const opened = await listenForOauthReturn({ port, stateHash })
    if (!opened.listening) throw new Error(opened.message)
    let fields: unknown
    void opened.returned.then((got) => {
      fields = got
    })

    expect((await fetch(`http://127.0.0.1:${port}/other?state=FAKE-state`)).status).toBe(404)
    // Another attempt's state: refused, and the listener keeps waiting (acceptance 8).
    expect(
      (await fetch(`http://127.0.0.1:${port}/auth/callback?code=FAKE-other&state=FAKE-other-state`))
        .status,
    ).toBe(404)
    expect(fields).toBeUndefined()
    const res = await fetch(
      `http://127.0.0.1:${port}/auth/callback?code=FAKE-code&state=FAKE-state&client_id=oaiapp_FAKE&scope=openid&access_token=FAKE-should-not-pass`,
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toMatch(/Return to Podium/)
    expect(await opened.returned).toEqual({
      code: 'FAKE-code',
      state: 'FAKE-state',
      clientId: 'oaiapp_FAKE',
      scope: 'openid',
    })
    expect(JSON.stringify(fields)).not.toContain('FAKE-should-not-pass')

    // Closed after the one return.
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback?state=FAKE-state`)).rejects.toThrow()
  })

  it('does not listen on any address but 127.0.0.1', async () => {
    const port = await freePort()
    await listenForOauthReturn({ port, stateHash })
    const { networkInterfaces } = await import('node:os')
    const other = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal)?.address
    if (other) {
      await expect(
        fetch(`http://${other}:${port}/auth/callback?state=FAKE-state`),
      ).rejects.toThrow()
    }
    expect((await fetch(`http://127.0.0.1:${port}/x`)).status).toBe(404)
  })

  it('closes when it is closed', async () => {
    const port = await freePort()
    const opened = await listenForOauthReturn({ port, stateHash })
    if (!opened.listening) throw new Error(opened.message)
    opened.close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback?state=FAKE-state`)).rejects.toThrow()
  })

  it('reports a port in use without listening (acceptance 5)', async () => {
    const holder = createServer()
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))
    const port = (holder.address() as { port: number }).port
    expect(await listenForOauthReturn({ port, stateHash })).toEqual({
      listening: false,
      reason: 'port-in-use',
      message: `Port ${port} on this machine is in use by another program.`,
    })
    await new Promise<void>((resolve) => holder.close(() => resolve()))
  })
})
