// `podium status` / `podium stop` / `podium logs` — lifecycle commands over the run registry
// (packages/runtime/src/run-registry.ts). Pure rendering (`renderStatus`) is split from the impure
// command wrappers so it can be unit-tested. Design:
// docs/internal/superpowers/specs/2026-07-06-headless-process-model-design.md
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SELF_HOSTED_WORKSPACE_ID } from '@podium/model'
import {
  loadConfig,
  localServerUrl,
  type PodiumConfig,
  resolveInstanceId,
  resolvePort,
  saveConfig,
} from '@podium/runtime/config'
import { type LiveConnectivity, readLiveConnectivity } from '@podium/runtime/connectivity'
import { CRASH_MAX_EVENTS, type CrashEvent, createCrashStore } from '@podium/runtime/crash-store'
import { workspaceLogFolder } from '@podium/runtime/forwarded-log-files'
import { instanceServiceName } from '@podium/runtime/instance'
import { listLive, logDir, type RunRecord, RunRole, reclaim } from '@podium/runtime/run-registry'
import { desiredParentUnit, legacyUnitNames } from '@podium/runtime/topology-migration'
import { declareFlags, parseFlags, UnknownFlagError } from './argv'
import { type Diagnosis, diagnose, renderChecks } from './cli-doctor'
import { restartSystemdUnits } from './cli-systemd'
import {
  type OperatorClientOptions,
  operatorCredential,
  operatorRequestHeaders,
  resolveServerEndpoint,
  type ServerEndpoint,
  unreachableMessage,
} from './operator-client'

/** Human "3s / 4m / 2h / 1d ago" from an ISO start time. */
export function humanUptime(startedAtIso: string, nowMs: number): string {
  const started = Date.parse(startedAtIso)
  if (Number.isNaN(started)) return 'unknown'
  const s = Math.max(0, Math.round((nowMs - started) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

export interface StatusView {
  live: RunRecord[]
  config: Pick<PodiumConfig, 'mode' | 'persistence' | 'publicUrl' | 'port'>
  nowMs: number
  instanceId?: string
  port?: number
  /** Daemon⇄server link state written by the daemon itself (issue #19); absent on
   *  boxes that run no remote daemon, before the daemon's first write, or when the
   *  process that wrote it is no longer running (POD-3815). Carried WITH the fence's
   *  own confidence rather than beside it, so no caller can render the state and
   *  drop the caveat (POD-3837). */
  connectivity?: LiveConnectivity
  /** HTTP liveness is an independent truth source. A surviving server may have
   * lost its advisory run-registry record during a redeploy or signal race. */
  serverHealthy?: boolean
  /** The Connect link that always lands on this server (POD-5921): present when
   *  the server has an installation identity and Connect publishing is on. */
  stableLink?: string
  diagnosis?: Diagnosis
  /** On a machine whose server is elsewhere: that server, and whether the CLI is
   *  signed in to it (POD-9037). Never the credential itself. */
  cliServer?: { origin: string; signIn: string }
}

/**
 * How sure the fence was that the process which wrote that line is still there.
 *
 * Shown ONLY when the record named a writer and we could not check its identity
 * — a host with no `/proc`, or a record written before the stamp existed. Then
 * the verdict is the bare pid, which every reboot defeats, and saying nothing
 * would present a guess as a fact (POD-3837).
 *
 * A record naming NO writer is a different and older case: POD-3815 ruled it
 * current because absence is not proof, and this line deliberately leaves that
 * rendering alone.
 */
function renderFenceCaveat(link: LiveConnectivity): string[] {
  if (link.identityVerified || link.status.processId === undefined) return []
  return [
    '    (checked by pid alone — this host cannot confirm the process that wrote this is',
    '     still the one it names, so a record left before a reboot could read as current)',
  ]
}

/** Render the daemon⇄server connectivity line(s) from the daemon-written status file. */
function renderConnectivity(link: LiveConnectivity, nowMs: number): string[] {
  const c = link.status
  const target = c.serverUrl ? ` → ${c.serverUrl}` : ''
  const lastSeen = c.lastHelloOkAt
    ? ` (last contact ${humanUptime(c.lastHelloOkAt, nowMs)} ago)`
    : ''
  if (c.state === 'deleted') return [`  ✖ server link${target}: This workspace was deleted.`]
  if (c.state === 'suspended')
    return [`  ! server link${target}: This workspace is suspended. Retrying every 10 minutes.`]
  if (c.state === 'blocked') {
    return [
      `  ✖ server link${target}: BLOCKED — ${c.blockedReason ?? 'the server rejected this daemon'}`,
      '    Re-pair: mint a new join code on the server (Machines → Add machine), then run',
      '    `podium set-server <join-code>` here and restart the daemon.',
    ]
  }
  if (c.state === 'unauthorized') {
    return [
      `  ✖ server link${target}: UNAUTHORIZED — ${c.authorizationReason ?? 'this machine is not authorized'}`,
      '    This is not an outage and will not be retried. Ask the machine owner or an admin',
      '    to authorize/re-pair it, then restart the daemon.',
    ]
  }
  if (c.state === 'disconnected') {
    const err = c.lastError ? ` — ${c.lastError}` : ''
    const retry = c.retryBackoffMs
      ? ` (retrying every ~${Math.round(c.retryBackoffMs / 1000)}s)`
      : ''
    return [`  ! server link${target}: disconnected${err}${retry}${lastSeen}`]
  }
  if (c.state === 'connecting') {
    return [`  … server link${target}: connecting${lastSeen}`]
  }
  if (c.state === 'awaiting-ack') {
    return [`  … server link${target}: awaiting handshake acknowledgement${lastSeen}`]
  }
  return [`  ✓ server link${target}: connected${lastSeen}`]
}

/** PURE: render the status report from live records + config. */
export function renderStatus(view: StatusView): string {
  const { live, config, nowMs } = view
  const byRole = new Map(live.map((r) => [r.role, r]))
  const lines: string[] = []
  const instanceId = view.instanceId ?? 'default'
  const instanceLabel = instanceId === 'default' ? '' : ` [${instanceId}]`
  lines.push(
    `Podium${instanceLabel} — mode: ${config.mode ?? '(unset — run `podium setup`)'}` +
      (config.persistence ? `, persistence: ${config.persistence}` : ''),
  )
  // Which roles are relevant to this deployment mode. Parent-supervised hosts
  // report parent + server + daemon (the server owns its background worker). The
  // `all-in-one` role is only the desktop in-process sidecar.
  const roles: RunRole[] =
    config.mode === 'all-in-one'
      ? byRole.has('all-in-one')
        ? ['all-in-one']
        : byRole.has('parent')
          ? ['parent', 'server', 'daemon']
          : ['server', 'daemon']
      : config.mode === 'server'
        ? byRole.has('parent')
          ? ['parent', 'server']
          : ['server']
        : config.mode === 'daemon'
          ? byRole.has('parent')
            ? ['parent', 'daemon']
            : ['daemon']
          : config.mode === 'supervisor'
            ? ['parent']
            : (RunRole.options as RunRole[]) // unknown mode: show whatever is live
  for (const role of view.diagnosis ? [] : roles) {
    const rec = byRole.get(role)
    if (rec) {
      const port = rec.port ? ` :${rec.port}` : ''
      lines.push(`  ● ${role}  up${port}  pid ${rec.pid}  (${humanUptime(rec.startedAt, nowMs)})`)
    } else if (role === 'server' && view.serverHealthy) {
      lines.push(`  ● server  up :${view.port ?? config.port ?? 18787}  (health)`)
    } else {
      lines.push(`  ○ ${role}  down`)
    }
  }
  // Connectivity truthfulness (#19): a PID only proves the daemon process exists. When the
  // daemon has written its link state, report it — including the terminal blocked state,
  // which explains why the unit is down and what to do.
  if (view.connectivity) {
    lines.push(
      ...renderConnectivity(view.connectivity, nowMs),
      ...renderFenceCaveat(view.connectivity),
    )
  }
  if (view.diagnosis) lines.push(renderChecks(view.diagnosis.checks))
  const url = view.diagnosis
    ? view.diagnosis.currentUrl
    : (config.publicUrl ?? localServerUrl(view.port ?? config.port ?? 18787))
  if (url) lines.push(`  URL: ${url}`)
  if (view.stableLink) lines.push(`  Stable link: ${view.stableLink}`)
  if (view.cliServer) {
    lines.push(`  Server: ${view.cliServer.origin}`)
    lines.push(`  CLI sign-in: ${view.cliServer.signIn}`)
  }
  return lines.join('\n')
}

function systemctlUser(args: string[]): void {
  execFileSync('systemctl', ['--user', ...args], { stdio: 'inherit' })
}

export function selectedUnits(instanceId: string = resolveInstanceId()): string[] {
  // Prefer the parent unit; keep legacy peers listed so `podium stop` still
  // tears down pre-migration installs.
  return [desiredParentUnit(instanceId), ...legacyUnitNames(instanceId)]
}

function hasSystemctl(): boolean {
  try {
    execFileSync('systemctl', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * The stable Connect link the running server offers (POD-5921), read from its
 * own `/version` — where the server says it only while it has an installation
 * identity and Connect publishing is on. `undefined` on any failure.
 */
export async function localStableLink(port: number): Promise<string | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/version`, {
      signal: AbortSignal.timeout(1_500),
    })
    if (!res.ok) return undefined
    const body = (await res.json()) as { stableLink?: unknown }
    return typeof body.stableLink === 'string' &&
      /^https?:\/\/[^\s]+\/to\/pdm_[A-Za-z0-9_-]{43}$/.test(body.stableLink)
      ? body.stableLink
      : undefined
  } catch {
    return undefined
  }
}

/** `podium status` */
export async function statusCommand(): Promise<void> {
  const config = loadConfig()
  // LIVE, not raw: a record whose writer is gone is a dead incarnation's last
  // words, and rendering it as current is what made `podium status` report a
  // permanent phantom outage after an update (POD-3815).
  const connectivity = readLiveConnectivity()
  const port = resolvePort(config)
  const diagnosis = await diagnose({ config })
  const { serverHealthy, stableLink } = diagnosis
  const cliServer = await pairedServerStatus()
  console.log(
    renderStatus({
      live: listLive(),
      config,
      nowMs: Date.now(),
      instanceId: resolveInstanceId(),
      port,
      serverHealthy,
      diagnosis,
      ...(stableLink ? { stableLink } : {}),
      ...(connectivity ? { connectivity } : {}),
      ...(cliServer ? { cliServer } : {}),
    }),
  )
}

/**
 * The paired server's origin and, in words, whether the CLI is signed in to it: the
 * stored sign-in, then one question to the server's `/auth/status` (3 s at most). Only
 * on a machine whose server is elsewhere; undefined on a server's own machine.
 */
export async function pairedServerStatus(
  deps: {
    endpoint?: () => ServerEndpoint
    fetchImpl?: typeof fetch
    options?: OperatorClientOptions
  } = {},
): Promise<{ origin: string; signIn: string } | undefined> {
  let endpoint: ServerEndpoint
  try {
    endpoint = (deps.endpoint ?? (() => resolveServerEndpoint()))()
  } catch (error) {
    return { origin: '(none)', signIn: error instanceof Error ? error.message : String(error) }
  }
  if (endpoint.kind !== 'paired') return undefined
  const { origin } = endpoint
  let lookup: Awaited<ReturnType<typeof operatorCredential>>
  try {
    lookup = await operatorCredential(endpoint, deps.options)
  } catch (error) {
    return { origin, signIn: error instanceof Error ? error.message : String(error) }
  }
  if (!lookup.token)
    return {
      origin,
      signIn: lookup.expired
        ? 'expired — run `podium auth login`'
        : 'not signed in — run `podium auth login`',
    }
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${origin}/auth/status`, {
      headers: await operatorRequestHeaders(endpoint, deps.options),
      signal: AbortSignal.timeout(3_000),
    })
    const body = (await response.json().catch(() => ({}))) as {
      authed?: unknown
      denied?: unknown
    }
    if (response.ok && body.authed === true) return { origin, signIn: 'signed in' }
    if (body.denied === 'not_workspace_member' || response.status === 404)
      return { origin, signIn: 'signed in, but not as a member of this machine’s workspace' }
    return {
      origin,
      signIn: 'rejected by the server (expired or revoked) — run `podium auth login`',
    }
  } catch (error) {
    return { origin, signIn: `unknown: ${unreachableMessage(endpoint, error)}` }
  }
}

/** `podium stop` — systemd mode stops the units; detached/foreground reclaims each live role. */
export async function stopCommand(): Promise<void> {
  const config = loadConfig()
  if (config.persistence === 'systemd' && hasSystemctl()) {
    try {
      systemctlUser(['stop', ...selectedUnits()])
      console.log(`Stopped ${selectedUnits().join(' + ')} (systemd).`)
    } catch (e) {
      console.error(`podium stop: ${(e as Error).message}`)
      process.exit(1)
    }
    return
  }
  const live = listLive()
  if (live.length === 0) {
    console.log('Nothing running.')
    return
  }
  for (const rec of live) {
    await reclaim(rec.role)
    console.log(`Stopped ${rec.role} (pid ${rec.pid}).`)
  }
}

export interface RestartDeps {
  config?: PodiumConfig
  instanceId?: string
  live?: () => RunRecord[]
  reclaim?: typeof reclaim
  restart?: typeof restartSystemdUnits
  start?: typeof import('./cli-spawn').startDetachedStack
  wait?: typeof import('./cli-spawn').waitForHealth
  tunnelExists?: (unit: string) => Promise<boolean>
  /** Whether systemd knows this instance's parent unit. Default: `systemctl --user show`. */
  parentInstalled?: (unit: string) => Promise<boolean>
  /** Install and start the managed backend. Default: setup's `startBackendEngine`. */
  install?: (
    mode: 'all-in-one' | 'server' | 'daemon',
    port: number,
  ) => Promise<{ effectivePersistence: 'systemd' | 'detached'; message: string }>
  saveConfig?: (config: PodiumConfig) => void
  /** The process this restart replaces (the setup page's hand-off sets it, POD-7924). */
  predecessorPid?: number
  stopPredecessor?: (pid: number) => Promise<void>
  out?: (line: string) => void
}

/** TERM, then wait for the process to go; KILL after the budget. */
async function stopProcess(pid: number, budgetMs = 30_000): Promise<void> {
  const alive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  if (!alive()) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + budgetMs
  while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200))
  if (alive()) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Gone between the check and the kill.
    }
  }
}

function predecessorFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const pid = Number(env.PODIUM_RESTART_AFTER_PID)
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : undefined
}

/** Restart the selected instance using its existing supervisor. */
export async function restartCommand(deps: RestartDeps = {}): Promise<void> {
  const config = deps.config ?? loadConfig()
  const { resolveSetting } = await import('@podium/runtime/config')
  const mode = resolveSetting('mode', config).value
  if (!mode || mode === 'client')
    throw new Error('Choose a server or machine mode with podium setup first.')
  const instance = deps.instanceId ?? resolveInstanceId()
  const tunnel = instanceServiceName('tunnel', instance)
  const restart = deps.restart ?? restartSystemdUnits
  const out = deps.out ?? console.log
  const { capture } = await import('./cli-doctor')
  const unitLoaded = async (unit: string) =>
    (await capture('systemctl', ['--user', 'show', unit, '--property=LoadState', '--value'])) ===
    'loaded'
  const errors: string[] = []
  // THE PROCESS THIS RESTART REPLACES (POD-7924): the foreground setup process whose
  // "Restart Podium now" spawned us. It holds the port, so it goes first.
  const predecessor = deps.predecessorPid ?? predecessorFromEnv()
  if (predecessor !== undefined) await (deps.stopPredecessor ?? stopProcess)(predecessor)
  try {
    const parentUnit = desiredParentUnit(instance)
    if (
      config.persistence === 'systemd' &&
      mode !== 'supervisor' &&
      !(await (deps.parentInstalled ?? unitLoaded)(parentUnit))
    ) {
      // RECORDED, NEVER INSTALLED (POD-7924). The browser setup can only write the
      // choice; restarting a unit that does not exist was the whole plan, so the first
      // restart after it installs the service (or falls back to detached and says so).
      const install =
        deps.install ??
        (async (m, port) => {
          const { startBackendEngine } = await import('./cli-setup')
          return await startBackendEngine({ persistence: 'systemd', mode: m, port })
        })
      const result = await install(mode, resolvePort(config))
      ;(deps.saveConfig ?? saveConfig)({
        ...(deps.config ?? loadConfig()),
        persistence: result.effectivePersistence,
      })
      out(result.message)
      if (mode === 'server' || mode === 'all-in-one') {
        const { waitForHealth } = await import('./cli-spawn')
        if (!(await (deps.wait ?? waitForHealth)(resolvePort(config), config.bindHost)))
          throw new Error('The server did not answer after restarting. Run podium doctor.')
      }
    } else if (config.persistence === 'systemd') {
      restart([parentUnit])
      if (mode === 'server' || mode === 'all-in-one') {
        const { waitForHealth } = await import('./cli-spawn')
        if (!(await (deps.wait ?? waitForHealth)(resolvePort(config), config.bindHost)))
          throw new Error('The server did not answer after restarting. Run podium doctor.')
      }
    } else {
      // Stop the parent first so it cannot recreate a child while it is being stopped.
      const records = (deps.live ?? listLive)().sort(
        (a, b) => Number(b.role === 'parent') - Number(a.role === 'parent'),
      )
      for (const rec of records) await (deps.reclaim ?? reclaim)(rec.role)
      const { startDetachedStack } = await import('./cli-spawn')
      const result = await (deps.start ?? startDetachedStack)(
        mode,
        resolvePort(config),
        config.bindHost,
      )
      if (!result.serverUp)
        throw new Error('The server did not answer after restarting. Run podium doctor.')
    }
  } catch (error) {
    errors.push((error as Error).message)
  }
  // The tunnel may be systemd-managed even when the backend is detached. Try it even
  // if the server failed to start, so one failure never skips the second restart.
  const tunnelExists = deps.tunnelExists ?? unitLoaded
  try {
    if (await tunnelExists(tunnel)) restart([tunnel])
  } catch (error) {
    errors.push((error as Error).message)
  }
  if (errors.length) throw new Error(errors.join(' '))
  out('Podium restarted.')
}

/**
 * Fully tear down ANY currently-running backend — every systemd unit AND every detached/foreground
 * role — so a `podium setup` mode SWITCH never leaves the old mode running alongside the new one.
 * Best-effort + idempotent: no-op on a fresh box. `disable --now` (not just `stop`) is required so
 * a `Restart=always` unit doesn't respawn, and so switching modes drops units the new mode won't
 * use. Called only from the real backend-starter (never the stubbed test path).
 */
export async function stopBackend(): Promise<void> {
  if (hasSystemctl()) {
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', ...selectedUnits()], {
        stdio: 'ignore',
      })
    } catch {
      // units may not exist / already disabled — fine.
    }
  }
  for (const role of RunRole.options) {
    try {
      await reclaim(role)
    } catch {
      // an unkillable holder shouldn't block the switch; the new start will surface conflicts.
    }
  }
}

/** The components `podium logs` knows how to tail, in the order it shows them. */
const LOG_COMPONENTS = [
  // The supervisor, first because it is the process that starts the others and
  // the only one that can explain why one of them is missing [POD-2505]. Without
  // a name here its log existed and nothing showed it.
  'parent',
  'server',
  // LEGACY(remove-after: 2027-03): find and retire processes left by older installations.
  'janitor',
  'daemon',
  'all-in-one',
  'cli',
  'tunnel',
  // The desktop shell's NATIVE half (apps/desktop/src-tauri/src/logging.rs) —
  // the supervisor process, its panics, and the update path. It writes the same
  // NDJSON shape into the same directory, so it costs one name here to be
  // readable by the same tail; without it the file exists and nothing shows it.
  // Named apart from the webview, which forwards its own records as a client.
  'desktop-native',
] as const

export interface LogsOptions {
  follow: boolean
  /** Render NDJSON as one human line instead of streaming the raw bytes. */
  pretty: boolean
  /** Empty means every component. */
  components: string[]
  /**
   * Whose forwarded files a named component reads (POD-8104): this host's own workspace
   * unless the operator names one (`--workspace <id>`, a host that serves several).
   */
  workspace?: string
}

/** What `podium logs` itself accepts; its sub-verbs parse their own (POD-3836). */
const LOGS_FLAGS = declareFlags({
  known: ['workspace'],
  booleans: ['follow', 'pretty'],
  shorts: { f: 'follow' },
})

/**
 * PURE: `podium logs [component…] [-f] [--pretty]`.
 *
 * A flag this does not declare is an error rather than a no-op (POD-3836): the
 * old reader collected every `-`-prefixed token into a set and asked it two
 * questions, so `--pety` simply produced un-prettied output and `-x` produced
 * nothing at all.
 */
export function parseLogsArgs(argv: string[]): LogsOptions {
  const { args, positionals } = parseFlags(argv, LOGS_FLAGS, {
    usage: 'podium logs',
    keys: 'raw',
  })
  return {
    follow: args.follow === true,
    pretty: args.pretty === true,
    components: positionals,
    ...(typeof args.workspace === 'string' ? { workspace: args.workspace } : {}),
  }
}

/**
 * PURE: the files to tail, newest-format first.
 *
 * BOTH extensions, deliberately. `<role>.ndjson` is what the logger writes;
 * `<role>.log` is where the detached spawner still points the process's raw
 * stdout/stderr, so it is the only place a bun panic or a library's own printf
 * ends up. Showing one without the other means the two most interesting
 * failures — the structured one and the one that escaped structure entirely —
 * are in different places and a reader only knows about one of them.
 *
 * Rotated archives (`.1` … `.4`) are history and are not tailed; they are plain
 * NDJSON files in the same directory for anyone who wants them.
 *
 * `clients/<workspace>/<origin>.ndjson` is searched too (POD-1947). A raised client's records
 * are the ONE thing in this directory a reader arrives at by name rather than by
 * role — `podium logs level debug --role web` tells you the origin, and the next
 * thing anybody types is that origin. Only for a component named explicitly: the
 * bare `podium logs` still means this host's own processes, and a default that
 * swept in every client that ever forwarded would bury them.
 *
 * Both forwarded stores are kept per workspace (POD-8104): the files of
 * `workspace`, this host's own unless the operator names another.
 */
export function logFilesFor(
  components: string[],
  dir: string = logDir(),
  workspace: string = SELF_HOSTED_WORKSPACE_ID,
): string[] {
  const wanted = components.length > 0 ? components : [...LOG_COMPONENTS]
  const named = components.length > 0
  const folder = workspaceLogFolder(workspace)
  return wanted
    .flatMap((role) => [
      join(dir, `${role}.ndjson`),
      join(dir, `${role}.log`),
      ...(named
        ? [
            join(dir, 'clients', folder, `${role}.ndjson`),
            // …and the fleet store, for the same reason and by the same rule
            // (POD-3156). `podium logs fleet-<machine>` reads what a raised
            // remote daemon sent; the bare `podium logs` still means this host.
            join(dir, 'fleet', folder, `${role.replace(/^fleet-/, '')}.ndjson`),
          ]
        : []),
    ])
    .filter((f) => existsSync(f))
}

/**
 * PURE: one NDJSON record as a human line, in the same shape the console sink
 * uses — `12:34:56.789 WARN  daemon:pty resize dropped sessionId=s1`.
 *
 * A line that is not a log record is passed through UNCHANGED rather than
 * dropped or flagged. `<role>.log` is full of them by design (see above), and a
 * reader who asked for readable output is worse off if the one raw stack trace
 * in the file is the thing that goes missing.
 */
export function renderLogLine(line: string): string {
  if (!line.startsWith('{')) return line
  let record: Record<string, unknown>
  try {
    record = JSON.parse(line) as Record<string, unknown>
  } catch {
    return line
  }
  const { ts, level, ns, msg } = record
  if (typeof ts !== 'string' || typeof level !== 'string' || typeof ns !== 'string') return line
  const parts = [ts.slice(11, 23), level.toUpperCase().padEnd(5), ns, String(msg ?? '')]
  for (const [key, value] of Object.entries(record)) {
    if (key === 'ts' || key === 'level' || key === 'ns' || key === 'msg' || key === 'err') continue
    parts.push(`${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
  }
  const err = record.err as { name?: string; message?: string; stack?: string } | undefined
  if (err) parts.push(`\n${err.stack ?? `${err.name}: ${err.message}`}`)
  return parts.join(' ')
}

/**
 * `podium logs [component…] [-f] [--pretty]` — tails the component logs;
 * systemd mode points at journalctl, which owns the records there.
 */
export interface ExportCrashOptions {
  /** How many of the most recent events to bundle. */
  limit: number
  /** Where to write the bundle; stdout when absent. */
  out?: string
}

/** What `podium logs export-crash` accepts (POD-3836). */
const EXPORT_CRASH_FLAGS = declareFlags({ known: ['limit', 'out'] })

/** PURE: `podium logs export-crash [--limit N] [--out FILE]`. */
export function parseExportCrashArgs(argv: string[]): ExportCrashOptions {
  const { args } = parseFlags(argv, EXPORT_CRASH_FLAGS, {
    usage: 'podium logs export-crash',
    keys: 'raw',
  })
  const rawLimit = Number(args.limit)
  const out = typeof args.out === 'string' ? args.out : undefined
  return {
    limit: Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : CRASH_MAX_EVENTS,
    ...(out !== undefined ? { out } : {}),
  }
}

/**
 * PURE: the support bundle, as a JSON string.
 *
 * ONE OBJECT, NOT A DIRECTORY OF FILES, and the envelope is not decoration:
 * whoever opens this needs to know which install and which build produced the
 * events, and a bare array of crash events answers neither. `exportedAt` is
 * here for the same reason — a bundle read three weeks later should not have to
 * be dated from the newest event it happens to contain.
 *
 * WHAT IS DELIBERATELY NOT IN IT: nothing is scrubbed, and that is the point of
 * the command. This is the CONSCIOUS-ACT path from the design spec — the user
 * runs it and hands the file to support — so it carries the full messages and
 * stacks the automatic telemetry hop may never send. The scrubbed, consent-gated
 * path is `telemetry.recordCrash`; conflating the two would either cripple the
 * export or turn a support request into an unconsented disclosure.
 */
export function renderCrashBundle(
  events: CrashEvent[],
  meta: { exportedAt: string; instanceId?: string; version?: string },
): string {
  return `${JSON.stringify(
    {
      kind: 'podium-crash-bundle',
      version: 1,
      exportedAt: meta.exportedAt,
      ...(meta.instanceId ? { instanceId: meta.instanceId } : {}),
      ...(meta.version ? { podiumVersion: meta.version } : {}),
      count: events.length,
      events,
    },
    null,
    2,
  )}\n`
}

/**
 * `podium logs export-crash [--limit N] [--out FILE]` — bundle recent crash
 * events for a deliberate support hand-off.
 *
 * Reads the crash dir DIRECTLY rather than over RPC. The events are files on
 * this host, and the moment support most wants them is the moment the server is
 * not running.
 */
export function exportCrashCommand(argv: string[]): void {
  // Same reason as `logsCommand`: this runs from `main()`'s switch, so an
  // unknown flag has to be reported here or it prints as a stack (POD-3836).
  let options: ExportCrashOptions
  try {
    options = parseExportCrashArgs(argv)
  } catch (err) {
    if (!(err instanceof UnknownFlagError)) throw err
    console.error(`podium logs export-crash: ${err.message}`)
    process.exitCode = 1
    return
  }
  const { limit, out } = options
  const store = createCrashStore()
  const events = store.list(limit)
  if (events.length === 0) {
    console.log(`No crash events in ${store.dir}.`)
    return
  }
  const bundle = renderCrashBundle(events, {
    exportedAt: new Date().toISOString(),
    instanceId: resolveInstanceId(),
    version: process.env.PODIUM_APP_VERSION,
  })
  if (out === undefined) {
    process.stdout.write(bundle)
    return
  }
  writeFileSync(out, bundle, 'utf8')
  // The count and the path go to stderr-free stdout because this is CLI OUTPUT,
  // not logging: a human asked for a file and wants to be told where it is.
  console.log(`Wrote ${events.length} crash event(s) to ${out}`)
}

/**
 * `podium logs --help`. It exists because `logs` grew verbs (POD-1947): reading
 * this host's files is still the default and the common case, but "how do I turn
 * a client up" has to be answerable from the verb that reads what a raised
 * client produces, not only from a doc.
 */
export function logsHelpText(): string {
  return [
    'podium logs [component…] [-f] [--pretty] [--workspace <id>]',
    '',
    `Tail this host's own NDJSON logs. Components: ${LOG_COMPONENTS.join(', ')}, a`,
    'client origin (`web-<machine>`) for records a client forwarded here, or',
    '`fleet-<machine>` for records a raised remote daemon forwarded here.',
    '',
    '  -f, --follow          Follow the files as they are written (and across rotation)',
    '  --pretty              Render each record as a readable line instead of NDJSON',
    '  --workspace <id>      Whose forwarded records a client origin or `fleet-<machine>`',
    '                        names: they are kept per workspace. Default: this host’s own.',
    '',
    'Connected clients (these reach the server; the rest is local files):',
    '  logs clients          List the clients connected right now — and reset them',
    '  logs level <level|reset> [--role R] [--machine M] [--client C] [--for 30m]',
    '                        Raise or restore what a connected client records',
    '                        (`podium logs level --help` for the full selector)',
    '',
    'Remote daemons (a daemon forwards NOTHING until it is raised):',
    '  logs daemons          List the machines with a live daemon — and reset them',
    '  logs daemon-level <level|reset> [--machine M] [--for 30m]',
    '                        Raise or restore what a remote daemon records, and',
    '                        keep those records here as `fleet-<machine>`',
    '',
    'Crash events:',
    '  logs export-crash [--limit N] [--out FILE]',
    '                        Bundle recent crash events for a support hand-off',
  ].join('\n')
}

/** The parent owns child logs; the tunnel is an independent unit. */
export function logUnitsFor(components: string[], instanceId = resolveInstanceId()): string[] {
  const parent = desiredParentUnit(instanceId)
  const tunnel = instanceServiceName('tunnel', instanceId)
  if (components.length === 0) return [...selectedUnits(instanceId), tunnel]
  return [
    ...new Set(
      components.flatMap((component) =>
        component === 'tunnel'
          ? [tunnel]
          : component === 'parent' || component === 'all-in-one'
            ? [parent]
            : ['server', 'daemon', 'janitor'].includes(component)
              ? [
                  parent,
                  instanceServiceName(component as 'server' | 'daemon' | 'janitor', instanceId),
                ]
              : [],
      ),
    ),
  ]
}

export async function logsCommand(argv: string[]): Promise<void> {
  // `export-crash` is a subcommand of `logs` rather than a sibling verb: it is
  // the same data under the same directory, and a support instruction that says
  // "run podium logs export-crash" is easier to give than one more top-level
  // verb to remember.
  if (argv[0] === 'export-crash') {
    exportCrashCommand(argv.slice(1))
    return
  }
  // `clients` / `level` are the SAME reason, one hop further out (POD-1947):
  // raising a connected client is what fills `logs/clients/<workspace>/<origin>.ndjson`, and
  // the verb that reads those files is where an operator looks for the verb that
  // fills them. Unlike everything else here it needs the server — imported
  // lazily so `podium logs -f` still costs no tRPC client.
  if (argv[0] === 'clients' || argv[0] === 'level') {
    const { logsLevelCliMain } = await import('./logs-level-cli')
    await logsLevelCliMain(argv)
    return
  }
  // `daemons` / `daemon-level` are the same pair one plane over (POD-3156):
  // raising a remote machine's daemon is what fills `logs/fleet/<workspace>/<machine>.ndjson`,
  // and the verb that reads those files is where an operator looks for the verb
  // that fills them. Lazily imported for the same reason.
  if (argv[0] === 'daemons' || argv[0] === 'daemon-level') {
    const { logsDaemonCliMain } = await import('./logs-daemon-cli')
    await logsDaemonCliMain(argv)
    return
  }
  if (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    console.log(logsHelpText())
    return
  }
  const config = loadConfig()
  // An unknown flag reaches the reader as a SENTENCE, not a stack (POD-3836):
  // this command is called straight from `main()`'s switch, which has no catch
  // of its own, so an escaping error would print the thrower's frames — the
  // wrong shape of answer for "you typed --pety".
  let options: LogsOptions
  try {
    options = parseLogsArgs(argv)
  } catch (err) {
    if (!(err instanceof UnknownFlagError)) throw err
    console.error(`podium logs: ${err.message}`)
    process.exitCode = 1
    return
  }
  const { follow, pretty, components, workspace } = options
  const readers: Array<{ command: string; args: string[] }> = []
  const units =
    config.persistence === 'systemd'
      ? logUnitsFor(components)
      : components.includes('tunnel') ||
          (components.length === 0 && config.networkOption === 'cloudflare-tunnel')
        ? [instanceServiceName('tunnel', resolveInstanceId())]
        : []
  if (units.length)
    readers.push({
      command: 'journalctl',
      args: [
        '--user',
        ...units.flatMap((unit) => ['-u', unit]),
        '-n',
        '200',
        '-o',
        'cat',
        ...(follow ? ['-f'] : []),
      ],
    })
  const fileComponents = components.filter((component) => component !== 'tunnel')
  const files =
    config.persistence === 'systemd' || (components.length > 0 && fileComponents.length === 0)
      ? []
      : logFilesFor(fileComponents, logDir(), workspace)
  if (files.length)
    readers.push({
      command: 'tail',
      args: [follow ? '-F' : '-n', ...(follow ? [] : ['200']), ...files],
    })
  if (!readers.length) {
    const which = components.length > 0 ? ` for ${components.join(', ')}` : ''
    console.log(`No logs yet${which} in ${logDir()}.`)
    return
  }
  await Promise.all(
    readers.map(
      ({ command, args }) =>
        new Promise<void>((resolve) => {
          const child = spawn(command, args, {
            stdio: pretty ? ['ignore', 'pipe', 'inherit'] : 'inherit',
          })
          let pending = ''
          child.stdout?.on('data', (chunk: Buffer) => {
            pending += chunk.toString('utf8')
            const lines = pending.split('\n')
            pending = lines.pop() ?? ''
            for (const line of lines) console.log(renderLogLine(line))
          })
          child.on('error', (error) => {
            console.error(`podium logs: ${error.message}`)
            process.exitCode = 1
            resolve()
          })
          child.on('exit', (code) => {
            if (pending) console.log(renderLogLine(pending))
            if (code) process.exitCode = code
            resolve()
          })
        }),
    ),
  )
}
