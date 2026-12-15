// Harness config for Settings → Administration (POD-6299): the real sections and
// stylesheet, the pool aliased to a fixture; the entry stubs fetch as the server.
import { fileURLToPath } from 'node:url'
import { defineConfig, type PluginOption } from 'vite'
import base from './vite.config'

const harness = (file: string) => fileURLToPath(new URL(`./harness/${file}`, import.meta.url))

export default defineConfig(async (env) => {
  const real = await (base as unknown as (e: typeof env) => Promise<Record<string, unknown>>)(env)
  const plugins = ((real.plugins as PluginOption[]) ?? []).filter(
    (p) =>
      !(
        p &&
        typeof p === 'object' &&
        'name' in p &&
        (String(p.name).includes('pwa') || String(p.name).includes('mobile-entry-redirect'))
      ),
  )
  return {
    ...real,
    plugins,
    root: fileURLToPath(new URL('.', import.meta.url)),
    resolve: {
      ...(real.resolve as Record<string, unknown>),
      // Exact hook stubs go before the application's prefix aliases. These
      // sections share the settings-frame harness's standalone runtime fixture.
      alias: [
        { find: /^@podium\/client-core\/react$/, replacement: harness('settings-frame-core.ts') },
        { find: /^.*\/stable-access$/, replacement: harness('settings-frame-store.ts') },
        { find: '@/app/store-worklist-pool', replacement: harness('admin-area-pool.ts') },
        ...Object.entries((real.resolve as { alias: Record<string, string> }).alias ?? {}).map(
          ([find, replacement]) => ({ find, replacement }),
        ),
      ],
    },
    // Font files resolve through Bun's linked store, outside this root; the
    // harness only ever serves on localhost.
    // Crawl this entry before serving it. Crawling every HTML entry reaches the phone's
    // React Native packages; discovering imports only after navigation invalidates the
    // browser's optimized-dependency requests while this harness is rendering.
    optimizeDeps: { entries: ['harness/admin-area.html'] },
    server: { port: 55615, strictPort: true, fs: { strict: false } },
  }
})
