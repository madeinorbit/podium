/**
 * Long-running relay for the browser e2e harness (tests/e2e/browser/*.browser.e2e.ts).
 * Like serve.ts, but:
 *   - registers THIS repo in an isolated state dir, so its main worktree shows in the
 *     sidebar (sessions surface under a worktree whose path === the session cwd);
 *   - launches a real shell for `shell` sessions (wide output → reflow tests) and the
 *     keyecho echo jig for claude/codex kinds (deterministic keyboard/mouse fidelity).
 *
 * Run: bun --conditions=@podium/source tests/e2e/serve-harness.ts
 *      (the @podium/source condition resolves workspace packages to TS source; no build)
 * Port: PORT (default 8799). Health: GET /health. The playwright.config webServer starts
 * this automatically (harness only — package/web/mobile builds live in browser-lane);
 * the specs connect via `?server=ws://localhost:8799`.
 */

import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LocalBlobStorage } from '@podium/blob-store/local'
// @podium/harness is EMPTY — POD-396 took the PTY half to @podium/process and
// POD-397 the harness half to @podium/harness, and the barrel deliberately
// re-exports NOTHING. This harness was still importing from it, so EVERY browser
// e2e spec failed at webServer start with "Export named 'agentLaunchCommand' not
// found in module …/agent-bridge/src/index.ts". Red on issue/279-integration before
// POD-382 branched off it (proved at the branch point: neither file is in this
// branch's diff), and three import lines from being runnable — see POD-382's report.
import {
  agentLaunchCommand,
  type ConversationDiscoveryCache,
  type LaunchOptions,
  type LaunchSpec,
  manifestFor,
  shellCommand,
} from '@podium/harness'
import { ensurePodiumCodexHooks } from '@podium/harness/adapters/codex/instrumentation'
import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import {
  type AgentKind,
  agentIdentityFromSessionId,
  asMachineId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import { PartedLake } from '@podium/sync'
import { startDaemon } from '../../apps/daemon/src/daemon'
import {
  type IndexRefreshJobInput,
  openIndexCache,
  runIndexRefreshJob,
  runMemoryBreakdownJob,
} from '../../apps/daemon/src/discovery-jobs'
import type { WorkerJob } from '../../apps/daemon/src/discovery-worker'
import { runReclaimDiskEstimateJob } from '../../apps/daemon/src/reclaim-disk-estimate'
import { DiscoveryWorkerClient, type WorkerLike } from '../../apps/daemon/src/worker-client'
import { inProcessMachinePrincipal } from '../../apps/server/src/live/gateway/daemon-mux'
import { MODEL_CATALOG_VERSION } from '../../apps/server/src/model-catalog'
import { SELF_HOSTED_WORKSPACE_ID } from '../../apps/server/src/self-hosted-workspace'
import { reportInventoryToServer } from '../../apps/server/src/test-support/daemon-inventory'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import {
  applySessionAgentState,
  reportToServer,
} from '../../apps/server/src/test-support/machine-reports'
import { nameSessionRow } from '../../apps/server/src/test-support/session-name'
import {
  E2E_IDENTITY_FINGERPRINT,
  E2E_IDENTITY_MACHINE_ID,
  E2E_LONG_IDENTITY_EMAIL,
} from './account-identity-fixture'
import { writeCodexStartupFixture } from './codex-fixture'
import {
  applyHarnessEnv,
  applyRealAgentClaudeEnv,
  applyRealAgentCodexEnv,
  harnessPidFile,
  harnessScratchRepo,
  reapStaleHarnessDirs,
} from './harness-env'
import { type LinkProxy, startLinkProxy } from './link-b-proxy'
import { TERMINAL_REOPEN_PROMPT } from './terminal-reopen.fixture'

/** THIS HOST's machine id (POD-318) — read from `<stateDir>/machine.id`, the same
 *  file the server and the split-mode daemon read. There is no `'local'` constant
 *  any more; a machine id is minted material.
 *
 *  A FUNCTION, not a module-level constant: these harnesses point PODIUM_STATE_DIR
 *  at an isolated directory AFTER the imports run, and a constant would have read
 *  (and minted into) the real state dir before that happened. */
const hostMachineId = (): MachineId => readOrCreateLocalMachineId()

/**
 * The browser harness keeps discovery jobs INLINE on its main thread so test runs do not
 * depend on worker-loader behavior. The live daemon still uses the real spawned worker;
 * this is harness-only.
 */
function inlineWorkerClient(): DiscoveryWorkerClient {
  return new DiscoveryWorkerClient({
    spawn: (): WorkerLike => {
      const handlers: Array<(m: unknown) => void> = []
      let cache: ConversationDiscoveryCache | undefined
      // The same dispatch as discovery-worker.ts, job for job: the index cache is
      // opened the way the worker opens it, scanning the job's home and not the
      // developer's.
      const indexCache = (input: IndexRefreshJobInput): ConversationDiscoveryCache => {
        if (!cache) cache = openIndexCache(input)
        return cache
      }
      return {
        postMessage(m: unknown) {
          const job = m as WorkerJob
          void (async () => {
            try {
              const value =
                job.kind === 'memoryBreakdown'
                  ? runMemoryBreakdownJob(job.input)
                  : job.kind === 'reclaimDiskEstimate'
                    ? await runReclaimDiskEstimateJob(job.input)
                    : await runIndexRefreshJob(job.input, indexCache(job.input))
              for (const h of handlers) h({ id: job.id, ok: true, value })
            } catch (err) {
              const error = err instanceof Error ? err.message : String(err)
              for (const h of handlers) h({ id: job.id, ok: false, error })
            }
          })()
        },
        on(ev, cb) {
          if (ev === 'message') handlers.push(cb)
        },
        terminate() {
          cache = undefined
        },
      }
    },
  })
}

const PORT = Number(process.env.PORT ?? 8799)
const KEYECHO_CLI = fileURLToPath(new URL('../keyecho/src/cli.tsx', import.meta.url))
const KEYECHO_PKG = fileURLToPath(new URL('../keyecho', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '')
/**
 * What REPO_ROOT can actually start a session worktree from: the current
 * branch when on one, else a present main/master, else HEAD itself (a SHA is
 * a valid `worktree add` start point). Keeps issues.create working from fresh
 * detached lane checkouts that have no `main` ref.
 */
function resolveHarnessParentBranch(repoRoot: string): string {
  const run = (args: string[]): string | undefined => {
    try {
      const out = execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim()
      return out === '' ? undefined : out
    } catch {
      return undefined
    }
  }
  const current = run(['branch', '--show-current'])
  if (current) return current
  for (const name of ['main', 'master']) {
    if (run(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])) return name
  }
  const head = run(['rev-parse', 'HEAD'])
  if (!head) throw new Error(`harness repo has no HEAD to start from: ${repoRoot}`)
  return head
}
// Reap only abandoned, explicitly owned run roots before claiming this run.
// A fresh short run token makes simultaneous same-port harnesses independent.
reapStaleHarnessDirs()
const { stateDir, env: harnessChildEnv } = applyHarnessEnv(PORT)

// Keep the scratch repo inside this run's owned root. Its basename stays stable
// so existing sidebar assertions can identify it, while the parent path is unique.
const SCRATCH_REPO = harnessScratchRepo(PORT)
const SCRATCH_FEAT = `${SCRATCH_REPO}-feat`
rmSync(SCRATCH_REPO, { recursive: true, force: true })
const E2E_TARGET_ID = 'e2e-target'
const E2E_TARGET_REPO = `${SCRATCH_REPO}-target`
const E2E_ORIGIN = 'https://e2e.invalid/shared.git'
rmSync(SCRATCH_FEAT, { recursive: true, force: true })
rmSync(E2E_TARGET_REPO, { recursive: true, force: true })
mkdirSync(SCRATCH_REPO, { recursive: true })
const git = (args: string[], cwd: string): void => {
  execFileSync('git', ['-c', 'user.email=e2e@podium', '-c', 'user.name=e2e', ...args], { cwd })
}
git(['init', '-q', '-b', 'main'], SCRATCH_REPO)
writeFileSync(join(SCRATCH_REPO, 'README.md'), 'e2e scratch repo\n')
git(['add', '.'], SCRATCH_REPO)
git(['commit', '-q', '-m', 'init'], SCRATCH_REPO)
git(['worktree', 'add', '-q', SCRATCH_FEAT, '-b', 'e2e-feat'], SCRATCH_REPO)
if (process.env.PODIUM_E2E_HANDOFF === '1' || process.env.PODIUM_E2E_MULTI_MACHINE === '1') {
  git(['remote', 'add', 'origin', E2E_ORIGIN], SCRATCH_REPO)
  git(['clone', '-q', SCRATCH_REPO, E2E_TARGET_REPO], SCRATCH_REPO)
}

// Pre-pick the deployment mode so the setup gate (SetupGate → /setup/config →
// needsSetup) doesn't block the workspace: the harness IS an all-in-one server.
// Without this every browser spec lands on the first-run SetupView.
// Browser specs exercise these pre-release surfaces directly, so the isolated
// harness locks them on without changing their production default-off behavior.
const E2E_FEATURES = {
  'command-palette': true,
  'git-panel': true,
  'messages-panel': true,
  'session-handoff': true,
  workflows: true,
  specs: true,
  automations: true,
  notifications: true,
}
writeFileSync(
  join(stateDir, 'config.json'),
  JSON.stringify({ mode: 'all-in-one', features: E2E_FEATURES }),
)

// shell -> real shell (wide output for reflow tests); everything else -> keyecho jig.
// PODIUM_E2E_REAL_AGENTS=1 launches the REAL claude/codex CLI instead (opt-in,
// uses your account/quota) for specs that need genuine agent behaviour (hooks,
// transcripts, paste handling). Default stays deterministic.
const REAL_AGENTS = process.env.PODIUM_E2E_REAL_AGENTS === '1'
const NATIVE_LOGIN_FIXTURE = process.env.PODIUM_E2E_NATIVE_LOGIN === '1'
const nativeLoginHome = NATIVE_LOGIN_FIXTURE ? join(stateDir, 'native-login-home') : undefined
if (nativeLoginHome) {
  const binDir = join(nativeLoginHome, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const codex = join(binDir, 'codex')
  writeFileSync(
    codex,
    `#!/bin/sh\n[ "$1" = "login" ] || exit 2\nwhile true; do echo "Native Codex login ready"; sleep 1; done\n`,
  )
  chmodSync(codex, 0o755)
}
// Without real agents every harness spawn is the keyecho jig (see `launch`), but
// the in-process daemon still reports the box's REAL inventory, and a start is
// refused when the resolved harness is not installed there. A box with no agent
// CLIs (the polaris-agents test VM) then fails every startNow with "claude-code
// is not installed". Stand-ins that answer only the version probe go at the END
// of PATH: a box that has the real CLI keeps reporting it exactly as before.
if (!REAL_AGENTS) {
  const binDir = join(stateDir, 'agent-stand-ins')
  mkdirSync(binDir, { recursive: true })
  for (const [name, version] of [
    ['claude', '2.1.300 (Claude Code)'],
    ['codex', 'codex-cli 0.162.1'],
    ['grok', 'grok 1.0.92'],
  ] as const) {
    const stub = join(binDir, name)
    writeFileSync(stub, `#!/bin/sh\n[ "$1" = "--version" ] || exit 2\necho '${version}'\n`)
    chmodSync(stub, 0o755)
  }
  process.env.PATH = [process.env.PATH, binDir].filter(Boolean).join(':')
}
// Real Codex must never see the developer's rollout history: otherwise the
// connect-time discovery snapshot publishes thousands of unrelated threads and
// repeatedly stalls this in-process harness. The private home copies only auth.
const realAgentCodexEnv = REAL_AGENTS ? applyRealAgentCodexEnv(PORT) : undefined
if (realAgentCodexEnv) {
  // Seed only non-secret startup state after its private home exists: every
  // harness worktree is trusted and personality onboarding is already resolved.
  writeCodexStartupFixture(realAgentCodexEnv.codexHomeDir, [REPO_ROOT, SCRATCH_REPO, SCRATCH_FEAT])
  // Claude reads the same private home (the spawn sets HOME to it), so it needs
  // its own login copy and folder trust or the launch composer shows it signed out.
  applyRealAgentClaudeEnv(realAgentCodexEnv, [REPO_ROOT, SCRATCH_REPO, SCRATCH_FEAT])
  await ensurePodiumCodexHooks({ homeDir: realAgentCodexEnv.discoveryHomeDir })
}
const realCodexTraceRoot = process.env.CODEX_ROLLOUT_TRACE_ROOT
const harnessLaunchEnv: Record<string, string> = {
  ...harnessChildEnv,
  ...(realAgentCodexEnv
    ? {
        CODEX_HOME: realAgentCodexEnv.codexHomeDir,
        ...(realCodexTraceRoot ? { CODEX_ROLLOUT_TRACE_ROOT: realCodexTraceRoot } : {}),
      }
    : {}),
}
function withHarnessChildEnv(spec: LaunchSpec): LaunchSpec {
  return { ...spec, env: { ...harnessLaunchEnv, ...(spec.env ?? {}) } }
}

/**
 * PODIUM_E2E_SILENT_START=<ms> — every spawn is a child that prints NOTHING for
 * that long, then starts behaving (POD-385).
 *
 * This is the shape of a CLI that updates itself on launch: attached, alive,
 * and pixel-identical to a dead session until it finally paints. Nothing about
 * it is grok-specific — the harness only has to produce silence, which is the
 * one thing the panel has to survive.
 */
const SILENT_START_MS = Number(process.env.PODIUM_E2E_SILENT_START ?? 0)

/**
 * PODIUM_E2E_CLAUDE_MODEL=<model> — every REAL Claude spawn runs on this model
 * (POD-4773 runs Claude on haiku). Applied after the launch log, which keeps
 * recording what the product asked for.
 */
const CLAUDE_MODEL = process.env.PODIUM_E2E_CLAUDE_MODEL?.trim() || undefined

const launchLogFile = join(stateDir, 'launch-log.jsonl')
const launch = (kind: AgentKind, requested: LaunchOptions): LaunchSpec => {
  appendFileSync(
    launchLogFile,
    JSON.stringify({
      agentKind: kind,
      ...(requested.model ? { model: requested.model } : {}),
      ...(requested.effort ? { effort: requested.effort } : {}),
    }) + '\n',
  )
  const opts =
    REAL_AGENTS && kind === 'claude-code' && CLAUDE_MODEL
      ? { ...requested, model: CLAUDE_MODEL }
      : requested
  if (SILENT_START_MS > 0) {
    return withHarnessChildEnv(
      shellCommand({
        cmd: process.execPath,
        args: [
          '-e',
          // Silent, then a prompt and a live process: the panel must show the
          // wait for the first stretch and get out of the way for the second.
          `setTimeout(() => { process.stdout.write('booted $ '); setInterval(() => {}, 1000) }, ${SILENT_START_MS})`,
        ],
        cwd: REPO_ROOT,
      }),
    )
  }
  if (kind === 'shell' || REAL_AGENTS) {
    // The daemon's launch seam hands a label-only context (no inventory), so a
    // real agent here runs the harness's own CLI name from the e2e PATH: test
    // tooling standing in for the inventory, never production.
    const spec =
      kind === 'shell'
        ? agentLaunchCommand(kind, opts)
        : shellCommand({
            ...agentLaunchCommand(kind, opts),
            cmd: manifestFor(kind)?.inventory.executable.names[0] ?? kind,
          })
    // The isolated CODEX_HOME contains only the reviewed Podium hook. This
    // documented automation bypass is test-only and never changes production trust.
    if (REAL_AGENTS && kind === 'codex') {
      return withHarnessChildEnv({
        ...spec,
        args: ['--dangerously-bypass-hook-trust', ...spec.args],
      })
    }
    return withHarnessChildEnv(spec)
  }
  // A launch-time fixture, so the phone never has to type or refit to create
  // scrollback or repair an idle terminal after returning (POD-8806).
  if (requested.initialPrompt === TERMINAL_REOPEN_PROMPT) {
    return withHarnessChildEnv(
      shellCommand({
        cmd: process.execPath,
        args: [
          fileURLToPath(new URL('./terminal-reopen.fixture.ts', import.meta.url)),
          ...(process.env.PODIUM_E2E_TERMINAL_HISTORY === '1' ? ['--history'] : []),
        ],
        cwd: REPO_ROOT,
      }),
    )
  }
  return withHarnessChildEnv(
    shellCommand({
      cmd: process.execPath,
      args: [KEYECHO_CLI, '--mode', 'both'],
      cwd: KEYECHO_PKG,
    }),
  )
}

/**
 * The server, set up the way setup enrollment and the host daemon's repo scan
 * would leave it. Since 2b803efb5 the server never invents placement: a session
 * needs a machine ASSIGNED agent execution that the operator may use (its
 * custodian), and an issue's repo resolves only through a machine that REPORTED it. The enrolled-server fixture enrolls the host
 * as a server only, and the old `repos.json` in the state dir is read by nothing,
 * so without this `repos.list` is empty and every spec stops in setup.
 *
 * The machine token is fixed for the life of the harness: a relay restart
 * re-enrolls the host, and a fresh token would lock out the daemon that is still
 * running with the first one.
 */
let machineToken: string | undefined
const startHarnessServer = async (): Promise<Awaited<ReturnType<typeof startServer>>> => {
  const started = await startServer({ port: PORT, redirectPhoneRootToMobile: false })
  const machines = started.registry.live.machines
  const machineId = hostMachineId()
  if (machineToken === undefined) machineToken = started.machineToken
  else await machines.ensureHostMachine('transport-test-host', machineToken)
  await machines.changeAssignment(machineId, { server: true, agentExecution: true }, 'e2e-harness')
  const store = started.registry.sessionStore
  await store.machines.setMachineOwner(machineId, await firstAdminMemberId(store))
  for (const path of [REPO_ROOT, SCRATCH_REPO]) await store.repos.addRepo(path, machineId)
  // issues.create with startNow cuts the session worktree from the settings'
  // defaultParentBranch ('main'). A lane checkout is detached with no `main`
  // ref, so that cut fails with `fatal: invalid reference: main`. Seed the
  // branch THIS repo can actually start from into the isolated state dir.
  const settings = await store.settings.getSettings()
  await store.settings.setSettings({
    ...settings,
    gitWorkflow: {
      ...settings.gitWorkflow,
      defaultParentBranch: resolveHarnessParentBranch(REPO_ROOT),
    },
  })
  if (!REAL_AGENTS) {
    // Model pickers offer only a machine's reported models. Keep the synthetic
    // browser fixture independent of whichever agent CLIs this host has installed.
    await store.settings.setModelCatalog({
      machineId,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: Date.now(),
      byAgent: Object.fromEntries(BUNDLED_DESCRIPTORS.map((d) => [d.kind, d.catalog.models])),
    })
  }
  return Object.assign(started, { machineToken })
}

let server = await startHarnessServer()

// The ordinary harness must never read authenticated provider quota just to paint
// a health chip. Keep it deterministic (and make mixed-pool UI testable) unless
// the explicitly opt-in real-agent lane is running.
if (!REAL_AGENTS) {
  const now = Date.now()
  await reportToServer(server.registry, hostMachineId(), 'machineQuota', {
    sampledAt: new Date(now).toISOString(),
    agents: [
      {
        agent: 'claude-code',
        status: 'ok',
        account: { email: 'claude@example.com', plan: 'max' },
        windows: [
          {
            key: '5h',
            label: '5-hour',
            usedPercent: 3,
            resetsAt: new Date(now + 4.6 * 60 * 60_000).toISOString(),
            windowMinutes: 300,
          },
          {
            key: 'weekly-scoped:model:fable',
            label: 'Fable',
            usedPercent: 98,
            resetsAt: new Date(now + 5 * 24 * 60 * 60_000).toISOString(),
            windowMinutes: 10080,
          },
        ],
        fetchedAt: new Date(now).toISOString(),
      },
      {
        agent: 'codex',
        status: 'ok',
        account: { email: 'codex@example.com', plan: 'plus' },
        windows: [
          {
            key: 'weekly',
            label: 'Weekly',
            usedPercent: 10,
            resetsAt: new Date(now + 6.9 * 24 * 60 * 60_000).toISOString(),
            windowMinutes: 10080,
          },
        ],
        fetchedAt: new Date(now).toISOString(),
      },
    ],
  })
}

/**
 * PODIUM_E2E_ACCOUNT_ROLE — drive the settings screens as a NON-ADMIN (POD-421).
 *
 * POD-421's acceptance criteria require runtime verification of the settings
 * screens "for both an admin and a non-admin principal". On this build a second
 * human cannot be authenticated at all: `CLIENT_PRINCIPAL_GRADE` is still
 * `device`, so `resolvePrincipal` returns `firstAdminMemberId()` for every
 * transport call and per-user login is POD-315's work.
 *
 * The alternative to a lever here would be to verify only the admin path and
 * assert the member path from unit tests — and an unverified refusing arm is
 * exactly how POD-391's CSWSH guard survived deletion with twenty green tests.
 * So the harness demotes the one account, through the ONE method the gate
 * consults for the account grade, and everything else stays the product: the
 * real router, the real derived procedures, the real gate, the real browser.
 *
 * It is a HARNESS flag and not a product one — nothing in `apps/server` reads
 * it, and it is opt-in and absent by default, so no ordinary run can be
 * silently demoted. Stated plainly so a green member run is not over-read: it
 * shows the SCREENS behave correctly when the server answers as it does for a
 * member. It does not show that a member can log in, because none can yet.
 */
const E2E_ACCOUNT_ROLE = process.env.PODIUM_E2E_ACCOUNT_ROLE
if (E2E_ACCOUNT_ROLE === 'member' || E2E_ACCOUNT_ROLE === 'none') {
  const roleStore = server.registry.sessionStore
  const users = roleStore.users as unknown as {
    roleOf: (id: string) => Promise<string | undefined>
  }
  users.roleOf = async () => (E2E_ACCOUNT_ROLE === 'member' ? 'member' : undefined)
  console.log(`[e2e] account role forced to ${E2E_ACCOUNT_ROLE}`)
}

/**
 * POD-4730: one connected native Codex login with a ~99-character identity on
 * an isolated second machine, seeded UNCONDITIONALLY. The settings suite's
 * identity-label test asserts on exactly this address, so it runs identically
 * on hosts with no native logins, short ones, or long ones — and exercises
 * the multi-line wrap path that was red on flatblock.
 *
 * A second machine (like the HANDOFF fixture's E2E Target) rather than the
 * host: the live daemon keeps reporting the host's real inventory, which would
 * overwrite a host-row fixture on every refresh. No daemon ever reports for
 * this id, so the seeded login is stable for the life of the harness.
 */
{
  const identityId = asMachineId(E2E_IDENTITY_MACHINE_ID)
  const harnessStore = server.registry.sessionStore
  await harnessStore.machines.upsertMachine({
    id: E2E_IDENTITY_MACHINE_ID,
    name: 'E2E Identity',
    hostname: 'e2e-identity',
    tokenHash: 'e2e',
    ownerUserId: await firstAdminMemberId(harnessStore),
    assignment: { server: false, agentExecution: false },
  })
  // Personal logins are derived only from online machines in the caller's custody.
  await server.registry.gateway.attachDaemon(identityId, () => {})
  await reportInventoryToServer(server.registry, identityId, {
    os: 'linux',
    arch: 'x64',
    tools: [],
    agents: [
      {
        kind: 'codex',
        installed: true,
        login: {
          state: 'in',
          account: E2E_LONG_IDENTITY_EMAIL,
          identity: {
            fingerprint: E2E_IDENTITY_FINGERPRINT,
            email: E2E_LONG_IDENTITY_EMAIL,
          },
        },
      },
    ],
  })
}

if (process.env.PODIUM_E2E_HANDOFF === '1' || process.env.PODIUM_E2E_MULTI_MACHINE === '1') {
  // A second online machine with the same repo identity. It answers discovery only;
  // execution remains covered by the coordinated live two-host E2E.
  const targetId = asMachineId(E2E_TARGET_ID)
  const harnessStore = server.registry.sessionStore
  await harnessStore.machines.upsertMachine({
    id: targetId,
    name: 'E2E Target',
    hostname: 'e2e-target',
    tokenHash: 'e2e',
    ownerUserId: await firstAdminMemberId(harnessStore),
    assignment: { server: false, agentExecution: true },
  })
  await harnessStore.repos.updateRepoOrigin(hostMachineId(), SCRATCH_REPO, E2E_ORIGIN)
  await harnessStore.repos.addRepo(E2E_TARGET_REPO, targetId, E2E_ORIGIN)
  await server.registry.gateway.attachDaemon(
    targetId,
    (msg) => {
      if (msg.type === 'machineQuery' && msg.kind === 'checkout.scan') {
        void server.registry.gateway.routeDaemonFrame(targetId, {
          type: 'machineQueryAnswer',
          id: msg.id,
          ok: true,
          answer: {
            repositories: [
              {
                path: E2E_TARGET_REPO,
                kind: 'repository',
                branch: 'main',
                headSha: execFileSync('git', ['-C', E2E_TARGET_REPO, 'rev-parse', 'HEAD'], {
                  encoding: 'utf8',
                }).trim(),
                originUrl: E2E_ORIGIN,
                worktrees: [],
              },
            ],
            diagnostics: [],
          },
        })
      }
    },
    ['machine.queries.v1'],
  )
  await reportInventoryToServer(server.registry, targetId, {
    os: 'linux',
    arch: 'x64',
    tools: [],
    agents: [
      { kind: 'claude-code', installed: true, login: { state: 'in' } },
      { kind: 'codex', installed: true, login: { state: 'in' } },
    ],
  })
  // A real daemon reports its checkouts unasked, and clients offer a machine for
  // a repository only once the server has one.
  const refused = await reportToServer(server.registry, targetId, 'repositoryCheckouts', {
    path: E2E_TARGET_REPO,
    kind: 'repository',
    branch: 'main',
    originUrl: E2E_ORIGIN,
    worktrees: [],
  })
  if (refused) throw new Error(`the server refused the checkout report: ${refused}`)
}

/**
 * PODIUM_E2E_LINK_B_PROXY=1 — the daemon dials the server through a TCP pipe
 * that SIGHUP cuts and, on the next SIGHUP, restores (see link-b-proxy.ts). The
 * browsers' links and both processes are untouched. `<state>/link-b` is the ack:
 * `<serial> <up|down>`, written after each toggle.
 */
const linkB: LinkProxy | undefined =
  process.env.PODIUM_E2E_LINK_B_PROXY === '1' ? await startLinkProxy(server.port) : undefined
const daemonOptions: Parameters<typeof startDaemon>[0] = {
  serverUrl: `ws://localhost:${linkB?.port ?? server.port}`,
  machineToken: server.machineToken,
  machineId: hostMachineId(),
  installCodexHooks: REAL_AGENTS,
  // The fixture is isolated by its per-port state root. TCP callbacks are
  // ephemeral so it never contends with the live instance; Codex continuity is
  // exercised through the stable socket derived from this settings root.
  hooks: { port: 0, settingsDir: join(stateDir, 'hooks') },
  agentRelay: { port: 0 },
  launch,
  ...(realAgentCodexEnv
    ? { discovery: { homeDir: realAgentCodexEnv.discoveryHomeDir } }
    : nativeLoginHome
      ? { discovery: { homeDir: nativeLoginHome } }
      : {}),
  workerClient: inlineWorkerClient(),
}
let daemon = await startDaemon(daemonOptions)
const QUEUE_POSITION_ISSUE_TITLE = 'POD-2920 A1b production queue'
if (process.env.PODIUM_E2E_QUEUE_POSITION === '1') {
  const issue = await server.registry.services.issues.crud.create(
    server.registry.services.issues.reports.store.serverWriter,
    {
      repoPath: REPO_ROOT,
      title: QUEUE_POSITION_ISSUE_TITLE,
      startNow: false,
    },
  )
  server.registry.services.issues.crud.update(
    server.registry.services.issues.reports.store.serverWriter,
    issue.id,
    { stage: 'in_progress' },
  )
  const principal = inProcessMachinePrincipal(hostMachineId())
  const subjects: Array<{ agentKind: AgentKind; label: string; idleAfterMs: number }> = [
    { agentKind: 'codex', label: 'POD-2920 A1b codex-headless', idleAfterMs: 40_000 },
    { agentKind: 'claude-code', label: 'POD-2920 A1b claude-pty', idleAfterMs: 100_000 },
  ]
  const fixtureSessions: Array<{ sessionId: string; agentKind: AgentKind; label: string }> = []
  for (const subject of subjects) {
    let sessionId: SessionId | undefined
    let lastError: unknown
    for (let attempt = 0; attempt < 80 && sessionId === undefined; attempt++) {
      try {
        sessionId = (
          await server.registry.live.sessions.createSession({
            agentKind: subject.agentKind,
            cwd: REPO_ROOT,
            issueId: issue.id,
            title: subject.label,
            machineId: hostMachineId(),
          })
        ).sessionId
      } catch (err) {
        lastError = err
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    if (sessionId === undefined) {
      throw new Error(
        `PODIUM_E2E_QUEUE_POSITION: ${subject.agentKind} inventory never arrived — ${String(lastError)}`,
      )
    }
    await nameSessionRow(server.registry, { sessionId, name: subject.label })
    let live = false
    for (let attempt = 0; attempt < 80 && !live; attempt++) {
      live = server.registry.live.sessions.sessions.get(sessionId)?.status === 'live'
      if (!live) await new Promise((resolve) => setTimeout(resolve, 250))
    }
    if (!live) {
      throw new Error(`PODIUM_E2E_QUEUE_POSITION: ${subject.label} never became live`)
    }
    await applySessionAgentState(server.registry, principal.machine, {
      sessionId,
      state: {
        phase: 'working',
        since: new Date().toISOString(),
        nativeSubagentCount: 0,
      },
    })
    setTimeout(() => {
      if (server.registry.live.sessions.sessions.get(sessionId)?.status !== 'live') return
      void applySessionAgentState(server.registry, principal.machine, {
        sessionId,
        state: {
          phase: 'idle',
          idle: { kind: 'done' },
          since: new Date().toISOString(),
          nativeSubagentCount: 0,
        },
      })
    }, subject.idleAfterMs).unref?.()
    fixtureSessions.push({ sessionId, agentKind: subject.agentKind, label: subject.label })
  }
  writeFileSync(
    join(stateDir, 'pod-2920-queue-position.json'),
    JSON.stringify({
      issueId: issue.id,
      issueTitle: QUEUE_POSITION_ISSUE_TITLE,
      sessions: fixtureSessions,
    }),
  )
}
// POD-408: one LIVE, RESUMABLE agent session, so a spec can drive the panel's
// lifecycle arbitration in both directions with real clicks — Hibernate from the
// header overflow (live → parked), Resume from the banner (parked → live).
// `claude-code` rather than `codex`: `createSession` resolves the machine through
// `requireAgent`, which THROWS (and takes the whole harness down) for a harness
// that is not installed on the host, and codex often is not.
if (process.env.PODIUM_E2E_PANEL_LIFECYCLE === '1') {
  const issue = await server.registry.services.issues.crud.create(
    server.registry.services.issues.reports.store.serverWriter,
    {
      repoPath: REPO_ROOT,
      title: 'Panel lifecycle arbitration',
      startNow: false,
    },
  )
  // The daemon's harness INVENTORY reaches the server asynchronously after
  // `startDaemon` returns, and `createSession` resolves the machine through
  // `requireAgent`, which throws `<kind> is not installed on machine '<host>'`
  // until it lands — taking the whole harness process down with it. That race is
  // why the neighbouring FINISHED_DELEGATE fixture cannot be enabled on a host
  // today (POD-1520). Retry rather than assume.
  let sessionId: SessionId | undefined
  let lastError: unknown
  for (let attempt = 0; attempt < 80 && sessionId === undefined; attempt++) {
    try {
      sessionId = (
        await server.registry.live.sessions.createSession({
          agentKind: 'claude-code',
          cwd: REPO_ROOT,
          issueId: issue.id,
          machineId: hostMachineId(),
        })
      ).sessionId
    } catch (err) {
      lastError = err
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  if (sessionId === undefined) {
    throw new Error(
      `PODIUM_E2E_PANEL_LIFECYCLE: the agent inventory never arrived — ${String(lastError)}`,
    )
  }
  await nameSessionRow(server.registry, {
    sessionId,
    name: 'Lifecycle panel subject',
  })
  // NO hand-sent `bind` frame. `createSession` already makes the server MINT a
  // SessionBinding and the daemon launch the keyecho jig for a claude-code kind;
  // a synthetic bind on top of that overwrites the minted binding, and the
  // session then cannot be RESURRECTED — `resurrectSession` refuses with "the
  // agent process failed to start: server-minted SessionBinding instruction is
  // required". Which is the whole point of this fixture, so let the real path run.
  //
  // `onSessionDaemonFrame(principal, frame)` — NOT the `onDaemonMessageFrom`
  // (machineId, frame) the neighbouring fixtures still call. POD-389 moved the
  // multiplexer to the gateway and removed that method; a fixture calling it
  // throws at harness boot (POD-1520).
  const principal = inProcessMachinePrincipal(hostMachineId())
  // A resume ref is what makes a session RESUMABLE, which is what makes manual
  // hibernation eligible at all (`sessionMenuEligibility.canHibernate`).
  await server.registry.live.sessions.onSessionDaemonFrame(principal, {
    type: 'sessionResumeRef',
    sessionId,
    resume: { kind: 'claude-session', value: 'e2e-panel-lifecycle' },
  })
  // Idle, not working: hibernating mid-turn is refused (by the panel and by the
  // server), so the fixture must be parkable.
  await applySessionAgentState(server.registry, principal.machine, {
    sessionId,
    state: {
      phase: 'idle',
      idle: { kind: 'done' },
      since: new Date().toISOString(),
      nativeSubagentCount: 0,
    },
  })
}
/**
 * POD-3239: one LIVE session the SERVER already holds at a NON-DEFAULT grid.
 *
 * That is the whole fixture, and the whole point. The reported bug is a terminal
 * painting at 80x24 for a beat after a chat → CLI switch, and 80x24 is xterm's
 * own constructor default — so a session sitting at the default cannot tell a
 * buffer born at W from one born at the default. This one is at 132x43, which is
 * neither the default nor anything the harness browser's box measures to, so the
 * first constructed grid names its own source.
 */
if (process.env.PODIUM_E2E_TERMINAL_SIZING === '1') {
  const issue = await server.registry.services.issues.crud.create(
    server.registry.services.issues.reports.store.serverWriter,
    {
      repoPath: REPO_ROOT,
      title: 'Terminal sizing subject',
      startNow: false,
    },
  )
  // Same inventory race as PODIUM_E2E_PANEL_LIFECYCLE above — retry, do not assume.
  let sessionId: SessionId | undefined
  let lastError: unknown
  for (let attempt = 0; attempt < 80 && sessionId === undefined; attempt++) {
    try {
      sessionId = (
        await server.registry.live.sessions.createSession({
          agentKind: 'claude-code',
          cwd: REPO_ROOT,
          issueId: issue.id,
          machineId: hostMachineId(),
        })
      ).sessionId
    } catch (err) {
      lastError = err
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  if (sessionId === undefined) {
    throw new Error(
      `PODIUM_E2E_TERMINAL_SIZING: the agent inventory never arrived — ${String(lastError)}`,
    )
  }
  await nameSessionRow(server.registry, { sessionId, name: 'Sizing panel subject' })
  const principal = inProcessMachinePrincipal(hostMachineId())
  await applySessionAgentState(server.registry, principal.machine, {
    sessionId,
    state: {
      phase: 'idle',
      idle: { kind: 'done' },
      since: new Date().toISOString(),
      nativeSubagentCount: 0,
    },
  })
  // AFTER THE BIND, and the order is the whole fixture. `bind` is itself a
  // geometry report (MODEL rule 1), and the daemon binds the keyecho jig at the
  // 80x24 spawn default — so a report sent before it is immediately and
  // correctly overwritten. Wait for the session to go live, then report.
  let live = false
  for (let attempt = 0; attempt < 80 && !live; attempt++) {
    live = server.registry.live.sessions.sessions.get(sessionId)?.status === 'live'
    if (!live) await new Promise((resolve) => setTimeout(resolve, 250))
  }
  if (!live) throw new Error('PODIUM_E2E_TERMINAL_SIZING: the session never became live')
  // MOVE W THROUGH THE ONE WRITER (POD-3239 B6): the daemon's report. Writing
  // the terminal's geometry directly would be the fixture asserting a value the
  // production path is supposed to own, and would not exercise the broadcast the
  // client's row depends on.
  await server.registry.live.sessions.onSessionDaemonFrame(principal, {
    type: 'geometryApplied',
    sessionId,
    geometry: { cols: 132, rows: 43 },
    cause: 'request',
  })
}
// POD-1595: one LIVE session whose last turn ended with a QUESTION, so its tail
// carries an attention verdict before anything is sent. That standing verdict is
// the whole subject — `chatActivity` used to rank it above the operator's own
// send, so the row under a freshly-sent prompt described the turn BEFORE it and
// did not budge until the daemon's first observation of the new one arrived.
// Nothing about that is reproducible on a fresh session: with no verdict to be
// stale, the old order and the new one agree.
if (process.env.PODIUM_E2E_STALE_VERDICT === '1') {
  const issue = await server.registry.services.issues.crud.create(
    server.registry.services.issues.reports.store.serverWriter,
    {
      repoPath: REPO_ROOT,
      title: 'Stale verdict under a send',
      startNow: false,
    },
  )
  // Same inventory race as PANEL_LIFECYCLE above, same answer: retry rather than
  // let `requireAgent` take the harness down.
  let sessionId: SessionId | undefined
  let lastError: unknown
  for (let attempt = 0; attempt < 80 && sessionId === undefined; attempt++) {
    try {
      sessionId = (
        await server.registry.live.sessions.createSession({
          agentKind: 'claude-code',
          cwd: REPO_ROOT,
          issueId: issue.id,
          machineId: hostMachineId(),
        })
      ).sessionId
    } catch (err) {
      lastError = err
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  if (sessionId === undefined) {
    throw new Error(
      `PODIUM_E2E_STALE_VERDICT: the agent inventory never arrived — ${String(lastError)}`,
    )
  }
  await nameSessionRow(server.registry, { sessionId, name: 'Stale verdict subject' })
  const principal = inProcessMachinePrincipal(hostMachineId())
  // `idle` + `question` is what `agentBadge` turns into `needs answer`, and the
  // tail into "Waiting for your answer". Stamped an hour ago, because the point
  // is that it belongs to a turn that is over.
  await applySessionAgentState(server.registry, principal.machine, {
    sessionId,
    state: {
      phase: 'idle',
      idle: { kind: 'question' },
      since: new Date(Date.now() - 3_600_000).toISOString(),
      nativeSubagentCount: 0,
    },
  })
}
// Same-native-id transcript replacement proof (POD-660): one completed issue
// retains a hibernated session whose lake is two device/inode incarnations. The
// browser spec opens the real AgentPanel, which must render both files as one
// transcript and keep the wake action visible.
if (process.env.PODIUM_E2E_TRANSCRIPT_INCARNATION === '1') {
  const issue = await server.registry.services.issues.crud.create(
    server.registry.services.issues.reports.store.serverWriter,
    {
      repoPath: REPO_ROOT,
      title: 'Completed transcript incarnation',
      startNow: false,
    },
  )
  let sessionId: SessionId | undefined
  let lastError: unknown
  for (let attempt = 0; attempt < 80 && sessionId === undefined; attempt++) {
    try {
      sessionId = (
        await server.registry.live.sessions.createSession({
          agentKind: 'claude-code',
          cwd: REPO_ROOT,
          issueId: issue.id,
          machineId: hostMachineId(),
        })
      ).sessionId
    } catch (err) {
      lastError = err
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  if (sessionId === undefined) {
    throw new Error(
      `PODIUM_E2E_TRANSCRIPT_INCARNATION: the agent inventory never arrived — ${String(lastError)}`,
    )
  }
  await nameSessionRow(server.registry, {
    sessionId,
    name: 'Incarnation chain subject',
  })
  let live = false
  for (let attempt = 0; attempt < 80 && !live; attempt++) {
    live = server.registry.live.sessions.sessions.get(sessionId)?.status === 'live'
    if (!live) await new Promise((resolve) => setTimeout(resolve, 250))
  }
  if (!live) {
    throw new Error('PODIUM_E2E_TRANSCRIPT_INCARNATION: session never became live')
  }
  const nativeId = 'e2e-reused-native-id'
  const principal = inProcessMachinePrincipal(hostMachineId())
  await server.registry.live.sessions.onSessionDaemonFrame(principal, {
    type: 'sessionResumeRef',
    sessionId,
    resume: { kind: 'claude-session', value: nativeId },
  })
  await applySessionAgentState(server.registry, principal.machine, {
    sessionId,
    state: {
      phase: 'idle',
      idle: { kind: 'done' },
      since: new Date().toISOString(),
      nativeSubagentCount: 0,
    },
  })

  const predecessor = `${JSON.stringify({
    type: 'user',
    uuid: 'e2e-incarnation-user',
    timestamp: '2026-08-08T21:06:39.000Z',
    message: { role: 'user', content: 'Earlier transcript incarnation is still readable.' },
  })}\n`
  const current = `${JSON.stringify({
    type: 'assistant',
    uuid: 'e2e-incarnation-assistant',
    timestamp: '2026-08-08T21:57:00.000Z',
    message: {
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Replacement inode continues the same session.' }],
    },
  })}\n`
  const machineId = hostMachineId()
  // Both incarnations go through the parted lake the server reads (POD-6963
  // design 2.3): the predecessor under sequence 1, the replacement under 2.
  const lake = new PartedLake(
    new LocalBlobStorage({ stateDir }).forWorkspace(SELF_HOSTED_WORKSPACE_ID),
    SELF_HOSTED_WORKSPACE_ID,
  )
  for (const [incarnation, bytes] of [
    [1, predecessor],
    [2, current],
  ] as const) {
    const writer = await lake.openWriter({ machineId, nativeId, incarnation }, 0)
    await writer.append(Buffer.from(bytes))
  }
  const harnessStore = server.registry.sessionStore
  await harnessStore.conversations.mirror.startIncarnation(
    machineId,
    nativeId,
    { device: '7', inode: '8961297' },
    '2026-08-08T21:06:39Z',
  )
  await harnessStore.conversations.mirror.rotateIncarnation(
    machineId,
    nativeId,
    { sequence: 1, device: '7', inode: '8961297' },
    { device: '7', inode: '7115245' },
    Buffer.byteLength(predecessor),
    '2026-08-08T21:57:00Z',
  )
  await harnessStore.conversations.mirror.setMirrorCursor(
    machineId,
    nativeId,
    0,
    Buffer.byteLength(current),
    '2026-08-08T21:57:01Z',
  )
  const hibernated = await server.registry.live.sessions.hibernateSession({ sessionId })
  if (!hibernated.ok) {
    throw new Error(
      `PODIUM_E2E_TRANSCRIPT_INCARNATION: hibernate refused — ${hibernated.reason ?? 'unknown'}`,
    )
  }
  await server.registry.services.issues.crud.close(
    server.registry.services.issues.reports.store.serverWriter,
    issue.id,
    'done',
  )
}
if (process.env.PODIUM_E2E_HANDOFF === '1') {
  await server.registry.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd: SCRATCH_FEAT,
    machineId: hostMachineId(),
  })
}
// A DELEGATED HUMAN ASK, STAMPED BY THE REAL COMMAND PATH (POD-1526, POD-8348).
// Sessions are created through their real bindings, then the child asks through
// agent relay. Neither createdBy nor asked.attribution is supplied by the fixture.
// The browser reads the pair from NeedsHumanBanner, the current visible surface.
if (process.env.PODIUM_E2E_SESSION_ATTRIBUTION === '1') {
  const issue = await server.registry.services.issues.crud.create(
    server.registry.services.issues.reports.store.serverWriter,
    {
      repoPath: REPO_ROOT,
      title: 'Delegated human ask',
      startNow: false,
    },
  )
  // The daemon's harness INVENTORY reaches the server asynchronously after
  // `startDaemon` returns, so `createSession` throws `<kind> is not installed`
  // until it lands and takes the whole harness down with it — the same race the
  // PANEL_LIFECYCLE fixture above documents. Retry rather than assume.
  let parentId: SessionId | undefined
  let lastError: unknown
  for (let attempt = 0; attempt < 80 && parentId === undefined; attempt++) {
    try {
      parentId = (
        await server.registry.live.sessions.createSession({
          agentKind: 'claude-code',
          cwd: REPO_ROOT,
          issueId: issue.id,
          machineId: hostMachineId(),
        })
      ).sessionId
    } catch (err) {
      lastError = err
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  if (parentId === undefined) {
    throw new Error(
      `PODIUM_E2E_SESSION_ATTRIBUTION: the agent inventory never arrived — ${String(lastError)}`,
    )
  }
  await nameSessionRow(server.registry, {
    sessionId: parentId,
    name: 'Attribution host',
  })
  // WAIT FOR THE PARENT'S BINDING, WHICH IS NOT A RETRY (POD-1526).
  //
  // `createSession` for an AGENT principal SUCCEEDS synchronously and then fails
  // asynchronously — the daemon rejects the spawn transition with
  // `parent-binding-missing` and the child lands `exited`. So retrying the CALL
  // catches nothing: it never throws. The only honest fix is to wait for the
  // thing the child depends on, which is the parent's binding, minted when the
  // parent's own spawn transition completes. `agentState` is the observable
  // consequence of exactly that, so it is the signal polled here.
  //
  // Getting this wrong is what made the browser spec flaky rather than failing:
  // when the parent bound quickly the child spawned and two rows appeared, and
  // when it did not the child died on arrival — the same fixture reporting two
  // different worlds.
  // RETRY ON THE OUTCOME, BECAUSE THE FAILURE IS ASYNCHRONOUS. `createSession`
  // for an AGENT principal succeeds synchronously and only then does the daemon
  // reject the spawn transition with `parent-binding-missing`, landing the child
  // `exited`. So retrying the CALL catches nothing — it never throws — and the
  // parent's own `agentState` is not the signal either: the keyecho jig may
  // never report one, which turned a wait on it into a hard fixture failure.
  // What IS observable is whether the child survived, so that is what is waited
  // on and retried. Casualties are archived rather than left on screen: a dead
  // row from a lost race is not a fixture the spec should have to reason about.
  // From the database where the session is not in memory (an exited one).
  const statusOf = async (id: SessionId): Promise<string | undefined> =>
    (await server.registry.live.sessions.readSessionFactsById(id))?.status
  let childId: SessionId | undefined
  for (let attempt = 0; attempt < 30 && childId === undefined; attempt++) {
    const candidate = (
      await server.registry.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: REPO_ROOT,
        issueId: issue.id,
        machineId: hostMachineId(),
        binding: { principal: { kind: 'agent', parentBindingId: parentId } },
      })
    ).sessionId
    // Give the daemon a moment to accept or reject the transition.
    for (let settle = 0; settle < 12 && (await statusOf(candidate)) !== 'exited'; settle++) {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    if ((await statusOf(candidate)) === 'exited') {
      await server.registry.services.sessionColumns.setArchived(
        server.registry.live.sessions.serverWriter,
        candidate,
        true,
      )
      continue
    }
    childId = candidate
  }
  if (childId === undefined) {
    throw new Error(
      'PODIUM_E2E_SESSION_ATTRIBUTION: no delegated child survived its spawn, so there is no delegated pair to render',
    )
  }
  await nameSessionRow(server.registry, {
    sessionId: childId,
    name: 'Delegated worker',
  })
  await server.registry.gateway.routeDaemonFrame(inProcessMachinePrincipal(hostMachineId()), {
    type: 'agentRelayRequest',
    requestId: 'fixture-delegated-human-ask',
    sessionId: childId,
    router: 'issues',
    proc: 'setNeedsHuman',
    input: { id: issue.id, question: 'Ship the delegated change?' },
  })
  const question = await server.registry.sessionStore.issues.getIssue(issue.id)
  const attribution = question?.humanQuestionAttribution
  const child = await server.registry.sessionStore.sessions.getSession(childId)
  if (
    question?.humanQuestionAskedBy !== childId ||
    attribution?.actor.kind !== 'agent' ||
    attribution.actor.id !== agentIdentityFromSessionId(childId) ||
    !child?.ownerUserId ||
    attribution.onBehalfOf !== child.ownerUserId ||
    String(attribution.actor.id) === String(attribution.onBehalfOf)
  ) {
    throw new Error(
      'PODIUM_E2E_SESSION_ATTRIBUTION: the delegated ask lacks its server-stamped agent and distinct human',
    )
  }
}
console.log(
  `harness relay on ws://localhost:${server.port} (shell=real, else=keyecho); state=${stateDir}`,
)
// Test-only process control: a Playwright spec can restart ONLY the relay while
// leaving the daemon + durable PTY host alive, matching a production server restart.
// The serial file is the completion ack; the deliberate offline window gives the
// browser time to prove its xterm canvas stays untouched while disconnected.
const restartSerialFile = join(stateDir, 'restart-serial')
const daemonRestartSerialFile = join(stateDir, 'daemon-restart-serial')
const pidFile = harnessPidFile(PORT)
let restartSerial = 0
let restartInFlight = false
let daemonRestartSerial = 0
let daemonRestartInFlight = false
let shuttingDown = false
writeFileSync(pidFile, String(process.pid))
writeFileSync(restartSerialFile, String(restartSerial))
writeFileSync(daemonRestartSerialFile, String(daemonRestartSerial))
const restartServer = async (): Promise<void> => {
  if (restartInFlight || shuttingDown) return
  restartInFlight = true
  try {
    await server.close()
    await new Promise((resolve) => setTimeout(resolve, 750))
    if (shuttingDown) return
    server = await startHarnessServer()
    restartSerial += 1
    writeFileSync(restartSerialFile, String(restartSerial))
  } finally {
    restartInFlight = false
  }
}
process.on('SIGUSR1', () => void restartServer())

// PODIUM_E2E_DAEMON_RESTART_GAP_MS — how long no daemon runs during a SIGUSR2
// restart. Long enough, a spec can change a viewer's box while it is gone.
const DAEMON_RESTART_GAP_MS = Number(process.env.PODIUM_E2E_DAEMON_RESTART_GAP_MS ?? 250)
const restartDaemon = async (): Promise<void> => {
  if (daemonRestartInFlight || shuttingDown) return
  daemonRestartInFlight = true
  try {
    // Detach only. Durable abduco masters (and their inherited stable hook
    // socket path) survive; the replacement daemon reuses that path and reattaches.
    await daemon.close()
    // Test-only hold (POD-4732): a spec that needs a deterministic offline
    // window creates <stateDir>/daemon-offline-hold before SIGUSR2, and the
    // replacement waits here until the file is removed. Additive: callers that
    // never create the file see one extra existsSync and the same timing.
    const offlineHoldPath = join(stateDir, 'daemon-offline-hold')
    while (!shuttingDown && existsSync(offlineHoldPath)) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await new Promise((resolve) => setTimeout(resolve, DAEMON_RESTART_GAP_MS))
    if (shuttingDown) return
    daemon = await startDaemon(daemonOptions)
    daemonRestartSerial += 1
    writeFileSync(daemonRestartSerialFile, String(daemonRestartSerial))
  } finally {
    daemonRestartInFlight = false
  }
}
process.on('SIGUSR2', () => void restartDaemon())

if (linkB) {
  const linkBFile = join(stateDir, 'link-b')
  let linkBSerial = 0
  writeFileSync(linkBFile, `${linkBSerial} up`)
  process.on('SIGHUP', () => {
    if (linkB.down) linkB.restore()
    else linkB.cut()
    linkBSerial += 1
    writeFileSync(linkBFile, `${linkBSerial} ${linkB.down ? 'down' : 'up'}`)
  })
}

let shutdownPromise: Promise<void> | undefined
const shutdown = (): Promise<void> => {
  if (shutdownPromise) return shutdownPromise
  shuttingDown = true
  shutdownPromise = (async () => {
    // Full reap: harness sessions are throwaway — without this every e2e run leaks
    // durable abduco masters (durability is the feature; the harness opts out).
    await daemon.close({ reapSessions: true })
    await linkB?.close()
    await server.close()
    // globalTeardown treats removal as the acknowledgement that every writer above
    // is closed. On failure the marker stays until shutdownAndExit kills this process.
    rmSync(pidFile, { force: true })
  })()
  return shutdownPromise
}
const shutdownAndExit = (): void => {
  void shutdown().then(
    () => process.exit(0),
    (err) => {
      console.error('[podium:e2e] harness shutdown failed:', err)
      process.exit(1)
    },
  )
}
process.on('SIGINT', shutdownAndExit)
process.on('SIGTERM', shutdownAndExit)
await new Promise(() => {})
