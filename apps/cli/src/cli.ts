/**
 * `podium` CLI — the mode-driven launcher (compiled via `bun build --compile`). Reads
 * ~/.podium/config.json + argv and starts the processes the deployment mode calls for.
 * With no config and no subcommand it runs `all-in-one` immediately AND serves the setup
 * UI (printed URL), so the box is usable at once; switching modes in the UI writes config
 * and asks for a restart.
 *
 * Structure (#251): `main()` is parse → `resolvePlan()` → one total switch. ALL mode /
 * persistence / TTY / migration-debt branching lives in the pure `resolvePlan`, which
 * turns (config, argv, env, tty) into a single typed `LaunchPlan` — so the whole
 * combinatorial matrix is unit-testable without spawning anything.
 */

import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { asSessionId, isAgentKind, type MachineId } from '@podium/model'
import {
  ApprovalChannelTarget,
  type ApprovalOp,
  FEATURES,
  type FeatureId,
  resolveFeatureState,
  SERVER_MOVE_CAPABILITY,
  SERVER_MOVE_VAULT_KEY_CAPABILITY,
  wireSchemaDigest,
} from '@podium/protocol'
import {
  forgetConfig,
  LOOP_PROFILE_ENV,
  loadConfig,
  localServerUrl,
  localServerWsUrl,
  needsSetup,
  type PodiumConfig,
  type PodiumMode,
  parseServerProcessRoles,
  profileSamplerEnv,
  resolveAgentRelay,
  resolveBindHost,
  resolveFeatureOverrides,
  resolveInstanceId,
  resolveLoggingMode,
  resolveLoopProfileLevel,
  resolvePort,
  resolveRunRecordMode,
  resolveUpdateChannel,
  resolveUpdateFeed,
  saveConfig,
  selectInstance,
  stateDir,
} from '@podium/runtime/config'
import { claimInstanceStateRoot, instanceServiceName } from '@podium/runtime/instance'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import {
  claimSupervisorGeneration,
  createMachineSupervisorConnection,
  effectiveAssignment,
  loadSupervisorState,
  reconcileSupervisorAssignment,
  saveSupervisorState,
  targetTransferRecovery,
} from '@podium/runtime/machine-supervisor'
import { MachineUpdateExecutor, readMachineUpdateJournal } from '@podium/runtime/machine-update'
import { startMachineUpdateControl } from '@podium/runtime/machine-update-control'
import {
  createHeadlessMachineUpdateAdapter,
  installedArtifactDigest,
} from '@podium/runtime/machine-update-headless'
import {
  NativeMachineUpdateAdapter,
  withNativeMachineUpdates,
} from '@podium/runtime/machine-update-native'
import { machineServiceReport } from '@podium/runtime/parent-supervisor'
import { consumePairCode } from '@podium/runtime/setup'
import { finalizePendingGrant } from '@podium/runtime/update-pending'
import { declareFlags, type FlagDeclaration, tryParseFlags } from './argv'
import { machineTopologyReport } from './topology-reconcile'

/** Resolved deployment-mode inputs (mode + connection details) — the sub-plan the
 *  daemon options are computed from. Formerly the whole plan, now one field of it. */
export interface ModePlan {
  mode: PodiumMode
  bindHost?: '127.0.0.1' | '0.0.0.0'
  serverUrl?: string
  workspaceId?: string
  pairCode?: string
  name?: string
  showSetupHint: boolean
}

const SUBCOMMANDS: PodiumMode[] = ['all-in-one', 'daemon', 'client', 'server', 'supervisor']

/** `podium update [--channel stable|edge] [--repair]` — see the dispatch below. */
const UPDATE_FLAGS = declareFlags({ known: ['channel'], booleans: ['repair'] })

/**
 * The subcommands `resolvePlan` PARSES ITSELF, and what each accepts (POD-3836).
 *
 * Deliberately NOT every subcommand: `issue`, `machine`, `logs`, `telemetry` and
 * the rest hand the rest of argv to a sub-CLI that owns its own flag table, and
 * a second table here would be a copy that goes stale. What is left is the set
 * this file answers on its own — and every one of them read only the tokens it
 * cared about and dropped the rest, so `podium channel edge --force` switched
 * the channel and said nothing.
 */
const SELF_PARSED_FLAGS: Readonly<Record<string, FlagDeclaration>> = {
  update: UPDATE_FLAGS,
  channel: declareFlags({ known: [] }),
  status: declareFlags({ known: [] }),
  stop: declareFlags({ known: [] }),
  restart: declareFlags({ known: [] }),
  doctor: declareFlags({ known: [], booleans: ['fix', 'report'] }),
  'join-config': declareFlags({ known: [] }),
  'machine-key': declareFlags({ known: [] }),
  'move-recover': declareFlags({ known: [], booleans: ['stay-here'] }),
  'set-server': declareFlags({ known: [] }),
  'server-transfer-promote': declareFlags({ known: [] }),
  'server-transfer-retire-daemon': declareFlags({ known: [] }),
  // LEGACY(remove-after: 2027-03): route old launcher scripts to the retired-command explanation.
  janitor: declareFlags({ known: [] }),
}

/** Tokens the LAUNCH path (mode subcommands / bare invocation) understands. Anything
 *  else is a usage error — an unrecognized flag or a typo'd subcommand must never
 *  silently fall through and boot the stack (issue #18). */
const LAUNCH_BARE_WORDS: string[] = [...SUBCOMMANDS, 'all', 'setup', 'instance', 'parent']
const LAUNCH_VALUE_FLAGS = ['--server', '--pair', '--name', '--roles']
const LAUNCH_BOOL_FLAGS = ['--local', '--reconfigure', '--takeover']

// These sub-CLIs render richer command-local help after normal dispatch. Top-level
// help is different: it is a diagnostic of the installed executable and must remain
// available even when the selected state root cannot safely be claimed.
const HELP_DELEGATED = new Set([
  'issue',
  'command',
  'session',
  'worktree',
  'workspace',
  'mail',
  'offer',
  'concertmaster',
  'desktop',
  'memory',
  'agent',
  'workflow',
  'telemetry',
  'tunnel',
  'doctor',
  'quota',
  'profile',
  'machine',
  'instance',
  'logs',
  'perf',
  'vault',
])

/** First token the launch path does not understand (skipping value-flag arguments). */
export function unknownLaunchToken(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] as string
    if (LAUNCH_VALUE_FLAGS.includes(tok)) {
      i++ // skip the flag's value
      continue
    }
    if (LAUNCH_BOOL_FLAGS.includes(tok) || LAUNCH_BARE_WORDS.includes(tok)) continue
    return tok
  }
  return undefined
}

/** Pure mode resolver: explicit subcommand > config.mode > default all-in-one (+setup hint). */
export function resolveModePlan(argv: string[], config: PodiumConfig): ModePlan {
  // Subcommands are positional: only argv[0] can name the mode — a flag VALUE that
  // happens to equal a mode name (`--name daemon`) must not switch modes.
  const sub = (SUBCOMMANDS as string[]).includes(argv[0] ?? '')
    ? (argv[0] as PodiumMode)
    : undefined
  // `all` is a friendly alias for all-in-one.
  const aliased = argv[0] === 'all' ? 'all-in-one' : undefined
  const flagIdx = argv.indexOf('--server')
  const serverFlag = flagIdx >= 0 ? argv[flagIdx + 1] : undefined
  const pairIdx = argv.indexOf('--pair')
  // --pair flag wins; else fall back to config.pairCode so a desktop-spawned daemon pairs.
  const pairCode = (pairIdx >= 0 ? argv[pairIdx + 1] : undefined) ?? config.pairCode
  const nameIdx = argv.indexOf('--name')
  const name = nameIdx >= 0 ? argv[nameIdx + 1] : undefined
  const mode = sub ?? aliased ?? config.mode ?? 'all-in-one'
  const showSetupHint = !sub && !aliased && needsSetup(config)
  const serverUrl = serverFlag ?? config.serverUrl
  return {
    mode,
    showSetupHint,
    ...(config.bindHost ? { bindHost: config.bindHost } : {}),
    ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
    ...(serverUrl ? { serverUrl } : {}),
    ...(pairCode ? { pairCode } : {}),
    ...(name ? { name } : {}),
  }
}

/** The env keys `resolvePlan` consults. Pass `process.env` (or a snapshot in tests). */
export type EnvSnapshot = Readonly<Record<string, string | undefined>>

/** How the in-process daemon authenticates to its server (see the launch matrix). */
export type DaemonAuthKind = 'machine'

/**
 * The one typed launch decision. Every branch `main()` can take is a variant here,
 * computed purely by `resolvePlan(config, argv, env, tty)`:
 *
 *  - utility subcommands (`update`, `issue`, `status`, …) — argv parsing (incl. their
 *    usage errors) is folded in so `main()` needs no other dispatch;
 *  - `interactive-setup` — TTY-gated: an explicit `podium setup`, or a first run;
 *  - `client` — nothing to run locally, just point at the server;
 *  - `systemd-managed` / `detached-managed` — a bare `podium` on a headless-managed
 *    install ensures the split is up and reports status, never hosts in this PID;
 *  - `in-process` — actually host server and/or daemon here (desktop sidecar, explicit
 *    component subcommands, and the headless `podium setup` web-serving fallback, which
 *    is `roles.server` only with no registry claim).
 */
export type LaunchPlan =
  /** `podium help` / `--help` / `-h`: print usage and exit 0 — NEVER boot anything (#18). */
  | { kind: 'help' }
  /** Approval broker: agent-session management op → relay request. */
  | { kind: 'approval-request'; op: ApprovalOp }
  | { kind: 'approval-status'; id: string }
  | { kind: 'version' }
  | {
      kind: 'update'
      channel: 'stable' | 'edge'
      feedOverride: string | undefined
    }
  | { kind: 'repair-payload'; serverUrl: string; pairedDaemon: boolean }
  | { kind: 'update-key'; args: string[] }
  | { kind: 'channel'; target: string | undefined }
  /** `podium telemetry [status|on|off|show|reset-id]`. */
  | { kind: 'telemetry'; args: string[] }
  /** `podium tunnel enable|disable`: the opt-in supervised quick tunnel (POD-4640). */
  | { kind: 'tunnel'; args: string[] }
  | { kind: 'quota'; args: string[] }
  /** `podium profile …`: named agent setups (POD-6107). */
  | { kind: 'profile'; args: string[] }
  /** `podium machine [list|show]`: read the fleet an agent may place work on. */
  | { kind: 'machine'; args: string[] }
  /** `podium instance rekey`: mint a new owner UUID for a copied state root. */
  | { kind: 'instance'; args: string[] }
  /** `podium vault status|reset --confirm`: the credential vault's key (POD-6889). */
  | { kind: 'vault'; args: string[] }
  | { kind: 'join-config'; token: string }
  /** `podium machine-key`: this machine's public key, made if there is none (POD-9344). */
  | { kind: 'machine-key' }
  | { kind: 'move-recover'; stayHere?: true }
  | { kind: 'set-server'; target: string }
  | { kind: 'server-transfer-promote'; transferId: string }
  | { kind: 'server-transfer-retire-daemon' }
  /** Thin parent: supervises server (+ background worker) and optional daemon [POD-2505]. */
  | {
      kind: 'parent'
      port: number
      /** Include the local daemon child (all-in-one). Server-only omits it. */
      includeDaemon: boolean
      includeServer: boolean
      takeover: boolean
    }
  | { kind: 'repair-config' }
  /** `podium install-finish`: everything install.sh hands off after the verified binary is
   *  on disk. Not in `podium help` — install.sh is the only caller [POD-3274]. */
  | { kind: 'install-finish'; argv: string[] }
  | {
      kind: 'join-setup'
      token: string
      persistence: 'systemd' | 'detached'
      port: number
    }
  | { kind: 'issue'; args: string[] }
  | { kind: 'session'; args: string[] }
  | { kind: 'command'; args: string[] }
  | { kind: 'mail'; args: string[] }
  | { kind: 'offer'; args: string[] }
  | { kind: 'concertmaster'; args: string[] }
  | { kind: 'desktop'; args: string[] }
  | { kind: 'memory'; args: string[] }
  | { kind: 'agent'; args: string[] }
  | { kind: 'auth'; args: string[] }
  | { kind: 'worktree'; args: string[] }
  | { kind: 'workspace'; args: string[] }
  | { kind: 'lock'; args: string[] }
  | { kind: 'interactions'; args: string[] }
  | { kind: 'workflow'; args: string[] }
  | { kind: 'merge-lock'; args: string[] }
  | { kind: 'perf'; args: string[] }
  | { kind: 'status' }
  | { kind: 'stop' }
  /** `podium uninstall`: leave this machine (managed installs §12 item 14). */
  | { kind: 'uninstall'; args: string[] }
  | { kind: 'restart' }
  | { kind: 'doctor'; args: string[] }
  | { kind: 'logs'; args: string[] }
  /** Malformed invocation: print `message` to stderr and exit 2. */
  | { kind: 'usage-error'; message: string }
  | {
      kind: 'interactive-setup'
      port: number
      reason: 'explicit' | 'first-run'
    }
  | { kind: 'interactive-vps-setup'; port: number }
  | { kind: 'client'; serverUrl: string | undefined }
  /** Headless-managed install: this box runs the backend as INDEPENDENT processes.
   *  `mode` and `port` travel with the plan because ENSURING the split is up may
   *  mean installing it — see the executor. */
  | { kind: 'systemd-managed'; units: string[]; mode: PodiumMode; port: number }
  | { kind: 'detached-managed'; mode: PodiumMode; port: number }
  | {
      kind: 'in-process'
      port: number
      /** Which components this PID hosts. */
      roles: { server: boolean; daemon: boolean }
      /** Run-registry role to claim before binding; undefined = no claim (the
       *  headless `podium setup` path, which only serves the web setup UI). */
      claimRole: 'server' | 'daemon' | 'all-in-one' | undefined
      /** How the run-registry record is labeled (systemd unit / detached spawn / plain). */
      runRecordMode: 'systemd' | 'detached' | 'foreground'
      /** Which sink this process's records go to. Usually the same answer as
       *  `runRecordMode`; the desktop sidecar is the case where it is not,
       *  because its inherited stdout is discarded — see `resolveLoggingMode`. */
      logSinkMode: 'systemd' | 'detached' | 'foreground'
      /** Present iff roles.daemon. */
      daemonAuth: DaemonAuthKind | undefined
      localDaemon?: boolean
      /** Mode + connection inputs (feeds daemonOptionsForPlan at execute time). */
      modePlan: ModePlan
      /** Print the setup-URL hint after the server comes up. */
      showSetupHint: boolean
      /** `--takeover`: displace a LIVE same-role instance. Without it, runInProcess
       *  refuses to start when the run registry shows a live holder (#18). */
      takeover: boolean
      /** `podium server --roles api,worker`: the parts this server process runs
       *  (POD-7332). Absent: PODIUM_SERVER_ROLES, else the self-hosted parent's. */
      serverRoles?: readonly string[]
    }

type StateFreeInformationalPlan = Extract<LaunchPlan, { kind: 'help' | 'version' }>

/**
 * Diagnostics that depend only on argv and this executable. This classifier is shared by
 * `main` (where it runs before the state claim and compiled initialization) and the pure
 * launch planner so those two entry paths cannot disagree about what is state-free.
 */
export function resolveStateFreeInformationalPlan(
  argv: readonly string[],
): StateFreeInformationalPlan | undefined {
  if (argv[0] === 'version' || argv[0] === '--version' || argv[0] === '-v') {
    return { kind: 'version' }
  }
  if (
    argv[0] === 'help' ||
    ((argv.includes('--help') || argv.includes('-h')) && !HELP_DELEGATED.has(argv[0] ?? ''))
  ) {
    return { kind: 'help' }
  }
  return undefined
}

const AUTOMATION_SCHEDULE_USAGE =
  'usage: podium automation schedule --at <ISO timestamp> --message <text> [--name <name>] [--session <id> | --fresh --repo <path> [--agent <kind>] [--model <id>] [--effort <level>]]'

/** Trusted ordinary local launchers may infer all-in-one only while the bind stays loopback. */
export function shouldInferLocalSetupDefault(
  runtime: { localSetupDefault?: boolean },
  env: EnvSnapshot,
  argv: string[] = [],
): boolean {
  const launcherTrusted =
    runtime.localSetupDefault === true || env.PODIUM_DESKTOP_SUPERVISED === '1'
  const host = env.PODIUM_HOST ?? '127.0.0.1'
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  // The desktop shell launches `parent --takeover` (POD-2508); the source launcher, a bare
  // `--takeover`. Anything else is an explicit command that must not get a default.
  const ordinaryLaunch = argv.every(
    (token, index) => token === '--takeover' || (index === 0 && token === 'parent'),
  )
  return launcherTrusted && loopback && ordinaryLaunch
}

/**
 * Whether an already-spawned takeover process is the daemon owner. A desktop-marked
 * process is the native shell's direct child, so the shell already fulfilled the
 * "desktop owns the replacement" handoff by spawning this process. Only systemd owns a
 * different process and requires this one to stop before it claims the daemon role.
 */
export function takeoverRunsHere(owner: 'desktop' | 'systemd' | 'foreground'): boolean {
  return owner !== 'systemd'
}

const DETACHED_RESTART_PARENT_PID = 'PODIUM_RESTART_PARENT_PID'
const DETACHED_SUCCESSOR_GRACE_MS = 5_000

export interface DetachedDaemonHandoffDeps {
  env?: NodeJS.ProcessEnv
  isAlive?: (pid: number) => boolean
  successorPid: () => number | undefined
  wait?: (milliseconds: number) => Promise<void>
  now?: () => number
}

/**
 * A detached update can launch the replacement daemon from two places: the old
 * daemon re-execs itself, while its local coordinator restores every installed
 * role. The re-exec carries its predecessor PID. It must wait before claiming
 * the run registry, then yield if the coordinator's successor is already live;
 * otherwise two --takeover contenders can terminate each other.
 */
export async function yieldToDetachedDaemonSuccessor(
  deps: DetachedDaemonHandoffDeps,
): Promise<boolean> {
  const env = deps.env ?? process.env
  const rawParentPid = env[DETACHED_RESTART_PARENT_PID]
  delete env[DETACHED_RESTART_PARENT_PID]
  if (!rawParentPid) return false

  const parentPid = Number(rawParentPid)
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return false
  const isAlive =
    deps.isAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH'
      }
    })
  const wait =
    deps.wait ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
  const now = deps.now ?? Date.now

  const parentDeadline = now() + 10_000
  while (isAlive(parentPid) && now() < parentDeadline) await wait(25)

  const successorDeadline = now() + DETACHED_SUCCESSOR_GRACE_MS
  while (now() < successorDeadline) {
    const successorPid = deps.successorPid()
    if (successorPid !== undefined && successorPid !== parentPid) return true
    await wait(25)
  }
  return false
}

function automationSchedulePlan(argv: string[]): LaunchPlan {
  if (argv[1] !== 'schedule') {
    return { kind: 'usage-error', message: AUTOMATION_SCHEDULE_USAGE }
  }
  const valueFlags = new Set([
    '--at',
    '--message',
    '--name',
    '--session',
    '--repo',
    '--agent',
    '--model',
    '--effort',
  ])
  const values = new Map<string, string>()
  let fresh = false
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i] ?? ''
    if (token === '--fresh') {
      if (fresh)
        return {
          kind: 'usage-error',
          message: 'podium automation: duplicate --fresh',
        }
      fresh = true
      continue
    }
    if (!valueFlags.has(token)) {
      return {
        kind: 'usage-error',
        message: `podium automation: unknown option ${token}`,
      }
    }
    const value = argv[++i]
    if (!value || value.startsWith('--')) {
      return {
        kind: 'usage-error',
        message: `podium automation: ${token} needs a value`,
      }
    }
    if (values.has(token)) {
      return {
        kind: 'usage-error',
        message: `podium automation: duplicate ${token}`,
      }
    }
    values.set(token, value)
  }

  const at = values.get('--at')
  const prompt = values.get('--message')
  if (!at || !prompt) return { kind: 'usage-error', message: AUTOMATION_SCHEDULE_USAGE }
  const timestamp = Date.parse(at)
  if (!Number.isFinite(timestamp)) {
    return {
      kind: 'usage-error',
      message: `podium automation: invalid --at timestamp '${at}'`,
    }
  }

  const selectedSession = values.get('--session')
  if (fresh && selectedSession) {
    return {
      kind: 'usage-error',
      message: 'podium automation: --fresh and --session are exclusive',
    }
  }
  let target: Extract<ApprovalOp, { kind: 'automation-schedule' }>['target']
  if (fresh) {
    const repoPath = values.get('--repo')
    const agentKind = values.get('--agent')
    const model = values.get('--model')
    const effort = values.get('--effort')
    // --agent IS OPTIONAL (POD-1107): omitting it means "the configured default
    // harness", which the server resolves with the same function issue-create
    // uses. A kind that IS named still has to be one this build ships — the
    // check that stood here was the only reason the whole tuple was mandatory.
    if (!repoPath || (agentKind !== undefined && !isAgentKind(agentKind))) {
      return {
        kind: 'usage-error',
        message: 'podium automation: --fresh requires --repo and, if given, a valid --agent kind',
      }
    }
    target = {
      kind: 'fresh',
      repoPath,
      ...(agentKind ? { agentKind } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }
  } else {
    if (
      values.has('--repo') ||
      values.has('--agent') ||
      values.has('--model') ||
      values.has('--effort')
    ) {
      return {
        kind: 'usage-error',
        message: 'podium automation: --repo/--agent/--model/--effort require --fresh',
      }
    }
    // DECODE EDGE: `--session` is raw argv, so the brand is applied where the
    // string enters the command's typed input.
    target = selectedSession
      ? { kind: 'session' as const, sessionId: asSessionId(selectedSession) }
      : { kind: 'current' as const }
  }

  return {
    kind: 'approval-request',
    op: {
      kind: 'automation-schedule',
      name: values.get('--name') ?? 'Scheduled session wakeup',
      runAt: new Date(timestamp).toISOString(),
      prompt,
      target,
    },
  }
}

/**
 * THE pure launch resolver: (config, argv, env, tty) → LaunchPlan. No I/O, no
 * process access — everything ambient is passed in, so the full mode × persistence ×
 * pendingPersistence × TTY matrix is table-testable (cli.test.ts pins it).
 */
export function resolvePlan(
  config: PodiumConfig,
  argv: string[],
  env: EnvSnapshot,
  tty: boolean,
): LaunchPlan {
  const informational = resolveStateFreeInformationalPlan(argv)
  if (informational) return informational

  const port = resolvePort(config, env)
  const instanceId = resolveInstanceId(env)
  const relay = resolveAgentRelay(env)
  const sessionInstance = env.PODIUM_SESSION_INSTANCE
  if (relay && sessionInstance && sessionInstance !== instanceId) {
    return {
      kind: 'usage-error',
      message:
        "podium: this agent session belongs to instance '" +
        sessionInstance +
        "', not '" +
        instanceId +
        "'; set PODIUM_NO_RELAY=1 to target another instance explicitly",
    }
  }

  // ---- approval broker ----
  // Inside a Podium-managed agent session, management ops never execute here:
  // they become approval requests the operator decides in the UI (#410). The
  // daemon executes on approval. Status/logs/work tools stay direct.
  const agentSession = !!relay
  if (argv[0] === 'approval') {
    if (!agentSession) {
      return {
        kind: 'usage-error',
        message:
          'podium approval only works inside a Podium-managed agent session (approvals are decided in the web UI)',
      }
    }
    // `argv[3]` and beyond used to be dropped (POD-3836), so
    // `podium approval status a1 --json` polled and said nothing about --json.
    const stray = argv.slice(3).find((a) => a.startsWith('-'))
    if (stray) {
      return {
        kind: 'usage-error',
        message: `podium approval: unknown flag ${stray} — see \`podium approval status <id>\``,
      }
    }
    return argv[1] === 'status' && argv[2] && argv.length === 3
      ? { kind: 'approval-status', id: argv[2] }
      : { kind: 'usage-error', message: 'usage: podium approval status <id>' }
  }
  if (argv[0] === 'automation') {
    if (!agentSession) {
      return {
        kind: 'usage-error',
        message: 'podium automation schedule is available to managed agent sessions',
      }
    }
    return automationSchedulePlan(argv)
  }
  // A flag on one of the subcommands THIS function answers is refused here
  // (POD-3836). It sits ABOVE the agent-session branch so both paths refuse the
  // same argv — an agent typing `podium channel edge --force` would otherwise
  // have raised an approval request for a command the operator path rejects.
  // The delegating subcommands are absent from the table and untouched: each
  // owns its own flags, and a second table here would be a copy that goes stale.
  const selfParsed = argv[0] != null ? SELF_PARSED_FLAGS[argv[0]] : undefined
  if (selfParsed !== undefined) {
    const flags = tryParseFlags(argv.slice(1), selfParsed, {
      usage: `podium ${argv[0]}`,
      keys: 'raw',
    })
    if (flags.error != null) return { kind: 'usage-error', message: flags.error }
  }

  if (agentSession) {
    if (argv[0] === 'update' && argv[1] === '--repair') {
      return {
        kind: 'usage-error',
        message:
          'podium update --repair is an explicit operator repair; run it outside a managed agent session',
      }
    }
    if (argv[0] === 'update') {
      // The one-run `--channel` override is an OPERATOR spelling: the approval
      // op carries no channel, so brokering the request would drop the flag and
      // update from the configured channel instead — the POD-244 silence, moved
      // one layer in. Say so, and name the brokered command that does switch it.
      const requested = tryParseFlags(argv.slice(1), UPDATE_FLAGS, {
        usage: 'podium update',
      }).args.channel
      if (requested !== undefined) {
        return {
          kind: 'usage-error',
          message:
            'podium update --channel is not brokered from a managed agent session — ' +
            'use `podium channel <stable|edge>` (which is) or run the update outside one',
        }
      }
      return { kind: 'approval-request', op: { kind: 'update' } }
    }
    if (
      argv[0] === 'move-recover' ||
      argv[0] === 'restart' ||
      argv[0] === 'uninstall' ||
      (argv[0] === 'doctor' && argv.includes('--fix'))
    ) {
      return {
        kind: 'usage-error',
        message: `podium ${argv[0]} changes running services; run it outside a managed agent session`,
      }
    }
    if (argv[0] === 'stop') return { kind: 'approval-request', op: { kind: 'stop' } }
    // Not brokered: it puts this box on the public internet, which is the
    // operator's decision to make at their own shell, not an agent's.
    if (argv[0] === 'tunnel') {
      return {
        kind: 'usage-error',
        message:
          'podium tunnel exposes this box on the public internet; run it outside a managed agent session',
      }
    }
    if (argv[0] === 'channel' && argv[1]) {
      // Validated against the WIRE enum, not a repeated literal list: the broker
      // is what refuses, so the planner must range over exactly what it accepts.
      // The list used to be spelled out here and drifted — an agent could not
      // request `dev` after the operator path learned it (POD-2199).
      const target = ApprovalChannelTarget.safeParse(argv[1])
      return target.success
        ? {
            kind: 'approval-request',
            op: { kind: 'channel', target: target.data },
          }
        : {
            kind: 'usage-error',
            message: `podium channel must be ${ApprovalChannelTarget.options.join(
              ', ',
            )} (got '${argv[1]}')`,
          }
    }
    if (argv[0] === 'set-server' && argv[1]) {
      return {
        kind: 'approval-request',
        op: { kind: 'set-server', target: argv[1] },
      }
    }
  }

  // ---- utility subcommands (historical dispatch order preserved) ----
  // `podium update`: self-update the headless bundle from the configured feed.
  if (argv[0] === 'update') {
    if (argv[1] === '--repair') {
      if (argv.length !== 2) {
        return {
          kind: 'usage-error',
          message: 'usage: podium update --repair',
        }
      }
      if (config.mode === 'client') {
        return {
          kind: 'usage-error',
          message: 'podium update --repair needs a local payload',
        }
      }
      const pairedDaemon = config.mode === 'daemon'
      const serverUrl = pairedDaemon ? config.serverUrl : localServerUrl(port)
      return serverUrl
        ? { kind: 'repair-payload', serverUrl, pairedDaemon }
        : {
            kind: 'usage-error',
            message: 'podium update --repair needs the paired server URL',
          }
    }
    // `--channel <stable|edge>`: a ONE-RUN override of the resolved channel
    // (POD-244, folded into POD-3836). It used to be dropped silently, so
    // `podium update --channel edge` fetched the STABLE feed and reported its
    // 404 — a confusing "no such release" for a flag that never applied.
    // Supporting it rather than merely refusing it is the better half of that
    // issue's "either support --channel or error": it is the flag people
    // already type, and `podium channel edge` is the persistent spelling.
    const flags = tryParseFlags(argv.slice(1), UPDATE_FLAGS, { usage: 'podium update' })
    if (flags.error != null) return { kind: 'usage-error', message: flags.error }
    const requested = flags.args.channel
    if (requested !== undefined && requested !== 'stable' && requested !== 'edge') {
      return {
        kind: 'usage-error',
        message:
          typeof requested === 'string'
            ? `podium update: unknown channel '${requested}' (use: stable | edge)`
            : 'usage: podium update [--channel stable|edge]',
      }
    }
    const resolved = resolveUpdateChannel(config, env) === 'stable' ? 'stable' : 'edge'
    return {
      kind: 'update',
      channel: requested ?? resolved,
      feedOverride: resolveUpdateFeed(config, env),
    }
  }
  // Explicit local recovery for a changed publisher key; never approval-brokered remotely.
  if (argv[0] === 'update-key') return { kind: 'update-key', args: argv.slice(1) }
  // `podium channel [stable|edge]`: show or switch the self-update channel.
  if (argv[0] === 'channel') return { kind: 'channel', target: argv[1] }
  // `podium telemetry [...]`: read/change telemetry consent.
  // Deliberately NOT an approval-brokered op: it only touches config.json, and a
  // user (or their agent) must always be able to turn it off without asking anyone.
  if (argv[0] === 'telemetry') return { kind: 'telemetry', args: argv.slice(1) }
  // `podium tunnel enable|disable`: the opt-in supervised quick tunnel (POD-4640).
  if (argv[0] === 'tunnel') return { kind: 'tunnel', args: argv.slice(1) }
  // `podium quota`: the same live harness plan limits shown in the web panel.
  if (argv[0] === 'quota') return { kind: 'quota', args: argv.slice(1) }
  // `podium profile …`: named agent setups issues and sessions start from (POD-6107).
  if (argv[0] === 'profile' || argv[0] === 'profiles')
    return { kind: 'profile', args: argv.slice(1) }
  if (argv[0] === 'machine' && argv[1] === 'status' && argv.length === 2) return { kind: 'status' }
  // `podium machine [list|show]`: which machines exist, which are usable, and what
  // is registered on them — the read a coordinator needs before placing work.
  if (argv[0] === 'machine' || argv[0] === 'machines')
    return { kind: 'machine', args: argv.slice(1) }
  if (argv[0] === 'instance') return { kind: 'instance', args: argv.slice(1) }
  if (argv[0] === 'vault') return { kind: 'vault', args: argv.slice(1) }
  // `podium join-config <TOKEN>`: non-interactive daemon configuration from a join token
  // (used by `install.sh --join`). Writes config; the daemon is started separately. `-` reads
  // the token from stdin, so that it shows in no process list (a cloud machine's enrollment).
  if (argv[0] === 'join-config') {
    return argv[1]
      ? { kind: 'join-config', token: argv[1] }
      : { kind: 'usage-error', message: 'usage: podium join-config <TOKEN>' }
  }
  if (argv[0] === 'machine-key') {
    return argv.length === 1
      ? { kind: 'machine-key' }
      : { kind: 'usage-error', message: 'usage: podium machine-key' }
  }
  // `podium set-server <url-or-join-code>`: rotate ONLY the server URL a joined daemon /
  // client dials (issue #19). Preserves machine identity + token, so no re-pair.
  if (argv[0] === 'set-server') {
    return argv[1]
      ? { kind: 'set-server', target: argv[1] }
      : {
          kind: 'usage-error',
          message: 'usage: podium set-server <ws(s)://url | http(s)://url | join-code>',
        }
  }
  if (argv[0] === 'move-recover') {
    if (argv.length === 1) return { kind: 'move-recover' }
    return argv.length === 2 && argv[1] === '--stay-here'
      ? { kind: 'move-recover', stayHere: true }
      : { kind: 'usage-error', message: 'usage: podium move-recover [--stay-here]' }
  }
  if (argv[0] === 'server-transfer-promote') {
    return argv[1]
      ? { kind: 'server-transfer-promote', transferId: argv[1] }
      : {
          kind: 'usage-error',
          message: 'usage: podium server-transfer-promote <transfer-id>',
        }
  }
  if (argv[0] === 'server-transfer-retire-daemon') {
    return { kind: 'server-transfer-retire-daemon' }
  }
  // LEGACY(remove-after: 2027-03): explain the retired command to old launcher scripts.
  if (argv[0] === 'janitor') {
    return {
      kind: 'usage-error',
      message: 'The background worker is owned by the server. This command has been retired.',
    }
  }
  // Thin parent process [POD-2505]: supervises server + daemon OS children.
  if (argv[0] === 'parent') {
    const takeover = argv.includes('--takeover')
    const includeDaemon =
      config.mode !== 'server' && config.mode !== 'supervisor' && config.mode !== 'client'
    const includeServer =
      config.mode !== 'daemon' && config.mode !== 'supervisor' && config.mode !== 'client'
    return { kind: 'parent', port, includeDaemon, includeServer, takeover }
  }
  // `podium install-finish`: the post-handoff installer flow [POD-3274]. Parsed here so a
  // malformed handoff is a usage error rather than a half-configured box.
  if (argv[0] === 'install-finish') return { kind: 'install-finish', argv: argv.slice(1) }
  // `podium setup --repair` (#21): back up an existing-but-invalid config.json.
  if (argv[0] === 'setup' && argv.includes('--repair')) return { kind: 'repair-config' }
  // `podium setup --join <token> [--persist systemd|detached]`: NON-interactive join
  // through the same engine the interactive flow uses (issue #20).
  if (argv[0] === 'setup' && argv.includes('--join')) {
    const token = argv[argv.indexOf('--join') + 1]
    if (!token) {
      return {
        kind: 'usage-error',
        message: 'usage: podium setup --join <TOKEN> [--persist systemd|detached]',
      }
    }
    const persistIdx = argv.indexOf('--persist')
    const persistence = persistIdx >= 0 ? argv[persistIdx + 1] : 'systemd'
    if (persistence !== 'systemd' && persistence !== 'detached') {
      return {
        kind: 'usage-error',
        message: `podium setup --persist must be systemd or detached (got '${persistence}')`,
      }
    }
    return { kind: 'join-setup', token, persistence, port }
  }
  // Fresh desktop onboarding already decided the topology: this VPS becomes the standalone
  // all-in-one authority. Keep it out of the generic reconfiguration menu.
  if (argv[0] === 'setup' && argv.includes('--vps')) {
    if (argv.length !== 2) {
      return { kind: 'usage-error', message: 'usage: podium setup --vps' }
    }
    return tty
      ? { kind: 'interactive-vps-setup', port }
      : {
          kind: 'usage-error',
          message: 'podium setup --vps requires an interactive terminal (run it over SSH)',
        }
  }
  if (argv[0] === 'issue') return { kind: 'issue', args: argv.slice(1) }
  if (argv[0] === 'session') return { kind: 'session', args: argv.slice(1) }
  if (argv[0] === 'command') return { kind: 'command', args: argv.slice(1) }
  if (argv[0] === 'mail') return { kind: 'mail', args: argv.slice(1) }
  if (argv[0] === 'offer') return { kind: 'offer', args: argv.slice(1) }
  if (argv[0] === 'concertmaster') return { kind: 'concertmaster', args: argv.slice(1) }
  if (argv[0] === 'desktop') return { kind: 'desktop', args: argv.slice(1) }
  if (argv[0] === 'memory') return { kind: 'memory', args: argv.slice(1) }
  if (argv[0] === 'agent') return { kind: 'agent', args: argv.slice(1) }
  if (argv[0] === 'auth') return { kind: 'auth', args: argv.slice(1) }
  if (argv[0] === 'worktree') return { kind: 'worktree', args: argv.slice(1) }
  if (argv[0] === 'workspace') return { kind: 'workspace', args: argv.slice(1) }
  if (argv[0] === 'lock') return { kind: 'lock', args: argv.slice(1) }
  if (argv[0] === 'interactions') return { kind: 'interactions', args: argv.slice(1) }
  if (argv[0] === 'workflow') return { kind: 'workflow', args: argv.slice(1) }
  if (argv[0] === 'merge-lock') return { kind: 'merge-lock', args: argv.slice(1) }
  if (argv[0] === 'perf') return { kind: 'perf', args: argv.slice(1) }
  if (argv[0] === 'status') return { kind: 'status' }
  if (argv[0] === 'restart') return { kind: 'restart' }
  if (argv[0] === 'doctor') return { kind: 'doctor', args: argv.slice(1) }
  if (argv[0] === 'stop') return { kind: 'stop' }
  if (argv[0] === 'uninstall') return { kind: 'uninstall', args: argv.slice(1) }
  if (argv[0] === 'logs') return { kind: 'logs', args: argv.slice(1) }

  // ---- launch resolution ----
  // Reject anything the launch path doesn't understand: an unknown flag or a typo'd
  // subcommand used to be silently ignored and boot the default mode (issue #18).
  const unknown = unknownLaunchToken(argv)
  if (unknown !== undefined) {
    return {
      kind: 'usage-error',
      message: `podium: unknown argument '${unknown}' (run \`podium help\` for usage)`,
    }
  }
  // A source that has durably become a daemon must never be resurrected by its stale
  // server unit or an explicit stale all-in-one command. Operator recovery is opt-in.
  const requestedServer = argv[0] === 'server'
  const requestedAllInOne = argv[0] === 'all' || argv[0] === 'all-in-one'
  if (
    config.mode === 'daemon' &&
    (requestedAllInOne || (requestedServer && !argv.includes('--takeover')))
  ) {
    return {
      kind: 'usage-error',
      message: 'podium: host role is fenced because this machine transferred to daemon mode',
    }
  }

  const modePlan = resolveModePlan(argv, config)
  // `--roles` names the parts of ONE server process (POD-7332). Checked here, so
  // a typo is a usage error rather than a server that boots and exits.
  const rolesIdx = argv.indexOf('--roles')
  let serverRoles: readonly string[] | undefined
  if (rolesIdx >= 0) {
    if (argv[0] !== 'server') {
      return { kind: 'usage-error', message: 'podium: --roles applies to `podium server` only' }
    }
    try {
      serverRoles = [...parseServerProcessRoles(argv[rolesIdx + 1] ?? '', '--roles')]
    } catch (error) {
      return { kind: 'usage-error', message: `podium: ${(error as Error).message}` }
    }
  }
  // `podium setup` (or --reconfigure) re-enters the interactive flow — the mode-first menu
  // that can switch this box between modes. TTY-gated below; headless falls through to
  // serving the web setup UI in-process.
  const forceSetup = argv[0] === 'setup' || argv.includes('--reconfigure')
  const explicitSub = (SUBCOMMANDS as string[]).includes(argv[0] ?? '') || argv[0] === 'all'
  const bareInvocation = !explicitSub
  // NO MIGRATION STATES HERE (POD-333). This resolver used to carry two, both of
  // them questions about the config's HISTORY rather than about how to launch:
  // `reconcile-pending-persistence` (the web setup recorded an intent it could
  // not fulfil) and `incomplete-headless-config` (a box configured before the
  // persistence step existed, so "no persistence" might have meant "not yet
  // asked" rather than "not managed"). Both are answered before the resolver
  // sees the config now: `configVersion` + the one-shot migrations in
  // @podium/runtime/config fold the intent into `persistence` and stamp the
  // file, so absent persistence means exactly one thing — this box is not
  // headless-managed. Every branch below is a real launch mode.

  if ((forceSetup || modePlan.showSetupHint) && tty) {
    return {
      kind: 'interactive-setup',
      port,
      reason: forceSetup ? 'explicit' : 'first-run',
    }
  }

  if (!forceSetup && modePlan.mode === 'client') {
    return { kind: 'client', serverUrl: modePlan.serverUrl }
  }

  // Headless-managed install: setup recorded a persistence mode (systemd|detached), which
  // means this box runs the backend as INDEPENDENT processes, never in-process. A bare
  // `podium` ensures the split is up and reports status. The desktop sidecar sets no
  // persistence, so it falls through to the in-process path; an explicit `podium server`/
  // `daemon` IS a component and runs in-process too.
  if (!forceSetup && bareInvocation && config.persistence) {
    if (config.persistence === 'systemd') {
      // Parent-supervised topology [POD-2505]: one unit runs the parent; children
      // are not separate systemd units. Daemon-only joins stay a single daemon unit.
      // Legacy multi-unit installs are reconciled by the migration issue.
      const units = [instanceServiceName('parent', instanceId)]
      return { kind: 'systemd-managed', units, mode: modePlan.mode, port }
    }
    return { kind: 'detached-managed', mode: modePlan.mode, port }
  }
  if (!forceSetup && modePlan.mode === 'supervisor') {
    return {
      kind: 'parent',
      port,
      includeDaemon: false,
      includeServer: false,
      takeover: argv.includes('--takeover'),
    }
  }

  // In-process hosting. `forceSetup` here is the headless `podium setup` fallback: serve
  // the web setup UI (server only), claim no run-registry role.
  const runServer = forceSetup || modePlan.mode === 'all-in-one' || modePlan.mode === 'server'
  const runDaemon = !forceSetup && (modePlan.mode === 'all-in-one' || modePlan.mode === 'daemon')
  const claimRole = forceSetup
    ? undefined
    : modePlan.mode === 'server'
      ? ('server' as const)
      : modePlan.mode === 'daemon'
        ? ('daemon' as const)
        : modePlan.mode === 'all-in-one'
          ? ('all-in-one' as const)
          : undefined
  const runRecordMode = resolveRunRecordMode(env)
  const logSinkMode = resolveLoggingMode(env)
  const daemonAuth = runDaemon ? ('machine' as const) : undefined
  return {
    kind: 'in-process',
    port,
    roles: { server: runServer, daemon: runDaemon },
    claimRole,
    runRecordMode,
    logSinkMode,
    daemonAuth,
    ...(argv.includes('--local') ? { localDaemon: true } : {}),
    modePlan,
    showSetupHint: forceSetup || modePlan.showSetupHint,
    takeover: argv.includes('--takeover'),
    ...(serverRoles ? { serverRoles } : {}),
  }
}

/** Baked in at build time via `--define process.env.PODIUM_APP_VERSION` (scripts/build-bun.ts);
 *  'dev' when running from source. Must stay a literal `process.env.…` read. */
export function versionText(): string {
  return `podium ${process.env.PODIUM_APP_VERSION ?? 'dev'}`
}

/** Top-level `podium --help`. Sub-CLIs (issue/session/spec/worktree) render their own. */
export function helpText(enabledFeatures: ReadonlySet<FeatureId> = new Set()): string {
  return [
    'podium — self-hosted multi-agent workspace (server + daemon + web UI)',
    '',
    'Usage: podium [command] [--flags]',
    '',
    'Run modes (no command = run the configured mode, default all-in-one):',
    '  all-in-one            Run server + daemon in this process (alias: all)',
    '  server [--roles <list>]',
    '                        Run only the server; --roles picks its parts from',
    '                        api, machine, worker or sync alone, never api with machine',
    '                        (default: api and worker here, machine and sync as children)',
    '  daemon [--local] [--server <url>] [--pair <code>] [--name <name>]',
    '                        Run only the daemon (connects to a server)',
    '  parent                Supervise server (+ background worker) and daemon children',
    '  supervisor            Run only machine presence and update delivery',
    '  client                Nothing to run locally; points at a remote server',
    '',
    '  --instance <id>        Select an isolated Podium instance (default: default)',
    '  --takeover            Replace a live instance of the same role; without it,',
    '                        podium refuses to start when one is already running',
    '',
    'Setup & config:',
    '  setup                 Interactive setup (TTY) or serve the web setup UI',
    '  setup --vps           Set up a new always-on VPS (interactive SSH)',
    '  setup --repair        Back up an invalid config.json',
    '  setup --join <TOKEN> [--persist systemd|detached]',
    '                        Non-interactive join to a server',
    '  join-config <TOKEN|-> Write daemon join config from a token, or from stdin (no start)',
    "  machine-key           Print this machine's public key; makes the key if there is none",
    '  move-recover          Check the new server after an interrupted move on this host',
    '  set-server <url|join-code>',
    '                        Rotate the server URL without re-pairing',
    '  tunnel enable|disable Keep a Cloudflare quick tunnel up and its URL recorded (opt-in)',
    '',
    'Lifecycle:',
    '  status                Check the service, public address, and Podium Connect',
    '  doctor [--fix] [--report] Find the first broken link, repair it, or write a support file',
    '  restart               Restart Podium and its managed tunnel',
    '  stop                  Stop managed podium processes',
    '  uninstall [--yes] [--force] [--delete-workspace-data]',
    "                        Undo Podium's edits in your harness folders, remove its",
    '                        services and its files from this machine',
    '  logs [component] [-f] [--pretty]',
    '                        Show logs for managed processes (NDJSON; --pretty renders them)',
    '  logs export-crash [--limit N] [--out FILE]',
    '                        Bundle recent crash events for a support hand-off',
    '  logs clients          List the clients connected right now (and reset them)',
    '  logs level <level|reset> [--role R] [--for 30m]',
    '                        Raise what a connected client records, then put it back',
    ...(enabledFeatures.has('podium-development')
      ? ['  perf <command>        Loop profile level, minute files, on-demand CPU profile']
      : []),
    '',
    'Access:',
    '  auth login            Sign this machine’s podium command in to the server it is paired to',
    '  auth logout           End that sign-in and forget it here',
    '  auth mint-session     Mint this host’s operator session (password-protected instances)',
    '  auth sessions         List client sessions by label; revoke-sessions to drop a class',
    '',
    'Self-update:',
    '  update                Self-update from the configured channel feed',
    '  update --repair       Re-download this machine payload through its coordinator',
    '  update-key rotate     Rotate the publisher key with signed continuity',
    '  update-key trust <key> Replace this machine’s pin after out-of-band verification',
    '  channel [stable|edge|dev]',
    '                        Show or switch the update channel',
    '',
    'Privacy:',
    '  telemetry             Show telemetry state (usage on unless off; crash off unless on)',
    '  telemetry on|off [--usage] [--crash]',
    '                        Turn anonymous reporting on or off',
    '  telemetry show        Print the exact pending + last-sent payloads',
    '  quota [--json]         Show live harness plan usage limits',
    '',
    'Work tools (each has its own help, e.g. `podium issue --help`):',
    '  issue <command>       Drive the native issue tracker',
    '  instance rekey         Mint a fresh owner UUID for a copied state root',
    '  vault status           Where the credential vault key file is, and whether it opens',
    '  vault reset --confirm  Delete every stored secret after the key file was lost',
    '  session <command>     Send turns to agent sessions; status/read for a peek',
    '  command <command>     A machine command’s status: show, cancel, list',
    '  machine <command>     List the machines this session can place work on',
    '  automation schedule --at <ISO> --message <text> [--session <id> | --fresh ...]',
    '                        Request a one-off session wake (agent sessions only)',
    '  mail <command>        Send/read/reply to agent messages (unified substrate)',
    ...(enabledFeatures.has('concertmaster')
      ? [
          '  concertmaster <command>  A Concertmaster session: say to its person, keep its asks',
          '  desktop <command>     A Concertmaster session: its Linux desktop (screenshot, click, type)',
        ]
      : []),
    '  memory <command>      What you know about your person: write, forget, recall, show',
    '  agent <command>       Spawn cross-harness subagents; bounded await on a child',
    '  profile <command>     Named agent setups (harness, model, effort, instructions)',
    '  machine <command>     List machines and see which can take work',
    '  worktree [path]       Declare the worktree this agent session works in',
    "  workspace <command>   Fetch another agent's working state; clean up peeks",
    '',
    ...(enabledFeatures.has('workflows')
      ? ['  workflow <command>    Follow and manage versioned agent workflows']
      : []),
    'Agent sessions: lifecycle changes and automation schedules need operator approval —',
    'the command BLOCKS until they approve (runs it) or deny (exits non-zero).',
    '',
    'Other:',
    '  version | --version   Print the podium version',
    '  help    | --help      Show this help',
    '',
    'Environment: PODIUM_INSTANCE selects the isolated instance; PODIUM_PORT overrides',
    'its server port (default instance: 18787).',
  ].join('\n')
}

interface CliFeaturesClient {
  features?: {
    state: {
      query(): Promise<{ flags: Array<{ id: string; enabled: boolean }> }>
    }
  }
}

/** Resolve top-level CLI discovery through the same server state as the UI.
 * Transport failure falls back to config-only resolution and stays fail-closed. */
export async function resolveCliFeatures(
  config: PodiumConfig,
  env: EnvSnapshot = process.env,
  providedClient?: CliFeaturesClient,
): Promise<ReadonlySet<FeatureId>> {
  let client = providedClient
  if (!client) {
    const { makeRelayIssueClient } = await import('@podium/issue-client')
    const { operatorIssueClient } = await import('./operator-client')
    const relay = resolveAgentRelay(env)
    client = (relay
      ? makeRelayIssueClient(relay)
      : operatorIssueClient(config, env)) as unknown as CliFeaturesClient
  }
  try {
    const features = client.features
    if (!features) throw new Error('feature state is unavailable')
    const state = await features.state.query()
    const known = new Set<FeatureId>(FEATURES.map((feature) => feature.id))
    return new Set(
      state.flags
        .filter((flag) => flag.enabled && known.has(flag.id as FeatureId))
        .map((flag) => flag.id as FeatureId),
    )
  } catch {
    const overrides = resolveFeatureOverrides(config, env)
    const selectedChannel = resolveUpdateChannel(config, env)
    const channel = selectedChannel === 'stable' ? 'stable' : 'edge'
    const version = env.PODIUM_APP_VERSION ?? process.env.PODIUM_APP_VERSION ?? 'dev'
    return new Set(
      FEATURES.filter(
        (feature) =>
          resolveFeatureState(feature, {
            configValue: overrides[feature.id],
            channel,
            devMode: version === 'dev',
          }).enabled,
      ).map((feature) => feature.id),
    )
  }
}

export interface DaemonStartOptions {
  serverUrl: string
  workspaceId?: string
  machineId?: MachineId
  pairCode?: string
  name?: string
  /** Finish legacy startup writes only after the daemon is admitted. */
  onAdmitted?: () => void
  /** Production daemons install the global codex hook instrumentation at boot. */
  installCodexHooks?: boolean
  /** Production daemons install env-gated Grok Build lifecycle hooks at boot. */
  installGrokHooks?: boolean
  /**
   * All-in-one only: the daemon runs in the server's process (POD-8168). It links over `/daemon`
   * through the server's port like any daemon; its log records are already on this disk.
   */
  inServerProcess?: boolean
  /**
   * All-in-one only: this daemon's exit would stop the server too, because they
   * are one PID (POD-2210). The daemon refuses updates rather than converging
   * into a stop nothing would undo — see `refuseConvergence` in apps/daemon.
   * Only the launcher can answer this, which is why it is passed and not sniffed.
   */
  exitStopsServer?: boolean
}

/** Build the daemon auth/options for modes that actually run a daemon. */
export function daemonOptionsForPlan(
  plan: ModePlan,
  serverPort: number,
  /** This host's minted id (`<stateDir>/machine.id`), when already known. */
  hostMachineId?: MachineId,
  /** Injected only so tests can prove remote planning never touches local identity. */
  readHostMachineId: () => MachineId = readOrCreateLocalMachineId,
): DaemonStartOptions {
  const serverUrl = plan.mode === 'daemon' ? plan.serverUrl : localServerWsUrl(serverPort)
  if (!serverUrl)
    throw new Error('podium daemon mode needs a serverUrl (config.serverUrl or --server)')

  const localAuth =
    plan.mode === 'all-in-one' ? { machineId: hostMachineId ?? readHostMachineId() } : {}

  return {
    serverUrl,
    ...(plan.mode === 'daemon' && plan.workspaceId ? { workspaceId: plan.workspaceId } : {}),
    ...localAuth,
    // THE FACT ONLY THIS FUNCTION KNOWS (POD-2210). `all-in-one` here is by
    // construction the IN-PROCESS one: the systemd and detached shapes are
    // resolved to their own launch plans long before this, and each of their
    // components starts as its own process with its own manager. So this is
    // exactly the shape whose daemon must not exit to finish an update.
    ...(plan.mode === 'all-in-one' ? { exitStopsServer: true, inServerProcess: true } : {}),
    installCodexHooks: true,
    installGrokHooks: true,
    ...(plan.mode === 'daemon' && plan.pairCode ? { pairCode: plan.pairCode } : {}),
    ...(plan.mode === 'daemon' && plan.name ? { name: plan.name } : {}),
  }
}

/**
 * Friendly guidance when the server port is already held — almost always because a
 * podium server is already running here (e.g. the systemd podium-server on :18787).
 * Printed instead of the raw EADDRINUSE stack trace that used to crash the CLI (issue #8).
 */
export function portInUseMessage(port: number): string {
  return [
    `podium: port ${port} is already in use — a podium server is probably already running here.`,
    // The address the server actually bound — `localhost` is a lie the operator
    // would paste into a browser and watch fail when PODIUM_HOST is set (POD-1607).
    `  → Open it:               ${localServerUrl(port)}/`,
    '  → Reconfigure this box:  podium setup',
    `  → Or use another port:   PODIUM_PORT=<port> podium`,
  ].join('\n')
}

/**
 * Refusal printed when a LIVE same-role instance already holds the run-registry record
 * and `--takeover` was not passed (issue #18): an accidental `podium all` (or a stray
 * `--help` that used to fall through) must never SIGTERM a running production instance.
 */
export function alreadyRunningMessage(
  role: string,
  holder: { pid: number; port?: number },
): string {
  const where = holder.port ? `pid ${holder.pid}, port ${holder.port}` : `pid ${holder.pid}`
  return [
    `podium: a live '${role}' instance is already running (${where}) — refusing to start another.`,
    '  → Inspect it:            podium status',
    '  → Stop it:               podium stop',
    '  → Really replace it:     re-run with --takeover',
  ].join('\n')
}

/**
 * The in-process host seam: apps/cli owns the launcher logic but must not
 * import apps/server or apps/daemon (boundary rule). The runnable entry
 * (scripts/cli.ts, the composition root that bun-compile bundles) injects the
 * host modules; every other subcommand path never loads them.
 */
export interface HostModules {
  startServer(opts: {
    port: number
    roles?: readonly string[]
    /** `setup.activate` with no supervising parent (POD-7924); see activation-handoff.ts. */
    handOffActivation?: () => Promise<'handed-off' | 'unavailable'>
  }): Promise<{
    port: number
    recoveryOnly: boolean
    close(): Promise<void>
  }>
  isAddressInUseError(err: unknown): boolean
  /** A daemon start that failed because a newer daemon wrote its database: no retry helps. */
  isNewerDaemonDatabase(err: unknown): boolean
  startDaemon(
    opts: DaemonStartOptions & {
      onBlocked?: (info: { type: string; reason: string }) => void | Promise<void>
    },
  ): Promise<{ close(): Promise<void> }>
}

/** Composition-root work that may touch the selected instance's state directory.
 *  The launcher invokes it only after the root has been claimed, so compiled-only
 *  initializers cannot accidentally become pre-claim writers. */
export interface CliRuntimeOptions {
  localSetupDefault?: boolean
  afterInstanceStateClaim?: () => void | Promise<void>
  /**
   * `podium uninstall`'s undo of the edits Podium made in harness folders. The
   * composition root injects the daemon's guarded undo (apps/cli never imports
   * apps/daemon); without it the command keeps Podium's files.
   */
  undoHomeEdits?: () => Promise<import('@podium/protocol').UninstallEditOutcome[]>
}

type InProcessPlan = Extract<LaunchPlan, { kind: 'in-process' }>

/** Host server and/or daemon in THIS process, per the plan, then stay alive. */
async function runInProcess(
  plan: InProcessPlan,
  loadHost: () => Promise<HostModules>,
  onDaemonAdmitted?: () => void,
): Promise<void> {
  const { port, roles, modePlan } = plan
  claimInstanceStateRoot({ instanceId: resolveInstanceId() }) // claim before run-registry writes
  if (plan.claimRole === 'daemon' && plan.takeover) {
    const { liveRecord } = await import('@podium/runtime/run-registry')
    const coordinatorOwnsSuccessor = await yieldToDetachedDaemonSuccessor({
      successorPid: () => liveRecord('daemon')?.pid,
    })
    if (coordinatorOwnsSuccessor) return
  }

  // Long-lived component: re-configure logging under the role it claims, so its
  // records land in <role>.ndjson (or journald) instead of the console the `cli`
  // role picked in main(). `claimRole` is exactly the run-registry role, which
  // is exactly what names the log file. Without a claim this is a foreground dev
  // run and the console the CLI already chose is the right answer.
  const { configureProcessLogging } = await import('@podium/runtime/logging')
  const componentLogging = plan.claimRole
    ? configureProcessLogging({ role: plan.claimRole, mode: plan.logSinkMode })
    : undefined

  // The private line to the parent that spawned us (POD-3761). Undefined for a
  // foreground run, a test, or a shell that is not the parent — then every
  // `lifecycle?.` below is a no-op. Opened BEFORE binding so the parent's
  // identity and a stop that arrives mid-boot are not lost; the stop is acted
  // on once `shutdown` exists.
  const { connectLifecycleChannel, RECOVERY_ONLY } = await import(
    '@podium/runtime/lifecycle-channel'
  )
  const { resolveInstallDir } = await import('@podium/runtime/config')
  const lifecycle = connectLifecycleChannel({
    role: plan.claimRole === 'daemon' || !roles.server ? 'daemon' : 'server',
    version: process.env.PODIUM_APP_VERSION ?? 'dev',
    digest: installedArtifactDigest(resolveInstallDir(process.env)),
  })
  let stopRequested: string | undefined
  let startupSettled = false
  let serverHandle: Pick<Awaited<ReturnType<HostModules['startServer']>>, 'close'> | undefined
  let daemonHandle: Awaited<ReturnType<HostModules['startDaemon']>> | undefined
  let stopWatchdog: (() => void) | undefined
  let stopSupervisorWatch: (() => void) | undefined
  let shutdownWork: Promise<void> | undefined
  const shutdown = (reason = 'signal'): void => {
    stopRequested ??= reason
    // A boot may be inside a migration transaction. Retain the stop until its
    // handle exists, then use the same ordered close as an already-ready server.
    if (!startupSettled || shutdownWork !== undefined) return
    shutdownWork = (async () => {
      lifecycle?.stopping(stopRequested)
      stopWatchdog?.()
      stopSupervisorWatch?.()
      // Stop the producer before its server/store; one failing close must not
      // skip the other component or the log drain.
      for (const [name, close] of [
        ['daemon', () => daemonHandle?.close()],
        ['server', () => serverHandle?.close()],
        ['logs', () => componentLogging?.close()],
      ] as const) {
        try {
          await close()
        } catch (error) {
          console.error(`Podium ${name} close failed:`, error)
        }
      }
      lifecycle?.close()
      process.exit(0)
    })()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  lifecycle?.onStop((reason) => shutdown(`parent asked us to stop: ${reason}`))
  lifecycle?.onSupervisorGone(() => shutdown('parent channel closed'))
  const finishIfStopped = async (): Promise<boolean> => {
    if (stopRequested === undefined) return false
    startupSettled = true
    shutdown(stopRequested)
    await shutdownWork
    return true
  }

  /** End a start that failed, after the supervisor has been told why. */
  const failStart = async (reason: string, code: number): Promise<never> => {
    if (lifecycle) {
      await new Promise<void>((resolve) => {
        if (!lifecycle.stopping(reason, () => resolve())) resolve()
      })
    }
    // Serving in this same process, when there is no supervisor.
    await serverHandle?.close().catch(() => {})
    process.exit(code)
  }

  // The server and daemon modules load BEFORE the claim below reclaims a live holder:
  // during an update handover the predecessor keeps serving while they load, rather
  // than its clients and daemons waiting on a closed port for the load too (POD-7541).
  const wantsHost = roles.server || roles.daemon
  let host: HostModules | undefined

  // Claim this component's role in the run registry BEFORE binding: reclaim() SIGKILLs a
  // stale holder (a force-killed desktop orphan, a crashed detached process) so we don't
  // collide on the port or run two daemons over the same ~/.podium, then write our pidfile
  // for status/stop. The in-process all-in-one is a single role; the split modes each
  // claim their own.
  if (plan.claimRole) {
    // A parent-owned child is already the reconciled daemon; takeover must reclaim only
    // a prior daemon role, never retire the supervisor that launched this child.
    if (
      plan.claimRole === 'daemon' &&
      modePlan.mode === 'daemon' &&
      plan.takeover &&
      process.env.PODIUM_UNDER_PARENT !== '1'
    ) {
      try {
        const { prepareForegroundDaemon } = await import('./role-reconcile')
        const preparation = await prepareForegroundDaemon()
        if (!takeoverRunsHere(preparation.owner)) return
      } catch (error) {
        console.error((error as Error).message)
        process.exit(2)
      }
    }
    const { liveRecord, registerProcess } = await import('@podium/runtime/run-registry')
    // registerProcess → reclaim() SIGTERM/SIGKILLs a live holder. That is takeover, and
    // takeover must be OPT-IN: without --takeover, a live same-role holder means we
    // refuse and leave it alone (#18). Stale records (dead pid) still fall through so
    // crashed/force-killed instances are reclaimed as before.
    if (!plan.takeover) {
      const holder = liveRecord(plan.claimRole)
      if (holder) {
        console.error(alreadyRunningMessage(plan.claimRole, holder))
        process.exit(1)
      }
    }
    if (wantsHost) host = await loadHost()
    if (await finishIfStopped()) return
    try {
      // Daemon-only mode hosts no local port; server/all-in-one record theirs.
      await registerProcess(plan.claimRole, {
        mode: plan.runRecordMode,
        ...(plan.claimRole === 'daemon' ? {} : { port }),
      })
    } catch (e) {
      // EPERM: a live, unkillable same-role process exists — refuse to double-run.
      console.error((e as Error).message)
      process.exit(1)
    }
  }

  let serverPort = port
  let recoveryOnly = false
  if (wantsHost && !host) host = await loadHost()
  if (await finishIfStopped()) return
  if (roles.server && host) {
    const { startServer, isAddressInUseError } = host
    let server: Pick<Awaited<ReturnType<typeof startServer>>, 'port' | 'recoveryOnly' | 'close'>
    try {
      // NOTHING SUPERVISES A FOREGROUND `podium` (POD-7924): no parent line, not the
      // desktop sidecar. Its setup page's "Restart Podium now" hands the activation
      // to a detached `podium restart`, which replaces this process.
      const unsupervised =
        !lifecycle &&
        process.env.PODIUM_UNDER_PARENT !== '1' &&
        process.env.PODIUM_DESKTOP_SUPERVISED !== '1'
      const handOffActivation = unsupervised
        ? await (async () => {
            const { createActivationHandoff, spawnDetachedRestart } = await import(
              './activation-handoff'
            )
            return createActivationHandoff({
              pid: process.pid,
              config: () => loadConfig(),
              spawnRestart: spawnDetachedRestart,
            })
          })()
        : undefined
      server = await startServer({
        port,
        ...(plan.serverRoles ? { roles: plan.serverRoles } : {}),
        ...(handOffActivation ? { handOffActivation } : {}),
      })
    } catch (err) {
      // The port is taken (the common case on podium-host: the systemd podium-server
      // already owns :18787). Print actionable guidance and exit cleanly rather than
      // dumping a raw EADDRINUSE stack trace through the crash net (issue #8).
      if (isAddressInUseError(err)) {
        console.error(portInUseMessage(port))
        process.exit(1)
      }
      // LEGACY(remove-after: 2027-06): only the person can end this one, so its address says how.
      const { serveUndecidedMove, UndecidedMoveError } = await import(
        '@podium/runtime/old-server-move'
      )
      const notice =
        err instanceof UndecidedMoveError
          ? serveUndecidedMove(err.move, {
              hostname: resolveBindHost({ host: loadConfig().bindHost }),
              port,
              appVersion: process.env.PODIUM_APP_VERSION ?? 'dev',
            })
          : undefined
      if (notice && (await notice.ready)) {
        const reason = (err as Error).message
        console.error(`Podium server is paused: ${reason}`)
        server = { port, recoveryOnly: true, close: () => notice.stop() }
      } else {
        // Startup is not a recoverable request handler. Letting this escape to
        // the process safety net keeps an unbound server alive indefinitely.
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`Podium server failed to start: ${reason}`)
        // A held database passes: the supervisor tries again. Anything else is final (POD-9632).
        const { isSqliteBusy } = await import('@podium/runtime/sqlite')
        return await failStart(reason, isSqliteBusy(err) ? 1 : 78)
      }
    }
    serverHandle = server
    if (await finishIfStopped()) return
    serverPort = server.port
    recoveryOnly = server.recoveryOnly
    if (recoveryOnly) lifecycle?.degraded(RECOVERY_ONLY)
    console.log(`podium server up on ${localServerUrl(serverPort)}`)
    if (plan.showSetupHint) {
      console.log(`\n  → Open setup:  ${localServerUrl(serverPort)}/\n`)
      console.log('  → …or run: podium setup   (configure here in the terminal)')
    }
  }
  if (roles.daemon && host && !recoveryOnly) {
    let daemonOptions: DaemonStartOptions
    if (modePlan.mode === 'daemon' && plan.localDaemon) {
      // --local selects the loopback endpoint; credentials use the same parent signing path.
      daemonOptions = {
        serverUrl: modePlan.serverUrl ?? localServerWsUrl(port),
        ...(modePlan.workspaceId ? { workspaceId: modePlan.workspaceId } : {}),
        machineId: readOrCreateLocalMachineId(),
        installCodexHooks: true,
        installGrokHooks: true,
      }
    } else {
      try {
        daemonOptions = daemonOptionsForPlan(modePlan, serverPort)
      } catch (e) {
        console.error((e as Error).message)
        process.exit(2)
      }
    }
    const { startDaemon } = host
    // A REMOTE daemon whose handshake is terminally rejected must exit with a distinct
    // code (not crash-loop): the systemd unit's RestartPreventExitStatus matches it and
    // stops restarting; `podium status` then explains the blocked state (#19).
    const remoteDaemon = modePlan.mode === 'daemon'
    try {
      daemonHandle = await startDaemon({
        ...daemonOptions,
        ...(onDaemonAdmitted ? { onAdmitted: onDaemonAdmitted } : {}),
        ...(remoteDaemon
          ? {
              onBlocked: async ({ type, reason }: { type: string; reason: string }) => {
                const { DAEMON_BLOCKED_EXIT_CODE } = await import('@podium/runtime/connectivity')
                console.error(
                  `podium daemon: blocked-exit hook invoked pid=${process.pid} type=${type} reason=${reason}`,
                )
                console.error(
                  `podium daemon: blocked by the server (${type}: ${reason}) — exiting ${DAEMON_BLOCKED_EXIT_CODE}. Run \`podium status\` for recovery steps.`,
                )
                lifecycle?.stopping(`blocked by the server: ${type}: ${reason}`)
                process.exit(DAEMON_BLOCKED_EXIT_CODE)
              },
            }
          : {}),
      })
    } catch (error) {
      if (await finishIfStopped()) return
      // A DAEMON THAT DID NOT START ENDS ITS PROCESS (POD-9188). Escaping to the safety net
      // kept an empty process alive that its supervisor counted as a running daemon. A newer
      // database is a refusal, which waits for an update; anything else is worth a retry.
      const reason = error instanceof Error ? error.message : String(error)
      console.error('Podium daemon failed to start:', error)
      await failStart(reason, host.isNewerDaemonDatabase(error) ? 78 : 1)
    }
    if (await finishIfStopped()) return
    console.log(`podium daemon up → ${daemonOptions.serverUrl}`)
    // A box whose server moved away (POD-9041, POD-9199): its old address says where.
    if (remoteDaemon) {
      const { startMovedNotice } = await import('@podium/runtime/moved-notice')
      const listening = await startMovedNotice(loadConfig())
      if (listening) console.log('podium: the old address of this server says where it moved')
      else if (listening === false)
        console.error(
          'podium: the old address of this server is taken; it cannot say where it moved',
        )
    }
  }
  startupSettled = true
  // Every role this process was asked for is up: say so on the line, with the
  // port when we bound one. THIS FRAME IS THE GATE (POD-3762): the parent that
  // spawned us will not call its stack healthy until it arrives, and the port it
  // asks the daemon question on is the one named here.
  lifecycle?.ready(roles.server ? { port: serverPort } : {})

  // Watchdog pet (no-op off a Type=notify unit) — mirror scripts/daemon.ts.
  const { startWatchdog } = await import('@podium/runtime/sd-notify')
  stopWatchdog = startWatchdog()
  if (await finishIfStopped()) return
  // Topology migration kickoff: a legacy CLI unit that just became the new version
  // writes+starts podium.service and keeps serving until the parent takes over.
  // That CLI unit has a run-registry role for the --takeover child to reclaim.
  // Direct source entrypoints do not; their one-time stop/write/start cutover is
  // docs/updating-a-dev-instance.md.
  // Handlers are already installed, so a SIGTERM during this cannot orphan
  // children (POD-2505). The parent, not this process, retires leftover units.
  if (plan.claimRole === 'server' || (plan.claimRole === 'daemon' && modePlan.mode === 'daemon')) {
    const { reconcileSupervision, shouldKickoffMigration } = await import('./topology-reconcile')
    if (shouldKickoffMigration()) {
      void reconcileSupervision().catch((error) => {
        console.error(`podium: topology reconcile failed: ${(error as Error).message}`)
      })
    }
  }
  // Parent-death watch (POD-1228). This is the process Podium Desktop spawns as
  // its sidecar, and the shell's own exit handlers only run on a deliberate quit:
  // a GUI crash or SIGKILL leaves us reparented and still holding the fixed
  // hook-ingest port, which is what breaks the NEXT launch. No-op unsupervised.
  const { watchSupervisor } = await import('@podium/runtime/supervisor')
  stopSupervisorWatch = watchSupervisor(() => shutdown('supervising shell exited'))
  if (await finishIfStopped()) return
  await new Promise(() => {})
}

export async function main(
  loadHost: () => Promise<HostModules>,
  runtime: CliRuntimeOptions = {},
): Promise<void> {
  let selection: ReturnType<typeof selectInstance>
  try {
    selection = selectInstance(process.argv.slice(2), process.env)
  } catch (error) {
    console.error(`podium: ${(error as Error).message}`)
    process.exitCode = 2
    return
  }
  process.env.PODIUM_INSTANCE = selection.instanceId
  const argv = selection.argv

  // Diagnostics must survive the exact failure this claim protects against: a foreign,
  // damaged, or non-empty unmarked root. They also exit before compiled initialization,
  // which claims and initializes that root. Top-level help deliberately uses
  // the state-free core command list; feature-decorated discovery is not worth making a
  // broken installation's help unavailable.
  const informational = resolveStateFreeInformationalPlan(argv)
  if (informational?.kind === 'version') {
    console.log(versionText())
    return
  }
  if (informational?.kind === 'help') {
    console.log(helpText())
    return
  }

  // GIT'S CREDENTIAL HELPER IN A CLOUD SANDBOX (POD-9341): git runs it for every login and reads its
  // stdout, so it answers before anything here claims state, migrates a config or logs.
  if (argv[0] === 'git-credential') {
    const { gitCredentialMain } = await import('./git-credential-cli')
    process.exitCode = await gitCredentialMain(argv.slice(1))
    return
  }

  // The immutable shell calls its bundled CLI once, before launching an installed
  // supervisor. This must precede state claiming, config migrations and all identity
  // initialization: payload delivery has no authority to change those records.
  if (argv[0] === '--desktop-payload-startup') {
    const { DesktopPayloadStartupRequest, prepareDesktopPayloadStartup } = await import(
      '@podium/runtime/desktop-payload-startup'
    )
    const { canonicalInstallationPath } = await import('@podium/runtime/installation-lease')
    const request = DesktopPayloadStartupRequest.parse(
      JSON.parse(process.env.PODIUM_DESKTOP_PAYLOAD_STARTUP ?? 'null'),
    )
    if (argv.length !== 1) throw new Error('invalid desktop payload startup invocation')
    const installDir = canonicalInstallationPath(request.installDir)
    const result = await prepareDesktopPayloadStartup(request, {
      installDir,
      metadataDir: `${installDir}.lifecycle`,
      exclusive: request.exclusive,
    })
    console.log(JSON.stringify(result))
    return
  }

  // Claim the selected state root before ANY shared CLI bootstrap can populate it.
  // In particular, a packaged `podium-<instance> channel ...` invocation configures
  // detached file logging before dispatch; if logging creates logs/ first, the channel
  // write sees a non-empty unmarked named root and correctly refuses to adopt it.
  let deferLegacyConfig = false
  try {
    const claimed = claimInstanceStateRoot({ instanceId: selection.instanceId })
    if (claimed.version === 1) {
      const initialPlan = resolvePlan(loadConfig(), argv, process.env, Boolean(process.stdin.isTTY))
      deferLegacyConfig =
        (initialPlan.kind === 'in-process' &&
          initialPlan.roles.daemon &&
          !initialPlan.roles.server) ||
        (initialPlan.kind === 'parent' && initialPlan.includeDaemon && !initialPlan.includeServer)
    }
  } catch (error) {
    console.error(`podium: ${(error as Error).message}`)
    process.exitCode = 2
    return
  }
  // The POSIX installed launcher selects the retained known-good CLI for this
  // branch. Run before materialization or loading any candidate host modules.
  if (
    process.env.PODIUM_LEGACY_DAEMON_GUARD === 'guard' &&
    argv[0] === 'daemon' &&
    process.env.PODIUM_UNDER_PARENT !== '1'
  ) {
    const { runLegacyDaemonGuard } = await import('@podium/runtime/legacy-daemon-update')
    process.exitCode = await runLegacyDaemonGuard({
      installDir: process.env.PODIUM_HOME!,
      stateDir: stateDir(),
      argv,
    })
    return
  }
  await runtime.afterInstanceStateClaim?.()

  // ONE-SHOT CONFIG MIGRATIONS, before anything reads the config (POD-333).
  //
  // Here rather than in `loadConfig` because the loader runs in every process —
  // server, daemon, each CLI invocation — and a loader that wrote would
  // have all of them racing to save the same result on every boot. This is the
  // one invocation a human ran, and it runs AFTER selectInstance so a named
  // instance migrates its own file rather than the default one's.
  //
  // Everything downstream (including a config the migration did not persist,
  // because the file was corrupt or read-only) still sees the migrated SHAPE:
  // `loadConfig` migrates in memory regardless. The write is an optimisation and
  // a courtesy to anyone reading config.json by hand, not a correctness step.
  const { migrateConfigFile } = await import('@podium/runtime/config')
  let startupConfigCommitted = false
  let pendingDaemonConfig: PodiumConfig | undefined
  const commitStartupConfig = (): void => {
    if (startupConfigCommitted) return
    const migrations = migrateConfigFile()
    if (migrations.length > 0) {
      console.error(`[podium] config upgraded: ${migrations.join('; ')}`)
    }
    if (pendingDaemonConfig) saveConfig(pendingDaemonConfig)
    startupConfigCommitted = true
  }
  if (!deferLegacyConfig) commitStartupConfig()

  if (shouldInferLocalSetupDefault(runtime, process.env, argv)) {
    const { applyLocalSetupDefault } = await import('@podium/runtime/setup')
    applyLocalSetupDefault()
  }
  let config = loadConfig()

  // Logging sinks, then the crash net BEFORE anything else (mirror
  // packages/runtime/src/boot.ts, audit P0-1). The crash net reports through the
  // logger, so a sink has to exist first or a survived crash goes nowhere.
  //
  // Role `cli` and `warn` by default: most invocations of this binary are a
  // human running one command, and their output is the command's own, not the
  // logger's. A long-lived component re-configures below once the plan says
  // which one it is — configureProcessLogging replaces rather than stacks.
  //
  // The parent's `PODIUM_LOGGING_MODE` is deliberately NOT honoured here: it is
  // addressed to the server and daemon it spawns, and env reaches every
  // descendant, so an agent's `podium issue …` under the daemon would otherwise
  // take the journald sink and print NDJSON onto the stdout its caller parses.
  // The component that IS the addressee re-configures below from `logSinkMode`,
  // which does honour it.
  const { configureProcessLogging } = await import('@podium/runtime/logging')
  configureProcessLogging({
    role: 'cli',
    defaultLevel: 'warn',
    mode: resolveLoggingMode(process.env, { honourParentDeclaration: false }),
  })
  const { installProcessSafetyNet } = await import('@podium/runtime/process-safety')
  installProcessSafetyNet('podium')

  let plan = resolvePlan(config, argv, process.env, Boolean(process.stdin.isTTY))
  // A direct remote daemon launch still needs a supervisor to own pairing and the key.
  if (
    plan.kind === 'in-process' &&
    plan.modePlan.mode === 'daemon' &&
    !plan.localDaemon &&
    process.env.PODIUM_UNDER_PARENT !== '1'
  ) {
    if (!plan.modePlan.serverUrl) throw new Error('daemon mode needs a server URL')
    config = {
      ...config,
      mode: 'daemon',
      serverUrl: plan.modePlan.serverUrl,
      ...(plan.modePlan.pairCode ? { pairCode: plan.modePlan.pairCode } : {}),
    }
    if (deferLegacyConfig) pendingDaemonConfig = config
    else saveConfig(config)
    plan = {
      kind: 'parent',
      port: plan.port,
      includeDaemon: true,
      includeServer: false,
      takeover: plan.takeover,
    }
  }

  // The shell's lease spans its launch/respawn boundary. Runtime leases additionally
  // cover headless parents, replacement parents, children and direct updaters.
  // These are shared leases: explicit takeover and the existing updater still own
  // their normal lifecycle. Only the lower-priority startup fallback needs exclusive.
  if (process.env.PODIUM_HOME && ['parent', 'in-process', 'update'].includes(plan.kind)) {
    const { acquireRuntimeInstallationLease, registerInstallationStateRoot } = await import(
      '@podium/runtime/installation-lease'
    )
    const usage = acquireRuntimeInstallationLease(process.env.PODIUM_HOME)
    if (usage) {
      try {
        registerInstallationStateRoot(usage, stateDir())
      } catch {
        // Registry damage disables the lower-priority startup source. Keep the
        // usage lease and let this instance's existing lifecycle/update owner boot.
        console.error(
          'installation state-root registry unavailable; bundled startup replacement will defer',
        )
      }
      process.once('exit', () => usage.release())
    }
  }

  switch (plan.kind) {
    case 'help': {
      console.log(helpText(await resolveCliFeatures(config, process.env)))
      return
    }
    case 'version': {
      console.log(versionText())
      return
    }
    case 'approval-request': {
      const { resolveAgentRelay } = await import('@podium/runtime/config')
      const { requestApproval } = await import('./approval-cli')
      try {
        // BLOCKS until the operator decides (or the wait budget runs out) — the
        // command finishing IS how the agent learns the answer.
        const { text, exitCode } = await requestApproval(resolveAgentRelay()!, plan.op)
        ;(exitCode === 0 ? console.log : console.error)(text)
        if (exitCode !== 0) process.exit(exitCode)
      } catch (e) {
        console.error(`podium: approval request failed — ${(e as Error).message}`)
        process.exit(1)
      }
      return
    }
    case 'approval-status': {
      const { resolveAgentRelay } = await import('@podium/runtime/config')
      const { approvalStatus } = await import('./approval-cli')
      try {
        console.log(await approvalStatus(resolveAgentRelay()!, plan.id))
      } catch (e) {
        console.error(`podium: ${(e as Error).message}`)
        process.exit(1)
      }
      return
    }
    case 'update': {
      const { runUpdate } = await import('./podium-update')
      await runUpdate(
        plan.feedOverride
          ? { channel: plan.channel, feedOverride: plan.feedOverride }
          : { channel: plan.channel },
      )
      return
    }
    case 'repair-payload': {
      const { runPayloadRepair } = await import('./payload-repair')
      try {
        await runPayloadRepair({
          serverUrl: plan.serverUrl,
          pairedDaemon: plan.pairedDaemon,
        })
      } catch (error) {
        console.error(`podium: payload repair failed — ${(error as Error).message}`)
        process.exit(1)
      }
      return
    }
    case 'update-key': {
      const { updateKeyCliMain } = await import('./update-key-cli')
      const code = updateKeyCliMain(plan.args)
      if (code !== 0) process.exit(code)
      return
    }
    case 'channel': {
      const { applyChannel } = await import('./cli-channel')
      try {
        const { channel } = applyChannel(plan.target)
        console.log(`podium update channel: ${channel}`)
      } catch (e) {
        console.error((e as Error).message)
        process.exit(2)
      }
      return
    }
    // `podium telemetry <command>`: telemetry consent + audit.
    case 'telemetry': {
      const { telemetryCliMain } = await import('./telemetry-cli')
      const code = telemetryCliMain(plan.args)
      if (code !== 0) process.exit(code)
      return
    }
    case 'tunnel': {
      const { tunnelCliMain } = await import('./tunnel-cli')
      const code = tunnelCliMain(plan.args)
      if (code !== 0) process.exit(code)
      return
    }
    case 'quota': {
      const { quotaCliMain } = await import('./quota-cli')
      await quotaCliMain(plan.args)
      return
    }
    case 'profile': {
      const { profileCliMain } = await import('./profile-cli')
      await profileCliMain(plan.args)
      return
    }
    // `podium machine [list|show]`: the fleet read behind every placement decision.
    case 'machine': {
      const { machineCliMain } = await import('./machine-cli')
      await machineCliMain(plan.args)
      return
    }
    case 'join-config': {
      const { applyJoinToken, readJoinToken } = await import('./cli-join')
      try {
        const { name, warning } = await applyJoinToken(await readJoinToken(plan.token))
        console.log(`podium configured to join as "${name}"`)
        if (warning) console.warn(`\nWarning: ${warning}`)
      } catch (e) {
        console.error(`invalid join token: ${(e as Error).message}`)
        process.exit(2)
      }
      return
    }
    case 'machine-key': {
      const { ensureMachinePublicKey } = await import('@podium/runtime/setup-enrollment')
      console.log(ensureMachinePublicKey())
      return
    }
    case 'vault': {
      const { vaultCliMain } = await import('./vault-cli')
      await vaultCliMain(plan.args)
      return
    }
    case 'instance': {
      const { instanceCliMain } = await import('./instance-cli')
      const code = instanceCliMain(plan.args)
      if (code !== 0) process.exitCode = code
      return
    }
    case 'move-recover': {
      const { recoverMove } = await import('./cli-doctor')
      try {
        console.log(await recoverMove(plan.stayHere === true))
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException
        console.error(
          code === 'ENOENT' || code === 'ECONNREFUSED'
            ? 'Run this as the account running the original server in move recovery mode.'
            : message,
        )
        process.exitCode = 1
      }
      return
    }
    case 'set-server': {
      const { applyServerUrl, fetchTargetAppUrl, fetchTargetServerIdentity } = await import(
        '@podium/runtime/setup'
      )
      try {
        // Re-point the UI origin with the server URL (PDM-34): a rotated URL can be a
        // different deployment, and the previous one's app host would then be wrong.
        // The identity probe is the same idea for POD-4533: an explicit re-point
        // adopts what the new server claims, so the locator rescue stays armed.
        const [uiUrl, identity] = await Promise.all([
          fetchTargetAppUrl(plan.target),
          fetchTargetServerIdentity(plan.target),
        ])
        const res = applyServerUrl(plan.target, uiUrl, identity)
        console.log(`podium server URL set to ${res.serverUrl}`)
        if (res.warning) console.warn(`\nWarning: ${res.warning}`)
        console.log('Restart the daemon to apply (e.g. `podium stop && podium`).')
      } catch (e) {
        console.error((e as Error).message)
        process.exit(2)
      }
      return
    }
    case 'server-transfer-promote': {
      const { startServerUntilServing } = await import('@podium/runtime/parent-control')
      try {
        let last = ''
        await startServerUntilServing((start) => {
          const line = start.error
            ? `The server ended before it served: ${start.error}`
            : `The server is starting${start.step ? ` (last step: ${start.step})` : ''}`
          if (line !== last) console.log(line)
          last = line
        })
      } catch (error) {
        console.error((error as Error).message)
        process.exit(2)
      }
      return
    }
    case 'server-transfer-retire-daemon': {
      const { requestParentTopology } = await import('@podium/runtime/parent-control')
      await requestParentTopology({ children: ['server'], health: 'none' })
      return
    }
    case 'parent': {
      claimInstanceStateRoot({ instanceId: resolveInstanceId() })
      const parentLogging = configureProcessLogging({ role: 'parent' })
      const { rescueOpencodeStoresAtStart } = await import('@podium/runtime/parent-process')
      rescueOpencodeStoresAtStart()
      // LEGACY(remove-after: 2027-06): a server that moved here under Podium 0.4.0.
      const { finishOldPromotion } = await import('@podium/runtime/old-server-move')
      if (finishOldPromotion(stateDir())) config = loadConfig()
      const { liveRecord, registerProcess } = await import('@podium/runtime/run-registry')
      const { ParentProcess, PARENT_SUCCESSOR_ENV } = await import('@podium/runtime/parent-process')
      const { createParentUpdateSwap } = await import('@podium/runtime/parent-update-swap')
      const { resolveInstallDir } = await import('@podium/runtime/config')
      const { fileURLToPath } = await import('node:url')
      const cliPath = fileURLToPath(new URL('../../../scripts/cli.ts', import.meta.url))
      // A compiled binary's modules live under /$bunfs/ on POSIX and B:/~BUN/ on Windows,
      // where import.meta.url spells it file:///B:/%7EBUN/root/… (Bun 1.4.2).
      const compiled = /\/\$bunfs\/|\/(?:~|%7E)BUN\//i.test(import.meta.url)
      const supervisorState = loadSupervisorState(stateDir())
      let topologyConfig = config
      if (config.workspaceId && supervisorState.workspaceId !== config.workspaceId) {
        supervisorState.workspaceId = config.workspaceId
        saveSupervisorState(stateDir(), supervisorState)
      }
      const targetRecovery = targetTransferRecovery(supervisorState, config)
      let configuredAssignment = reconcileSupervisorAssignment(supervisorState, config)
      supervisorState.assignment = configuredAssignment
      saveSupervisorState(stateDir(), supervisorState)
      /**
       * WHICH INCARNATION OF THIS MACHINE'S PARENT THIS PROCESS IS (POD-3752).
       * Claimed once, here, before anything can speak for the machine: it rides
       * in the supervisor hello, and the server refuses one that is older than
       * the incarnation already attached. Claimed even when this process never
       * attaches (no server, no credential yet) so the counter cannot repeat.
       */
      const supervisorGeneration = claimSupervisorGeneration(supervisorState, stateDir())
      let runningAssignment = effectiveAssignment({
        configured: configuredAssignment,
        agentExecutionLockout: config.agentExecutionLockout,
      })
      const children: Array<'server' | 'daemon'> = [
        ...(runningAssignment.server ? (['server'] as const) : []),
        ...(runningAssignment.agentExecution || targetRecovery ? (['daemon'] as const) : []),
      ]
      /**
       * A SUCCESSOR is a parent spawned by a live predecessor during
       * self-handover. It must not touch the `parent` pidfile on the way up:
       * `registerProcess` reclaims, reclaim SIGTERMs the holder, and the holder
       * is the parent still supervising the serving stack and still owed the
       * decision about when to exit (POD-2505 review finding 1). It claims the
       * role only once its own health gate passes — see `claimRole` below.
       */
      const isSuccessor = process.env[PARENT_SUCCESSOR_ENV] === '1'
      const installDir = resolveInstallDir(process.env)
      const appVersion = process.env.PODIUM_APP_VERSION ?? 'dev'
      /**
       * WHAT THE CHILDREN MEASURE, decided here and stated to them (loop
       * profile levels design §3.3), the way `PODIUM_LOGGING_MODE` is.
       *
       * A server and a daemon that resolved this for themselves could disagree
       * — they read the same config today, but a child spawned across a config
       * write, or one whose env a supervisor has edited, would not — and a pair
       * of loop records at two different levels is worse than none, because
       * nothing in the records says they are not comparable. So the parent
       * resolves once and both children are told.
       */
      const loopProfile = resolveLoopProfileLevel(config, process.env)
      const runningDigest = installedArtifactDigest(installDir)
      const runtimeDir = join(stateDir(), 'runtime')
      const pendingUpdate = readMachineUpdateJournal(runtimeDir)
      let updateControl: Awaited<ReturnType<typeof startMachineUpdateControl>> | undefined
      let supervisorConnection: ReturnType<typeof createMachineSupervisorConnection> | undefined
      const parent = new ParentProcess({
        port: plan.port,
        children,
        daemonLocal: runningAssignment.server && !targetRecovery,
        onEnrollment: (confirmed) => {
          const persisted = loadSupervisorState(stateDir())
          Object.assign(supervisorState, persisted)
          if (!persisted.token) delete supervisorState.token
          if (confirmed) supervisorConnection?.reconfigure()
        },
        onTopology: (desired) => {
          // A topology request follows another process's config write (a server move's
          // promotion), which a cached read can miss for up to a quarter second: reconciling
          // against the old mode would take the move for a new setup and drop its credential.
          forgetConfig()
          topologyConfig = loadConfig()
          const reconciled = loadSupervisorState(stateDir())
          configuredAssignment = reconcileSupervisorAssignment(reconciled, topologyConfig)
          // Take the reconciled state whole: a role change can drop a credential, and
          // this process's copy must not write it back (POD-5983).
          const held: Partial<typeof supervisorState> = supervisorState
          for (const key of Object.keys(held) as Array<keyof typeof held>)
            if (!(key in reconciled)) delete held[key]
          Object.assign(supervisorState, reconciled)
          supervisorState.assignment = configuredAssignment
          saveSupervisorState(stateDir(), supervisorState)
          runningAssignment = {
            server: desired.includes('server'),
            agentExecution: desired.includes('daemon'),
          }
          supervisorConnection?.reconfigure()
        },
        runningIdentity: { version: appVersion, digest: runningDigest },
        supervisorGeneration,
        // What every child is told on its line at spawn (POD-3761); the
        // generation it carries is the incarnation number claimed above.
        identity: () => ({
          ...(supervisorState.machineId ? { machineId: supervisorState.machineId } : {}),
          assignment: configuredAssignment,
        }),
        releaseHadMigrations: pendingUpdate?.prepared?.releaseHadMigrations,
        updateGrantId: pendingUpdate?.grant.grantId,
        childEnv: () => ({
          [LOOP_PROFILE_ENV]: loopProfile.level,
          // The sampler's period, which is a JSC option read once at VM start,
          // so a child can only be given it HERE — nothing it does to its own
          // environment afterwards can change it (POD-3834).
          ...profileSamplerEnv(),
          PODIUM_MACHINE_UPDATE_OWNER: 'supervisor',
          PODIUM_SUPERVISOR_MACHINE_ID: supervisorState.machineId,
          PODIUM_SUPERVISOR_SERVICE_ASSIGNMENT: JSON.stringify(configuredAssignment),
          // An absent credential must clear any enclosing runtime's environment.
          PODIUM_SUPERVISOR_MACHINE_TOKEN: supervisorState.token,
          PODIUM_SUPERVISOR_UPDATE_PUBKEY: supervisorState.updatePubkey,
        }),
        onSnapshot: () => supervisorConnection?.report(),
        // POD-3765: from the moment a successor is spawned until the handover
        // is abandoned, this process says nothing to the coordinator — the
        // socket is closed and the dialer stops. `reconfigure()` is what brings
        // it back, and it renews the handshake rather than reusing a socket the
        // server may already have refused as a superseded incarnation.
        cedeFleetSocket: () => supervisorConnection?.close(),
        daemonStartGate: () => {
          const link = supervisorConnection?.linkState() ?? { accepted: false }
          return link.accepted
            ? { open: true }
            : {
                open: false,
                ...(link.refused ? { refused: link.refused } : {}),
                ...(link.waiting ? { waiting: link.waiting } : {}),
              }
        },
        resumeFleetSocket: () => supervisorConnection?.reconfigure(),
        finalizePendingGrant: (expectedVersion) =>
          finalizePendingGrant(join(stateDir(), 'runtime'), expectedVersion),
        env: {
          ...process.env,
          ...(compiled
            ? {}
            : {
                PODIUM_PARENT_BIN: process.execPath,
                PODIUM_PARENT_CLI: cliPath,
              }),
        },
        // Disposition 11: schema-gate → verified fetch → swap → VERSION re-read
        // run HERE, in the parent, not in the server that is about to be replaced.
        performUpdateSwap: (target, opts) =>
          createParentUpdateSwap({
            installDir,
            ...(opts.pinnedPubkey ? { pinnedPubkey: opts.pinnedPubkey } : {}),
            ...(opts.publisherPubkey ? { publisherPubkey: opts.publisherPubkey } : {}),
          })(target as Parameters<ReturnType<typeof createParentUpdateSwap>>[0]),
        claimRole: isSuccessor
          ? async () => {
              await registerProcess('parent', {
                mode: resolveRunRecordMode(process.env),
                port: plan.port,
                reclaimExisting: false,
              })
            }
          : undefined,
        /**
         * A failed handover leaves this parent supervising under a pidfile the
         * dead successor took with it (POD-2721). Write it back.
         *
         * `reclaimExisting: false` for the same reason the successor's claim
         * uses it, arrived at from the other side: there is no live holder to
         * reclaim — the successor has already been SIGTERMed and waited for by
         * `abortHandover` — and a reclaim would only offer to SIGTERM whatever
         * process happens to hold that pid now.
         */
        reclaimUpdateControl: () => updateControl?.publish(),
        reclaimRole: async () => {
          await registerProcess('parent', {
            mode: resolveRunRecordMode(process.env),
            port: plan.port,
            reclaimExisting: false,
          })
        },
        onExit: async () => {
          supervisorConnection?.close()
          await updateControl?.close()
          await parentLogging.close().catch(() => {})
        },
        reportSuccessorPid: (pid) => {
          const destination = process.env.PODIUM_DESKTOP_SUCCESSOR_FILE
          if (destination) {
            const temporary = `${destination}.${process.pid}.tmp`
            try {
              writeFileSync(temporary, `${pid}\n`, { mode: 0o600 })
              renameSync(temporary, destination)
            } catch (error) {
              console.error(
                `[podium parent] could not report successor pid: ${(error as Error).message}`,
              )
            }
          }
          console.error(`[podium parent] successor pid ${pid}`)
        },
      })
      /**
       * BEFORE anything else that can block, and long before the first child
       * exists. Graceful termination must drain every child; the default signal
       * action cannot do that, and SIGKILL cannot reap children (review finding 18).
       */
      parent.installSignalHandlers()
      if (!isSuccessor) {
        if (!plan.takeover) {
          const holder = liveRecord('parent')
          if (holder) {
            console.error(alreadyRunningMessage('parent', holder))
            process.exit(1)
          }
        }
        try {
          await registerProcess('parent', {
            mode: resolveRunRecordMode(process.env),
            port: plan.port,
          })
        } catch (error) {
          console.error((error as Error).message)
          process.exit(1)
        }
      }
      const desktopManaged = process.env.PODIUM_DESKTOP_SUPERVISED === '1'
      const installedPayload = compiled || process.env.PODIUM_HOME !== undefined
      // The supervisor's report stands for the machine (presence `supervisor`), so it names
      // what this machine's daemon does in a server move: take the package, and take over the
      // key to the stored credentials (apps/daemon/src/build-report.ts lists the same two).
      const deliveryCaps = [
        SERVER_MOVE_CAPABILITY,
        SERVER_MOVE_VAULT_KEY_CAPABILITY,
        ...(installedPayload ? ['update.delivery.feed'] : []),
      ]
      const machineServerUrl = (): string => {
        // Remote endpoint commits may happen in the daemon while the parent remains live.
        // Resolve again on every dial, including after the old coordinator retires.
        const current = deferLegacyConfig && !startupConfigCommitted ? config : loadConfig()
        const endpoint = runningAssignment.server ? localServerWsUrl(plan.port) : current.serverUrl
        if (!endpoint) throw new Error('machine supervisor has no coordinating server URL')
        return endpoint
      }
      const nativeAdapter = desktopManaged
        ? new NativeMachineUpdateAdapter({
            runtimeDir,
            version: process.env.PODIUM_DESKTOP_VERSION ?? appVersion,
            digest: process.env.PODIUM_DESKTOP_ARTIFACT_DIGEST || undefined,
          })
        : undefined
      const payloadAdapter = createHeadlessMachineUpdateAdapter({
        installDir,
        runningVersion: appVersion,
        runningDigest,
        caps: deliveryCaps,
        pinnedPubkey: () => supervisorState.updatePubkey,
        restart: async (grant, prepared) => {
          parent.setUpdateMigrationKnowledge(prepared.releaseHadMigrations, grant.grantId)
          await parent.handover(grant.target.version)
        },
      })
      const updateRunner = new MachineUpdateExecutor({
        runtimeDir,
        adapter: nativeAdapter
          ? withNativeMachineUpdates(payloadAdapter, nativeAdapter)
          : payloadAdapter,
        report: (status) => supervisorConnection?.send(status),
        activationClear: () => parent.controlSettled(),
        log: (phase, fields) => console.error('[machine update]', phase, JSON.stringify(fields)),
      })
      parent.setUpdateReporter(
        (failure, version) => updateRunner.reportFailure(failure, version),
        (reason) => updateRunner.reportDaemonRefusal(reason),
      )
      await updateRunner.recoverBeforeBoot()
      supervisorConnection = createMachineSupervisorConnection({
        serverUrl: machineServerUrl,
        // Every `/machine` dial asks the server's live directory first (POD-9105).
        liveDirectory: true,
        stateDir: stateDir(),
        state: supervisorState,
        workspaceId: () => loadConfig().workspaceId ?? supervisorState.workspaceId,
        ...(config.pairCode ? { pairCode: config.pairCode } : {}),
        build: {
          appVersion,
          wireSchemaDigest: wireSchemaDigest(),
          installKind: installedPayload ? 'installed' : 'source',
          supervisorGeneration,
        },
        deliveryCaps,
        // This callback is reached only by an explicit informational request.
        // Do not call it from onGrant, reconnect/replay, or the update executor.
        onSpaceCheck: async ({ target }) => {
          const { previewUpdateSpace } = await import('@podium/runtime/update-space')
          return previewUpdateSpace(target, {
            installDir,
            stateDir: stateDir(),
            hostsServer: runningAssignment.server,
            source: !installedPayload,
          })
        },
        report: () =>
          machineServiceReport({
            snap: parent.snapshot(),
            topology: machineTopologyReport(),
            assignment: configuredAssignment,
            running: runningAssignment,
            agentExecutionLockout: config.agentExecutionLockout,
            crashOwner: desktopManaged ? 'desktop' : (config.persistence ?? 'foreground'),
          }),
        acceptAssignment: () => {
          // The transfer writer can commit before its topology request arrives.
          // Do not let the old coordinator overwrite that durable assignment.
          forgetConfig()
          const current = loadConfig()
          return (
            current.mode === topologyConfig.mode && current.serverUrl === topologyConfig.serverUrl
          )
        },
        onAssignment: (assignment) => {
          configuredAssignment = reconcileSupervisorAssignment(
            { ...supervisorState, assignment },
            topologyConfig,
          )
          supervisorState.assignment = configuredAssignment
          saveSupervisorState(stateDir(), supervisorState)
        },
        onGrant: (grant, authority) => {
          void updateRunner
            .accept(grant, true, false, authority)
            .catch((error) => updateRunner.reportGrantRefusal(grant, error))
        },
        onConnected: () => updateRunner.replay(),
        onPaired: () => {
          if (!config.pairCode) return
          try {
            consumePairCode(config.pairCode)
          } catch {}
        },
      })
      supervisorConnection.start()
      if (deferLegacyConfig) {
        // A legacy remote runtime must be admitted before its configuration is
        // upgraded or children start. A refused candidate remains restartable
        // by the retained release with its original startup files.
        if (!(await supervisorConnection.waitUntilConnected(null))) {
          const { DAEMON_BLOCKED_EXIT_CODE } = await import('@podium/runtime/connectivity')
          await supervisorConnection.close()
          process.exit(DAEMON_BLOCKED_EXIT_CODE)
        }
        commitStartupConfig()
      } else if (!supervisorState.token && config.pairCode && !children.includes('server')) {
        await supervisorConnection.waitUntilConnected()
      }
      console.log(`podium parent up — supervising ${children.join(' + ')} on :${plan.port}`)
      if (
        pendingUpdate &&
        !pendingUpdate.grant.target.native &&
        ['activating', 'restarting'].includes(pendingUpdate.phase) &&
        (appVersion !== pendingUpdate.grant.target.version ||
          runningDigest !== pendingUpdate.prepared?.digest)
      ) {
        await updateRunner.confirmBoot(true)
      }
      const { startParentWithUpdateConfirmation } = await import('./parent-boot-confirmation')
      try {
        await startParentWithUpdateConfirmation(parent, updateRunner, async () => {
          const control = await startMachineUpdateControl(
            runtimeDir,
            updateRunner,
            nativeAdapter,
            parent.bootHealthSignal,
          )
          if (parent.bootHealthSignal.aborted) await control.close()
          else updateControl = control
        })
      } catch (error) {
        // A rejection of `main` ends the process. With children running that would take the
        // whole machine down for a step after the boot, so only a boot that started nothing
        // may do it.
        const { children: started } = parent.snapshot()
        if (started.server.status === 'stopped' && started.daemon.status === 'stopped') throw error
        console.error('podium parent: a step after the boot failed (surviving):', error)
      }
      // A parent that is stopping, or has handed over, no longer owns this start. What follows
      // manages the unit systemd may be stopping right now (POD-9232).
      if (parent.bootHealthSignal.aborted) return
      const { serveOldAddressWithoutDaemon } = await import('./parent-old-address')
      await serveOldAddressWithoutDaemon(children)
      // Health-gated unit retirement: only the NEW parent proving healthy may
      // shed leftover units. A failed gate aborts onto the still-armed legacy set.
      // Skip when this parent is not a managed install (foreground tests, desktop).
      if (config.persistence === 'systemd' || config.persistence === 'detached') {
        try {
          const { reconcileSupervision } = await import('./topology-reconcile')
          // A daemon command may have promoted itself to a parent while still
          // running inside a legacy unit. Its health cannot authorize retirement
          // of that unit: the canonical service must start and prove its own health.
          const canonicalParent = machineTopologyReport().parentUnit === 'active'
          await reconcileSupervision({
            signal: parent.bootHealthSignal,
            ...(config.persistence !== 'systemd' || canonicalParent
              ? {
                  parentHealthy: () => parent.isBootHealthy(),
                  ...(parent.isBootHealthy() ? {} : { healthTimeoutMs: 0 }),
                }
              : {}),
          })
        } catch (error) {
          console.error(`podium: topology reconcile failed: ${(error as Error).message}`)
        }
      }
      return
    }
    case 'repair-config': {
      // Never destructive — the broken file is renamed, not deleted (#21).
      const { repairConfig } = await import('./cli-setup')
      const r = repairConfig()
      if (r.state === 'ok') {
        console.log('config.json is valid — nothing to repair.')
      } else if (r.state === 'missing') {
        console.log('No config.json yet — run `podium setup` to configure this box.')
      } else {
        console.log(`Backed up the invalid config to ${r.backupPath}`)
        if (r.error) console.log(`(it failed to parse: ${r.error})`)
        console.log('Run `podium setup` to configure this box fresh.')
      }
      return
    }
    case 'install-finish': {
      const { parseInstallFinishArgs, runInstallFinish } = await import('./install-finish')
      const parsed = parseInstallFinishArgs(plan.argv, process.env)
      if ('error' in parsed) {
        console.error(parsed.error)
        process.exit(2)
      }
      const { clackIO } = await import('./setup-ui')
      try {
        await runInstallFinish(clackIO(), parsed)
      } catch (e) {
        // install.sh reports a non-zero exit as a failed install, which is what this is.
        console.error(`podium install-finish failed: ${(e as Error).message}`)
        process.exit(1)
      }
      return
    }
    case 'join-setup': {
      const { runJoinSetup } = await import('./cli-setup')
      try {
        const { name, warning, result } = await runJoinSetup(
          plan.token,
          plan.persistence,
          plan.port,
        )
        console.log(`podium joined as "${name}".`)
        console.log(result.message)
        if (warning) console.warn(`\nWarning: ${warning}`)
      } catch (e) {
        console.error(`podium setup --join failed: ${(e as Error).message}`)
        process.exit(2)
      }
      return
    }
    // `podium issue <command>`: drive the native issue tracker over the running server's API.
    case 'issue': {
      const { issueCliMain } = await import('./issue-cli')
      await issueCliMain(plan.args)
      return
    }
    // `podium command <show|cancel|list>`: a machine command's status (POD-8015).
    case 'command': {
      const { commandCliMain } = await import('./command-cli')
      await commandCliMain(plan.args)
      return
    }
    // `podium session <command>`: submit real turns to exact sessions through the
    // operator tRPC surface or the current agent's capability-scoped daemon relay.
    case 'session': {
      const { sessionCliMain } = await import('./session-cli')
      await sessionCliMain(plan.args)
      return
    }
    // `podium mail <command>`: the unified messaging surface (#237).
    case 'offer': {
      const { offerCliMain } = await import('./offer-cli')
      await offerCliMain(plan.args)
      return
    }
    // `podium concertmaster <command>`: a Concertmaster session's curated chat
    // and ask list (POD-7211).
    case 'concertmaster': {
      const { concertmasterCliMain } = await import('./concertmaster-cli')
      await concertmasterCliMain(plan.args)
      return
    }
    // `podium desktop <command>`: a Concertmaster session's own desktop (POD-7526).
    case 'desktop': {
      const { desktopCliMain } = await import('./desktop-cli')
      await desktopCliMain(plan.args)
      return
    }
    // `podium memory <command>`: the calling session's person's memory (POD-7746).
    case 'memory': {
      const { memoryCliMain } = await import('./memory-cli')
      await memoryCliMain(plan.args)
      return
    }
    case 'mail': {
      const { mailCliMain } = await import('./mail-cli')
      await mailCliMain(plan.args)
      return
    }
    // `podium agent <command>`: cross-harness subagent spawn + bounded await
    // (#237).
    case 'agent': {
      const { agentCliMain } = await import('./agent-cli')
      await agentCliMain(plan.args)
      return
    }
    // `podium auth <command>`: the operator's own credential — mint/inspect/revoke the
    // session the direct CLI carries on a password-protected instance [POD-1376].
    case 'auth': {
      const { authCliMain } = await import('./auth-cli')
      try {
        // `auth login` waits for a person; Ctrl-C ends the wait with nothing saved.
        const cancelled =
          plan.args[0] === 'login'
            ? new Promise<void>((resolve) => process.once('SIGINT', () => resolve()))
            : undefined
        await authCliMain(
          plan.args,
          {
            print: (line) => console.log(line),
            printErr: (line) => console.error(line),
          },
          undefined,
          undefined,
          undefined,
          cancelled ? { cancelled } : {},
        )
      } catch (err) {
        console.error(`podium auth: ${err instanceof Error ? err.message : String(err)}`)
        process.exitCode = 1
      }
      return
    }
    // `podium worktree [path]`: agent declares the worktree it's working in.
    case 'worktree': {
      const { worktreeCliMain } = await import('./worktree-cli')
      await worktreeCliMain(plan.args)
      return
    }
    // `podium workspace fetch/clean`: lazy cross-machine workspace peek [POD-658].
    case 'workspace': {
      const { workspaceCliMain } = await import('./workspace-cli')
      await workspaceCliMain(plan.args)
      return
    }
    // `podium workflow <command>`: manage definitions and report/advance the
    // exact workflow revision pinned to this agent session.
    case 'workflow': {
      const { workflowCliMain } = await import('./workflow-cli')
      await workflowCliMain(plan.args)
      return
    }
    // `podium interactions <command>` (POD-2020): the blocking asks a session
    // is stopped on, listed and answered WITHOUT attaching a terminal — which is
    // the whole point of the PendingInteraction aggregate (spec §4).
    case 'interactions': {
      const { interactionsCliMain } = await import('./interactions-cli')
      await interactionsCliMain(plan.args)
      return
    }
    // `podium lock <command>`: advisory named lease locks.
    case 'lock': {
      const { lockCliMain } = await import('./lock-cli')
      await lockCliMain(plan.args)
      return
    }
    // `podium merge-lock <command>`: the merge:<branch> sugar over the same locks.
    case 'merge-lock': {
      const { mergeLockCliMain } = await import('./lock-cli')
      await mergeLockCliMain(plan.args)
      return
    }
    // `podium perf <command>`: the event-loop instrument's reader — level, the
    // minute files, and an on-demand CPU profile.
    case 'perf': {
      const { perfCliMain } = await import('./perf-cli')
      await perfCliMain(plan.args)
      return
    }
    case 'status': {
      const { statusCommand } = await import('./cli-lifecycle')
      await statusCommand()
      return
    }
    case 'doctor': {
      const { doctorCommand } = await import('./cli-doctor')
      await doctorCommand(plan.args)
      return
    }
    case 'restart': {
      const { restartCommand } = await import('./cli-lifecycle')
      try {
        await restartCommand()
      } catch (error) {
        console.error(`podium restart: ${(error as Error).message}`)
        process.exitCode = 1
      }
      return
    }
    case 'stop': {
      const { stopCommand } = await import('./cli-lifecycle')
      await stopCommand()
      return
    }
    case 'uninstall': {
      const { uninstallCommand } = await import('./uninstall-cli')
      process.exitCode = await uninstallCommand(plan.args, {
        ...(runtime.undoHomeEdits ? { undoHomeEdits: runtime.undoHomeEdits } : {}),
        compiled: /\/\$bunfs\/|\/(?:~|%7E)BUN\//i.test(import.meta.url),
        confirm: async (question) => {
          if (!process.stdin.isTTY) {
            console.error('podium uninstall: no terminal to confirm in; pass --yes')
            return false
          }
          const p = await import('@clack/prompts')
          const answer = await p.confirm({ message: question, initialValue: false })
          return !p.isCancel(answer) && answer === true
        },
      })
      return
    }
    case 'logs': {
      const { logsCommand } = await import('./cli-lifecycle')
      await logsCommand(plan.args)
      return
    }
    case 'usage-error': {
      console.error(plan.message)
      process.exit(2)
      return
    }
    case 'interactive-setup': {
      const { runCliSetup } = await import('./cli-setup')
      const { clackIO } = await import('./setup-ui')
      await runCliSetup(
        clackIO(),
        plan.port,
        // `--confirm-url-change` answers the "this strands joined machines"
        // question ahead of time, for a run that cannot answer a prompt.
        argv.includes('--confirm-url-change') ? { confirmUrlChange: true } : {},
      )
      return
    }
    case 'interactive-vps-setup': {
      const { runVpsSetup } = await import('./cli-setup')
      const { clackIO } = await import('./setup-ui')
      await runVpsSetup(clackIO(), plan.port)
      return
    }
    case 'client': {
      console.log(
        `podium client mode — open the web UI pointed at ${
          plan.serverUrl ?? '(no serverUrl configured)'
        }`,
      )
      console.log('(run `podium setup` to reconfigure this install)')
      return
    }
    case 'systemd-managed': {
      // Boot reconciliation: write/enable/start podium.service, leave leftover
      // units armed until the parent health gate (run by the parent process)
      // retires them. Idempotent on a converged host.
      const { reconcileSupervision } = await import('./topology-reconcile')
      const { reconcileSentences } = await import('./topology-reconcile-output')
      try {
        const result = await reconcileSupervision({ waitForStart: true })
        for (const sentence of reconcileSentences(result)) console.log(sentence)
      } catch (error) {
        // The installer would overwrite a custom unit that reconciliation preserves.
        console.error(`podium: topology reconcile failed: ${(error as Error).message}`)
      }
      const { statusCommand } = await import('./cli-lifecycle')
      statusCommand()
      return
    }
    case 'detached-managed': {
      const { ensureDetachedUp } = await import('./cli-spawn')
      const { started } = await ensureDetachedUp(config, plan.port)
      if (started.length) console.log(`Started: ${started.join(', ')}`)
      const { statusCommand } = await import('./cli-lifecycle')
      statusCommand()
      return
    }
    case 'in-process':
      // Under a parent, that parent has done it.
      if (plan.roles.daemon && process.env.PODIUM_UNDER_PARENT !== '1') {
        const { rescueOpencodeStoresAtStart } = await import('@podium/runtime/parent-process')
        rescueOpencodeStoresAtStart()
      }
      return runInProcess(plan, loadHost, deferLegacyConfig ? commitStartupConfig : undefined)
  }
}
