import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveMobilePackage } from './resolve-package'
import base from './vite.harness.config'

export default async () => {
  const config = await base()
  return {
    ...config,
    optimizeDeps: { ...config.optimizeDeps, entries: ['command-status-harness.html'] },
    server: {
      port: 8094,
      strictPort: true,
      fs: {
        // The isolated linker keeps font bytes outside the checkout. Allow only the two
        // declared font packages, alongside the normal workspace root.
        allow: [
          fileURLToPath(new URL('../..', import.meta.url)),
          realpathSync(resolveMobilePackage('@expo-google-fonts/geist')),
          realpathSync(resolveMobilePackage('@expo-google-fonts/geist-mono')),
        ],
      },
    },
  }
}
