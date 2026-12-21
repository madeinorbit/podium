import { defineConfig } from 'vitest/config'
import { standardDecorators } from './scripts/vite-standard-decorators'
import { nodeTestExclude, sharedVitestConfig } from './vitest.config'
import { ptySmokeTests } from './vitest.smoke-requirements'

/** Process suites whose filenames do not identify their integration scope. */
export const processIntegrationTests = [
  'packages/pty/test/session.test.ts',
  ...ptySmokeTests,
  'apps/daemon/src/daemon.test.ts',
  'apps/daemon/src/daemon.port-conflict.test.ts',
  'apps/daemon/src/memory-breakdown.test.ts',
  // Heavy process/PTY/server-boot suites excluded from the unit lane
  // (vitest.unit.config.ts keeps the mirror of this list).
  'apps/cli/src/podium-update.test.ts',
  'apps/server/src/sync-e2e.test.ts',
  'apps/server/src/server.plugins.test.ts',
  'apps/server/src/server.port-in-use.test.ts',
  'apps/server/src/upstream-auth-e2e.test.ts',
  'apps/server/src/upstream-e2e.test.ts',
  'apps/server/src/wsServer.version-gate.test.ts',
]

const integrationTests = [
  'tests/e2e/**/*.test.{ts,tsx}',
  '**/*e2e*.test.{ts,tsx}',
  '**/*.integration.{test,spec}.{ts,tsx}',
  '**/*.pty.test.{ts,tsx}',
  ...processIntegrationTests,
]

/** Deterministic native/process integration scope. Resource flakes retry here only. */
export default defineConfig({
  plugins: [standardDecorators()],
  resolve: sharedVitestConfig.resolve,
  test: {
    name: 'node',
    ...sharedVitestConfig.test,
    passWithNoTests: true,
    include: integrationTests,
    exclude: [
      ...nodeTestExclude.filter((pattern) => pattern !== 'apps/web/**'),
      'scripts/loop-split-load.integration.test.ts',
    ],
    retry: 1,
    testTimeout: 20_000,
    // Real servers, daemons and PTYs start in hooks; under the shared host's load a
    // startup can outlast Vitest's 10s default.
    hookTimeout: 60_000,
  },
})
