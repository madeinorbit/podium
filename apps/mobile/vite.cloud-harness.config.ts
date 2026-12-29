import { fileURLToPath } from 'node:url'
import base from './vite.command-status.config'

const harness = (file: string) => fileURLToPath(new URL(`./harness/${file}`, import.meta.url))
export default async () => {
  const config = await base()
  return {
    ...config,
    resolve: {
      ...config.resolve,
      alias: [
        { find: /^react-native-svg$/, replacement: harness('agent-setup-svg.tsx') },
        {
          find: /^\.\.\/client\/(use-launch-inputs|use-cloud-picker|use-agent-setup-picker|projection-focus)$/,
          replacement: harness('cloud-fixture.tsx'),
        },
        {
          find: /^(@podium\/client-core\/react|react-native-reanimated|\.\/BottomSheet|\.\/AgentSetupSheet|\.\/useComposerAttachments|\.\.\/hooks\/useVoiceInput)$/,
          replacement: harness('cloud-fixture.tsx'),
        },
        ...config.resolve.alias,
      ],
    },
    optimizeDeps: { ...config.optimizeDeps, entries: ['cloud-harness.html'] },
    server: { ...config.server, host: '127.0.0.1', port: 9334 },
  }
}
