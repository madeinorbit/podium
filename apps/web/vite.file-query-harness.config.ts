import { fileURLToPath } from 'node:url'
import { defineConfig, type PluginOption } from 'vite'
import base from './vite.config'

export default defineConfig(async (env) => {
  const real = await (base as unknown as (e: typeof env) => Promise<Record<string, unknown>>)(env)
  return {
    ...real,
    plugins: ((real.plugins as PluginOption[]) ?? []).filter(
      (p) =>
        !(
          p &&
          typeof p === 'object' &&
          'name' in p &&
          (String(p.name).includes('pwa') || String(p.name).includes('mobile-entry-redirect'))
        ),
    ),
    root: fileURLToPath(new URL('.', import.meta.url)),
    optimizeDeps: { entries: ['harness/file-query.html'] },
    server: { host: '127.0.0.1', port: 55662, strictPort: true, fs: { strict: false } },
  }
})
