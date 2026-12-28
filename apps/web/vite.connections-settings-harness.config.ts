// Harness config for Settings → Connections (POD-9279): the real section, frame and stylesheet,
// with the section's pool import aliased to a fixture.
import { fileURLToPath } from 'node:url'
import { defineConfig, type PluginOption } from 'vite'
import base from './vite.config'

const fixture = (file: string) => fileURLToPath(new URL(`./harness/${file}`, import.meta.url))

export default defineConfig(async (env) => {
  const real = await (base as unknown as (e: typeof env) => Promise<Record<string, unknown>>)(env)
  return {
    ...real,
    // A default scan visits every harness HTML, including mobile-only fixtures.
    optimizeDeps: { entries: ['harness/connections-settings.html'] },
    plugins: ((real.plugins as PluginOption[]) ?? []).filter(
      (p) =>
        !(
          p &&
          typeof p === 'object' &&
          'name' in p &&
          /pwa|mobile-entry-redirect/.test(String(p.name))
        ),
    ),
    root: fileURLToPath(new URL('.', import.meta.url)),
    resolve: {
      ...(real.resolve as Record<string, unknown>),
      alias: [
        {
          find: /^.*\/store-worklist-pool$/,
          replacement: fixture('connections-settings-store.ts'),
        },
        ...Object.entries((real.resolve as { alias: Record<string, string> }).alias ?? {}).map(
          ([find, replacement]) => ({ find, replacement }),
        ),
      ],
    },
    server: { port: 55665, strictPort: true, fs: { strict: false } },
  }
})
