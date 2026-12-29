import { describe, expect, it, vi } from 'vitest'
import { freshPageRoute } from './fresh-page-route'

const route = freshPageRoute({
  page: '/index.html',
  allow: [/^\/$/],
  deny: [/^\/(\?|$)/, /^\/trpc/],
})
const [plugin] = route.options.plugins

describe('freshPageRoute', () => {
  it('is written into the worker as code that knows its own paths', () => {
    const opens = new Function(`return ${route.urlPattern}`)() as typeof route.urlPattern
    const at = (path: string, mode = 'navigate') =>
      opens({ request: { mode } as Request, url: new URL(path, 'https://podium.example') })
    expect([at('/'), at('/w/team/issues')]).toEqual([true, true])
    expect([at('/?x=1'), at('/trpc/a'), at('/w/team', 'cors')]).toEqual([false, false, false])
  })

  it('takes only a whole page from the server, so anything else opens the saved copy', async () => {
    const answer = (response: Response) => plugin!.fetchDidSucceed({ response })
    expect(await (await answer(new Response('new page'))).text()).toBe('new page')
    await expect(answer(new Response('restarting', { status: 503 }))).rejects.toThrow()
    // A sign-in wall in front of the server: the browser refuses such an answer to a page load.
    const elsewhere = new Response('sign in')
    vi.spyOn(elsewhere, 'redirected', 'get').mockReturnValue(true)
    await expect(answer(elsewhere)).rejects.toThrow()
  })
})
