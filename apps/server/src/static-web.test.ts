import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'
import { MOBILE_WEB_RELOAD_PATH } from '@podium/model'
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerDesktopWebStatic, registerMobileRouting, registerWebStatic } from './static-web'

/** Big and highly compressible, like a real JS chunk. */
const BIG_JS = 'export const x = "podium";\n'.repeat(400)
const PRE_BR = brotliCompressSync(Buffer.from('pre-compressed at build time'))
/** Stands in for the 180x180 the pwa-assets build writes into the dist root. */
const APPLE_ICON = Buffer.alloc(2048, 9)

describe('registerWebStatic', () => {
  let dir: string
  const app = new Hono()
  app.get('/trpc/x', (c) => c.text('api')) // API route registered BEFORE static

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-web-'))
    // Padded past the 1 KB compression floor, like the real shell (~3 KB).
    writeFileSync(
      join(dir, 'index.html'),
      `<!doctype html><title>Podium</title>${'<!-- pad -->'.repeat(200)}`,
    )
    mkdirSync(join(dir, 'assets'))
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)')
    writeFileSync(join(dir, 'assets', 'big.js'), BIG_JS)
    writeFileSync(join(dir, 'assets', 'index-RR9HhGf3.js'), BIG_JS)
    writeFileSync(join(dir, 'assets', 'pre.js'), 'pre-compressed at build time')
    writeFileSync(join(dir, 'assets', 'pre.js.br'), PRE_BR)
    writeFileSync(join(dir, 'assets', 'ranked.js'), BIG_JS)
    writeFileSync(join(dir, 'assets', 'ranked.js.br'), brotliCompressSync(Buffer.from(BIG_JS)))
    writeFileSync(join(dir, 'assets', 'ranked.js.gz'), gzipSync(Buffer.from(BIG_JS)))
    writeFileSync(join(dir, 'assets', 'logo.png'), Buffer.alloc(4096, 7))
    writeFileSync(join(dir, 'apple-touch-icon-180x180.png'), APPLE_ICON)
    registerWebStatic(app, dir)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('serves index.html at /', async () => {
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('Podium')
  })
  it('enforces the shell policy on direct, fallback and mobile entry paths', async () => {
    const hosted = new Hono()
    const policy = { hosted: true, allowedOrigins: new Set(['https://app.example.com:8443']) }
    registerWebStatic(hosted, dir, {
      ...policy,
      basePath: '/mobile',
      networkEntryPath: MOBILE_WEB_RELOAD_PATH,
    })
    registerDesktopWebStatic(hosted, dir, policy)
    for (const path of [
      '/',
      '/index.html',
      '/settings/machines',
      '/mobile/',
      MOBILE_WEB_RELOAD_PATH,
    ]) {
      for (const client of [app, hosted]) {
        const res = await client.request(`https://web.example.com${path}`)
        const csp = res.headers.get('content-security-policy')
        expect(csp).toContain("default-src 'self'")
        expect(csp).toContain("object-src 'none'")
        expect(csp).toContain("base-uri 'none'")
        expect(csp).toContain("frame-ancestors 'self' tauri://localhost http://tauri.localhost")
        expect(csp).toContain("connect-src 'self' wss://web.example.com")
        expect(csp?.includes('https://app.example.com:8443 wss://app.example.com:8443')).toBe(
          client === hosted,
        )
        expect(res.headers.get('strict-transport-security')).toBe(
          client === hosted ? 'max-age=31536000; includeSubDomains' : null,
        )
        expect(res.headers.get('referrer-policy')).toBe('same-origin')
        expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      }
    }
  })
  it('hashes the served startup scripts without enabling arbitrary inline JS', async () => {
    const shell = mkdtempSync(join(tmpdir(), 'podium-csp-'))
    try {
      const web = new Hono()
      registerDesktopWebStatic(web, shell)
      for (const js of ['start()', 'updated()']) {
        writeFileSync(
          join(shell, 'index.html'),
          `<script>
${js}
</script>`,
        )
        const csp = (await web.request('/')).headers.get('content-security-policy')!
        expect(csp).toContain(
          `'sha256-${createHash('sha256')
            .update(`
${js}
`)
            .digest('base64')}'`,
        )
        expect(csp.split('; ').find((d) => d.startsWith('script-src '))).not.toContain(
          "'unsafe-inline'",
        )
      }
    } finally {
      rmSync(shell, { recursive: true, force: true })
    }
  })
  it('serves a hashed asset with the right content-type', async () => {
    const res = await app.request('/assets/app.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('javascript')
  })
  it('falls back to index.html for an unknown SPA route', async () => {
    const res = await app.request('/settings/machines')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Podium')
  })
  it('404s an unmatched asset path instead of serving the web page [POD-421]', async () => {
    // The bug: iOS probes these two exact names at the origin root, got
    // 200 text/html, and could not decode a web page as an icon.
    for (const path of ['/nope.png', '/missing.js', '/absent.webmanifest', '/gone.ico']) {
      const res = await app.request(path)
      expect(res.status, path).toBe(404)
    }
  })
  it('404s an unmatched path whose Accept rules out HTML [POD-421]', async () => {
    const res = await app.request('/settings/machines', {
      headers: { accept: 'image/avif,image/webp,image/png' },
    })
    expect(res.status).toBe(404)
  })
  it('still serves the shell for a real navigation [POD-421]', async () => {
    // Every shape a genuine navigation arrives in: a browser's Accept, the
    // Sec-Fetch-Mode tell, a bare */* from curl, and no Accept at all.
    const navigations: Record<string, string>[] = [
      { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
      { accept: '*/*' },
      {},
    ]
    for (const headers of navigations) {
      const res = await app.request('/settings/machines', { headers })
      expect(res.status, JSON.stringify(headers)).toBe(200)
      expect(await res.text()).toContain('Podium')
    }
  })
  it('does not 404 a SPA route that merely contains a dot [POD-421]', async () => {
    // Branch and repo names reach the router verbatim; `.` in a segment is not
    // evidence of an asset request.
    const res = await app.request('/repo/podium.web/branch/release-1.2')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Podium')
  })
  it('refuses a non-navigation even when Sec-Fetch-Mode says so [POD-421]', async () => {
    const res = await app.request('/settings/machines', {
      headers: { 'sec-fetch-mode': 'no-cors', accept: 'text/html' },
    })
    expect(res.status).toBe(404)
  })
  it('serves the exact SPA shell to a service-worker precache request [POD-456]', async () => {
    const res = await app.request('/index.html?__WB_REVISION__=current', {
      headers: { 'sec-fetch-mode': 'same-origin', accept: '*/*' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.text()).toContain('Podium')
  })
  it('does not shadow API routes', async () => {
    const res = await app.request('/trpc/x')
    expect(await res.text()).toBe('api')
  })
  it('gzips a large text asset when the client asks for it [POD-1655]', async () => {
    const res = await app.request('/assets/big.js', {
      headers: { 'accept-encoding': 'gzip, deflate' },
    })
    expect(res.headers.get('content-encoding')).toBe('gzip')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    const body = new Uint8Array(await res.arrayBuffer())
    expect(body.byteLength).toBeLessThan(BIG_JS.length / 2)
    expect(gunzipSync(body).toString('utf8')).toBe(BIG_JS)
  })
  it('prefers brotli over gzip when both are offered', async () => {
    const res = await app.request('/assets/big.js', {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    })
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(brotliDecompressSync(new Uint8Array(await res.arrayBuffer())).toString('utf8')).toBe(
      BIG_JS,
    )
  })
  it('serves identity bytes when the client offers no encoding', async () => {
    const res = await app.request('/assets/big.js')
    expect(res.headers.get('content-encoding')).toBe(null)
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(await res.text()).toBe(BIG_JS)
  })
  it('honours an explicit q=0 opt-out', async () => {
    const res = await app.request('/assets/big.js', {
      headers: { 'accept-encoding': 'gzip;q=0, br;q=0' },
    })
    expect(res.headers.get('content-encoding')).toBe(null)
  })
  it.each([
    '0',
    '0.',
    '0.0',
    '0.00',
    '0.000',
  ])('keeps an explicit q=%s refusal ahead of wildcard acceptance', async (q) => {
    for (const header of [`br;q=${q}, *;q=1`, `*;q=1, br;q=${q}`]) {
      const res = await app.request('/assets/big.js', {
        headers: { 'accept-encoding': header },
      })
      expect(res.headers.get('content-encoding')).toBe('gzip')
      expect(gunzipSync(new Uint8Array(await res.arrayBuffer())).toString()).toBe(BIG_JS)
    }
  })
  it.each([
    ['br;q=0.1, gzip;q=0.9', 'gzip'],
    ['gzip;q=0.9, br;q=0.1', 'gzip'],
    ['gzip;q=0.125, br;q=0.126', 'br'],
    ['br;q=0.5, *;q=0.9', 'gzip'],
    ['*;q=0, gzip;q=0.5', 'gzip'],
    ['gzip;q=0.5, br;q=0.5', 'br'],
    ['BR; Q = 0.100, GZIP; Q = 1.000', 'gzip'],
    ['br;q=0, br;q=1, gzip', 'gzip'],
    ['br;q=1, br;q=0, gzip', 'gzip'],
  ])('ranks %s by quality', async (header, encoding) => {
    const res = await app.request('/assets/big.js', {
      headers: { 'accept-encoding': header },
    })
    expect(res.headers.get('content-encoding')).toBe(encoding)
    const decode = encoding === 'br' ? brotliDecompressSync : gunzipSync
    expect(decode(new Uint8Array(await res.arrayBuffer())).toString()).toBe(BIG_JS)
  })
  it.each([
    '1.001',
    '0.0001',
    '-1',
    '2',
    '.5',
    'nope',
    '0.5;q=1',
  ])('refuses a malformed quality %s even with a wildcard', async (q) => {
    const res = await app.request('/assets/big.js', {
      headers: { 'accept-encoding': `br;q=${q}, *;q=1` },
    })
    expect(res.headers.get('content-encoding')).toBe('gzip')
  })
  it('ranks precompressed siblings by their non-zero quality values', async () => {
    const res = await app.request('/assets/ranked.js', {
      headers: { 'accept-encoding': 'br;q=0.1, gzip;q=0.9' },
    })
    expect(res.headers.get('content-encoding')).toBe('gzip')
    expect(gunzipSync(new Uint8Array(await res.arrayBuffer())).toString()).toBe(BIG_JS)
  })
  it('does not serve a precompressed sibling explicitly refused against a wildcard', async () => {
    const res = await app.request('/assets/pre.js', {
      headers: { 'accept-encoding': 'br;q=0.000, *;q=1' },
    })
    expect(res.headers.get('content-encoding')).toBe(null)
    expect(await res.text()).toBe('pre-compressed at build time')
  })
  it('serves a build-time .br sibling verbatim rather than recompressing', async () => {
    const res = await app.request('/assets/pre.js', { headers: { 'accept-encoding': 'br' } })
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('content-type')).toContain('javascript')
    expect(Buffer.from(await res.arrayBuffer()).equals(PRE_BR)).toBe(true)
  })
  it('does not compress already-compressed assets', async () => {
    const res = await app.request('/assets/logo.png', {
      headers: { 'accept-encoding': 'br, gzip' },
    })
    expect(res.headers.get('content-encoding')).toBe(null)
    expect(res.headers.get('vary')).toBe(null)
  })
  it('does not compress tiny assets', async () => {
    const res = await app.request('/assets/app.js', { headers: { 'accept-encoding': 'gzip' } })
    expect(res.headers.get('content-encoding')).toBe(null)
  })
  it('gzips the SPA shell', async () => {
    const res = await app.request('/settings/machines', {
      headers: { 'accept-encoding': 'gzip' },
    })
    expect(res.headers.get('content-encoding')).toBe('gzip')
    expect(gunzipSync(new Uint8Array(await res.arrayBuffer())).toString('utf8')).toContain('Podium')
  })
  it('marks hashed assets immutable and the shell revalidating [POD-1655]', async () => {
    const asset = await app.request('/assets/index-RR9HhGf3.js')
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    const shell = await app.request('/')
    expect(shell.headers.get('cache-control')).toBe('no-store')
    const unhashed = await app.request('/assets/app.js')
    expect(unhashed.headers.get('cache-control')).toBe('no-store')
  })
  it('serves both classic Apple touch-icon names at the root [POD-421]', async () => {
    // iOS asks for exactly these when a page's declared icon cannot be used;
    // neither name is emitted by the pwa-assets build.
    for (const path of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
      const res = await app.request(path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-type'), path).toBe('image/png')
      expect(Buffer.from(await res.arrayBuffer()).equals(APPLE_ICON), path).toBe(true)
    }
  })
  it('aliases the Apple touch-icon to the Expo icon set under /mobile [POD-421]', async () => {
    const mobile = mkdtempSync(join(tmpdir(), 'podium-mobile-'))
    try {
      writeFileSync(join(mobile, 'index.html'), '<!doctype html><title>Podium Mobile</title>')
      mkdirSync(join(mobile, 'icons'))
      writeFileSync(join(mobile, 'icons', 'apple-touch-icon.png'), APPLE_ICON)
      const app = new Hono()
      registerWebStatic(app, mobile, { basePath: '/mobile' })

      const res = await app.request('/mobile/apple-touch-icon-precomposed.png')
      expect(res.status).toBe(200)
      expect(Buffer.from(await res.arrayBuffer()).equals(APPLE_ICON)).toBe(true)
    } finally {
      rmSync(mobile, { recursive: true, force: true })
    }
  })

  it('serves .wasm with application/wasm so compileStreaming succeeds [POD-541]', async () => {
    writeFileSync(join(dir, 'engine.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]))
    const res = await app.request('/engine.wasm')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/wasm')
  })

  it('opts mobile into cross-origin isolation so SharedArrayBuffer is available [POD-541]', async () => {
    // expo-sqlite's web sync bridge needs SAB; SAB needs COOP+COEP. Without them
    // the replica degrades to memory and offline deep links lose the task.
    const mobile = mkdtempSync(join(tmpdir(), 'podium-mobile-iso-'))
    try {
      writeFileSync(join(mobile, 'index.html'), '<!doctype html><title>Podium Mobile</title>')
      writeFileSync(join(mobile, 'app.js'), 'console.log(1)')
      const app = new Hono()
      registerWebStatic(app, mobile, { basePath: '/mobile', crossOriginIsolated: true })

      for (const path of ['/mobile', '/mobile/', '/mobile/app.js']) {
        const res = await app.request(path)
        expect(res.status, path).toBe(200)
        expect(res.headers.get('Cross-Origin-Opener-Policy'), path).toBe('same-origin')
        expect(res.headers.get('Cross-Origin-Embedder-Policy'), path).toBe('credentialless')
        expect(res.headers.get('Cross-Origin-Resource-Policy'), path).toBe('same-origin')
      }
    } finally {
      rmSync(mobile, { recursive: true, force: true })
    }
  })

  it("lets the phone's worker control /mobile itself, and nothing else gets the header [POD-7179]", async () => {
    // A worker at /mobile/sw.js may by default control only /mobile/…; the
    // phone's page is /mobile, so an offline reload of it needs the wider scope.
    const mobile = mkdtempSync(join(tmpdir(), 'podium-mobile-sw-'))
    try {
      writeFileSync(join(mobile, 'index.html'), '<!doctype html><title>Podium Mobile</title>')
      writeFileSync(join(mobile, 'sw.js'), 'self.addEventListener("fetch", () => {})')
      writeFileSync(join(mobile, 'app.js'), 'console.log(1)')
      const app = new Hono()
      registerWebStatic(app, mobile, {
        basePath: '/mobile',
        crossOriginIsolated: true,
        serviceWorkerScope: '/mobile',
      })
      const worker = await app.request('/mobile/sw.js')
      expect(worker.status).toBe(200)
      expect(worker.headers.get('content-type')).toContain('javascript')
      expect(worker.headers.get('Service-Worker-Allowed')).toBe('/mobile')
      expect(worker.headers.get('Cache-Control')).toBe('no-store')
      expect(worker.headers.get('Cross-Origin-Embedder-Policy')).toBe('credentialless')
      for (const path of ['/mobile', '/mobile/app.js']) {
        expect((await app.request(path)).headers.get('Service-Worker-Allowed'), path).toBeNull()
      }
    } finally {
      rmSync(mobile, { recursive: true, force: true })
    }
  })

  it('serves the current isolated Mobile Web shell at the network-only reload entry', async () => {
    const mobile = mkdtempSync(join(tmpdir(), 'podium-mobile-reload-'))
    try {
      const index = join(mobile, 'index.html')
      const app = new Hono()
      registerMobileRouting(app, { expoMobilePresent: () => true })
      registerWebStatic(app, mobile, {
        basePath: '/mobile',
        networkEntryPath: MOBILE_WEB_RELOAD_PATH,
        crossOriginIsolated: true,
        lazy: true,
      })
      for (const version of ['old', 'new']) {
        const body = `<!doctype html><title>${version}</title>`
        writeFileSync(index, body)
        const res = await app.request(MOBILE_WEB_RELOAD_PATH)
        expect(res.status).toBe(200)
        expect(await res.text()).toBe(body)
        expect(res.headers.get('Cache-Control')).toBe('no-store')
        expect(res.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin')
        expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('credentialless')
      }
    } finally {
      rmSync(mobile, { recursive: true, force: true })
    }
  })

  it('does not isolate the desktop shell by default [POD-541]', async () => {
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(res.headers.get('Cross-Origin-Opener-Policy')).toBeNull()
    expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBeNull()
  })
  it('404s the Apple touch-icon when the dist ships none [POD-421]', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'podium-bare-'))
    try {
      writeFileSync(join(bare, 'index.html'), '<!doctype html><title>Podium</title>')
      const app = new Hono()
      registerWebStatic(app, bare)
      expect((await app.request('/apple-touch-icon.png')).status).toBe(404)
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  })
  it('serves real files when the dist path needs normalising [POD-421]', async () => {
    // The containment guard compares a join()ed path against webDir, so an
    // un-normalised dir made every real asset fall through to the shell — and
    // before the catch-all was fixed, that fell through as a silent 200.
    for (const suffix of ['/', `${sep}.${sep}`, `${sep}assets${sep}..${sep}`]) {
      const app = new Hono()
      registerWebStatic(app, dir + suffix)
      const asset = await app.request('/assets/app.js')
      expect(asset.status, suffix).toBe(200)
      expect(await asset.text()).toBe('console.log(1)')
      expect((await app.request('/apple-touch-icon.png')).status, suffix).toBe(200)
      expect((await app.request('/settings/machines')).status, suffix).toBe(200)
    }
  })
  it('never serves outside the dist, whatever shape the dist path arrives in [POD-421]', async () => {
    // End-to-end property, pinned because normalising webDir touched the
    // containment comparison. Note what actually holds it: dot segments are
    // resolved by WHATWG URL parsing (including their %2e spellings) before the
    // handler reads `pathname`, so these never reach the filesystem at all.
    // Verified by deleting BOTH the containment guard and the rel-normalising
    // in static-web.ts and watching this still pass — the handler's own checks
    // are defence in depth behind the URL layer, not the front line. So this
    // guards the behaviour, and will NOT go red if that guard alone regresses.
    const parent = mkdtempSync(join(tmpdir(), 'podium-parent-'))
    try {
      const inside = join(parent, 'dist')
      mkdirSync(inside)
      writeFileSync(join(inside, 'index.html'), '<!doctype html><title>Podium</title>')
      writeFileSync(join(parent, 'secret.txt'), 'TOP SECRET')
      // The file really is there and readable — so a 200 below would be a leak,
      // not a missing fixture.
      expect(readFileSync(join(parent, 'secret.txt'), 'utf8')).toBe('TOP SECRET')

      for (const webDirArg of [inside, `${inside}/`, join(inside, 'assets', '..')]) {
        const app = new Hono()
        registerWebStatic(app, webDirArg)
        for (const attack of [
          '/../secret.txt',
          '/%2e%2e/secret.txt',
          '/..%2fsecret.txt',
          '/assets/../../secret.txt',
          '/./../secret.txt',
        ]) {
          const res = await app.request(attack)
          const body = await res.text()
          expect(body, `${webDirArg} ${attack}`).not.toContain('TOP SECRET')
        }
      }
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
  it('returns false and registers nothing when no build is present', () => {
    const empty = mkdtempSync(join(tmpdir(), 'podium-empty-'))
    expect(registerWebStatic(new Hono(), empty)).toBe(false)
    rmSync(empty, { recursive: true, force: true })
  })
  it('starts serving the root when a lazy desktop build appears after boot', async () => {
    const web = mkdtempSync(join(tmpdir(), 'podium-lazy-web-'))
    rmSync(web, { recursive: true, force: true })
    try {
      const app = new Hono()
      expect(registerDesktopWebStatic(app, web)).toBe(true)
      expect((await app.request('/')).status).toBe(404)

      mkdirSync(web, { recursive: true })
      writeFileSync(join(web, 'index.html'), '<!doctype html><title>Podium Web</title>')

      const root = await app.request('/')
      expect(root.status).toBe(200)
      expect(await root.text()).toContain('Podium Web')
    } finally {
      rmSync(web, { recursive: true, force: true })
    }
  })
  it('deny-prefix guard returns notFound for backend routes without an explicit handler', async () => {
    const app2 = new Hono()
    registerWebStatic(app2, dir) // dir from the describe scope (has index.html)
    const res = await app2.request('/health')
    expect(res.status).toBe(404)
  })
  it('serves a second SPA under /mobile without shadowing APIs', async () => {
    const mobile = mkdtempSync(join(tmpdir(), 'podium-mobile-'))
    try {
      writeFileSync(join(mobile, 'index.html'), '<!doctype html><title>Podium Mobile</title>')
      mkdirSync(join(mobile, '_expo'))
      writeFileSync(join(mobile, '_expo', 'app.js'), 'console.log("mobile")')
      const app = new Hono()
      app.get('/trpc/x', (c) => c.text('api'))

      expect(registerWebStatic(app, mobile, { basePath: '/mobile' })).toBe(true)

      expect(await (await app.request('/mobile')).text()).toContain('Podium Mobile')
      expect(await (await app.request('/mobile/session/s1')).text()).toContain('Podium Mobile')
      expect(await (await app.request('/mobile/_expo/app.js')).text()).toContain('mobile')
      expect(await (await app.request('/trpc/x')).text()).toBe('api')
    } finally {
      rmSync(mobile, { recursive: true, force: true })
    }
  })
  it('redirects phone user agents at / to /mobile [POD-102]', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => true })
    app.get('/', (c) => c.text('web shell'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'

    const root = await app.request('/?server=wss://x&e2e=1', {
      headers: { 'user-agent': iphone },
    })
    expect(root.status).toBe(302)
    expect(root.headers.get('location')).toBe('/mobile?server=wss://x&e2e=1')
  })
  it('redirects a phone opening a workspace session link to the phone session screen [POD-4689]', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => true })
    app.get('/', (c) => c.text('web shell'))
    app.get('/workspace', (c) => c.text('web shell'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'
    const full = '1801ec74-1111-4222-8333-444444444444'

    // Full and short ids alike; the desktop-only wt key goes, ?e2e= survives.
    const link = await app.request(`/workspace?wt=%2Frepo&pane=${full}&e2e=1`, {
      headers: { 'user-agent': iphone },
    })
    expect(link.status).toBe(302)
    expect(link.headers.get('location')).toBe(`/mobile/session/${full}?e2e=1`)
    const short = await app.request('/workspace?pane=1801ec74', {
      headers: { 'user-agent': iphone },
    })
    expect(short.status).toBe(302)
    expect(short.headers.get('location')).toBe('/mobile/session/1801ec74')
    // A pane on the root is the same workspace link; the root rule would drop it.
    const root = await app.request(`/?pane=${full}`, { headers: { 'user-agent': iphone } })
    expect(root.status).toBe(302)
    expect(root.headers.get('location')).toBe(`/mobile/session/${full}`)
  })
  it('redirects a phone opening a hosted workspace link to the phone route with its slug [POD-9175]', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => true })
    app.get('/w/:slug', (c) => c.text('web shell'))
    app.get('/w/:slug/workspace', (c) => c.text('web shell'))
    app.get('/w/:slug/issues', (c) => c.text('web shell'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'
    const full = '1801ec74-1111-4222-8333-444444444444'

    const link = await app.request(`/w/acme/workspace?wt=%2Frepo&pane=${full}&e2e=1`, {
      headers: { 'user-agent': iphone },
    })
    expect(link.status).toBe(302)
    expect(link.headers.get('location')).toBe(`/mobile/session/${full}?e2e=1&workspace=acme`)
    const entry = await app.request('/w/acme?server=wss://x', {
      headers: { 'user-agent': iphone },
    })
    expect(entry.status).toBe(302)
    expect(entry.headers.get('location')).toBe('/mobile?server=wss://x&workspace=acme')
    // Desktop keeps the hosted shell, and ?desktop still opts out.
    expect(
      await (
        await app.request(`/w/acme/workspace?pane=${full}`, { headers: { 'user-agent': mac } })
      ).text(),
    ).toBe('web shell')
    expect(
      await (
        await app.request(`/w/acme/workspace?pane=${full}&desktop=1`, {
          headers: { 'user-agent': iphone },
        })
      ).text(),
    ).toBe('web shell')
    // Hosted deep links are not entry redirects.
    expect(
      await (await app.request('/w/acme/issues', { headers: { 'user-agent': iphone } })).text(),
    ).toBe('web shell')
  })
  it('keeps workspace session links on the shell for desktops, ?desktop, and the dual-client harness [POD-4689]', async () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'

    // Desktop keeps its adopt-then-wait path (POD-4642).
    const desktop = new Hono()
    registerMobileRouting(desktop, { expoMobilePresent: () => true })
    desktop.get('/workspace', (c) => c.text('web shell'))
    expect(
      await (
        await desktop.request('/workspace?pane=1801ec74', { headers: { 'user-agent': mac } })
      ).text(),
    ).toBe('web shell')
    // ?desktop opts out, and a missing Expo build serves the shell.
    const opted = new Hono()
    registerMobileRouting(opted, { expoMobilePresent: () => true })
    opted.get('/workspace', (c) => c.text('web shell'))
    expect(
      await (
        await opted.request('/workspace?pane=1801ec74&desktop=1', {
          headers: { 'user-agent': iphone },
        })
      ).text(),
    ).toBe('web shell')
    // The harness withholds phone entry redirects and drives the shell itself.
    const harness = new Hono()
    registerMobileRouting(harness, { expoMobilePresent: () => true, redirectPhoneRoot: false })
    harness.get('/workspace', (c) => c.text('web shell'))
    expect(
      await (
        await harness.request('/workspace?pane=1801ec74', { headers: { 'user-agent': iphone } })
      ).text(),
    ).toBe('web shell')
  })
  it('withholds the phone session link until the server data plane is ready', async () => {
    const app = new Hono()
    registerMobileRouting(app, {
      expoMobilePresent: () => true,
      operatorEntryAvailable: () => false,
    })
    app.get('/workspace', (c) => c.text('setup-safe desktop shell'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'

    const link = await app.request('/workspace?pane=1801ec74', {
      headers: { 'user-agent': iphone },
    })
    expect(link.status).toBe(302)
    expect(link.headers.get('location')).toBe('/setup/mobile')
  })
  it('withholds the operator mobile entry until the server data plane is ready', async () => {
    const app = new Hono()
    registerMobileRouting(app, {
      expoMobilePresent: () => true,
      operatorEntryAvailable: () => false,
    })
    app.get('/', (c) => c.text('setup-safe desktop shell'))
    app.get('/mobile', (c) => c.text('operator mobile shell'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'

    const root = await app.request('/?e2e=1', { headers: { 'user-agent': iphone } })
    expect(root.status).toBe(302)
    expect(root.headers.get('location')).toBe('/setup/mobile')
    expect((await app.request('/mobile')).headers.get('location')).toBe('/setup/mobile')
  })
  it('can serve Expo without redirecting the phone root (dual-client browser harness)', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => true, redirectPhoneRoot: false })
    app.get('/', (c) => c.text('web shell'))
    app.get('/mobile', (c) => c.text('mobile shell'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'

    expect(await (await app.request('/', { headers: { 'user-agent': iphone } })).text()).toBe(
      'web shell',
    )
    expect(await (await app.request('/mobile', { headers: { 'user-agent': iphone } })).text()).toBe(
      'mobile shell',
    )
  })
  it('keeps the web shell at / for desktop UAs, ?desktop, and deep links', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => true })
    app.get('/', (c) => c.text('web shell'))
    app.get('/session/s1', (c) => c.text('deep link'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'

    expect(await (await app.request('/', { headers: { 'user-agent': mac } })).text()).toBe(
      'web shell',
    )
    expect(
      await (await app.request('/?desktop=1', { headers: { 'user-agent': iphone } })).text(),
    ).toBe('web shell')
    expect(
      await (await app.request('/session/s1', { headers: { 'user-agent': iphone } })).text(),
    ).toBe('deep link')
  })
  it('redirects /desktop to /?desktop=1 preserving the query string', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => true })

    const res = await app.request('/desktop?server=wss://x&e2e=1')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/?server=wss://x&e2e=1&desktop=1')
  })
  it('redirects /desktop to the marked root when the Expo build is absent', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => false })

    const res = await app.request('/desktop?e2e=1')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/?e2e=1&desktop=1')
  })
  it('bounces /mobile to the MARKED root when the Expo build is absent [POD-359]', async () => {
    // The ?desktop marker is what stops apps/web's browser-side redirect (which
    // cannot probe for the Expo build) from bouncing straight back to /mobile.
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => false })

    const root = await app.request('/mobile?server=wss://x')
    expect(root.status).toBe(302)
    expect(root.headers.get('location')).toBe('/?server=wss://x&desktop=1')

    const deep = await app.request('/mobile/session/s1?e2e=1')
    expect(deep.status).toBe(302)
    expect(deep.headers.get('location')).toBe('/?e2e=1&desktop=1')

    // And that landing must not be redirected onward by the phone rule, even
    // once the build reappears — otherwise the two ping-pong.
    const withMobile = new Hono()
    registerMobileRouting(withMobile, { expoMobilePresent: () => true })
    withMobile.get('/', (c) => c.text('web shell'))
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'
    const landing = await withMobile.request('/?server=wss://x&desktop=1', {
      headers: { 'user-agent': iphone },
    })
    expect(await landing.text()).toBe('web shell')
  })
  it('leaves /mobile to the Expo static handler when the build is present', async () => {
    const mobile = mkdtempSync(join(tmpdir(), 'podium-mobile-'))
    try {
      writeFileSync(join(mobile, 'index.html'), '<!doctype html><title>Podium Mobile</title>')
      const app = new Hono()
      registerMobileRouting(app, { expoMobilePresent: () => true })
      registerWebStatic(app, mobile, { basePath: '/mobile', lazy: true })

      const res = await app.request('/mobile?server=wss://x')
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('Podium Mobile')
    } finally {
      rmSync(mobile, { recursive: true, force: true })
    }
  })
  it('starts serving /mobile and the phone redirect when the build appears after boot', async () => {
    const mobile = mkdtempSync(join(tmpdir(), 'podium-mobile-'))
    rmSync(mobile, { recursive: true, force: true })
    try {
      const index = join(mobile, 'index.html')
      const app = new Hono()
      registerMobileRouting(app, { expoMobilePresent: () => existsSync(index) })
      registerWebStatic(app, mobile, { basePath: '/mobile', lazy: true })
      app.get('/', (c) => c.text('web shell'))
      const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'

      // Absent: phones stay on /, /mobile bounces home.
      expect(await (await app.request('/', { headers: { 'user-agent': iphone } })).text()).toBe(
        'web shell',
      )
      expect((await app.request('/mobile')).status).toBe(302)

      mkdirSync(mobile, { recursive: true })
      writeFileSync(index, '<!doctype html><title>Podium Mobile</title>')

      const root = await app.request('/', { headers: { 'user-agent': iphone } })
      expect(root.status).toBe(302)
      expect(root.headers.get('location')).toBe('/mobile')
      expect(await (await app.request('/mobile')).text()).toContain('Podium Mobile')
    } finally {
      rmSync(mobile, { recursive: true, force: true })
    }
  })
})

/**
 * `appUrl` (PDM-26). An API-only deployment has no page to give a browser, so
 * these routes 404 or bounce between `/` and `/desktop` today: the operator
 * typed the address they were handed and got nothing.
 */
describe('a server whose web UI lives somewhere else', () => {
  const mount = () => {
    const app = new Hono()
    registerMobileRouting(app, {
      expoMobilePresent: () => false,
      appUrl: () => 'https://app.example',
    })
    return app
  }

  it('sends the root, the desktop shell and the phone entry to the app URL', async () => {
    const app = mount()
    for (const path of ['/', '/desktop', '/mobile', '/mobile/tasks/7']) {
      const response = await app.request(path)
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(`https://app.example${path}`)
    }
  })

  it('carries the query string through, so a deep link survives the hop', async () => {
    const response = await mount().request('/mobile/tasks/7?server=wss://x&e2e=1')
    expect(response.headers.get('location')).toBe(
      'https://app.example/mobile/tasks/7?server=wss://x&e2e=1',
    )
  })

  it('does not redirect when this server has no app URL — nothing changes', async () => {
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => false })
    app.get('/', (c) => c.text('web shell'))
    expect(await (await app.request('/')).text()).toBe('web shell')
  })

  it('never takes a UI this server IS serving away from the operator in front of it', async () => {
    // The composition root passes `undefined` whenever a bundle is present, so a
    // served page keeps being served. This pins the port's contract.
    const app = new Hono()
    registerMobileRouting(app, { expoMobilePresent: () => false, appUrl: () => undefined })
    app.get('/', (c) => c.text('web shell'))
    expect(await (await app.request('/')).text()).toBe('web shell')
  })
})
