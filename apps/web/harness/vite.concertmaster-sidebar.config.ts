// The Concertmaster sidebar mark's own dev server (POD-7705): the shared
// harness config, with the dependency scan held to this one page.
// bun --bun x vite --config harness/vite.concertmaster-sidebar.config.ts
import { type ConfigEnv, defineConfig, mergeConfig, type UserConfig } from 'vite'
import harness from '../vite.harness.config'

export default defineConfig(async (env) =>
  mergeConfig(await (harness as (env: ConfigEnv) => Promise<UserConfig>)(env), {
    optimizeDeps: { entries: ['harness/concertmaster-sidebar.html'] },
  }),
)
