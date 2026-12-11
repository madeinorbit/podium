import { fileURLToPath } from 'node:url'
import { type ConfigEnv, defineConfig, type UserConfig } from 'vite'
import base from './vite.command-status-harness.config'

export default defineConfig(async (env) => {
  const real = await (base as (env: ConfigEnv) => Promise<UserConfig>)(env)
  return {
    ...real,
    optimizeDeps: { entries: ['harness/session-run-status.html'] },
    resolve: {
      ...real.resolve,
      alias: [
        {
          find: '@podium/client-core/react',
          replacement: fileURLToPath(
            new URL('./harness/session-run-status-core.ts', import.meta.url),
          ),
        },
        ...(Array.isArray(real.resolve?.alias) ? real.resolve.alias : []),
      ],
    },
  }
})
