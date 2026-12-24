// systemd user units for packaged installs and the source-based dev host. Every unit body is
// rendered here, so the runtime installer, release artifacts, and dev-host configuration share
// one source (including the CPU/IO tiers from e4660620 and the health backstop from 54d60a8b).
// Design: docs/internal/superpowers/specs/2026-07-06-headless-process-model-design.md
import { execFile, execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { PodiumConfig } from '@podium/runtime/config'
import { DAEMON_BLOCKED_EXIT_CODE } from '@podium/runtime/connectivity'
import {
  defaultInstancePorts,
  instanceCommandName,
  instanceServiceName,
  instanceUpdateTimerName,
  resolveInstanceId,
} from '@podium/runtime/instance'
import { CHILD_REFUSAL_EXIT_CODE } from '@podium/runtime/parent-supervisor'
import { userUnitDir } from '@podium/runtime/topology-migration'

export type SystemdProfile = 'packaged' | 'dev'

export interface SystemdRenderOptions {
  profile?: SystemdProfile
  instanceId?: string
  port?: number
  /** Dev profile only. Defaults to the checked-in dev host account. */
  home?: string
  /** Dev profile only. Defaults to the checked-in dev host checkout. */
  repoRoot?: string
}

export interface DaemonRenderOptions extends SystemdRenderOptions {
  /** Packaged profile only: pin the local daemon to a server URL. */
  serverUrl?: string
  /** Packaged profile only: authenticate as the co-located machine. */
  local?: boolean
}

export interface RenderedSystemdFiles {
  readonly units: Readonly<Record<string, string>>
  readonly healthProbe?: string
}

export const GENERATED_UNIT_NOTICE =
  '# GENERATED from apps/cli/src/cli-systemd.ts by scripts/render-systemd.ts.\n' +
  '# Do not hand-edit; rerun the renderer after changing the source.\n'

// Child processes inherit their service's PATH, so every supported per-user runtime and harness
// directory has to be here — a systemd unit gets none of the login shell's PATH. The server needs
// this for updater build children; the daemon needs it for agent CLIs. User dirs precede system
// dirs so a supported user install wins over a stale system-wide one.
const USER_RUNTIME_PATH =
  '%h/.local/share/mise/shims:%h/.local/bin:%h/.bun/bin:%h/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin'
const DEV_HOME = '/home/user'
const DEV_REPO = '/home/user/src/other/podium'

export { userUnitDir } from '@podium/runtime/topology-migration'

interface RenderContext {
  profile: SystemdProfile
  instanceId: string
  command: string
  port: number
  home: string
  repoRoot: string
  parentUnit: string
  serverUnit: string
  daemonUnit: string
  redeployUnit: string
  healthUnit: string
  healthTimer: string
  backendUnit: string
  systemDaemonUnit: string
}

function healthTimerName(instanceId: string): string {
  return instanceId === 'default' ? 'podium-health.timer' : `podium-${instanceId}-health.timer`
}

function context(opts: SystemdRenderOptions = {}): RenderContext {
  const profile = opts.profile ?? 'packaged'
  const instanceId = opts.instanceId ?? resolveInstanceId()
  const port = opts.port ?? defaultInstancePorts(instanceId).server
  return {
    profile,
    instanceId,
    command: instanceCommandName(instanceId),
    port,
    home: opts.home ?? DEV_HOME,
    repoRoot: opts.repoRoot ?? DEV_REPO,
    parentUnit: instanceServiceName('parent', instanceId),
    serverUnit: instanceServiceName('server', instanceId),
    daemonUnit: instanceServiceName('daemon', instanceId),
    redeployUnit: instanceServiceName('redeploy', instanceId),
    healthUnit: instanceServiceName('health', instanceId),
    healthTimer: healthTimerName(instanceId),
    backendUnit:
      instanceId === 'default' ? 'podium-backend.service' : `podium-${instanceId}-backend.service`,
    systemDaemonUnit:
      instanceId === 'default'
        ? 'podium-daemon-system.service'
        : `podium-${instanceId}-daemon-system.service`,
  }
}

function generatedUnit(body: string): string {
  return `${GENERATED_UNIT_NOTICE}${body}`
}

function renderPackagedServer(c: RenderContext): string {
  return `[Unit]
Description=Podium coordinating server (relay + HTTP/tRPC + WebSockets)
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
NotifyAccess=all
WatchdogSec=30
Environment=PODIUM_INSTANCE=${c.instanceId}
Environment=PODIUM_PORT=${c.port}
Environment=PATH=${USER_RUNTIME_PATH}
ExecStart=%h/.local/bin/${c.command} server
Restart=always
RestartSec=2
# Two-tier scheduling (POD-598): hosts run heavily CPU-oversubscribed by agent/test
# workloads; POD-594 measured the daemon main thread runqueue-waiting 60% of wall time
# (server 51%) with everything at default CPUWeight=100. Interactive Podium services
# get the high tier; per-agent scopes get CPUWeight=50/IOWeight=100 (agent-bridge).
CPUWeight=900
IOWeight=500
MemoryLow=512M

[Install]
WantedBy=default.target
`
}

function renderDevServer(c: RenderContext): string {
  return `[Unit]
Description=Podium coordinating server (relay + HTTP/tRPC + client/daemon WebSockets, :${c.port})
After=network-online.target
Wants=network-online.target

[Service]
# Type=notify + WatchdogSec: the server pets the watchdog from its event loop.
# 90s, not 30: boot can stall tens of seconds at LOW cpu on disk contention
# (packages/runtime/src/sd-notify.ts), so a wedged-but-alive coordinating loop stops petting and
# systemd restarts it — Restart=always only fires on EXIT and cannot see a stall.
Type=notify
NotifyAccess=all
WatchdogSec=90
WorkingDirectory=${c.repoRoot}
Environment=HOME=${c.home}
Environment=PATH=${c.home}/.local/share/mise/shims:${c.home}/.local/bin:${c.home}/.opencode/bin:${c.home}/.bun/bin:/usr/local/bin:/usr/bin:/bin
Environment=PODIUM_PORT=${c.port}
Environment=PODIUM_INSTANCE=${c.instanceId}
# Run @podium/* from TypeScript SOURCE (--conditions=@podium/source), like Vite — no build,
# no dist, no stale-dist trap. Bun runs TS natively and this process does no PTY work.
ExecStart=/usr/bin/env bun --conditions=@podium/source scripts/server.ts
Restart=always
RestartSec=2
# Two-tier scheduling (POD-598): the host runs ~10x CPU-oversubscribed by agent/test
# workloads; POD-594 measured the daemon main thread waiting on the runqueue 60% of
# wall time (server 51%) with everything at default CPUWeight=100. Interactive Podium
# services get the high tier; per-agent scopes get CPUWeight=50/IOWeight=100 (packages/pty/src/scope.ts).
CPUWeight=900
IOWeight=500
MemoryLow=512M

[Install]
WantedBy=default.target
`
}

export function renderServerUnit(
  instanceIdOrOptions: string | SystemdRenderOptions = resolveInstanceId(),
): string {
  const opts =
    typeof instanceIdOrOptions === 'string'
      ? { instanceId: instanceIdOrOptions }
      : instanceIdOrOptions
  const c = context(opts)
  return generatedUnit(c.profile === 'dev' ? renderDevServer(c) : renderPackagedServer(c))
}

function renderPackagedParent(c: RenderContext): string {
  return `[Unit]
Description=Podium parent supervisor (server + daemon children; background worker owned by server)
After=network-online.target
Wants=network-online.target

[Service]
# Type=notify + MAINPID re-declaration: self-handover keeps the unit active across updates.
Type=notify
NotifyAccess=all
WatchdogSec=90
Environment=PODIUM_INSTANCE=${c.instanceId}
Environment=PODIUM_PORT=${c.port}
Environment=PATH=${USER_RUNTIME_PATH}
ExecStart=%h/.local/bin/${c.command} parent --takeover
Restart=always
RestartSec=2
# Degraded children never bubble here — only a wedged parent trips the watchdog.
CPUWeight=900
IOWeight=500
MemoryLow=2G

[Install]
WantedBy=default.target
`
}

function renderDevParent(c: RenderContext): string {
  return `[Unit]
Description=Podium parent supervisor (installed development build)
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
NotifyAccess=all
WatchdogSec=90
WorkingDirectory=${c.repoRoot}
Environment=HOME=${c.home}
Environment=PATH=${c.home}/.local/share/mise/shims:${c.home}/.local/bin:${c.home}/.opencode/bin:${c.home}/.bun/bin:/usr/local/bin:/usr/bin:/bin
Environment=PODIUM_PORT=${c.port}
Environment=PODIUM_INSTANCE=${c.instanceId}
Environment=PODIUM_DEV_SOURCE_ROOT=${c.repoRoot}
ExecStart=%h/.local/bin/${c.command} parent --takeover
Restart=always
RestartSec=2
CPUWeight=900
IOWeight=500
MemoryLow=2G

[Install]
WantedBy=default.target
`
}

/**
 * The render options an INSTALLED generated parent unit was produced with, so
 * a refresh re-renders the same profile instead of the packaged default.
 *
 * A development host's unit is the dev profile: it carries the checkout as
 * `PODIUM_DEV_SOURCE_ROOT` (the publisher opt-in, see development-runtime.ts)
 * and the account's HOME. Nothing else records that choice — config has no
 * profile field — so the unit body is the only place to read it back from.
 * Re-rendering it as packaged silently dropped the opt-in on this host, and
 * with it every release proposal (POD-4384).
 */
export function parentUnitRenderOptions(unitBody: string): SystemdRenderOptions {
  const repoRoot = unitBody.match(/^Environment=PODIUM_DEV_SOURCE_ROOT=(.+)$/m)?.[1]?.trim()
  if (!repoRoot) return {}
  const home = unitBody.match(/^Environment=HOME=(.+)$/m)?.[1]?.trim()
  return { profile: 'dev', repoRoot, ...(home ? { home } : {}) }
}

/** Single parent unit that owns server + daemon children [POD-2506]. */
export function renderParentUnit(opts: SystemdRenderOptions = {}): string {
  const c = context(opts)
  return generatedUnit(c.profile === 'dev' ? renderDevParent(c) : renderPackagedParent(c))
}

export interface UserUnitDefinition {
  unit: string
  path: string
  current?: string
  desired: string
  needsWrite: boolean
}

/** Install and diagnostics share the refresh policy, including operator-owned definitions. */
export function userUnitDefinition(
  unit: string,
  render: (current: string | undefined) => string,
  deps: Pick<InstallSystemdDeps, 'unitDir' | 'readUnit'> = {},
): UserUnitDefinition {
  const path = join((deps.unitDir ?? userUnitDir)(), unit)
  let current: string | undefined
  try {
    current = (deps.readUnit ?? ((path) => readFileSync(path, 'utf8')))(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const desired = render(current)
  return {
    unit,
    path,
    current,
    desired,
    needsWrite:
      current === undefined || (current.startsWith(GENERATED_UNIT_NOTICE) && current !== desired),
  }
}

/** Recover a generated development unit's profile for install, boot reconciliation and doctor. */
export function parentUnitDefinition(
  port: number,
  instanceId: string = resolveInstanceId(),
  deps: Pick<InstallSystemdDeps, 'unitDir' | 'readUnit' | 'renderOptions'> = {},
): UserUnitDefinition {
  return userUnitDefinition(
    instanceServiceName('parent', instanceId),
    (current) =>
      renderParentUnit({
        ...parentUnitRenderOptions(current ?? ''),
        ...deps.renderOptions,
        instanceId,
        port,
      }),
    deps,
  )
}

function renderPackagedDaemon(c: RenderContext, opts: DaemonRenderOptions): string {
  // `--local` = the split daemon on a host box; `--server` pins the URL. The join case passes
  // neither, so bare `podium daemon` resolves serverUrl from config.
  const flags = [opts.local ? '--local' : '', opts.serverUrl ? `--server ${opts.serverUrl}` : '']
    .filter(Boolean)
    .join(' ')
  const exec = `%h/.local/bin/${c.command} daemon${flags ? ` ${flags}` : ''}`
  const after = opts.local ? `network-online.target ${c.serverUnit}` : 'network-online.target'
  return `[Unit]
Description=Podium per-machine agent daemon
After=${after}
Wants=network-online.target

[Service]
Type=notify
NotifyAccess=all
WatchdogSec=30
Environment=PODIUM_INSTANCE=${c.instanceId}
Environment=PODIUM_PORT=${c.port}
Environment=PATH=${USER_RUNTIME_PATH}
ExecStart=${exec}
Restart=always
RestartSec=2
# The daemon exits ${DAEMON_BLOCKED_EXIT_CODE} when the server TERMINALLY rejected it (pairRejected/helloRejected):
# restarting would just re-hammer the same rejected handshake, so don't (issue #19).
# \`podium status\` explains the blocked state and how to re-pair.
RestartPreventExitStatus=${DAEMON_BLOCKED_EXIT_CODE}
# Two-tier scheduling (POD-598): hosts run heavily CPU-oversubscribed by agent/test
# workloads; POD-594 measured this daemon's main thread runqueue-waiting 60% of wall
# time with everything at default CPUWeight=100. Interactive Podium services get the
# high tier; per-agent scopes get CPUWeight=50/IOWeight=100 (agent-bridge).
CPUWeight=900
IOWeight=500
MemoryLow=2G

[Install]
WantedBy=default.target
`
}

function renderDevDaemon(c: RenderContext): string {
  return `[Unit]
Description=Podium per-machine agent daemon (PTY attach, transcript tails, discovery, metrics)
After=network-online.target ${c.serverUnit}
Wants=network-online.target
# Loose coupling on purpose: the daemon reconnects to the server with backoff, so it can start
# before the server and survives a server restart without dropping agents.

[Service]
# Type=notify + WatchdogSec: the daemon exposes no HTTP surface, so the systemd watchdog is the
# only thing that catches a wedged-but-alive daemon.
Type=notify
NotifyAccess=all
WatchdogSec=30
WorkingDirectory=${c.repoRoot}
Environment=HOME=${c.home}
Environment=PATH=${c.home}/.local/share/mise/shims:${c.home}/.local/bin:${c.home}/.opencode/bin:${c.home}/.bun/bin:/usr/local/bin:/usr/bin:/bin
Environment=PODIUM_PORT=${c.port}
Environment=PODIUM_INSTANCE=${c.instanceId}
# Bun runtime: the PTY backend is selected at runtime (@podium/harness). Run from SOURCE so
# redeploy-on-main-change re-reads it like tsx did.
ExecStart=/usr/bin/env bun --conditions=@podium/source scripts/daemon.ts
Restart=always
RestartSec=2
# Two-tier scheduling (POD-598): the host runs ~10x CPU-oversubscribed by agent/test
# workloads; POD-594 measured this daemon's main thread waiting on the runqueue 60% of
# wall time with everything at default CPUWeight=100. Interactive Podium services get
# the high tier; per-agent scopes get CPUWeight=50/IOWeight=100 (packages/pty/src/scope.ts).
CPUWeight=900
IOWeight=500
MemoryLow=2G

[Install]
WantedBy=default.target
`
}

/**
 * The daemon unit. `serverUrl` present → `--server <url>`; absent → config-driven bare daemon.
 * The legacy role renderers keep the same instance identity, unit
 * naming, port, and CPU/IO tier as the packaged profile.
 */
export function renderDaemonUnit(opts: DaemonRenderOptions = {}): string {
  const c = context(opts)
  return generatedUnit(c.profile === 'dev' ? renderDevDaemon(c) : renderPackagedDaemon(c, opts))
}

export interface TunnelUnitOptions {
  instanceId?: string
  /** Absolute path of the podium-tunnel binary (native/podium-tunnel). */
  binary: string
  /** The local origin cloudflared forwards to, e.g. http://127.0.0.1:18787. */
  origin: string
  /** The server's control socket (serverControlSocketPath). */
  socket: string
  /** Absolute path of cloudflared. Omitted: found on the unit's PATH. */
  cloudflared?: string
}

/** systemd ExecStart= quoting: double quotes, with `"` and `\` escaped and `%` doubled. */
function execArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`
}

/**
 * The OPT-IN quick-tunnel unit (POD-4640): podium-tunnel owns a cloudflared child,
 * restarts it with backoff, and posts each new trycloudflare URL to the server's
 * control socket.
 *
 * Its own unit, bound to nothing: a quick tunnel's URL only changes when cloudflared
 * restarts, and the parent (with the server under it) restarts on every update and
 * self-handover — so no PartOf/Requires on the parent, and a Podium restart leaves the
 * tunnel and its URL alone. The default KillMode=control-group takes cloudflared down
 * with the unit. Never part of {@link renderSystemdFiles}: only `podium tunnel enable`
 * writes it.
 */
export function renderTunnelUnit(opts: TunnelUnitOptions): string {
  const c = context(opts.instanceId === undefined ? {} : { instanceId: opts.instanceId })
  const exec = [
    opts.binary,
    '--origin',
    opts.origin,
    '--socket',
    opts.socket,
    ...(opts.cloudflared ? ['--cloudflared', opts.cloudflared] : []),
  ]
    .map(execArg)
    .join(' ')
  return generatedUnit(`[Unit]
Description=Podium quick tunnel (supervised cloudflared; tells the server each new URL)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=PODIUM_INSTANCE=${c.instanceId}
# cloudflared is found on this PATH, unless --cloudflared names it.
Environment=PATH=${USER_RUNTIME_PATH}
ExecStart=${exec}
# podium-tunnel restarts cloudflared itself; this only covers podium-tunnel dying.
Restart=always
RestartSec=5
# 78: it can never succeed by restarting — the server refused the URL (PODIUM_PUBLIC_URL
# owns it, or this box is not a server) or another podium-tunnel is already running.
RestartPreventExitStatus=${CHILD_REFUSAL_EXIT_CODE}

[Install]
WantedBy=default.target
`)
}

// There is no web-build unit any more (POD-1985). The server runs those builds
// itself, in batch-tier transient scopes. Health probing and git-HEAD redeploy
// units are gone too (POD-2506): the parent watchdog + self-handover subsume
// them. The dev profile now runs the installed parent with an explicit publisher checkout.

/** Render the complete file set for either the release bundle or the dev host. */
export function renderSystemdFiles(opts: SystemdRenderOptions = {}): RenderedSystemdFiles {
  const c = context(opts)
  return {
    units: {
      [c.parentUnit]: renderParentUnit({
        profile: c.profile,
        instanceId: c.instanceId,
        port: c.port,
        ...(c.profile === 'dev' ? { home: c.home, repoRoot: c.repoRoot } : {}),
      }),
    },
  }
}

/** Write a rendered profile, used by the build and the explicit dev-host renderer. */
export function writeSystemdFiles(
  outputDir: string,
  opts: SystemdRenderOptions = {},
  healthProbePath = join(outputDir, '..', 'podium-health-probe.sh'),
): void {
  const rendered = renderSystemdFiles(opts)
  mkdirSync(outputDir, { recursive: true })
  for (const [name, body] of Object.entries(rendered.units)) {
    writeFileSync(join(outputDir, name), body)
  }
  if (rendered.healthProbe) writeFileSync(healthProbePath, rendered.healthProbe, { mode: 0o755 })
}

/**
 * Run a lifecycle command quietly, folding its stderr into the thrown error instead of letting
 * it reach the operator's terminal. Callers report failure in their own words (an installer that
 * recovers should not also print the raw `systemctl` complaint it recovered from).
 */
function run(cmd: string, args: string[]): void {
  try {
    execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (e) {
    const detail = (e as { stderr?: Buffer }).stderr?.toString().trim().split('\n')[0]
    throw new Error(detail ? `${cmd}: ${detail}` : (e as Error).message)
  }
}

/** {@link run} for a command that waits for a systemd job: the caller's event loop stays free. */
async function runWaiting(cmd: string, args: string[]): Promise<void> {
  try {
    await promisify(execFile)(cmd, args)
  } catch (e) {
    const detail = (e as { stderr?: string }).stderr?.trim().split('\n')[0]
    throw new Error(detail ? `${cmd}: ${detail}` : (e as Error).message)
  }
}

export function hasSystemctl(): boolean {
  try {
    execFileSync('systemctl', ['--version'], { stdio: 'ignore', timeout: 1_500 })
    return true
  } catch {
    return false
  }
}
function systemctlSucceeds(args: string[]): boolean {
  try {
    execFileSync('systemctl', ['--user', ...args], { stdio: 'ignore', timeout: 1_500 })
    return true
  } catch {
    return false
  }
}

/** True only while systemd considers the user unit active. */
export function systemdUnitActive(unit: string): boolean {
  return systemctlSucceeds(['is-active', '--quiet', unit])
}

/** Persistent enablement only. is-enabled's exit code also accepts static and runtime units. */
export function systemdUnitEnabled(unit: string): boolean {
  try {
    return (
      execFileSync('systemctl', ['--user', 'is-enabled', unit], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1_500,
      }).trim() === 'enabled'
    )
  } catch {
    return false
  }
}

/**
 * Whether this process belongs to the unit, whatever state systemd reports for it. A unit that
 * is starting or stopping is not `active`, although the process asking is its main process.
 */
export function runsInSystemdUnit(
  unit: string,
  readCgroup: () => string = () => readFileSync('/proc/self/cgroup', 'utf8'),
): boolean {
  try {
    return readCgroup()
      .split('\n')
      .some((line) => line.split(':').slice(2).join(':').split('/').includes(unit))
  } catch {
    return false
  }
}

/**
 * True when systemd can resurrect the unit, including enabled-but-currently-restarting units.
 * Active-but-disabled units also count because role demotion must stop their current process.
 */
export function systemdUnitManaged(unit: string): boolean {
  return systemdUnitActive(unit) || systemctlSucceeds(['is-enabled', '--quiet', unit])
}

/**
 * Whether `systemctl --user` can actually reach a user manager. `hasSystemctl()` only proves the
 * binary is installed; the *user* instance additionally needs a session bus at
 * /run/user/<uid>/bus, which is missing on container-based VPS images, on hosts with pam_systemd
 * disabled, and under `sudo`/`su` without a login session. Without this probe the first real
 * `systemctl --user` call is what discovers the problem — by printing "Failed to connect to bus:
 * No medium found" mid-install, even though we go on to fall back successfully.
 */
export function hasUserSystemd(): boolean {
  try {
    execFileSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore', timeout: 1_500 })
    return true
  } catch {
    return false
  }
}

export function userSystemdUnavailable(): InstallResult {
  return {
    ok: false,
    reason: 'this host has no systemd user session (nothing is listening on the user D-Bus)',
    remedy:
      `If the host does run systemd, \`sudo loginctl enable-linger ${userInfo().username}\`, ` +
      'reconnect over SSH, then re-run `podium setup` to convert this into a service.',
  }
}

export function reloadUserSystemd(): void {
  run('systemctl', ['--user', 'daemon-reload'])
}

export interface InstallResult {
  ok: boolean
  reason?: string
  /** One actionable sentence for THIS reason, so the fallback message can stay specific. */
  remedy?: string
  /**
   * Installed, but it will NOT survive logout or reboot, and the one command that fixes it
   * (POD-5932): linger is off. An unprivileged SSH session usually cannot turn it on, and
   * without it the user manager — and the server with it — stops when the user logs out.
   */
  lingerRemedy?: string
}

export interface InstallSystemdDeps {
  /** Override the profile; otherwise recover it from the installed generated unit. */
  renderOptions?: SystemdRenderOptions

  hasSystemctl?: () => boolean
  hasUserSystemd?: () => boolean
  unitDir?: () => string
  readUnit?: (path: string) => string
  run?: (cmd: string, args: string[]) => void
  /** Whether logind will keep this user's manager running without a session. */
  lingerEnabled?: (user: string) => boolean
}

/** logind records linger as a file per user; reading it needs no privilege and no bus. */
function lingerEnabled(user: string): boolean {
  return existsSync(join('/var/lib/systemd/linger', user))
}

function lingerRemedy(user: string): string {
  return `Run \`sudo loginctl enable-linger ${user}\` once to keep it running.`
}

function systemdUnavailable(deps: InstallSystemdDeps): InstallResult | undefined {
  if (!(deps.hasSystemctl ?? hasSystemctl)())
    return {
      ok: false,
      reason: 'systemd is not installed on this host',
      remedy: 'To start it at boot, add an "@reboot" entry with `crontab -e`.',
    }
  if (!(deps.hasUserSystemd ?? hasUserSystemd)()) return userSystemdUnavailable()
  return undefined
}

export interface SystemdServiceCheck {
  ok: boolean
  detail: string
  /** Current reachability is independent of whether this service will return after reboot. */
  active?: boolean
}

export interface InspectUserServiceDeps {
  unitActive?: (unit: string) => boolean
  unitEnabled?: (unit: string) => boolean
  lingerEnabled?: (user: string) => boolean
}

/** Shared read-only requirements for services installed by setup. */
export function inspectUserService(
  definition: () => UserUnitDefinition,
  label: string,
  deps: InspectUserServiceDeps = {},
  requireLinger = true,
): SystemdServiceCheck {
  try {
    const unit = definition()
    const problems: string[] = []
    if (unit.current === undefined) problems.push(`${label} service definition is missing.`)
    else if (unit.needsWrite) problems.push(`${label} service definition is out of date.`)
    const active = (deps.unitActive ?? systemdUnitActive)(unit.unit)
    if (!active) problems.push(`${label} is stopped.`)
    if (!(deps.unitEnabled ?? systemdUnitEnabled)(unit.unit))
      problems.push(`${label} service is not enabled for reboot.`)
    const user = userInfo().username
    if (requireLinger && !(deps.lingerEnabled ?? lingerEnabled)(user))
      problems.push(`The service stops at logout. ${lingerRemedy(user)}`)
    return {
      ok: problems.length === 0,
      active,
      detail: problems.length
        ? problems.join(' ')
        : requireLinger
          ? 'Running; survives logout and reboot.'
          : 'Running; enabled for reboot.',
    }
  } catch (error) {
    return {
      ok: false,
      detail: `Could not inspect the ${label} service: ${(error as Error).message}`,
    }
  }
}

/** Read-only inspection of the state installSystemd promises, including logout/reboot survival. */
export function inspectSystemd(
  port: number,
  instanceId: string = resolveInstanceId(),
  deps: Omit<InstallSystemdDeps, 'run'> & InspectUserServiceDeps = {},
): SystemdServiceCheck {
  const unavailable = systemdUnavailable(deps)
  if (unavailable) return { ok: false, detail: `${unavailable.reason}. ${unavailable.remedy}` }
  return inspectUserService(() => parentUnitDefinition(port, instanceId, deps), 'Podium', deps)
}

/**
 * Retire the daily updater from installs created by older Podium releases. Disabling before
 * unlinking removes systemd's enablement symlink and stops the timer; the caller's daemon-reload
 * then makes the removed definitions disappear from the user manager as part of normal setup.
 */
function removeLegacyUpdateTimer(
  dir: string,
  instanceId: string,
  runCommand: (cmd: string, args: string[]) => void,
): void {
  const timer = instanceUpdateTimerName(instanceId)
  const service = instanceServiceName('update', instanceId)
  if (existsSync(join(dir, timer))) {
    runCommand('systemctl', ['--user', 'disable', '--now', timer])
  }
  rmSync(join(dir, timer), { force: true })
  rmSync(join(dir, service), { force: true })
}

/**
 * Render + install the `--user` units for `mode` and enable+start them. Every
 * managed mode installs the single parent unit (POD-2506), including daemon-only
 * join — the parent reads config.mode and supervises only the daemon child.
 * Best-effort: returns {ok:false, reason} when systemd is absent or a step fails.
 */
export function installSystemd(
  mode: PodiumConfig['mode'],
  port: number,
  instanceId: string = resolveInstanceId(),
  deps: InstallSystemdDeps = {},
): InstallResult {
  if (mode === 'client') return { ok: false, reason: 'client mode has no supervised unit' }
  const unavailable = systemdUnavailable(deps)
  if (unavailable) return unavailable
  const dir = (deps.unitDir ?? userUnitDir)()
  const runCommand = deps.run ?? run
  try {
    const definition = parentUnitDefinition(port, instanceId, deps)
    const parentUnit = definition.unit
    mkdirSync(dir, { recursive: true })
    removeLegacyUpdateTimer(dir, instanceId, runCommand)
    if (definition.needsWrite) writeFileSync(definition.path, definition.desired)
    runCommand('systemctl', ['--user', 'daemon-reload'])
    // Linger so the units run without an active login session (headless VPS over SSH).
    const user = userInfo().username
    try {
      runCommand('loginctl', ['enable-linger', user])
    } catch {
      // Checked below: polkit refuses an unprivileged SSH session, and saying nothing here
      // let setup claim "survives reboot" for a server that stopped at logout (POD-5932).
    }
    // A joined machine's parent reports READY only once its daemon reaches the REMOTE server,
    // so a blocking start waits on the network: with a wrong address it sat silent for the
    // whole systemd start timeout (~3 min) before setup even began its own 30 s wait (POD-7807).
    // The join watches the daemon's connectivity itself, so it only queues the start here.
    runCommand('systemctl', [
      '--user',
      'enable',
      '--now',
      ...(mode === 'daemon' ? ['--no-block'] : []),
      parentUnit,
    ])
    if (!(deps.lingerEnabled ?? lingerEnabled)(user))
      return {
        ok: true,
        lingerRemedy: lingerRemedy(user),
      }
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: (e as Error).message }
  }
}

/**
 * Write a user unit file (idempotent) and return its path — used by reconcile to put the
 * per-role unit in place before the separate enable and start steps. Callers render a single role body.
 */
export function writeUserUnit(unit: string, body: string): string {
  const path = join(userUnitDir(), unit)
  mkdirSync(userUnitDir(), { recursive: true })
  writeFileSync(path, body)
  return path
}

/**
 * Arm the named user units for reboot without starting them. The topology migration
 * runtime-masks the legacy units before its separate start step; `enable --now` here
 * would start the parent too early and make the production ordering differ from the
 * migration state machine.
 */
export function enableSystemdUnits(
  units: string[],
  deps: { run?: (cmd: string, args: string[]) => void } = {},
): void {
  const runCommand = deps.run ?? run
  runCommand('systemctl', ['--user', 'daemon-reload'])
  runCommand('systemctl', ['--user', 'enable', ...units])
}

/**
 * Disable + stop the named user units, so a changed deployment mode (a cutover) can never
 * be resurrected by a `Restart=always` unit or a reboot. `disable --now` is the "stop AND
 * forget" step — `podium stop` alone leaves the unit enabled, which is right for stop but
 * wrong for a role switch.
 */
export function disableSystemdUnits(units: string[]): void {
  run('systemctl', ['--user', 'disable', '--now', ...units])
}

/**
 * Prevent the named units from being resurrected on reboot/reload without stopping their current
 * processes. Target promotion uses this for its in-flight daemon: the daemon remains available for
 * a lost promote-reply retry, while systemd can no longer create a second copy later.
 */
export function disarmSystemdUnits(units: string[]): void {
  run('systemctl', ['--user', 'disable', ...units])
}

interface RuntimeUnitDeps {
  run?: (cmd: string, args: string[]) => void
  runtimeDir?: () => string
}

function runtimeControlDir(deps: RuntimeUnitDeps): string {
  const environment: Record<string, string | undefined> = process.env
  const root = deps.runtimeDir?.() ?? environment.XDG_RUNTIME_DIR ?? `/run/user/${userInfo().uid}`
  return join(root, 'systemd', 'user.control')
}

function runtimeMaskPath(unit: string, deps: RuntimeUnitDeps): string {
  if (basename(unit) !== unit || !/\.(service|timer)$/.test(unit))
    throw new Error(`not a user unit name: ${unit}`)
  return join(runtimeControlDir(deps), unit)
}

function runtimeMaskState(path: string): 'absent' | 'mask' | 'definition' {
  try {
    return lstatSync(path).isSymbolicLink() && readlinkSync(path) === '/dev/null'
      ? 'mask'
      : 'definition'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    throw error
  }
}

/** Only our runtime fence, not a persistent operator mask. */
export function systemdUnitRuntimeMasked(unit: string, deps: RuntimeUnitDeps = {}): boolean {
  return runtimeMaskState(runtimeMaskPath(unit, deps)) === 'mask'
}

/**
 * Runtime-only mask: a running unit stays up, but Restart=always cannot
 * resurrect it. The mask lives in /run and vanishes on reboot, so a kill
 * mid-handover still boots into the fully-armed legacy set.
 */
export function maskSystemdUnitsRuntime(units: string[], deps: RuntimeUnitDeps = {}): void {
  if (units.length === 0) return
  const paths = units.map((unit) => ({ unit, path: runtimeMaskPath(unit, deps) }))
  // A persistent user definition outranks an ordinary `mask --runtime` link.
  // user.control precedes it without changing the reboot-safe persistent file.
  for (const { unit, path } of paths)
    if (runtimeMaskState(path) === 'definition')
      throw new Error(`refusing to overwrite a runtime user unit definition: ${unit}`)
  mkdirSync(runtimeControlDir(deps), { recursive: true })
  for (const { path } of paths) {
    try {
      symlinkSync('/dev/null', path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || runtimeMaskState(path) !== 'mask')
        throw error
    }
  }
  ;(deps.run ?? run)('systemctl', ['--user', 'daemon-reload'])
}

export function unmaskSystemdUnits(units: string[], deps: RuntimeUnitDeps = {}): void {
  if (units.length === 0) return
  for (const unit of units) {
    const path = runtimeMaskPath(unit, deps)
    if (runtimeMaskState(path) === 'mask') rmSync(path, { force: true })
  }
  // Also clear an ordinary runtime mask left by an older migrator. Neither
  // operation removes a caller's non-mask definition or its .d drop-ins.
  // Limit systemctl to runtime state so persistent operator masks survive.
  ;(deps.run ?? run)('systemctl', ['--user', '--runtime', 'unmask', ...units])
}

/**
 * Start the named user units. `--no-block` only queues the start: a Podium process that waited
 * for it could be the very process the unit takes over from, or the one systemd is stopping,
 * and then both sides wait until systemd kills it (POD-9232). Only a command that is not part
 * of the running stack may wait.
 */
export function startSystemdUnits(
  units: string[],
  deps: { wait?: boolean; run?: (cmd: string, args: string[]) => void } = {},
): void {
  if (units.length === 0) return
  ;(deps.run ?? run)('systemctl', [
    '--user',
    'start',
    ...(deps.wait ? [] : ['--no-block']),
    ...units,
  ])
}

/** Start the named user units, or restart them when they already run. */
export function restartSystemdUnits(units: string[]): void {
  if (units.length === 0) return
  run('systemctl', ['--user', 'restart', ...units])
}

function resetRetiredFailedUnits(
  units: readonly string[],
  runCommand: (cmd: string, args: string[]) => void,
): void {
  for (const unit of units) {
    try {
      runCommand('systemctl', ['--user', 'reset-failed', unit])
    } catch (error) {
      // Inactive names may already have been collected; other failures surface.
      if (!(error instanceof Error) || !/\bnot loaded\b/.test(error.message)) throw error
    }
  }
}

/** Remove enablement that systemctl cannot see through the runtime fence. */
function removeRetiredUnitLinks(dir: string, units: readonly string[]): void {
  if (!existsSync(dir)) return
  const definitions = new Set(units.map((unit) => resolve(dir, unit)))
  const removeSelectedLink = (path: string) => {
    if (definitions.has(resolve(dirname(path), readlinkSync(path)))) rmSync(path)
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) removeSelectedLink(path)
    // Only immediate dependency directories; never follow an operator's
    // symlinked directory or recurse into drop-ins or unrelated configuration.
    else if (entry.isDirectory() && /\.(?:wants|requires|upholds)$/.test(entry.name)) {
      for (const link of readdirSync(path, { withFileTypes: true })) {
        if (link.isSymbolicLink()) removeSelectedLink(join(path, link.name))
      }
    }
  }
}

/**
 * Stop, disable, unlink, and daemon-reload so the definitions disappear.
 * Used only AFTER the parent reports healthy. Empty input is a no-op.
 */
export async function removeUserUnits(
  units: string[],
  deps: {
    unitDir?: () => string
    runtimeDir?: () => string
    run?: (cmd: string, args: string[]) => void | Promise<void>
    afterStop?: (unit: string, remaining: number) => void | Promise<void>
    beforeRemove?: () => void | Promise<void>
  } = {},
): Promise<void> {
  if (units.length === 0) return
  const dir = (deps.unitDir ?? userUnitDir)()
  const runCommand = deps.run ?? run
  for (let i = 0; i < units.length; i++) {
    const unit = units[i] as string
    try {
      // One unit per transaction deliberately exposes the real crash boundary
      // between legacy stops; the healthy parent already owns the workload.
      // Stopping a unit can take its whole stop timeout, and the parent waits here:
      // it has to hear its own stop meanwhile.
      await (deps.run ?? runWaiting)('systemctl', ['--user', 'disable', '--now', unit])
    } catch {
      // absent / already disabled — still unlink
    }
    await deps.afterStop?.(unit, units.length - i - 1)
  }
  await deps.beforeRemove?.()
  // Keep the runtime fence and definitions until all old processes have stopped.
  // A masked unit hides its [Install] section from systemctl disable, so remove
  // only links to these exact definitions before removing the definitions.
  removeRetiredUnitLinks(dir, units)
  // Clear failure while every name is still known and fenced: a crash after
  // unlink must not strand a not-found failed unit that discovery cannot see.
  resetRetiredFailedUnits(units, runCommand)
  for (const unit of units) {
    rmSync(join(dir, unit), { force: true })
  }
  unmaskSystemdUnits(units, { run: runCommand, runtimeDir: deps.runtimeDir })
  runCommand('systemctl', ['--user', 'daemon-reload'])
  resetRetiredFailedUnits(units, runCommand)
}
