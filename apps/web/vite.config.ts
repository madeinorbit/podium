import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin, type PreviewServer, type ViteDevServer } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { freshPageRoute } from '../../packages/client-core/src/service-worker/fresh-page-route'
import {
  developmentSourceSha,
  developmentSourceVersion,
} from '../../packages/runtime/src/source-version'
import { standardDecorators } from '../../scripts/vite-standard-decorators'
import { mobileRedirectLocation, NAVIGATION_FALLBACK_DENYLIST } from './mobile-routing'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const productVersion = process.env.PODIUM_APP_VERSION ?? developmentSourceVersion(repoRoot)
const sourceDigest = developmentSourceSha(repoRoot)

// Hosts permitted by Vite's host check, comma-separated via PODIUM_ALLOWED_HOSTS. localhost and
// IP-literal hosts are always allowed by Vite, so plain `localhost` dev needs nothing here; the
// default keeps the maintainer's tailscale node working for the live instance.
const allowedHosts =
  process.env.PODIUM_ALLOWED_HOSTS?.split(',')
    .map((h) => h.trim())
    .filter(Boolean) ?? []

// The app origin binds :55556 (plain http). `tailscale serve` terminates TLS on :55555 and
// proxies here, so the primary URL is https://<host>:55555 — a secure context, which the
// mobile clipboard/paste API requires — with http://<host>:55556 as a plain fallback. It
// proxies the API + WebSockets to the backend (relay + agent daemon) on localhost, so the
// browser talks to one origin and the web app derives its ws:// + tRPC URLs from
// window.location (see src/trpc.ts serverConfig); the TLS hop is transparent to that, and
// HMR is left at its default (client derives host/port/proto from location, correct for both).
// PODIUM_PORT must match scripts/host.ts (both default to 18787 — an uncommon internal port).
const BACKEND_PORT = process.env.PODIUM_PORT ?? '18787'
// The web origin's port. Override with PODIUM_WEB_PORT when 55556 is taken (strictPort means
// Vite hard-fails rather than silently picking another port).
const WEB_PORT = Number(process.env.PODIUM_WEB_PORT ?? 55556)
const BACKEND = `http://localhost:${BACKEND_PORT}`
const BACKEND_WS = `ws://localhost:${BACKEND_PORT}`
const MOBILE_INDEX = fileURLToPath(new URL('../mobile/dist/index.html', import.meta.url))
const proxy = {
  '/health': { target: BACKEND, changeOrigin: true },
  // The update story reads these frozen server contracts directly. Keep them on the
  // same backend origin in source-mode Vite, just as the production server does.
  '/readiness': { target: BACKEND, changeOrigin: true },
  '/version': { target: BACKEND, changeOrigin: true },
  '/podium-build.json': { target: BACKEND, changeOrigin: true },
  '/trpc': { target: BACKEND, changeOrigin: true },
  '/sync': { target: BACKEND, changeOrigin: true },
  '/desktop-stream': { target: BACKEND, ws: true, changeOrigin: true },
  // Backend HTTP route that streams sandboxed file bytes (e.g. markdown-preview
  // relative images). Same-origin from the browser, so it must reach the backend.
  '/files': { target: BACKEND, changeOrigin: true },
  // Backend setup/config route the SetupGate probes (GET) and SetupView saves (POST).
  // Same-origin fetch from the browser, so it must reach the backend rather than the SPA.
  '/setup': { target: BACKEND, changeOrigin: true },
  // Login endpoints: LoginGate probes /auth/status; login/logout set the session cookie.
  // MUST reach the backend, or a set password locks everyone out (login can't get a cookie).
  '/auth': { target: BACKEND, changeOrigin: true },
  '/client': { target: BACKEND_WS, ws: true, changeOrigin: true },
  // The saved-data socket (POD-7767): relayed by the backend to its Sync child.
  '/feed': { target: BACKEND_WS, ws: true, changeOrigin: true },
  '/daemon': { target: BACKEND_WS, ws: true, changeOrigin: true },
  // The Expo SPA is served by the backend. Without this proxy, Vite's own SPA
  // fallback returns the desktop index for /mobile in the live source setup.
  '/mobile': { target: BACKEND, changeOrigin: true },
}

function mobileEntryRedirectPlugin(): Plugin {
  const redirect = (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => {
    const location = mobileRedirectLocation(
      req.url,
      req.headers['user-agent'],
      existsSync(MOBILE_INDEX),
    )
    if (!location) return next()
    res.statusCode = 302
    res.setHeader('Location', location)
    res.end()
  }
  return {
    name: 'podium-mobile-entry-redirect',
    // Both source-mode Vite and built preview sit in front of the backend.
    configureServer(server: ViteDevServer) {
      server.middlewares.use(redirect)
    },
    configurePreviewServer(server: PreviewServer) {
      server.middlewares.use(redirect)
    },
  }
}

/** The page's own repair of a refused first load (POD-9570), ahead of every file it repairs. */
function firstLoadRepairPlugin(): Plugin {
  const source = fileURLToPath(
    new URL('../../packages/client-core/src/first-load/repair.js', import.meta.url),
  )
  return {
    name: 'podium-first-load-repair',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: () => [
        { tag: 'script', children: readFileSync(source, 'utf8'), injectTo: 'head-prepend' },
      ],
    },
  }
}

/** Build evidence for import-boundary regressions; never loaded by the app. */
function importGraphPlugin(): Plugin {
  return {
    name: 'podium-import-graph',
    generateBundle(_options, bundle) {
      const relative = (id: string) => (id.startsWith(repoRoot) ? id.slice(repoRoot.length) : id)
      // Module discovery order varies between builds. Sort by the emitted key
      // so checkout paths cannot affect the graph bytes or the client digest.
      const ids = [...this.getModuleIds()].map((id) => ({ id, key: relative(id) }))
      ids.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      const modules = Object.fromEntries(
        ids.map(({ id, key }) => {
          const info = this.getModuleInfo(id)
          return [
            key,
            {
              imports: info?.importedIds.map(relative) ?? [],
              dynamicImports: info?.dynamicallyImportedIds.map(relative) ?? [],
            },
          ]
        }),
      )
      const chunks = Object.fromEntries(
        Object.values(bundle).flatMap((output) =>
          output.type === 'chunk'
            ? [
                [
                  output.fileName,
                  {
                    entry: output.isEntry,
                    imports: output.imports,
                    dynamicImports: output.dynamicImports,
                    modules: output.moduleIds.map(relative),
                  },
                ],
              ]
            : [],
        ),
      )
      this.emitFile({
        type: 'asset',
        fileName: '.vite/import-graph.json',
        source: JSON.stringify({ modules, chunks }),
      })
    },
  }
}

export default defineConfig(({ command, mode }) => {
  /**
   * A DEVELOPMENT BUILD (`bun run build:dev`, i.e. `vite build --mode development`)
   * is the built bundle made readable. It exists because the BUILT bundle — not the
   * dev server — is what a local live instance serves, so a crash there arrived as
   * "Minified React error #185; visit https://react.dev/errors/185" over a stack of
   * `Xr`/`qr`/`Os` with no way back to a component [POD-1954].
   *
   * Three things have to line up for that to read properly, and source maps alone
   * are only one of them:
   *   - `mode: 'development'` resolves react-dom's DEVELOPMENT build, which is what
   *     carries the FULL error text ("Maximum update depth exceeded…") plus the
   *     dev-only warnings. No source map can recover that sentence — it is not in
   *     the production bundle to begin with.
   *   - `minify: false` keeps function and component names, so both the JS stack
   *     and React's component stack name real components.
   *   - `sourcemap: true` (linked) lets DevTools resolve frames interactively.
   */
  const isDevBuild = mode === 'development'

  return {
    // Workers have their own plugin pipeline; main-bundle transforms do not run there.
    worker: { plugins: () => [standardDecorators()] },
    plugins: [
      standardDecorators(),
      mobileEntryRedirectPlugin(),
      firstLoadRepairPlugin(),
      importGraphPlugin(),
      react(),
      tailwindcss(),
      VitePWA({
        /**
         * NO SERVICE WORKER IN A DEVELOPMENT BUILD. Two reasons, either
         * sufficient: an unminified bundle is ~6.5 MB, over the precache ceiling
         * below, and workbox turns that into a `PLUGIN_ERROR` at closeBundle
         * which fails the build AFTER the artefacts are written — so it fails by
         * exit code while looking like it worked. And a precaching service worker
         * is the wrong thing to sit in front of a build you are rebuilding to
         * debug, which is the same reason `devOptions` keeps it out of the dev
         * server.
         *
         * `disable` rather than dropping the plugin from the list: the app imports
         * `virtual:pwa-register/react` (src/app/pwa-register.ts), and without the
         * plugin present that specifier does not resolve and the build dies. The
         * disabled plugin still serves it, as a stub.
         */
        disable: isDevBuild,
        registerType: 'prompt',
        // Generate purpose:any icons plus SVG/ICO favicons from the rounded
        // browser source (see pwa-assets.config.ts); inject favicon head links.
        // Apple touch and maskable icons use separate full-bleed sources. NOT the
        // manifest icons — `icons` below is declared by hand, which switches that
        // injection off.
        pwaAssets: { config: true },
        manifest: {
          name: 'Podium',
          short_name: 'Podium',
          description: 'Podium — agent workspace',
          theme_color: '#0e0e12',
          background_color: '#0e0e12',
          display: 'standalone',
          start_url: '/',
          /**
           * DECLARED BY HAND, and that is what makes the Android icon correct
           * [POD-1109]. vite-plugin-pwa only generates this array when the
           * manifest has no `icons` key: `injectManifestIcons` returns early
           * unless `'icons' in manifest ? overrideManifestIcons : true`. Leaving
           * `overrideManifestIcons` unset (default false) therefore means these
           * entries ship verbatim — so DO NOT set it, and keep the two
           * transparent entries in step with pwa-assets.config.ts, which is
           * still what rasterises them into dist.
           *
           * The maskable is the odd one out: it is a committed file in public/
           * rather than a build output, drawn separately because the generator
           * cannot take a per-slot source. See scripts/icon-maskable-src.svg for the
           * border it fixes, and scripts/generate-maskable-icon.ts to re-render
           * it. PNG rather than the SVG master on purpose — SVG maskable icons
           * are not a documented-safe path through Chrome's WebAPK minting.
           */
          icons: [
            { src: 'pwa-64x64.png', sizes: '64x64', type: 'image/png', purpose: 'any' },
            { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
            { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
            {
              src: 'icon-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          /**
           * An old cached login page cannot request a worker takeover. The
           * browser's own update check must activate this worker, including
           * when the old page predates our boot repair. The activation helper
           * reloads old windows after checking their build and saving edits.
           */
          skipWaiting: true,
          clientsClaim: true,
          importScripts: ['sw-interface-repair.js'],
          // NO SOURCEMAP FOR THE GENERATED WORKER. workbox builds sw.js in a
          // randomly-named temp directory and writes that path into sw.js.map's
          // `sources`, so the map differed between two builds of one commit — the
          // only per-run byte left in the dist, and the one thing standing between
          // this build and being cacheable (spec
          // 2026-08-28-cached-release-build-design §4.3). Nothing was lost with it:
          // the path it named is deleted when the build ends, and the code it maps
          // is workbox's own glue, not ours. App-code maps are unaffected — they
          // come from vite's `sourcemap: 'hidden'` below and are archived by
          // scripts/archive-web-sourcemaps.ts.
          sourcemap: false,
          /**
           * EVERY SAVED FILE GETS A REVISION, the content-hashed `assets/` too
           * (POD-9221). vite-plugin-pwa leaves those without one, and workbox then
           * saves them under the very address the page asks for. Chromium streams
           * such a file through the worker, and a garbage collection in the worker
           * while it streams aborts it: a script of the page fails, and the page
           * says the app did not start. Under a revisioned key Chromium hands the
           * page the stored file itself. The price is one more download of the
           * first page's files, when a browser first saves the site.
           */
          dontCacheBustURLsMatching: /(?!)/,
          // Precache the built shell so an installed app cold-starts instantly.
          globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
          // The main app chunk has grown past workbox's 2 MiB default; without a
          // higher ceiling SW generation throws and fails the whole build. Give
          // headroom so the shell still precaches (POD-292).
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          // A page load asks the network first and falls back to the saved shell
          // (POD-9395) — but never shadows the live API/WS routes, the Expo mobile
          // SPA under /mobile, or the `/desktop` entry redirect. See
          // NAVIGATION_FALLBACK_DENYLIST for why each is on the list. The bare `/`
          // is the installed app's start address, so it opens offline too; with a
          // query it is the network entry (`reload-route.ts`) and stays on the list.
          // Both of workbox's own page answers are off: they never ask the network.
          navigateFallback: null,
          directoryIndex: null,
          runtimeCaching: [
            freshPageRoute({
              page: '/index.html',
              allow: [/^\/$/],
              deny: NAVIGATION_FALLBACK_DENYLIST,
            }),
          ],
        },
        // Keep the service worker out of `npm run dev` (it fights HMR); it only
        // ships in the built bundle served by `vite preview`.
        devOptions: { enabled: false },
      }),
    ],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
        // Resolve workspace source directly so a freshly pulled desktop checkout does not
        // depend on a previously generated node_modules/@podium/model symlink.
        // Subpath alias must precede the bare-package one — the bare alias also
        // prefix-matches subpath imports and would resolve them to a path INSIDE
        // index.ts, which fails at build time.
        '@podium/commands/mail-command': fileURLToPath(
          new URL('../../packages/commands/src/mail/mail-command.ts', import.meta.url),
        ),
        '@podium/commands/mail-pointer-nudge': fileURLToPath(
          new URL('../../packages/commands/src/mail/pointer-nudge.ts', import.meta.url),
        ),
        '@podium/commands/mail-turn-close-rule': fileURLToPath(
          new URL('../../packages/commands/src/mail/turn-close-rule.ts', import.meta.url),
        ),
        '@podium/commands/settings-write-plan': fileURLToPath(
          new URL('../../packages/commands/src/settings/write-plan.ts', import.meta.url),
        ),
        '@podium/commands/issues-synced': fileURLToPath(
          new URL('../../packages/commands/src/issues/synced.ts', import.meta.url),
        ),
        '@podium/commands/fleet-synced': fileURLToPath(
          new URL('../../packages/commands/src/fleet/synced.ts', import.meta.url),
        ),
        '@podium/commands/records': fileURLToPath(
          new URL('../../packages/commands/src/records/index.ts', import.meta.url),
        ),
        '@podium/commands/credentials': fileURLToPath(
          new URL('../../packages/commands/src/credentials/contracts.ts', import.meta.url),
        ),
        '@podium/commands': fileURLToPath(
          new URL('../../packages/commands/src/index.ts', import.meta.url),
        ),
        // [POD-796] Model reaches the bundle at RUNTIME — `protocol/messages/sync.ts`
        // imports the `IssueProjection` zod schema as a VALUE for the feed's
        // 'issueProjection' arm — so it needs the same treatment as the others.
        //
        // Not redundant with `conditions: ['@podium/source']` below, for the same
        // reason protocol is aliased despite having that condition: the condition
        // only chooses an entry point AFTER resolution finds the package, and a
        // checkout with no local @podium symlink resolves by walking UP the
        // filesystem — straight into a sibling checkout's node_modules, where the
        // source condition faithfully resolves MAIN's src. The build exits 0 and
        // bundles code that is not the code under review [POD-746]. Verify with the
        // bundle-content grep, never the exit code.
        '@podium/model/browser': fileURLToPath(
          new URL('../../packages/model/src/browser.ts', import.meta.url),
        ),
        '@podium/model/pending-interaction': fileURLToPath(
          new URL('../../packages/model/src/entities/pending-interaction.ts', import.meta.url),
        ),
        '@podium/model/cost-pricing': fileURLToPath(
          new URL('../../packages/model/src/cost-pricing.ts', import.meta.url),
        ),
        '@podium/model': fileURLToPath(
          new URL('../../packages/model/src/index.ts', import.meta.url),
        ),
        /**
         * BEFORE the barrel, because these are matched in order and the barrel
         * would swallow it.
         *
         * The refusal table is the one thing the LAZY update chunk needs from
         * the protocol at runtime (POD-2241), and it imports nothing. Reaching
         * it through the barrel pulled the whole wire schema into the chunk
         * POD-2190 split out to keep 99 KB off the first paint, taking its cold
         * import from ~250 ms to ~3 s.
         */
        '@podium/protocol/update-refusal': fileURLToPath(
          new URL('../../packages/protocol/src/update/refusal.ts', import.meta.url),
        ),
        /**
         * Same door, same reason (POD-2502). The update chunk needs
         * `isDevChannelVersion` as a VALUE; its leaf imports only
         * `version-order`, which imports nothing.
         */
        '@podium/protocol/update-dev-version': fileURLToPath(
          new URL('../../packages/protocol/src/update/dev-version.ts', import.meta.url),
        ),
        /**
         * Same door again (POD-5921): the locate proof is its own entry so the
         * lazily loaded follower reaches it without the barrel.
         */
        '@podium/protocol/server-locate': fileURLToPath(
          new URL('../../packages/protocol/src/server-locate.ts', import.meta.url),
        ),
        // What a person reads about a machine command (POD-8015): imports nothing of the wire.
        '@podium/protocol/command-status': fileURLToPath(
          new URL('../../packages/protocol/src/command-status/index.ts', import.meta.url),
        ),
        '@podium/protocol': fileURLToPath(
          new URL('../../packages/protocol/src/index.ts', import.meta.url),
        ),
        // ONLY the browser half is aliased, and the omission of the others is the
        // point (POD-2206): `@podium/harness` and `@podium/harness/metadata` both
        // reach the manifests, whose closure holds sqlite modules that evaluate
        // `createRequire` at module scope — bundling either is the crash that took
        // out every /settings route (POD-2176). Left unaliased, they resolve
        // through node_modules and are refused by `manifest-browser-reach`.
        //
        // This one needs the alias for the reason the model rows above give: a
        // worktree with no local @podium symlink walks UP into another checkout's
        // node_modules, and the source condition then faithfully resolves MAIN's
        // src (POD-746). That is not academic here — this file's own baseline
        // measurement was taken that way before the alias existed.
        '@podium/harness/browser': fileURLToPath(
          new URL('../../packages/harness/src/browser.ts', import.meta.url),
        ),
        // Subpath aliases must precede the bare-package one — the bare alias also
        // prefix-matches subpath imports and would resolve them to paths INSIDE
        // index.ts (`.../index.ts/keys`), which fails at build time.
        '@podium/terminal-client/appearance': fileURLToPath(
          new URL('../../packages/terminal-client/src/appearance.ts', import.meta.url),
        ),
        '@podium/terminal-client/keys': fileURLToPath(
          new URL('../../packages/terminal-client/src/keys.ts', import.meta.url),
        ),
        '@podium/terminal-client/session-mount': fileURLToPath(
          new URL('../../packages/terminal-client/src/session-mount.ts', import.meta.url),
        ),
        '@podium/terminal-client/terminal-view': fileURLToPath(
          new URL('../../packages/terminal-client/src/terminal-view.ts', import.meta.url),
        ),
        '@podium/terminal-client': fileURLToPath(
          new URL('../../packages/terminal-client/src/index.ts', import.meta.url),
        ),
      },
      conditions: ['@podium/source'],
      /**
       * ONE COPY EACH, OR THE EDITOR DOES NOT OPEN.
       *
       * HOW A SECOND COPY HAPPENS HERE. `bunfig.toml` sets `linker = "isolated"`
       * with `hoist = false`, so there is no repo-root hoist to blame: every
       * package lives once per PEER CONTEXT under `node_modules/.bun/`, and a
       * dependency that is installed against two different peer sets gets two
       * physical directories. Which copy an import lands on is then decided by
       * which `.bun` context the IMPORTER sits in — not by the lockfile, which
       * still shows one entry. That is why the fix belongs here in the bundler
       * rather than in an install step.
       *
       * react/react-dom are the live example. apps/mobile pins react 19.2.3 while
       * the web app is on 19.2.7, so the store holds both, and a shared library
       * is installed once against each: `@testing-library/react@16.3.2` exists as
       * two contexts, one linking react/react-dom 19.2.3 and one 19.2.7, while
       * `@base-ui-components/react` links 19.2.7. Without dedupe a bundle can pull
       * in both and react-dom hard-errors on the mismatch.
       *
       * The CodeMirror and Lezer rows are the same class of failure with a louder
       * ending (POD-2469). `@codemirror/state` builds every extension out of
       * `Facet` objects and recognises them with `instanceof`, so a second copy in
       * the same bundle is not duplicated weight — it is a crash: `EditorState.create`
       * rejects a facet minted by the other copy with "Unrecognized extension value
       * in extension set", and the file panel throws the moment it mounts an editor.
       * View mode renders a preview and survived; edit and side-by-side did not.
       *
       * The original diagnosis for POD-2469 was a MIXED node_modules under the
       * old hoisted linker: `apps/web/node_modules/@codemirror/` held links for
       * `state` and `view` but not `language`, and none at all for `@lezer/*`, so
       * `SourceEditor.tsx` took `EditorState` from one copy while
       * `editor-theme.ts` reached `syntaxHighlighting` through the root-hoisted
       * other. CHECKED AGAIN ON A CURRENT ISOLATED INSTALL (POD-3202): that exact
       * mixed state is gone. `apps/web/node_modules/@codemirror/` now links every
       * declared package including `language`, `@lezer/highlight` is linked too,
       * and the store holds exactly one context per CodeMirror/Lezer package —
       * there is no root `node_modules/@codemirror` or `@lezer` left to split
       * against. So these rows are not fixing a split visible today; they are the
       * guard that keeps one from reappearing the moment a peer bump forks a
       * context, which costs a crash rather than bytes. Do not drop them on the
       * grounds that the install currently looks clean.
       *
       * `@lezer/highlight` earns its row without any crash to point at: the `tags`
       * a grammar marks its tree with must be the same objects `HighlightStyle`
       * matches against, so a split there does not throw, it just silently stops
       * colouring code.
       *
       * scripts/web-bundle-correctness.ts fails the build if any of these is
       * bundled more than once again.
       *
       * THE ROWS BELOW THE BLANK LINE ARE THERE FOR BYTES, NOT FOR CRASHES
       * (POD-2527), and they are the reason this list stopped being hand-picked.
       *
       * A split does not need a feature to break before it costs something: the
       * browser downloads and evaluates one vendor file twice. Nothing fails the
       * build for that any more (the size budget was removed in POD-6423), so
       * these rows are the only thing keeping it out. When the budget existed, a
       * build in an agent worktree reported
       * `eager parsed source bytes: 7757776 exceeds 7700000`, read as 58KB of
       * app growth. It was not growth: @dnd-kit/core (104,325), @dnd-kit/
       * utilities (7,960), @trpc/server (3,663) and clsx (388) were each in the
       * bundle twice, which is 116,336 bytes — more than the whole overage.
       * 7,757,776 less those four second copies is 7,641,440, which is what the
       * same source measured in a checkout that resolved them once.
       *
       * That figure was first written here as 112,673 over THREE packages,
       * missing @trpc/server. Re-derived from the failing dist in POD-2530.
       *
       * WHERE THOSE SECOND COPIES CAME FROM. Not from a version conflict: it was
       * the SAME version, from another checkout. `.worktrees/` sits inside the
       * main checkout, so a worktree that has not been installed walks up past
       * its own root and finds `/…/podium/node_modules`. Isolated linking does
       * not close that door — it only means the copy up there is reached through
       * the parent's `.bun` store instead of a root hoist. `bun run setup:worktree`
       * in every worktree is what prevents it; these rows are what survives
       * someone forgetting. It is the same escape the `@podium/harness/browser`
       * alias above exists to stop, and the reason the fix lives here: no install
       * in THIS checkout can change what another checkout's node_modules answers.
       *
       * Every one of these was measured resolving twice in a real build. The
       * family siblings (`@dnd-kit/*`, `@codemirror/lang-*`) share the identical
       * install layout as the ones that split, so which of them splits is an
       * accident of import order rather than a property worth waiting to observe.
       */
      dedupe: [
        'react',
        'react-dom',
        '@codemirror/state',
        '@codemirror/view',
        '@codemirror/language',
        '@codemirror/autocomplete',
        '@codemirror/commands',
        '@codemirror/search',
        '@codemirror/lint',
        '@lezer/common',
        '@lezer/highlight',
        '@lezer/lr',

        '@trpc/server',
        // Shared auth resolves this through client-core's peer context too.
        // Both copies are 11.18.0; one browser client keeps it out of the graph twice.
        '@trpc/client',
        'crelt',
        'style-mod',
        'clsx',
        // `motion` and its two internal packages split for the walk-up reason
        // above: from an uninstalled worktree the web build resolved
        // `motion-dom` twice — once from its own tree and once by walking up
        // into the parent checkout, since `.worktrees/` lives inside it — and
        // the bundle shipped two copies (then caught by the size budget, since
        // removed in POD-6423). Containers never saw it because
        // they have no parent checkout to walk up into, so this only ever
        // failed for someone building from a worktree.
        'motion',
        'motion-dom',
        'motion-utils',
        '@dnd-kit/core',
        '@dnd-kit/utilities',
        '@dnd-kit/sortable',
        '@dnd-kit/accessibility',
        '@dnd-kit/modifiers',
        '@blocknote/core',
        '@blocknote/react',
        '@blocknote/mantine',
        '@codemirror/lang-css',
        '@codemirror/lang-html',
        '@codemirror/lang-javascript',
        '@codemirror/lang-json',
        '@codemirror/lang-markdown',
        '@codemirror/lang-python',
      ],
    },
    // Source maps ship with EVERY build, as `hidden` (POD-1658): the `.map` files land
    // in dist, but no `//# sourceMappingURL=` comment is emitted, so no browser ever
    // fetches them and end users are never served a byte of our sources. That is enough
    // for the job they exist to do — a CDP CPU profile carries raw file:line:col call
    // frames and is resolved OFFLINE against dist/*.map by
    // docs/agents/pod-1658/resolve-profile.mjs, which needs the map on disk and nothing
    // in the page. Without this, top self-time frames read `ure`/`dre`/`ese` and a
    // profile of the real bundle cannot be acted on.
    //
    // Set PODIUM_SOURCEMAP=linked when you want Chrome/Firefox DevTools to resolve the
    // bundle interactively (breakpoints, the DevTools performance panel): that emits the
    // reference comment, and the maps then WILL be fetched by anyone who opens DevTools.
    // Use it on a local build, never on one you hand to someone else.
    //
    // A development build always links them — see `isDevBuild` above.
    //
    // `vite build` EMPTIES dist, so each build deletes the map the last crash report
    // needs. The `build` script therefore copies every emitted map into a retained
    // store (apps/web/.sourcemaps, last 10 builds, POD-1957) right after this runs —
    // scripts/archive-web-sourcemaps.ts. That step only ever reads dist, so nothing
    // here changes, nothing new is served, and the maps stay `hidden`.
    build: {
      manifest: true,
      sourcemap: isDevBuild || process.env.PODIUM_SOURCEMAP === 'linked' ? true : 'hidden',
      ...(isDevBuild ? { minify: false as const } : {}),
      rolldownOptions: {
        output: {
          /**
           * WHAT THE FIRST SCREEN NEEDS IS A FEW FILES (POD-9570). Left alone, the
           * bundler makes one chunk per set of screens that share a module, and the
           * page asked for 250 of them at once. A Cloudflare quick tunnel refuses
           * requests above 200, so the app did not start. All of this code runs at the
           * start anyway. Two files and not one: packages never import the app, so
           * the two cannot depend on each other in a circle.
           */
          codeSplitting: {
            groups: [
              {
                name: 'packages',
                tags: ['$initial'],
                test: /[\\/]node_modules[\\/]/,
                priority: 2,
              },
              { name: 'app', tags: ['$initial'], priority: 1 },
            ],
          },
        },
      },
    },
    /**
     * `--mode development` ALONE DOES NOT GIVE YOU DEVELOPMENT REACT. Vite pins
     * the `process.env.NODE_ENV` replacement to `production` for every `build`,
     * whatever the mode — mode drives which `.env` file loads, not this. React
     * picks its build off exactly this string, so without the override a dev-mode
     * build still bundles react-dom.production and still reports "Minified React
     * error #185" with no error text, which is the whole thing this mode exists to
     * fix. Verify by grepping the built bundle for "Maximum update depth exceeded";
     * an exit code proves nothing here.
     */
    define: {
      'process.env.NODE_ENV': JSON.stringify(isDevBuild ? 'development' : 'production'),
      /**
       * PRODUCT IDENTITY IS A DEV-SERVER FALLBACK ONLY (POD-3083, POD-3084).
       *
       * A BUILT dist never reads these. `pageBuildVersion()` and `pageBuildDigest()`
       * (src/lib/logging/build-version.ts) prefer the `podium-version` and
       * `podium-source-digest` metas that scripts/write-web-build-stamp.ts injects into
       * index.html, and every built page carries them — the defines only ever answered
       * on the vite dev server, which has no metas because nothing stamps it.
       *
       * Emitting them for a BUILD was therefore dead code that cost the whole client
       * cache: the version and the commit reached the JS, so every chunk hash moved on
       * every release and `@podium/web#build` MISSed for a value the output does not
       * depend on (41.7s cold vs 0.2s warm, of a ~73s release). The source digest was
       * worse than useless — it is read from git at config load, so it is in the OUTPUT
       * but in no part of turbo's key, and a restore could hand back a dist whose baked
       * sha named a different commit than the one being released.
       *
       * The version still reaches a built dist, through the stamp, on a cache HIT as
       * well as a MISS (scripts/build-clients.ts `stampClients`, POD-3072).
       */
      ...(command === 'serve'
        ? {
            'import.meta.env.PODIUM_APP_VERSION': JSON.stringify(productVersion),
            'import.meta.env.PODIUM_SOURCE_SHA': sourceDigest
              ? JSON.stringify(sourceDigest)
              : 'undefined',
          }
        : {}),
      /**
       * ITERATION MODE (POD-2513, scripts/iterate.ts). Only `bun run iterate`
       * exports this, and it only ever runs the DEV server — so every built
       * dist gets the literal `false` here and the frame in
       * `src/app/IterationModeFrame.tsx` shakes out of the bundle entirely.
       * A boolean rather than the raw string, so a stray `PODIUM_ITERATION_MODE=0`
       * in someone's shell cannot make a released page claim to be source.
       */
      'import.meta.env.PODIUM_ITERATION_MODE': JSON.stringify(
        process.env.PODIUM_ITERATION_MODE === '1',
      ),
    },
    server: { host: '0.0.0.0', port: WEB_PORT, strictPort: true, allowedHosts, proxy },
    preview: { host: '0.0.0.0', port: WEB_PORT, strictPort: true, allowedHosts, proxy },
  }
})
