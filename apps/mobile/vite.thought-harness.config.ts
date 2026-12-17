// THE THOUGHT ROW HARNESS (POD-9063): /thought-harness.html?theme=light|dark&open=0|1&kind=<harness>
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
          find: /^\.\/platform-colors$/,
          replacement: fileURLToPath(
            new URL('./harness/light-platform-colors.ts', import.meta.url),
          ),
        },
        ...config.resolve.alias,
      ],
    },
    optimizeDeps: { ...config.optimizeDeps, entries: ['thought-harness.html'] },
  }
}
