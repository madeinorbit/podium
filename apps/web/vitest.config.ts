import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'
import { standardDecorators } from '../../scripts/vite-standard-decorators'
import { productWorkMeter } from '../../tests/worklist/harness/src/perf/vite'
import { sharedVitestConfig } from '../../vitest.config'

// Web-local vitest config. The repo-root vitest.config.ts excludes **/.claude/**,
// and this worktree lives under .claude/worktrees/, so the root config would
// silently skip every test here. Most web tests use happy-dom. Sanitizer-facing
// suites opt into jsdom with @vitest-environment: happy-dom 20.10.2 and 20.14.5
// lose the first element and leave later scripts/handlers intact (POD-4109).
// Keep security removal assertions in those jsdom suites, not the default DOM.

const sharedSetupFiles = sharedVitestConfig.test.setupFiles.map((file) =>
  fileURLToPath(new URL(`../../${file}`, import.meta.url)),
)
const webSetupFiles = [
  ...sharedSetupFiles,
  fileURLToPath(new URL('./test-happy-dom-motion.ts', import.meta.url)),
]
// Keep package subpaths on their exports maps; the root's bare aliases would
// prefix-rewrite `/browser` or `/terminal-view` onto `index.ts`.

const sharedAliases = sharedVitestConfig.resolve.alias.filter(
  ({ find }) => find !== '@podium/terminal-client',
)

export default defineConfig({
  plugins: [productWorkMeter(), standardDecorators()],
  resolve: {
    ...sharedVitestConfig.resolve,
    alias: [
      // The VitePWA plugin mints `virtual:pwa-register/react` at build time and
      // does not run in this lane. Without a stand-in, `src/app/pwa-register.ts`
      // cannot be imported at all — which is why its wrapper went untested
      // (POD-3224); every suite mocked the wrapper instead.
      {
        find: /^virtual:pwa-register\/react$/,
        replacement: fileURLToPath(
          new URL('./src/app/pwa-register-virtual.vitest.ts', import.meta.url),
        ),
      },
      {
        find: /^@\/features\/chat\/TranscriptFeedBoundary$/,
        replacement: fileURLToPath(
          new URL('./src/features/chat/TranscriptFeedBoundary.vitest.ts', import.meta.url),
        ),
      },
      ...sharedAliases,
    ],
    // apps/mobile pins react-dom 19.2.3, which bun hoists to the repo root;
    // dedupe makes every import resolve the web app's react-dom 19.2.7.
    dedupe: ['react', 'react-dom'],
  },
  test: {
    ...sharedVitestConfig.test,
    setupFiles: webSetupFiles,
    environment: 'happy-dom',
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
    exclude: [...configDefaults.exclude, '**/*.integration.*'],
    passWithNoTests: false,
  },
})
