/**
 * AFTER A MOVE TO PODIUM CLOUD THE OLD ADDRESS SAYS WHERE THE WORKSPACE WENT (POD-9041), to a
 * browser as a page, to any other caller as a refusal; it serves no workspace call.
 */
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type MovedNoticeServer, movedNoticeResponse, serveMovedNotice } from './moved-notice'

const MOVED_TO = 'https://cloud.example.test'

describe('moved notice', () => {
  it('answers a browser with a page naming the new address', async () => {
    const answer = movedNoticeResponse(
      MOVED_TO,
      new Request('http://old.example.test/', { headers: { accept: 'text/html' } }),
    )
    expect(answer.status).toBe(410)
    expect(await answer.text()).toContain(
      `This workspace moved to Podium Cloud</h1><a href="${MOVED_TO}">${MOVED_TO}</a>`,
    )
  })

  it('answers every other call with a refusal naming the new address', async () => {
    const answer = movedNoticeResponse(
      MOVED_TO,
      new Request('http://old.example.test/trpc/issues.list', { method: 'GET' }),
    )
    expect(answer.status).toBe(410)
    expect(await answer.json()).toEqual({
      error: 'workspace-moved',
      message: `This workspace moved to ${MOVED_TO}`,
      movedTo: MOVED_TO,
    })
  })

  it('escapes the address in the page', async () => {
    const answer = movedNoticeResponse(
      'https://x.example.test/"><script>',
      new Request('http://old.example.test/', { headers: { accept: 'text/html' } }),
    )
    expect(await answer.text()).not.toContain('<script>')
  })

  describe('on the old listen address', () => {
    let server: MovedNoticeServer | undefined
    afterEach(() => server?.stop())

    it('serves the notice to a call', async () => {
      const port = await new Promise<number>((resolve) => {
        const probe = createServer().listen(0, '127.0.0.1', () => {
          const address = probe.address()
          probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
        })
      })
      server = serveMovedNotice({ movedTo: MOVED_TO, hostname: '127.0.0.1', port })
      const answer = await (async () => {
        for (let i = 0; i < 50; i++) {
          try {
            return await fetch(`http://127.0.0.1:${port}/api/workspace`)
          } catch {
            await new Promise((r) => setTimeout(r, 20))
          }
        }
        throw new Error('the notice did not listen')
      })()
      expect(answer.status).toBe(410)
      expect(await answer.json()).toMatchObject({ error: 'workspace-moved', movedTo: MOVED_TO })
    })
  })
})
