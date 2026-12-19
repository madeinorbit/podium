export type HarnessBoundaryCategory = 'leak' | 'policy'

export interface HarnessBoundaryAllowlistEntry {
  /** Repo-relative file path. */
  file: string
  /** How many harness literals this file is allowed to contain. New ones fail. */
  count: number
  category: HarnessBoundaryCategory
  /** One-line reason. */
  reason: string
  /** For leak: the issue/lane that removes it (e.g. POD-4414/1.5). */
  issue?: string
  /** For policy: the policy module it points at. */
  policy?: string
}

// POD-5544 retired two cursor homonyms; POD-7196 removes five obsolete entries.
// Constants must equal the seeded sums (leak 20, policy 33, total 53), so lowering the list lowers them too.
export const HARNESS_BASELINE_LEAK_COUNT = 20
export const HARNESS_BASELINE_POLICY_COUNT = 33
export const HARNESS_BASELINE_TOTAL = 53

export const HARNESS_BOUNDARY_ALLOWLIST: readonly HarnessBoundaryAllowlistEntry[] = [
  {
    file: 'apps/cli/src/session-cli.ts',
    count: 1,
    category: 'leak',
    reason:
      'homonym: read-command cursor arg (pagination vocabulary), not the Cursor harness; needs a lint rule for non-harness spellings (POD-4437)',
    issue: 'POD-4437',
  },
  {
    file: 'apps/daemon/src/binding-store.ts',
    count: 2,
    category: 'leak',
    reason:
      'historical migration of legacy Codex receipts (ADR 10 excludes historical migrations; the scan has no migration exemption yet, see D4)',
    issue: 'POD-4737',
  },
  {
    file: 'apps/daemon/src/runtime/opencode-attach.ts',
    count: 1,
    category: 'policy',
    reason:
      'kind-less adoption assumes opencode (legacy attach default that stays); the per-harness labels are one generic composition',
    policy: 'apps/daemon/src/runtime/opencode-attach.ts',
  },
  {
    file: 'apps/server/src/steward.ts',
    count: 1,
    category: 'leak',
    reason:
      'homonym: steward_state cursor key (durable poll-window spelling), not the Cursor harness; needs a lint rule for non-harness spellings (POD-4437)',
    issue: 'POD-4437',
  },
  {
    file: 'apps/server/src/store/events.ts',
    count: 1,
    category: 'leak',
    reason:
      'homonym: steward_state cursor key write, not the Cursor harness; needs a lint rule for non-harness spellings (POD-4437)',
    issue: 'POD-4437',
  },
  {
    file: 'apps/web/src/lib/agent-tone.ts',
    count: 1,
    category: 'leak',
    reason:
      'bundled brand-component key for harnesses this build knows (4.1 amendment: bundled CODE stays)',
    issue: 'POD-4414/4.1',
  },
  {
    file: 'packages/harness/src/driver/headless-interrupt.ts',
    count: 2,
    category: 'policy',
    reason: 'driver FAMILY names (codex/opencode/claude-sdk), not harness names — stays',
    policy: 'packages/harness/src/driver/headless-interrupt.ts',
  },
  {
    file: 'packages/harness/src/browser.ts',
    count: 1,
    category: 'policy',
    reason: 'browser-safe no-tools table stays in browser entry; tested against manifests',
    policy: 'packages/harness/src/browser.ts',
  },
  {
    file: 'packages/harness/src/registry.ts',
    count: 7,
    category: 'policy',
    reason: 'registry is the allowed closed-set home; lookups degrade for unknown harnesses',
    policy: 'packages/harness/src/registry.ts',
  },
  {
    file: 'packages/runtime/src/settings.ts',
    count: 5,
    category: 'leak',
    reason:
      'homonym: Codex ApiProvider id + provider-selected account (provider collision class), not harness branching; needs a lint rule for non-harness spellings (POD-4437)',
    issue: 'POD-4437',
  },
  {
    file: 'packages/sync/src/conformance/suite.ts',
    count: 3,
    category: 'leak',
    reason: 'vendor literal outside adapters/families; move into adapter or family',
    issue: 'POD-4414',
  },
  {
    file: 'packages/sync/src/replica/replica.ts',
    count: 1,
    category: 'leak',
    reason:
      'homonym: sync event discriminant (cursor frame type), not the Cursor harness; needs a lint rule for non-harness spellings (POD-4437)',
    issue: 'POD-4437',
  },
  {
    file: 'packages/sync/src/replica/types.ts',
    count: 1,
    category: 'leak',
    reason:
      'homonym: sync event union member (cursor frame type), not the Cursor harness; needs a lint rule for non-harness spellings (POD-4437)',
    issue: 'POD-4437',
  },
  {
    file: 'packages/telemetry/src/example.ts',
    count: 3,
    category: 'leak',
    reason: 'vendor literal outside adapters/families; move into adapter or family',
    issue: 'POD-4414',
  },
  {
    file: 'scripts/agent-smoke-reporter.ts',
    count: 9,
    category: 'policy',
    reason: 'build/lint tooling enumerates harnesses; stays in scripts build tier',
    policy: 'scripts/agent-smoke-reporter.ts',
  },
  {
    file: 'scripts/server-data-bench/chat-corpus.ts',
    count: 1,
    category: 'leak',
    reason:
      'homonym: synthetic pagination word in the conversation latency corpus, not the Cursor harness; needs a lint rule for non-harness spellings (POD-4437)',
    issue: 'POD-4437',
  },
  {
    file: 'scripts/audit-god-objects.ts',
    count: 1,
    category: 'policy',
    reason: 'build/lint tooling enumerates harnesses; stays in scripts build tier',
    policy: 'scripts/audit-god-objects.ts',
  },
  {
    file: 'scripts/bun-session-smoke.ts',
    count: 1,
    category: 'policy',
    reason: 'build/lint tooling enumerates harnesses; stays in scripts build tier',
    policy: 'scripts/bun-session-smoke.ts',
  },
  {
    file: 'scripts/harness-environment-container-probe.ts',
    count: 4,
    category: 'policy',
    reason: 'build/lint tooling enumerates harnesses; stays in scripts build tier',
    policy: 'scripts/harness-environment-container-probe.ts',
  },
  {
    file: 'scripts/hosted-move-rig/check.ts',
    count: 1,
    category: 'policy',
    reason:
      'hosted-move rig checks its scripted sessions through a production harness kind; stays in the rig script',
    policy: 'scripts/hosted-move-rig/check.ts',
  },
  {
    file: 'scripts/hosted-move-rig/setup.ts',
    count: 3,
    category: 'policy',
    reason:
      'hosted-move rig starts its scripted agent sessions through a production harness kind; stays in the rig script',
    policy: 'scripts/hosted-move-rig/setup.ts',
  },
  {
    file: 'scripts/lint-harness-versions.ts',
    count: 3,
    category: 'policy',
    reason: 'build/lint tooling enumerates harnesses; stays in scripts build tier',
    policy: 'scripts/lint-harness-versions.ts',
  },
]
