/**
 * AFTER A MOVE TO PODIUM CLOUD THE OLD ADDRESS SAYS WHERE THE WORKSPACE WENT (POD-9041), to a
 * browser as a page, to any other caller as a refusal; it serves no workspace call.
 */
import { createServer } from 'node:net'
import { MACHINE_PROOF_HEADER } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type MovedNoticeServer,
  movedNoticeResponse,
  pauseMovedNotice,
  resumeMovedNotice,
  serveMovedNotice,
  startMovedNotice,
} from './moved-notice'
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

  it.each([
    ['/mobile/sw.js', '/mobile', '/mobile/session/a'],
    ['/sw.js', '/', '/workspace'],
  ])('answers %s with a worker that hands its pages back to this address (POD-9208)', async (script, scopePath, path) => {
    const origin = 'http://old.example.test'
    const answer = movedNoticeResponse(notice, new Request(origin + script))
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(answer.headers.get('service-worker-allowed')).toBe(scopePath)
    expect(answer.headers.get('cache-control')).toBe('no-store')

    // Run it as the browser does: installed over the old worker, then activated.
    const scope = origin + scopePath
    const listeners: Record<string, (event: { waitUntil(work: Promise<unknown>): void }) => void> =
      {}
    const done: string[] = []
    const url = origin + path
    const self = {
      skipWaiting: () => done.push('skip'),
      addEventListener: (name: string, run: (typeof listeners)[string]) => {
        listeners[name] = run
      },
      registration: { scope, unregister: async () => done.push('unregister') },
      clients: {
        claim: async () => done.push('claim'),
        matchAll: async () => [{ url, navigate: async (to: string) => done.push(`open ${to}`) }],
      },
    }
    const caches = {
      keys: async () => [`workbox-precache-v2-${scope}`, 'workbox-precache-v2-http://other/', 'x'],
      delete: async (name: string) => done.push(`delete ${name}`),
    }
    new Function('self', 'caches', await answer.text())(self, caches)
    for (const name of ['install', 'activate']) {
      let work: Promise<unknown> | undefined
      listeners[name]?.({
        waitUntil: (given) => {
          work = given
        },
      })
      await work
    }
    expect(done).toEqual([
      'skip',
      `delete workbox-precache-v2-${scope}`,
      'claim',
      'unregister',
      `open ${url}`,
    ])
  })

  it('answers with the page when an old worker with an emptied cache asks for its page by name', async () => {
    const answer = movedNoticeResponse(
      notice,
      new Request('http://old.example.test/mobile/index.html', { headers: { accept: '*/*' } }),
    )
    expect(await answer.text()).toContain('This workspace moved to Podium Cloud')
  })

  it('opens the notice from a script an old page still asks for', async () => {
    const answer = movedNoticeResponse(
      notice,
      new Request('http://old.example.test/mobile/_expo/static/js/web/index-1f8f5d3c.js'),
    )
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    const replace: string[] = []
    new Function('location', await answer.text())({ replace: (to: string) => replace.push(to) })
    expect(replace).toEqual(['/?moved'])
  })

  it.each(['/readiness', '/trpc/logs.forward'])(
    'refuses %s without a body, which an old page would leave unread',
    async (path) => {
      const answer = movedNoticeResponse(notice, new Request(`http://old.example.test${path}`))
      expect(answer.status).toBe(410)
      expect(answer.body).toBeNull()
    },
  )

  it('names another build to an open phone page, which then offers Refresh', async () => {
    const answer = movedNoticeResponse(
      notice,
      new Request('http://old.example.test/mobile/podium-build.json'),
    )
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ appVersion: 'moved' })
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

  /**
   * AFTER A MOVE TO AN OWN MACHINE (POD-9199) the old address answers a machine's question and
   * nothing else: client apps keep finding the server through Podium Connect, which they ask when
   * the old address does not answer.
   */
  describe('after a move to an own machine', () => {
    const port = () =>
      new Promise<number>((resolve) => {
        const probe = createServer().listen(0, '127.0.0.1', () => {
          const address = probe.address()
          probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
        })
      })
    const statement = signMoveStatement(mintUpdateSigningKey(), {
      kind: 'machine',
      movedTo: 'http://192.0.2.10:18787',
      at: '2026-12-22T09:00:00.000Z',
    })
    const machine = { [MACHINE_PROOF_HEADER]: 'token m1 t1' }
    const listens = (at: number) =>
      new Promise<boolean>((resolve) => {
        const server = createServer()
        server.once('error', () => resolve(false))
        server.listen(at, '127.0.0.1', () => server.close(() => resolve(true)))
      })
    afterEach(async () => await pauseMovedNotice())

    it('answers a machine that asks where the server is, and nobody else', async () => {
      const at = await port()
      await startMovedNotice({ serverMovedTo: { bindHost: '127.0.0.1', port: at, statement } })
      const answer = await fetch(`http://127.0.0.1:${at}/live/where?use=daemon`, {
        headers: machine,
      })
      expect(answer.status).toBe(410)
      expect(await answer.json()).toEqual({
        error: 'server-moved',
        message: 'This Podium server moved to http://192.0.2.10:18787',
        movedTo: 'http://192.0.2.10:18787',
        statement,
      })
      for (const [path, headers] of [
        ['/live/where?use=client', {}],
        ['/health', machine],
        ['/version', {}],
        ['/', { accept: 'text/html' }],
      ] as const)
        await expect(fetch(`http://127.0.0.1:${at}${path}`, { headers })).rejects.toThrow()
    })

    it('gives the port up while a server may move back here, and takes it again after', async () => {
      const at = await port()
      await startMovedNotice({ serverMovedTo: { bindHost: '127.0.0.1', port: at, statement } })
      expect(await listens(at)).toBe(false)
      await pauseMovedNotice()
      expect(await listens(at)).toBe(true)
      await resumeMovedNotice()
      expect(await listens(at)).toBe(false)
    })

    it('serves nothing on a box that never moved a server', async () => {
      expect(await startMovedNotice({})).toBeUndefined()
      await resumeMovedNotice()
    })
  })
})
