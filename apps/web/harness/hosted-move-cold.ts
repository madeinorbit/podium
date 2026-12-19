import { strict as assert } from 'node:assert'
import type { Browser } from '@playwright/test'
import { movedNoticeResponse } from '../../../packages/runtime/src/moved-notice'

// Two synthetic origins, no network. Exercise a real tab and message event,
// including a cold start when not a single other old-server asset is available.
export async function checkRetiredOrigin(browser: Browser) {
  const source = 'https://old.example'
  const destination = 'https://cloud.example'
  const api = 'https://api.example'
  const workspaceId = 'ws_example'
  for (const surface of ['web', 'desktop', 'signed-out']) {
    const context = await browser.newContext()
    const headers = new Headers({ accept: 'text/html' })
    if (surface !== 'signed-out') headers.set('cookie', '__Secure-podium.session_token=fixture')
    const html = await movedNoticeResponse(
      { movedTo: api, appUrl: destination, workspaceId },
      new Request(source, { headers }),
    ).text()
    assert(!html.includes('fixture'))
    let requests = 0
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.origin === source) {
        requests++
        await route.fulfill({ status: 410, contentType: 'text/html', body: html })
      } else if (url.origin === destination) {
        await route.fulfill({
          contentType: 'text/html',
          body: `<script>
          window.onmessage = e => {
            if (e.origin !== '${source}') return
            document.body.textContent = e.data.text.drafts[0]
            opener.postMessage('podium.move-received', e.origin)
          }
          opener.postMessage('podium.move-ready', '${source}')
        </script><body></body>`,
        })
      } else await route.abort()
    })
    const page = await context.newPage()
    await page.addInitScript(
      ({ surface, source }) => {
        const key =
          'podium.accounts.web.' + encodeURIComponent(JSON.stringify([source, ''])) + '.profiles.v1'
        const profile = {
          id: 'single-server',
          memberId: 'member',
          syncBoundaryId: 'before',
          httpOrigin: source,
          mode: 'protected',
        }
        localStorage.setItem(
          key,
          JSON.stringify({ profiles: [profile], activeProfileId: profile.id }),
        )
        const prefix =
          'podium.kernel-replica.principal.' +
          encodeURIComponent(JSON.stringify(['before', 'member']))
        localStorage.setItem(
          prefix + '.uistate.v1',
          JSON.stringify({
            'podium.drafts.v1': JSON.stringify({ one: { text: 'A saved draft' } }),
          }),
        )
        if (surface !== 'web')
          Object.assign(window, {
            __PODIUM_DESKTOP__: {
              confirmCloudMove: async (notice: { movedTo: string }, text: { drafts: string[] }) => {
                sessionStorage.setItem('prompt', JSON.stringify([notice.movedTo, text.drafts]))
                return true
              },
              finishCloudMove: async () => sessionStorage.setItem('signIn', 'started'),
            },
          })
      },
      { surface, source },
    )
    await page.goto(source + '/session/old')
    await page.getByText('This workspace moved to Podium Cloud').waitFor()
    if (surface === 'signed-out') {
      assert.equal(await page.evaluate(() => sessionStorage.length), 0)
      assert.equal(await page.evaluate(() => localStorage.length), 2)
    } else {
      if (surface === 'web') {
        const popup = page.waitForEvent('popup')
        await page.getByRole('link').click()
        const child = await popup
        await child.getByText('A saved draft').waitFor()
        assert.equal(new URL(child.url()).searchParams.get('workspaceId'), workspaceId)
      }
      await page.getByText('Continue in Podium Cloud.', { exact: false }).waitFor()
      if (surface === 'desktop') {
        assert.equal(
          await page.evaluate(() => sessionStorage.getItem('prompt')),
          JSON.stringify([api, ['A saved draft']]),
        )
        assert.equal(await page.evaluate(() => sessionStorage.getItem('signIn')), 'started')
      }
      assert.equal(await page.evaluate(() => localStorage.length), 0)
    }
    assert.equal(requests, 1)
    await context.close()
    console.log('Cold move passed', surface)
  }
}
