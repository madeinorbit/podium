import { fileURLToPath } from 'node:url'
import { defineConfig, type PluginOption } from 'vite'
import base from './vite.config'

const fixture = fileURLToPath(new URL('./harness/dock-shell-fixture.ts', import.meta.url))

export default defineConfig(async (env) => {
  const real = await (base as unknown as (e: typeof env) => Promise<Record<string, unknown>>)(env)
  return {
    ...real,
    plugins: ((real.plugins as PluginOption[]) ?? []).filter(
      (plugin) =>
        !(
          plugin &&
          typeof plugin === 'object' &&
          'name' in plugin &&
          /pwa|mobile-entry-redirect/.test(String(plugin.name))
        ),
    ),
    root: fileURLToPath(new URL('.', import.meta.url)),
    optimizeDeps: { entries: ['harness/dock-shell.html'] },
    resolve: {
      ...(real.resolve as Record<string, unknown>),
      alias: {
        '@podium/client-core/react': fixture,
        '@/app/store-worklist-pool': fixture,
        ...((real.resolve as { alias: Record<string, string> }).alias ?? {}),
      },
    },
    server: { host: '127.0.0.1', port: 55664, strictPort: true, proxy: {}, fs: { strict: false } },
  }
})
