// Harness config for the phone lifecycle transition (POD-7680): the refresh offer's (POD-2511),
// on its own port. It needs the `@podium/source` export condition (this checkout serves the
// shared packages unbuilt) and the haptics stub, as that one does.
import { fileURLToPath } from 'node:url'
import base from './vite.harness.config'

export default async () => {
  const real = await base()
  const alias = real.resolve.alias
  return {
    ...real,
    resolve: {
      ...(real.resolve ?? {}),
      conditions: ['@podium/source', 'module', 'browser', 'development', 'import', 'default'],
      alias: [
        {
          find: /^expo-haptics$/,
          replacement: fileURLToPath(new URL('./harness/expo-haptics-stub.ts', import.meta.url)),
        },
        ...alias,
      ],
    },
    // Scan only this page: the other harness pages reach react-native's Flow sources.
    optimizeDeps: { ...(real.optimizeDeps ?? {}), entries: ['lifecycle-transition-harness.html'] },
    server: { port: 8093, strictPort: true },
  }
}
