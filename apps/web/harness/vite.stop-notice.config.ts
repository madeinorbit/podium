import { fileURLToPath } from 'node:url'
import { type ConfigEnv, defineConfig, type UserConfig } from 'vite'
import harness from '../vite.harness.config'

export default defineConfig(async (env) => {
  const config = await (harness as (env: ConfigEnv) => Promise<UserConfig>)(env)
  const stub = fileURLToPath(new URL('./stop-notice-stub.ts', import.meta.url))
  return {
    ...config,
    server: { ...config.server, port: 55836, proxy: undefined },
    plugins: [
      ...(config.plugins ?? []),
      {
        name: 'stop-notice-isolated',
        enforce: 'pre' as const,
        resolveId(source: string) {
          return source === '@podium/client-core/react' ||
            source.replace(/\.tsx?$/, '').endsWith('/src/app/store-worklist-pool')
            ? stub
            : null
        },
      },
    ],
  }
})
