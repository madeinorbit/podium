/**
 * AFTER A MOVE TO PODIUM CLOUD THE OLD ADDRESS SAYS WHERE THE WORKSPACE WENT (POD-9041), to a
 * browser as a page, to any other caller as a refusal; it serves no workspace call.
 */
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type MovedNoticeServer, movedNoticeResponse, serveMovedNotice } from './moved-notice'
import { mintUpdateSigningKey, signMoveStatement } from './update-signing-key'

const MOVED_TO = 'https://api.example.test'
const APP = 'https://app.example.test'
const notice = { movedTo: MOVED_TO, appUrl: APP }

describe('moved notice', () => {
  it('answers a browser with a page naming the new address', async () => {
    const answer = movedNoticeResponse(
      notice,
      new Request('http://old.example.test/', { headers: { accept: 'text/html' } }),
    )
    expect(answer.status).toBe(410)
    const page = await answer.text()
    expect(page).toContain(`This workspace moved to Podium Cloud</h1><a href="${APP}">${APP}</a>`)
    expect(page).not.toContain(`href="${MOVED_TO}"`)
    // The desktop bridge independently verifies the API against the 410 response.
    expect(page).toContain(`data-moved-to="${MOVED_TO}"`)
  })

  it('links the moved workspace on Podium Cloud by its slug (POD-9045)', async () => {
    const answer = movedNoticeResponse(
      { ...notice, workspaceSlug: 'acme team' },
      new Request('http://old.example.test/', { headers: { accept: 'text/html' } }),
    )
    const page = await answer.text()
    expect(page).toContain(`<a href="${APP}/w/acme%20team/">${APP}/w/acme%20team/</a>`)
  })

  it('links the app root for a slug that is no slug', async () => {
    const answer = movedNoticeResponse(
      { ...notice, workspaceSlug: '../x"><script>' },
      new Request('http://old.example.test/', { headers: { accept: 'text/html' } }),
    )
    const page = await answer.text()
    expect(page).toContain(`<a href="${APP}">${APP}</a>`)
    expect(page).not.toContain('<script>')
  })

  it('answers every other call with a refusal naming the new address', async () => {
    const answer = movedNoticeResponse(
      notice,
      new Request('http://old.example.test/trpc/issues.list', { method: 'GET' }),
    )
    expect(answer.status).toBe(410)
    expect(await answer.json()).toEqual({
      error: 'workspace-moved',
      message: `This workspace moved to ${APP}`,
      ...notice,
    })
  })

  it('hands a machine the signed statement of the move beside the answer (POD-9199)', async () => {
    const statement = signMoveStatement(mintUpdateSigningKey(), {
      kind: 'hosted',
      movedTo: MOVED_TO,
      workspaceId: 'ws_1',
      at: '2026-12-22T09:00:00.000Z',
    })
    const answer = movedNoticeResponse(
      { ...notice, workspaceId: 'ws_1', statement },
      new Request('http://old.example.test/live/where?use=daemon'),
    )
    expect(await answer.json()).toEqual({
      error: 'workspace-moved',
      message: `This workspace moved to ${APP}`,
      ...notice,
      workspaceId: 'ws_1',
      statement,
    })
  })

  it('escapes the address in the page', async () => {
    const answer = movedNoticeResponse(
      { ...notice, appUrl: 'https://x.example.test/"><script>' },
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
      server = serveMovedNotice({ ...notice, hostname: '127.0.0.1', port })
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
      expect(await answer.json()).toMatchObject({ error: 'workspace-moved', ...notice })
    })
  })
})
