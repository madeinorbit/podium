/**
 * THE API-AND-MACHINE TEST OPTION'S ALLOWLIST (POD-8168).
 *
 * No process runs the `api` and the `machine` roles together: the role parse refuses the pair,
 * and a self-hosted server runs its machine role in a child process of its own
 * (`apps/server/src/machine-child.ts`). A test that drives a registry and a request in one
 * process says so with `startServer({ apiAndMachineInOneProcessForTests: true })`, which no
 * parser fills (not a role list, not the environment, not the command line) and a built server
 * refuses.
 *
 * This check keeps that option in tests: every file that writes it is listed here, and every
 * listed file still writes it. A test of the deployed shape starts the machine child instead
 * (`machineChild: 'child'`) and is not listed. Production code never is: its two definition
 * sites are the only files outside the lists.
 *
 * Run: `bun run lint:api-and-machine-tests` (part of `bun run test`).
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** The option's name, as a test writes it. */
export const OPTION = 'apiAndMachineInOneProcessForTests'

/** Where the option is declared and read: the server itself. */
export const DEFINITION_FILES: readonly string[] = [
  'apps/server/src/server-options.ts',
  'apps/server/src/server.ts',
]

/**
 * Test helpers that boot a one-process server for the tests that import them: a registry, its
 * sockets and a request side by side, as these tests were written before the split.
 */
export const ALLOWED_HELPERS: readonly string[] = [
  'apps/server/src/test-support/api-process-proof/reference-root.ts',
  'apps/server/src/test-support/core-test-process.ts',
  'apps/server/src/test-support/enrolled-server.ts',
  'apps/server/src/test-support/sync-worker-server-process.ts',
  'apps/server/src/test-support/two-member-instance.ts',
  'apps/server/src/test-support/upgraded-customer-instance.ts',
  'scripts/fixtures/customer-upgrade-server.ts',
  'tests/e2e/delivery/server-process.ts',
]

/** Test files that boot a one-process server themselves. */
export const ALLOWED_TESTS: readonly string[] = [
  'apps/server/src/cross-origin-app-host.integration.test.ts',
  'apps/server/src/gateway/picture-catchup.integration.test.ts',
  'apps/server/src/gateway/reattach-storm.integration.test.ts',
  'apps/server/src/headless-boot.test.ts',
  'apps/server/src/issue-cli.e2e.test.ts',
  'apps/server/src/outbox-e2e.test.ts',
  'apps/server/src/server-transfer-adoption.test.ts',
  'apps/server/src/server.activation-lockout.test.ts',
  'apps/server/src/server.context-users.test.ts',
  'apps/server/src/server.first-invite-sign-in.test.ts',
  'apps/server/src/server.hold-for-tests.test.ts',
  'apps/server/src/server.host-sign-in.test.ts',
  'apps/server/src/server.hosted-binding.bun.test.ts',
  'apps/server/src/server.hosted-mode.bun.test.ts',
  'apps/server/src/server.identity-seam.test.ts',
  'apps/server/src/server.invite-login.test.ts',
  'apps/server/src/server.load-cost.bun.test.ts',
  // Only the development-origin warning unit cases; deployed-shape cases start the child.
  'apps/server/src/server.machine-child.bun.test.ts',
  'apps/server/src/server.on-demand.bun.test.ts',
  'apps/server/src/server.open-mode.test.ts',
  'apps/server/src/server.operator-routes.bun.test.ts',
  'apps/server/src/server.plugins.test.ts',
  'apps/server/src/server.port-in-use.test.ts',
  // Engine boot/session/bootstrap coverage; deployed process splitting is exercised separately.
  'apps/server/src/server.postgres.bun.test.ts',
  'apps/server/src/server.process-roles.test.ts',
  'apps/server/src/server.ready.bun.test.ts',
  'apps/server/src/server.recovery-evidence.test.ts',
  'apps/server/src/server.request-credential.statement-count.test.ts',
  'apps/server/src/server.setup-password.test.ts',
  // HTTP CSRF boundary spies observe the registry; the machine-child test covers forwarding.
  'apps/server/src/server.trpc-csrf.bun.test.ts',
  'apps/server/src/server.update-adoption.test.ts',
  'apps/server/src/server.vault-key.test.ts',
  'apps/server/src/server.without-host.bun.test.ts',
  'apps/server/src/server.workspace-limits.bun.test.ts',
  'apps/server/src/workflow-cli.e2e.test.ts',
  'scripts/client-supervisor-registration.integration.test.ts',
  'scripts/existing-client-recovery.integration.bun.test.ts',
  'scripts/fleet-upgrade.integration.test.ts',
  'scripts/login-propagation.integration.test.ts',
  'scripts/native-client-registration.integration.bun.test.ts',
  'tests/e2e/opencode-server.e2e.test.ts',
  'tests/e2e/per-user-records.e2e.test.ts',
  'tests/e2e/picture-catchup.browser.bun.test.ts',
  'tests/e2e/picture-catchup.e2e.test.ts',
  'tests/e2e/pod-2114-server-transcript-read.e2e.test.ts',
]

/** Whether a path may hold a test's option at all: test files and test helpers only. */
export function isTestPath(path: string): boolean {
  return (
    /\.test\.(ts|tsx|mts)$/.test(path) ||
    path.includes('/test-support/') ||
    path.includes('/fixtures/') ||
    path.startsWith('tests/')
  )
}

export interface Verdict {
  readonly unlisted: readonly string[]
  readonly stale: readonly string[]
  readonly notTests: readonly string[]
}

/** Judge the files that write the option against the lists. */
export function judge(writers: readonly string[]): Verdict {
  const listed = new Set([...ALLOWED_HELPERS, ...ALLOWED_TESTS])
  const writing = new Set(writers)
  return {
    unlisted: writers.filter((file) => !listed.has(file) && !DEFINITION_FILES.includes(file)),
    stale: [...listed].filter((file) => !writing.has(file)),
    notTests: [...listed].filter((file) => !isTestPath(file)),
  }
}

function writersInRepository(): string[] {
  const found = spawnSync('git', ['grep', '-l', '--', OPTION], { encoding: 'utf8' })
  if (found.status !== 0 && found.status !== 1) throw new Error(found.stderr)
  return found.stdout
    .split('\n')
    .filter((file) => file !== '' && file !== 'scripts/check-api-and-machine-tests.ts')
    .filter((file) => !file.endsWith('.md'))
    .filter((file) => readFileSync(file, 'utf8').includes(OPTION))
}

if (import.meta.main) {
  const verdict = judge(writersInRepository())
  for (const file of verdict.unlisted) {
    console.error(
      `${file} runs api and machine in one process (${OPTION}). Production code never may; ` +
        'a test of the deployed shape starts the machine child. A unit-level test that needs ' +
        'both is listed in scripts/check-api-and-machine-tests.ts.',
    )
  }
  for (const file of verdict.stale)
    console.error(`${file} is listed but no longer writes ${OPTION}`)
  for (const file of verdict.notTests) console.error(`${file} is listed but is not a test file`)
  const failed = verdict.unlisted.length + verdict.stale.length + verdict.notTests.length
  if (failed > 0) process.exit(1)
  console.log(
    `api-and-machine test option: ${ALLOWED_HELPERS.length} helpers, ${ALLOWED_TESTS.length} test files`,
  )
}
