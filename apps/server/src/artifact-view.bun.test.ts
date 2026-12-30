/**
 * AN ARTIFACT OPENED AT ITS VIEW ADDRESS (POD-9493): the real route and store over the in-memory
 * blob store. Under Bun, whose HTMLRewriter the page passes through.
 */

import { expect, test } from 'bun:test'
import { type BlobStore, joinKey, keySegment } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { Hono } from 'hono'
import { edgeWorkspaceBinding, registerArtifactRoute } from './file-artifact-route'
import { IssueArtifactStore } from './modules/issues/artifact-store'
import {
  ARTIFACT_VIEW_TOKEN_MAX_MS,
  mintArtifactViewToken,
  verifyArtifactViewToken,
} from './modules/issues/artifact-view-token'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { bindRequestsTo } from './test-support/workspace-binding'

const KEY = Buffer.alloc(32, 7)
const HOST = 'podium.example'

async function put(files: BlobStore, artifact: string, rel: string, text: string): Promise<void> {
  await files.put(
    joinKey('artifacts', 'iss_1', artifact, ...rel.split('/').map(keySegment)),
    new TextEncoder().encode(text),
  )
}

async function open(
  members: Record<string, string>,
  bound: WorkspaceId = asWorkspaceId(SELF_HOSTED_WORKSPACE_ID),
) {
  const files = new MemoryBlobStorage().forWorkspace(bound)
  for (const [rel, text] of Object.entries(members)) await put(files, 'abc123', rel, text)
  await put(files, 'other', 'secret.txt', 'another artifact')
  const store = new IssueArtifactStore({ files, uploads: {} as never })
  const app = new Hono()
  bindRequestsTo(app, bound)
  registerArtifactRoute(
    app,
    (id) => (id === bound ? store : undefined),
    edgeWorkspaceBinding('self-hosted'),
    async () => KEY,
  )
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers: { host: HOST, ...headers } })
  const link = async (rel: string): Promise<string> => {
    const answer = await get(`/files/artifact/iss_1/abc123/${rel}?view=link`)
    expect(answer.status).toBe(200)
    expect(answer.headers.get('cache-control')).toBe('no-store')
    return ((await answer.json()) as { path: string }).path
  }
  return { get, link }
}

const base = (path: string) => path.split('/').slice(0, 6).join('/')

test('a page opens at its view address and its relative addresses stay inside the artifact', async () => {
  const { get, link } = await open({
    'site/index.html': '<!doctype html><html><head><title>x</title></head><body>hi</body></html>',
    'site/js/app.js': 'export const a = 1',
    'site/data.json': '{}',
  })
  const page = await link('site/index.html')
  const answer = await get(page)
  expect(answer.status).toBe(200)
  expect(answer.headers.get('content-type')).toBe('text/html; charset=utf-8')
  const html = await answer.text()
  expect(html).toMatch(/^<!doctype html><html><head><script>\(function/)
  expect(html).toContain('<title>x</title></head><body>hi</body></html>')

  for (const [rel, type] of [
    ['js/app.js', 'text/javascript; charset=utf-8'],
    ['data.json', 'application/json; charset=utf-8'],
  ]) {
    const sibling = await get(new URL(rel as string, `http://h${page}`).pathname, {
      origin: 'null',
    })
    expect(sibling.status).toBe(200)
    expect(sibling.headers.get('content-type')).toBe(type as string)
    // A module and a fetch of a page with an opaque origin are cross-origin reads.
    expect(sibling.headers.get('access-control-allow-origin')).toBe('*')
  }
})

test('the page has an opaque origin, sends no form and connects only to itself and libraries', async () => {
  const { get, link } = await open({ 'a.html': '<p>x', 'doc.pdf': '%PDF', 'x.svg': '<svg/>' })
  const page = await link('a.html')
  const policy = (await get(page)).headers.get('content-security-policy') ?? ''
  const directives = new Map(
    policy.split('; ').map((part) => [part.split(' ')[0], part.split(' ').slice(1)]),
  )
  expect(directives.get('sandbox')).toContain('allow-scripts')
  expect(directives.get('sandbox')).not.toContain('allow-same-origin')
  expect(directives.get('sandbox')?.some((flag) => flag.startsWith('allow-top'))).toBe(false)
  expect(directives.get('form-action')).toEqual(["'none'"])
  // WebKit matches a source without a scheme to nothing in a sandboxed page.
  expect(directives.get('connect-src')?.slice(0, 2)).toEqual([
    `https://${HOST}${base(page)}/`,
    `http://${HOST}${base(page)}/`,
  ])
  expect(directives.get('connect-src')).not.toContain('https:')
  expect((await get(`${base(page)}/x.svg`)).headers.get('content-security-policy')).toBe(policy)
  // A sandbox breaks the browser's own PDF viewer, and a PDF runs nothing of the page.
  expect((await get(`${base(page)}/doc.pdf`)).headers.get('content-security-policy')).toBeNull()
  // A host header cannot write into the policy.
  const forged = await get(page, { host: "evil; script-src 'none'" })
  expect(forged.headers.get('content-security-policy')).not.toContain('evil')
})

test('a build that addresses its files from the site root works from any folder', async () => {
  const { get, link } = await open({
    'dist/index.html':
      '<html><head><script type="module" src="/assets/app.js"></script><link rel=stylesheet href="/assets/app.css"></head><body><img srcset="/a.png 1x, /b.png 2x" style="background:url(/a.png)"><a href="//cdn.example/x">c</a><a href="https://e.example/">e</a></body></html>',
    'dist/assets/app.js': 'JS',
    'dist/assets/app.css':
      '@import "/assets/more.css";.a{background:url("/a.png")}.b{background:url(rel.png)}',
    'dist/a.png': 'PNG',
    'shared.js': 'SHARED',
  })
  const page = await link('dist/index.html')
  const root = `${base(page)}/_root/-dist`
  const html = await (await get(page)).text()
  expect(html).toContain(`src="${root}/assets/app.js"`)
  expect(html).toContain(`href="${root}/assets/app.css"`)
  expect(html).toContain(`srcset="${root}/a.png 1x, ${root}/b.png 2x"`)
  expect(html).toContain(`url(${root}/a.png)`)
  expect(html).toContain('href="//cdn.example/x"')
  expect(html).toContain('href="https://e.example/"')
  expect(await (await get(`${root}/assets/app.js`)).text()).toBe('JS')
  expect(await (await get(`${root}/assets/app.css`)).text()).toBe(
    `@import "${root}/assets/more.css";.a{background:url("${root}/a.png")}.b{background:url(rel.png)}`,
  )
  // Not in the page's folder: the folder above it, up to the artifact itself.
  expect(await (await get(`${root}/shared.js`)).text()).toBe('SHARED')
  expect((await get(`${root}/assets/none.js`)).status).toBe(404)
})

test('a page that brings its own policy may still load its own files', async () => {
  const { get, link } = await open({
    'a.html': `<meta http-equiv="content-security-policy" content="default-src 'self'; img-src 'self' data:"><p>x`,
  })
  const page = await link('a.html')
  const files = `${HOST}${base(page)}/`
  const own = `'self' https://${files} http://${files}`
  expect(await (await get(page)).text()).toContain(
    `content="default-src ${own}; img-src ${own} data:"`,
  )
})

test('a stylesheet in the page keeps its text whole, and a page without a head gets the runtime', async () => {
  const css = `.a > .b{content:"<&>";background:url('/x.png')}`
  const { get, link } = await open({
    'frag.html': `<style>${css}</style><h1>T</h1>`,
    'sub/index.html': 'plain text page',
  })
  const page = await link('frag.html')
  const html = await (await get(page)).text()
  expect(html).toMatch(/^<script>\(function/)
  expect(html).toContain(`.a > .b{content:"<&>";background:url('${base(page)}/_root/-/x.png')}`)
  // A folder is its index page.
  expect(await (await get(`${base(page)}/sub/`)).text()).toContain('plain text page')
})

test('the token opens its own artifact, until it expires, and nothing else', async () => {
  const { get, link } = await open({ 'a.html': 'A' })
  const page = await link('a.html')
  expect((await get(`${base(page)}/..%2Fother%2Fsecret.txt`)).status).toBe(404)
  expect((await get(page.replace(/a\.html$/, 'secret.txt'))).status).toBe(404)
  const [, , , , workspace, token] = page.split('/') as string[] as [
    string,
    string,
    string,
    string,
    string,
    string,
  ]
  const flipped = token.endsWith('A') ? `${token.slice(0, -1)}Q` : `${token.slice(0, -1)}A`
  expect((await get(`/files/view/workspace/${workspace}/${flipped}/a.html`)).status).toBe(404)
  expect((await get(`/files/view/workspace/other/${token}/a.html`)).status).toBe(404)
  const old = mintArtifactViewToken(
    KEY,
    SELF_HOSTED_WORKSPACE_ID,
    { issueId: 'iss_1' as never, artifactId: 'abc123' as never },
    Date.now() - 2 * ARTIFACT_VIEW_TOKEN_MAX_MS,
  )
  const expired = await get(`/files/view/workspace/${workspace}/${old.token}/a.html`)
  expect(expired.status).toBe(410)
  expect(await expired.text()).toContain('This link has expired')
})

test('a token of one workspace is refused in another under the same key', () => {
  const now = Date.now()
  const artifact = { issueId: 'iss_1' as never, artifactId: 'abc123' as never }
  const { token, expiresAt } = mintArtifactViewToken(KEY, 'ws_a', artifact, now)
  expect(expiresAt - now).toBeGreaterThanOrEqual(ARTIFACT_VIEW_TOKEN_MAX_MS / 2)
  expect(expiresAt - now).toBeLessThanOrEqual(ARTIFACT_VIEW_TOKEN_MAX_MS)
  expect(verifyArtifactViewToken(KEY, 'ws_a', token, now)).toEqual({
    ok: true,
    claims: { ...artifact, expiresAt },
  })
  expect(verifyArtifactViewToken(KEY, 'ws_b', token, now)).toEqual({ ok: false, reason: 'invalid' })
  expect(verifyArtifactViewToken(KEY, 'ws_a', token, expiresAt)).toEqual({
    ok: false,
    reason: 'expired',
  })
  for (const junk of ['', 'av1', 'av1..', 'av1.e30.x', `${token}.x`])
    expect(verifyArtifactViewToken(KEY, 'ws_a', junk, now)).toEqual({
      ok: false,
      reason: 'invalid',
    })
})
