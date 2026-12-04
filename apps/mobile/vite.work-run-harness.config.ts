import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveMobileFile } from './resolve-package'
import base from './vite.harness.config'

export default async () => {
  const config = await base()
  return {
    ...config,
    define: { ...config.define, global: 'globalThis' },
    server: {
      ...config.server,
      fs: {
        allow: [
          fileURLToPath(new URL('../..', import.meta.url)),
          ...['@expo-google-fonts/geist', '@expo-google-fonts/geist-mono'].map((name) =>
            dirname(realpathSync(resolveMobileFile(`${name}/package.json`))),
          ),
        ],
      },
    },
    resolve: {
      ...config.resolve,
      alias: [
        {
          find: /^\.\.\/lib\/podium-link$/,
          replacement: fileURLToPath(new URL('./harness/work-run-stubs.tsx', import.meta.url)),
        },
        {
          find: /^\.\/(SelectTextSheet|ImageLightbox)$/,
          replacement: fileURLToPath(new URL('./harness/work-run-stubs.tsx', import.meta.url)),
        },
        {
          find: /^expo-linear-gradient$/,
          replacement: fileURLToPath(new URL('./harness/work-run-stubs.tsx', import.meta.url)),
        },
        ...config.resolve.alias,
      ],
    },
    optimizeDeps: { ...config.optimizeDeps, entries: ['work-run-harness.html'] },
  }
}
