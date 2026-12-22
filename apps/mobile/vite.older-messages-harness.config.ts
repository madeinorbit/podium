// THE OLDER MESSAGES NOTE (POD-9195): see harness/older-messages-entry.tsx.
import { fileURLToPath } from 'node:url'
import workRun from './vite.work-run-harness.config'

export default async () => {
  const config = await workRun()
  return {
    ...config,
    resolve: {
      ...config.resolve,
      alias: [
        {
          find: /^expo\/fetch$/,
          replacement: fileURLToPath(new URL('./harness/stub-expo-fetch.ts', import.meta.url)),
        },
        ...config.resolve.alias,
      ],
    },
    optimizeDeps: { ...config.optimizeDeps, entries: ['older-messages-harness.html'] },
  }
}
