import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import {
  configPath,
  forgetConfig,
  inspectConfig,
  loadConfig,
  resolveConnectEnabled,
  resolvePort,
  saveConfig,
  stateDir,
  withConfigWriteLock,
} from '@podium/runtime/config'
import {
  CHECK_ERROR_SENTENCES,
  type CheckResult,
  normalizeCheckResult,
} from '@podium/runtime/connect-check'
import { clearConnectivity, readLiveConnectivity } from '@podium/runtime/connectivity'
import { decodeJoin } from '@podium/runtime/join'
import { loadSupervisorState } from '@podium/runtime/machine-supervisor'
import { httpOriginOf } from '@podium/runtime/server-follow'
import {
  assertModeWritable,
  assertPublicUrlWritable,
  commandExists,
  ephemeralTunnelWarning,
  type NetworkOption,
  networkOptionCommand,
  networkOptionTool,
  validatePublicUrl,
} from '@podium/runtime/setup'
import { prepareSetupEnrollment } from '@podium/runtime/setup-enrollment'
import { serverControlSocketPath } from '@podium/runtime/user-socket'
import { applyJoinToken } from './cli-join'
import { localStableLink, stopBackend } from './cli-lifecycle'
import { realCheckReachability } from './cli-reachability'
import { hasSystemctl, hasUserSystemd } from './cli-systemd'
import { realTailscaleDeps, type TailscaleDeps, tailscaleStep } from './setup-tailscale'
import { isCancel, onInterrupt, type SetupIO } from './setup-ui'
import {
  bundledCloudflaredPath,
  type EnableTunnelResult,
  disableTunnel as realDisableTunnel,
  downloadCloudflared as realDownloadCloudflared,
  enableTunnel as realEnableTunnel,
  waitForTunnelUrl as realWaitForTunnelUrl,
} from './tunnel-cli'

export type { SetupIO } from './setup-ui'

export interface StartBackendOpts {
  persistence: 'systemd' | 'detached'
  /** 'daemon' = a joined worker (start just the daemon); host modes start the split. */
  mode: HostMode | 'daemon'
  port: number
}
export interface StartBackendResult {
  /** What actually got set up (systemd install can fall back to detached). */
  effectivePersistence: 'systemd' | 'detached'
  message: string
}

export interface SetupDeps {
  /** Injected for testing; defaults to setting it on the running server ({@link setLoginPasswordNow}). */
  setPassword?: (password: string) => Promise<void>
  /** Injected for testing; defaults to asking the running server ({@link loginPasswordIsSet}). */
  passwordIsSet?: () => Promise<boolean>
  /**
   * Injected for testing; defaults to {@link ensureServerForSetup}: make sure a Podium server
   * answers on this machine before the address is checked, starting one when none does.
   */
  ensureServer?: (mode: HostMode, port: number) => Promise<EnsureServerResult>
  /** Injected for testing; defaults to stopping the backend setup started (`stopBackend`). */
  stopServer?: () => Promise<void>
  /**
   * Injected for testing; defaults to SIGINT. Ctrl-C outside a prompt (while a spinner
   * runs) must still undo what setup started. Returns the function that unregisters it.
   */
  onInterrupt?: (handler: () => void) => () => void
  /** Injected for testing; defaults to real systemd-install / detached-spawn. */
  startBackend?: (opts: StartBackendOpts) => Promise<StartBackendResult>
  /** Injected for testing; defaults to observing the daemon cross-process connectivity. */
  waitForEnrollment?: () => Promise<void>
  /**
   * Injected for testing; defaults to {@link probeJoinServer}: a sentence when the join code's
   * server address cannot work (it does not resolve, or refuses the connection), else undefined.
   */
  probeJoinServer?: (serverUrl: string) => Promise<string | undefined>
  /**
   * `--confirm-url-change` (PDM-26): the operator has already said that replacing
   * a live public URL — and stranding every machine that joined at the old one —
   * is what they mean. Without it the flow asks, which is the right shape for a
   * terminal; the flag exists so a scripted re-run does not hang on the prompt.
   */
  confirmUrlChange?: boolean
  /**
   * This machine is being configured AS PART OF INSTALLING IT (`podium install-finish`), so
   * the backend's first boot must already see the persistence choice.
   *
   * Without it the freshly installed hub starts before `persistence` is written, and
   * `/readiness` correctly answers `activation_pending / restart_required` with the data
   * plane BLOCKED — a one-paste install that silently needs a restart before anything works.
   * Found by the two-container end-to-end run: minting a join code on the new hub answered
   * `server_not_ready`, `stale: ["persistence"]`.
   *
   * `runVpsSetup` has always passed it. The CLI flow could not have wanted it before, because
   * until POD-3274 nothing ran it on a machine that had just been installed.
   */
  activateImmediately?: boolean
  /**
   * Injected for testing; defaults to a PATH walk. Answers whether the tool a reachability
   * option needs — `tailscale`, `cloudflared` — can actually be run on this machine, so the
   * flow can offer install instructions instead of a command that cannot work.
   */
  hasCommand?: (binary: string) => boolean
  /**
   * Injected for testing; defaults to asking Podium Connect to probe the pasted URL from
   * the outside (POD-4534 — see cli-reachability.ts for why it is a direct ConnectClient
   * rather than the local server's `connect.check` router). `undefined` = "we could not
   * ask" (Connect off, no installation identity yet, cloud unreachable): no opinion, and
   * the flow proceeds exactly as it would with no check. A failed probe NEVER blocks —
   * the flow warns and asks, and the operator's yes is honoured. Tests stub this, so no
   * test performs network I/O.
   */
  checkReachability?: (url: string) => Promise<CheckResult | undefined>
  /**
   * THE MANAGED QUICK TUNNEL (POD-3274). Injected for testing; the defaults download
   * cloudflared, install the podium-tunnel user unit and read the URL the server records.
   * No test may touch the network or systemd, so each step has a seam.
   */
  managedTunnel?: Partial<ManagedTunnelDeps>
  /** Injected for testing: Tailscale's state and the commands setup runs (POD-3274). */
  tailscale?: Partial<TailscaleDeps>
  /** Injected for testing: fetch a tailnet-only URL from this machine (Tailscale Serve). */
  checkInside?: (url: string, budgetMs?: number) => Promise<boolean>
  /** Injected for testing: hand the running server its new address (the control socket). */
  recordPublicUrl?: (url: string) => Promise<void>
}

/** What the managed Cloudflare quick tunnel needs from the machine. */
export interface ManagedTunnelDeps {
  /** cloudflared is on PATH, or setup already downloaded it beside podium. */
  hasCloudflared: () => boolean
  /** A systemd user session exists to keep podium-tunnel running. */
  canSupervise: () => boolean
  /** Fetch Cloudflare's own cloudflared build; resolves to where it was put. */
  download: () => Promise<string>
  /** Install and start the podium-tunnel unit. */
  enable: () => EnableTunnelResult
  /** Stop and remove it again: setup undoing a tunnel it started. */
  disable: () => void
  /** Resolve to the first quick-tunnel URL the server records that is not `previous`. */
  waitForUrl: (previous?: string) => Promise<string | undefined>
  /** The running server's stable Connect link, when it offers one (POD-5921). */
  stableLink: () => Promise<string | undefined>
}

function managedTunnelDeps(
  hasCommand: (binary: string) => boolean,
  over: Partial<ManagedTunnelDeps> = {},
): ManagedTunnelDeps {
  return {
    hasCloudflared: () => hasCommand('cloudflared') || existsSync(bundledCloudflaredPath()),
    canSupervise: () => hasSystemctl() && hasUserSystemd(),
    download: () => realDownloadCloudflared(),
    enable: () => realEnableTunnel(),
    disable: () => void realDisableTunnel(),
    waitForUrl: (previous) => realWaitForTunnelUrl(previous ? { previous } : {}),
    stableLink: () => localStableLink(resolvePort(loadConfig())),
    ...over,
  }
}

const JOIN_CONNECT_TIMEOUT_MS = 30_000
const JOIN_CONNECT_POLL_MS = 100

/** Wait for this join attempt to reach an authenticated daemon handshake. The daemon's
 * connectivity file is the cross-process truth: a parent PID or a started systemd unit says
 * nothing about whether the source accepted the credential.
 *
 * Read it through the POD-3815 liveness fence (POD-3826). The file is shared by every
 * process that has ever held this machine's link, so a record outlives its writer — and
 * all three terminal branches below would then answer for a daemon that is gone: a stale
 * `connected` returns success with no live link, a stale `unauthorized`/`blocked` throws a
 * rejection that may be long over. Suppressing the dead writer's record settles all three
 * at once, and leaves the loop seeing nothing — which is exactly the state of a join that
 * has not happened yet, so it keeps waiting for the real daemon until the deadline. */
export async function waitForDaemonEnrollment(
  opts: {
    timeoutMs?: number
    pollMs?: number
    now?: () => number
    sleep?: (ms: number) => Promise<void>
  } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? JOIN_CONNECT_TIMEOUT_MS
  const pollMs = opts.pollMs ?? JOIN_CONNECT_POLL_MS
  const now = opts.now ?? Date.now
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = now() + timeoutMs
  let lastError: string | undefined
  let serverUrl: string | undefined
  while (now() < deadline) {
    // `.status` only: whether the fence could VERIFY the writer's identity does
    // not change what a join should do. A record it let through is the best fact
    // available, and one it suppressed leaves the loop with nothing — which is
    // exactly the state of a join that has not happened yet, so it keeps polling
    // (POD-3826, POD-3837).
    const status = readLiveConnectivity()?.status
    if (status?.state === 'connected') return
    if (status?.state === 'unauthorized') {
      throw new Error(
        `daemon was rejected by the server (${status.authorizationReason ?? 'auth-failed'})`,
      )
    }
    if (status?.state === 'blocked') {
      throw new Error(
        `daemon was blocked by the server (${status.blockedReason ?? 'unknown reason'})`,
      )
    }
    lastError = status?.lastError ?? lastError
    serverUrl = status?.serverUrl ?? serverUrl
    await sleep(pollMs)
  }
  throw new Error(
    `daemon did not connect${serverUrl ? ` to ${serverUrl}` : ''} within ${Math.ceil(timeoutMs / 1_000)} seconds${
      lastError ? ` (${lastError})` : ''
    }`,
  )
}

/** Default backend starter: systemd install (with detached fallback) or a detached spawn. Works
 *  for host modes (start the server + daemon split) AND a joined worker (start just the daemon).
 *  Exported as THE one start-backend engine (issue #20) — interactive setup, the
 *  non-interactive `podium setup --join`, and the pending-persistence reconcile all share it. */
export async function startBackendEngine(opts: StartBackendOpts): Promise<StartBackendResult> {
  const { persistence, mode, port } = opts
  const { startDetachedStack } = await import('./cli-spawn')
  // Tear down any previously-running backend first, so switching modes (or reconfiguring) never
  // leaves the old server/daemon running alongside the new one. No-op on a fresh box.
  const { stopBackend } = await import('./cli-lifecycle')
  await stopBackend()
  // A stale connected/refused record belongs to a previous attempt and cannot prove this one.
  // Clear it only after the previous backend has stopped, then let the new daemon be the writer.
  if (mode === 'daemon') clearConnectivity()
  const what = mode === 'daemon' ? 'daemon' : 'server + daemon'
  let result: StartBackendResult
  if (persistence === 'systemd') {
    const { installSystemd } = await import('./cli-systemd')
    const res = installSystemd(mode, port)
    if (res.ok) {
      result = {
        effectivePersistence: 'systemd',
        message: res.lingerRemedy
          ? `Installed + started the ${what} as a systemd service, but it stops when you log out ` +
            `and does not come back after a reboot. ${res.lingerRemedy}`
          : `Installed + started the ${what} as a systemd service — survives reboot.`,
      }
    } else {
      const { serverUp } = await startDetachedStack(mode, port, loadConfig().bindHost)
      // Not an error the operator has to act on: the ${what} IS running. Say what we could not do,
      // what we did instead, and the one consequence that matters (it won't come back on reboot).
      const lines = [
        `Could not install a systemd service — ${res.reason}.`,
        `Started the ${what} detached instead: working now, but it will not come back after a reboot.`,
      ]
      if (!serverUp) lines.push('It did not come up, though — check ~/.podium/logs/.')
      if (res.remedy) lines.push(res.remedy)
      result = { effectivePersistence: 'detached', message: lines.join('\n') }
    }
  } else {
    const { serverUp } = await startDetachedStack(mode, port, loadConfig().bindHost)
    result = {
      effectivePersistence: 'detached',
      message: serverUp
        ? `Started the ${what} (detached) — runs until reboot. Use \`podium status\` / \`podium stop\` to manage.`
        : 'Did not come up — check ~/.podium/logs/.',
    }
  }
  return result
}

/**
 * Whether `podium setup` / `--reconfigure` should launch the interactive terminal flow.
 * It's THE interactive command (nothing invokes it headless), so the only guard is a TTY:
 * without a terminal the prompts would hang, so we fall through to serving the web UI. The
 * menu lets you switch into ANY mode, so it's offered regardless of the current mode.
 */
export function shouldRunCliSetup(opts: {
  forceSetup: boolean
  firstRunNeedsSetup: boolean
  isTTY: boolean
}): boolean {
  // Interactive only (a TTY): headless/systemd/piped runs must never block on a prompt —
  // they fall through to serving the web setup URL. Trusted local launchers apply their default
  // before this decision, so firstRunNeedsSetup is already false for that path.
  return (opts.forceSetup || opts.firstRunNeedsSetup) && opts.isTTY
}

type HostMode = 'all-in-one' | 'server'
/** What the mode menu can return. The three modes, plus the host-only quick edits. */
type SetupChoice = HostMode | 'daemon' | 'url' | 'password'

/**
 * WHAT THE DEPLOYMENT OWNS, THIS COMMAND MAY NOT WRITE (PDM-26).
 *
 * Printed and refused UP FRONT rather than at the write: the setup flow asks a
 * string of questions before it saves anything, and letting an operator answer
 * all of them only to be told the answer cannot be kept is the worst version of
 * this refusal. Returns false when the flow must not proceed.
 */
function deploymentOwns(io: SetupIO, what: 'mode' | 'publicUrl'): boolean {
  try {
    if (what === 'mode') assertModeWritable()
    else assertPublicUrlWritable()
    return false
  } catch (e) {
    io.error((e as Error).message)
    return true
  }
}

/**
 * REPLACING A LIVE PUBLIC URL (PDM-26). The old URL is inside every join token
 * and every paired device's record. With Podium Connect on, each of them finds
 * the new one on its own (POD-4533, POD-5921): the server publishes it, and a
 * client that loses the old one asks Connect and checks the new one holds this
 * installation's key. Only a browser cannot, because its page lives at the old
 * address. With Connect off nothing tells them, so that one case is still a
 * question — `--confirm-url-change` answers it ahead of time for a scripted run.
 */
async function confirmUrlChange(
  io: SetupIO,
  next: string,
  preConfirmed: boolean,
): Promise<boolean> {
  const current = loadConfig().publicUrl
  if (!current || current === next) return true
  // A quick-tunnel address was always going to change; replacing it strands nothing new.
  if (next === MANAGED_TUNNEL_TARGET && ephemeralTunnelWarning(current)) return true
  if (preConfirmed) return true
  if (connectEnabled()) {
    io.step(
      `Machines and apps that joined at ${current} find the new address through Podium Connect.\n` +
        'A browser needs the new address.',
    )
    return true
  }
  io.warn(
    `This instance is already reachable at ${current}.\n` +
      'Podium Connect is off, so machines and apps that joined at that address will not find\n' +
      'the new one. Each has to be pointed at it by hand.',
  )
  const answer = await io.confirm({ message: `Replace it with ${next}?`, initialValue: false })
  if (!isCancel(answer) && answer) return true
  io.step('Left the URL as it was.')
  return false
}

/** Whether this server publishes its address to Podium Connect. Unreadable counts as off. */
function connectEnabled(): boolean {
  try {
    return resolveConnectEnabled()
  } catch {
    return false
  }
}

type ReachabilityChoice =
  | { publicUrl: string; networkOption: NetworkOption; managedTunnel?: false }
  /** Podium runs the quick tunnel, so the URL is not known until the server is up. */
  | { networkOption: 'cloudflare-tunnel'; managedTunnel: true }

/**
 * THE ONE-CLICK OPTION. The Cloudflare quick tunnel is the only way to be reachable that
 * needs no account and no sign-in, so it is the one Podium can run end to end: fetch
 * cloudflared when it is missing, keep it running under podium-tunnel, and record each
 * new address so joined machines can look it up. The label says Podium runs it, because
 * that is the difference from every other row.
 */
/** What {@link confirmUrlChange} names as the replacement when the URL is not known yet. */
const MANAGED_TUNNEL_TARGET = 'a Cloudflare quick tunnel'
const MANAGED_TUNNEL_LABEL = 'Cloudflare quick tunnel, managed by Podium (easiest, no account)'
const MANAGED_TUNNEL_NOTE =
  'One-click setup, with nothing to install or sign up for. Cloudflare gives no uptime guarantee for quick tunnels.'

/**
 * Get cloudflared onto this machine for the managed tunnel, asking first. False means the
 * managed tunnel cannot go ahead and the operator has been told why.
 */
async function ensureCloudflared(io: SetupIO, tunnel: ManagedTunnelDeps): Promise<boolean> {
  if (tunnel.hasCloudflared()) return true
  const tool = networkOptionTool('cloudflare-tunnel')
  const fetchIt = await io.confirm({
    message: `cloudflared is not installed. Download it now? (Cloudflare's own build, into ${bundledCloudflaredPath()})`,
    initialValue: true,
  })
  if (isCancel(fetchIt) || !fetchIt) {
    if (tool?.install) io.command(tool.install, 'Install it yourself, then re-run `podium setup`:')
    return false
  }
  const spin = io.spinner()
  spin.start('Downloading cloudflared')
  try {
    const path = await tunnel.download()
    spin.stop(`Downloaded cloudflared to ${path}.`)
    return true
  } catch (e) {
    spin.error(`Could not download cloudflared: ${(e as Error).message}`)
    if (tool?.install) io.command(tool.install, 'Install it yourself, then re-run `podium setup`:')
    return false
  }
}

/**
 * Start the managed tunnel and wait for its first address. Runs once the server is up,
 * because podium-tunnel hands each address to the running server.
 */
async function startManagedTunnel(
  io: SetupIO,
  tunnel: ManagedTunnelDeps,
  previous: string | undefined,
): Promise<string | undefined> {
  const enabled = tunnel.enable()
  if (!enabled.ok) {
    io.error(`Could not start the tunnel: ${enabled.reason}`)
    return undefined
  }
  const spin = io.spinner()
  spin.start('Starting the Cloudflare tunnel (can take a minute)')
  const url = await tunnel.waitForUrl(previous)
  if (!url) {
    spin.error('The tunnel has not reported an address yet.')
    io.command(`journalctl --user -u ${enabled.unit} -f`, 'See what it is doing:')
    io.step('Podium records the address as soon as the tunnel reports one.')
    return undefined
  }
  spin.stop(`The Cloudflare tunnel is up at ${url}`)
  // ONE paragraph per line: clack wraps note text to the terminal itself, so a line broken
  // by hand here gets broken twice and reads ragged.
  const stableLink = await tunnel.stableLink().catch(() => undefined)
  io.note(
    [
      'The address changes whenever the tunnel restarts, for example after a reboot or a dropped connection.',
      'Joined machines and the desktop and mobile apps follow it on their own.',
      ...(stableLink ? [`In a browser, bookmark this link instead: ${stableLink}`] : []),
    ].join('\n'),
    'About this address',
  )
  return url
}

/**
 * Show what the operator has to run — and, when the tool that command needs is NOT on this
 * machine, how to get it first.
 *
 * The flow used to print `tailscale funnel 18787` whether or not tailscale existed here, so
 * on a bare box the very next instruction was a command that answers `command not found`.
 * The install lines come FIRST and the reachability command after, because that is the order
 * they have to be run in.
 */
function presentReachabilityCommand(
  io: SetupIO,
  opt: NetworkOption,
  port: number,
  hasCommand: (binary: string) => boolean,
): void {
  const { command } = networkOptionCommand(opt, port)
  const tool = networkOptionTool(opt)
  const installed = tool === undefined || hasCommand(tool.binary)
  if (tool && !installed) {
    // ONE box, not one per line: four stacked boxes is the same information at four times
    // the visual weight, and `command()` already keeps each line separately selectable.
    // The docs URL is not a command, so it stays in the sentence.
    io.warn(
      `\`${tool.binary}\` is not installed on this machine.\n` +
        `Other ways to install it: ${tool.docs}`,
    )
    const steps = [tool.install, tool.signIn].filter((s): s is string => s !== undefined)
    if (steps.length > 0) {
      io.command(
        steps.join('\n'),
        tool.signIn ? `Install ${tool.binary} and sign in:` : `Install ${tool.binary}:`,
      )
    }
  }
  // The one thing on this screen the operator must COPY gets a box of its own.
  if (command) {
    io.command(command, installed ? 'Run this, then come back:' : 'Then run this and come back:')
  }
}

/** The rows of the reachability menu. Tailscale is ONE row with a nested choice. */
type ReachabilityRow = 'tailscale' | 'cloudflare-tunnel' | 'manual'

/**
 * What a reverse proxy has to do for Podium — said as requirements, not as one proxy's
 * config, because the operator who picks this row already runs a proxy of their own.
 * "On this machine" is load-bearing: the server binds 127.0.0.1 and trusts exactly one
 * proxy hop's X-Forwarded-Proto there (resolveTrustedProxyHops), so a proxy elsewhere
 * cannot reach it and its HTTPS would not be believed. The Host and X-Forwarded-Proto
 * headers are also how the server tells a proxied stranger from this machine itself
 * (isHostLocalRequest): a proxy that rewrites Host to 127.0.0.1 and sends neither would
 * look local.
 */
export function manualProxyRequirements(port: number): string {
  return [
    'Your reverse proxy needs to:',
    '',
    '• serve Podium over HTTPS, with a valid certificate, at the root of its own hostname (no path prefix)',
    `• run on this machine and forward everything to http://127.0.0.1:${port}`,
    '• pass WebSocket upgrades through, on every path, and not time out long-lived connections',
    '• pass on the Host header the browser sent, and send X-Forwarded-Proto: https',
  ].join('\n')
}

/** What every way of setting the address needs besides the IO. */
interface UrlStepOpts {
  /** The "replace a live URL" question is already answered (`--confirm-url-change`). */
  confirmUrlChange?: boolean
  hasCommand?: (binary: string) => boolean
  managedTunnel?: Partial<ManagedTunnelDeps>
  tailscale?: Partial<TailscaleDeps>
  /** Injected for testing; defaults to {@link recordPublicUrlNow}. */
  recordPublicUrl?: (url: string) => Promise<void>
}

/**
 * Reachability step: pick how this machine is reached, set it up, and record its https
 * address. Returns what was recorded, or undefined when the operator gave up.
 *
 * It runs with the server ALREADY UP (POD-3274). podium-tunnel and Tailscale hand their
 * address to a running server, and an address can only be proven to reach THIS Podium
 * while Podium answers behind it — so {@link reachLoop} checks each one the moment it is
 * recorded, instead of once at the very end when every answer was already given.
 *
 * THERE IS NO WAY BACK from here, deliberately. clack has no back of its own — its action
 * vocabulary is fixed and `escape` is aliased to `cancel` — and an invented one read as
 * noise. Ctrl-C is the one way out, and `podium setup` picks it up again.
 */
async function reachabilityStep(
  io: SetupIO,
  port: number,
  mode: HostMode,
  opts: UrlStepOpts,
): Promise<ReachabilityChoice | undefined> {
  const hasCommand = opts.hasCommand ?? commandExists
  const row = await io.select<ReachabilityRow>({
    message: 'How can clients reach this machine over the network?',
    options: [
      {
        value: 'tailscale',
        label: 'Tailscale (recommended)',
        hint: 'A real HTTPS address with no domain and no open ports — public, or private to your tailnet.',
      },
      { value: 'cloudflare-tunnel', label: MANAGED_TUNNEL_LABEL, hint: MANAGED_TUNNEL_NOTE },
      {
        value: 'manual',
        label: 'My own reverse proxy',
        hint: 'You make sure clients can reach Podium on this machine over HTTPS.',
      },
    ],
  })
  if (isCancel(row) || !row) return undefined

  if (row === 'tailscale') {
    const exposure = await io.select<'tailscale-funnel' | 'tailscale-serve'>({
      message: 'Who should be able to reach it?',
      options: [
        {
          value: 'tailscale-funnel',
          label: 'Anyone with the link (Tailscale Funnel)',
          hint: 'Public. Phones and laptops need nothing installed.',
        },
        {
          value: 'tailscale-serve',
          label: 'Only devices on my tailnet (Tailscale Serve)',
          hint: 'Private. Every device you use Podium from needs Tailscale, signed in.',
        },
      ],
    })
    if (isCancel(exposure) || !exposure) return undefined
    const url = await tailscaleStep(
      io,
      exposure === 'tailscale-funnel' ? 'funnel' : 'serve',
      port,
      { ...realTailscaleDeps, ...opts.tailscale },
    )
    return url ? recordUrl(io, mode, url, exposure, opts) : undefined
  }

  if (row === 'cloudflare-tunnel') {
    const tunnel = managedTunnelDeps(hasCommand, opts.managedTunnel)
    if (tunnel.canSupervise()) {
      if (!(await ensureCloudflared(io, tunnel))) return undefined
      const previous = loadConfig().publicUrl
      if (!(await confirmUrlChange(io, MANAGED_TUNNEL_TARGET, opts.confirmUrlChange === true)))
        return undefined
      const { publicUrl: _replaced, ...rest } = loadConfig()
      saveConfig({ ...rest, mode, networkOption: 'cloudflare-tunnel' })
      const url = await startManagedTunnel(io, tunnel, previous)
      return url
        ? { publicUrl: url, networkOption: 'cloudflare-tunnel' }
        : { networkOption: 'cloudflare-tunnel', managedTunnel: true }
    }
    // No systemd user session to keep podium-tunnel alive: fall back to running
    // cloudflared by hand and pasting its URL, exactly as before the managed tunnel.
    io.warn(
      'This machine has no systemd user session, so Podium cannot keep the tunnel running.\n' +
        'Run cloudflared yourself instead.',
    )
    presentReachabilityCommand(io, 'cloudflare-tunnel', port, hasCommand)
  } else {
    io.note(manualProxyRequirements(port), 'Your reverse proxy')
  }

  const url = await askUrl(
    io,
    row === 'manual'
      ? 'The https:// URL your reverse proxy serves'
      : networkOptionCommand('cloudflare-tunnel', port).hint,
  )
  return url ? recordUrl(io, mode, url, row, opts) : undefined
}

/** Ask for an https URL, re-asked by the prompt until it validates. Undefined on a cancel. */
async function askUrl(
  io: SetupIO,
  message: string,
  initialValue?: string,
): Promise<string | undefined> {
  const pasted = await io.text({
    message,
    placeholder: 'https://…',
    ...(initialValue ? { initialValue } : {}),
    validate: (v) =>
      v.trim() === ''
        ? 'Paste the URL, or press Ctrl-C to give up.'
        : validatePublicUrl(v).ok
          ? undefined
          : (validatePublicUrl(v) as { error: string }).error,
  })
  const v = isCancel(pasted) ? undefined : validatePublicUrl(pasted)
  return v?.ok ? v.normalized : undefined
}

/** Record an address the operator chose; shared by every row that yields one. */
async function recordUrl(
  io: SetupIO,
  mode: HostMode,
  url: string,
  networkOption: NetworkOption,
  opts: UrlStepOpts,
): Promise<ReachabilityChoice | undefined> {
  if (!(await confirmUrlChange(io, url, opts.confirmUrlChange === true))) return undefined
  saveConfig({ ...loadConfig(), mode, networkOption })
  await (opts.recordPublicUrl ?? recordPublicUrlNow)(url)
  io.success(`Saved ${url} as this instance's address.`)
  const warning = ephemeralTunnelWarning(url)
  if (warning) io.warn(warning)
  return { publicUrl: url, networkOption }
}

/** One request to the running server's control socket. Throws when nothing answers. */
async function controlRequest(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://podium${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    unix: serverControlSocketPath(),
    signal: AbortSignal.timeout(5_000),
  } as RequestInit & { unix: string })
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, json }
}

/**
 * Hand the running server its new address over its control socket, the same way
 * podium-tunnel does: the server writes it and tells Podium Connect at once, so the outside
 * check that follows finds this installation there. With no server answering on the
 * socket, the address goes into config for the next start.
 */
export async function recordPublicUrlNow(url: string): Promise<void> {
  try {
    const res = await controlRequest('POST', '/v1/public-url', { url, confirmUrlChange: true })
    if (res.status === 200) return
  } catch {
    // No server on the socket: the direct write below.
  }
  saveConfig({ ...loadConfig(), publicUrl: url })
}

const NOT_RUNNING =
  'Podium is not running, so the password cannot be set. Start it with `podium`, then run `podium setup` again.'

/**
 * Set the login password on the running server (POD-3274). A password staged in auth.json
 * is read only by a server's FIRST boot, so it could not take on a server setup had already
 * started, and a change on a configured box was silently thrown away.
 */
export async function setLoginPasswordNow(password: string): Promise<void> {
  let res: Awaited<ReturnType<typeof controlRequest>>
  try {
    res = await controlRequest('POST', '/v1/login-password', { password })
  } catch {
    throw new Error(NOT_RUNNING)
  }
  if (res.status === 200) return
  if (res.status === 404) {
    throw new Error('The running Podium is too old to take a password from here. Update it first.')
  }
  throw new Error(`Podium refused the password: ${String(res.json.error ?? res.status)}`)
}

/** Whether the running server's admin has a login password. Unknown counts as no. */
export async function loginPasswordIsSet(): Promise<boolean> {
  try {
    const res = await controlRequest('GET', '/v1/login-password')
    return res.status === 200 && res.json.set === true
  } catch {
    return false
  }
}

/** What {@link ensureServerForSetup} found or did. */
export interface EnsureServerResult {
  /** A server answers on this machine now. */
  up: boolean
  /** Setup started it, so undoing setup stops it again. */
  started: boolean
}

/**
 * Make sure a Podium server answers before the address is checked (POD-3274): podium-tunnel
 * and Tailscale hand their address to a running server, and only a running server can
 * answer a check. One that already runs is used as it is. Otherwise setup starts one,
 * detached, until the end of setup starts it for good. Nobody else can use it meanwhile:
 * with no login password yet it serves this machine only (isHostLocalRequest).
 */
export async function ensureServerForSetup(
  mode: HostMode,
  port: number,
): Promise<EnsureServerResult> {
  const answers = await controlRequest('GET', '/v1/login-password').then(
    () => true,
    () => false,
  )
  if (answers) return { up: true, started: false }
  const { startDetachedStack } = await import('./cli-spawn')
  // Whatever runs now is not a server (a joined machine's daemon, a crashed parent).
  await stopBackend()
  const { serverUp } = await startDetachedStack(mode, port, loadConfig().bindHost)
  return { up: serverUp, started: true }
}

/** How a URL is proven to work: from the internet, or — for a tailnet-only one — from here. */
export interface ReachabilityChecks {
  /** Ask Podium Connect to probe the URL from the outside. `undefined` = could not ask. */
  outside: (url: string) => Promise<CheckResult | undefined>
  /** Fetch the URL's `/version` from this machine (through the tailnet, or Cloudflare). */
  inside: (url: string, budgetMs?: number) => Promise<boolean>
}

/**
 * Fetch `/version` from this machine, retrying for up to `budgetMs`. A brand-new address
 * can take a while to answer — a quick tunnel's name once took over 15 s to reach both of
 * Cloudflare's nameservers, and a lookup in that window is cached as "no such name" for a
 * minute — so one miss right after it appears is not a verdict.
 */
async function realInsideCheck(url: string, budgetMs = 90_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs
  for (;;) {
    try {
      const res = await fetch(`${url.replace(/\/$/, '')}/version`, {
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok) return true
    } catch {
      // Not answering yet — try again until the budget is spent.
    }
    if (Date.now() + 5_000 >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
}

/** How long this machine tries a URL when Connect could not check it from the outside. */
const FALLBACK_INSIDE_CHECK_MS = 20_000

type CheckOutcome = 'ok' | 'keep' | 'fix' | 'again' | 'change' | 'cancel'

/**
 * THE REACHABILITY CHECK, right after an address is recorded (POD-4534, moved by POD-3274).
 * A failure informs; the human decides: correct the address, check again once whatever is
 * in the way is fixed, keep it (it may be meant for the inside only), or set up a different
 * way. Tailscale Serve is private by design, so it is checked from this machine through the
 * tailnet instead of from the internet, where it always fails.
 */
async function verifyReachable(
  io: SetupIO,
  url: string,
  networkOption: NetworkOption,
  checks: ReachabilityChecks,
): Promise<CheckOutcome> {
  // Checked from THIS machine: Serve because it is private, so an outside probe always
  // fails; the Cloudflare tunnel because Connect's probe (a Cloudflare Worker) could not
  // connect to trycloudflare.com addresses that answered everywhere else — measured on the
  // lab, 2026-10-06. Either way the request leaves through the same path a client takes.
  const via =
    networkOption === 'tailscale-serve'
      ? 'your tailnet'
      : networkOption === 'cloudflare-tunnel'
        ? 'Cloudflare'
        : undefined
  if (via) {
    const spin = io.spinner()
    spin.start(`Checking the address from this machine, through ${via} (can take a minute)`)
    if (await checks.inside(url)) {
      spin.stop(`Reachable — ${url} answers through ${via}.`)
      return 'ok'
    }
    spin.error(`${url} did not answer from this machine through ${via}.`)
  } else {
    const outside = await checks.outside(url)
    const verdict = outside === undefined ? undefined : normalizeCheckResult(url, outside)
    if (verdict && !verdict.ok && verdict.error === 'PORT_UNSUPPORTED') {
      io.warn(CHECK_ERROR_SENTENCES.PORT_UNSUPPORTED)
      return 'ok'
    }
    if (verdict === undefined || (!verdict.ok && verdict.error === 'CONNECT_UNAVAILABLE')) {
      // No outside opinion (Connect off or out of reach): this machine asks instead. That
      // still proves the name, the certificate and the proxy, which is what a typo breaks.
      const spin = io.spinner()
      spin.start(`Podium Connect could not check it, so this machine is trying ${url}`)
      if (await checks.inside(url, FALLBACK_INSIDE_CHECK_MS)) {
        spin.stop(`Reachable from this machine — ${url} answers.`)
        return 'ok'
      }
      spin.error(`${url} did not answer from this machine.`)
    } else if (verdict.ok) {
      io.success(`Reachable — an outside probe connected to ${url}.`)
      return 'ok'
    } else {
      const detail = typeof verdict.detail === 'string' ? verdict.detail.trim() : ''
      // The cloud's answer arrives as a cast and may know codes this CLI predates: an
      // unknown code names itself rather than crashing setup.
      const sentence =
        (CHECK_ERROR_SENTENCES as Partial<Record<string, string>>)[verdict.error] ??
        `The outside probe reported a problem it described as ${verdict.error}.`
      io.warn(detail ? `${sentence} The probe reported: ${detail}` : sentence)
    }
  }
  const next = await io.select<Exclude<CheckOutcome, 'ok' | 'cancel'>>({
    message: 'What now?',
    options: [
      // Only a typed address can be mistyped; Tailscale and the tunnel name their own.
      ...(networkOption === 'manual'
        ? [{ value: 'fix' as const, label: 'Correct the address' }]
        : []),
      { value: 'again', label: 'Check again', hint: 'Once whatever is in the way is fixed.' },
      {
        value: 'keep',
        label: 'Keep this address, it is correct',
        hint: 'It may only be reachable inside my network, or will be once I finish setting it up.',
      },
      { value: 'change', label: 'Set up a different way to reach this machine' },
    ],
  })
  return isCancel(next) || !next ? 'cancel' : next
}

/**
 * Set up how this machine is reached and prove it, until it works or the operator keeps it.
 * Each address is checked right after it is recorded, and a failed check offers the way
 * forward at once ({@link verifyReachable}). `'cancelled'` = the operator stopped (Ctrl-C),
 * or no address could be set up and they were told how to get what is missing.
 */
async function reachLoop(
  io: SetupIO,
  port: number,
  mode: HostMode,
  checks: ReachabilityChecks,
  opts: UrlStepOpts,
): Promise<'done' | 'cancelled'> {
  let choice = await reachabilityStep(io, port, mode, opts)
  for (;;) {
    if (!choice) return 'cancelled'
    // The tunnel has not reported an address yet; startManagedTunnel said what to watch.
    if (choice.managedTunnel) return 'done'
    const outcome = await verifyReachable(io, choice.publicUrl, choice.networkOption, checks)
    if (outcome === 'ok' || outcome === 'keep') return 'done'
    if (outcome === 'cancel') return 'cancelled'
    if (outcome === 'again') continue
    // The address just checked does not work, so replacing it strands nobody.
    const next = { ...opts, confirmUrlChange: true }
    if (outcome === 'fix') {
      const url = await askUrl(io, 'The correct https:// URL', choice.publicUrl)
      choice = url ? await recordUrl(io, mode, url, choice.networkOption, next) : undefined
    } else {
      choice = await reachabilityStep(io, port, mode, next)
    }
  }
}

/**
 * Password step: every server that setup makes reachable has a login password (POD-3274).
 *
 * There is no "run without a password" any more. That mode only ever let THIS machine in
 * (open mode is loopback-only: isHostLocalRequest), so on a server whose point is to be
 * reached from elsewhere it was a box nobody else could use, behind a warning that said
 * the opposite. The password is set on the RUNNING server, so it holds at once and a
 * change on a configured box actually takes. Returns false on a cancel or a failed set.
 */
async function passwordStep(
  io: SetupIO,
  setPassword: (password: string) => Promise<void>,
  opts: { offerKeep: boolean },
): Promise<boolean> {
  if (opts.offerKeep) {
    const keep = await io.confirm({
      message: 'Keep the current login password?',
      initialValue: true,
    })
    if (isCancel(keep)) return false
    if (keep) return true
  } else {
    io.step(
      'Choose the password you will log in to Podium with: in the browser, and in the desktop and mobile apps.',
    )
  }
  for (;;) {
    // Stored exactly as typed, like every other place a password is set (POD-1148): a
    // trimmed copy would be a password its owner could never type into the browser.
    const pw = await io.password({
      message: 'Podium login password',
      validate: (v) =>
        v.trim() === '' ? 'Choose a password, or press Ctrl-C to stop.' : undefined,
    })
    if (isCancel(pw)) return false
    const again = await io.password({ message: 'Type it again' })
    if (isCancel(again)) return false
    if (again !== pw) {
      io.warn('The two did not match. Choose it again.')
      continue
    }
    try {
      await setPassword(pw)
    } catch (e) {
      io.error((e as Error).message)
      return false
    }
    io.success('Password set. The browser and the apps ask for it when they connect.')
    return true
  }
}

/**
 * Persistence step: after the host is configured, ask whether to survive reboot (systemd) or
 * run detached, then actually start the backend (server + daemon as two processes) and record
 * the effective persistence in config.
 */
async function persistenceStep(
  io: SetupIO,
  port: number,
  mode: HostMode | 'daemon',
  startBackend: (opts: StartBackendOpts) => Promise<StartBackendResult>,
  options: { activateImmediately?: boolean } = {},
): Promise<StartBackendResult> {
  const answer = await io.confirm({
    message: 'Keep Podium running as a systemd service (survives reboot)?',
    initialValue: true,
  })
  // A cancel here must not silently pick the weaker option: default to the recommended
  // systemd path, exactly as a bare Enter did before.
  const wantSystemd = isCancel(answer) ? true : answer
  const requestedPersistence = wantSystemd ? 'systemd' : 'detached'
  // A new VPS must boot against its final config, otherwise `/readiness` correctly reports that
  // the server still needs a restart. Record the requested value before its first process starts.
  // If systemd is unavailable and the engine falls back, restart the detached stack once after
  // recording that effective value so the one-command onboarding path still finishes ready.
  if (options.activateImmediately) savePersistence(requestedPersistence)
  let res = await startBackend({ persistence: requestedPersistence, mode, port })
  savePersistence(res.effectivePersistence)
  if (options.activateImmediately && res.effectivePersistence !== requestedPersistence) {
    res = await startBackend({ persistence: res.effectivePersistence, mode, port })
    savePersistence(res.effectivePersistence)
  }
  io.step(res.message)
  return res
}

/**
 * Record the EFFECTIVE persistence — which is not always the one asked for:
 * `startBackendEngine` falls back to detached when systemd is unavailable, and
 * the config must say what actually happened.
 *
 * There is no separate intent to clear any more. v1 kept `pendingPersistence`
 * beside this field and this function deleted it; POD-333 folded the two into
 * one (see CONFIG_MIGRATIONS in @podium/runtime/config), so a write here is the
 * whole story.
 */
function savePersistence(persistence: 'systemd' | 'detached'): void {
  saveConfig({ ...loadConfig(), persistence })
}

/**
 * Non-interactive join (issue #20): `podium setup --join <token> --persist systemd|detached`.
 * Applies the join token (PATCHING config — updateChannel etc. survive) and starts/persists
 * the daemon through the SAME engine the interactive flow uses. `install.sh --join` delegates
 * here instead of hand-writing a drifting unit file.
 */
export async function runJoinSetup(
  token: string,
  persistence: 'systemd' | 'detached',
  port: number,
  deps: SetupDeps = {},
): Promise<{ name: string; warning?: string; result: StartBackendResult }> {
  const startBackend = deps.startBackend ?? startBackendEngine
  const waitForEnrollment = deps.waitForEnrollment ?? waitForDaemonEnrollment
  const probe = deps.probeJoinServer ?? probeJoinServer
  // Before anything is written or started: a wrong address must fail here, in seconds.
  const unreachable = await probe(decodeJoin(token.trim()).serverUrl)
  if (unreachable) throw new Error(`${unreachable} Nothing was changed on this machine.`)
  const { name, warning } = await applyJoinToken(token)
  const result = await startBackend({ persistence, mode: 'daemon', port })
  savePersistence(result.effectivePersistence)
  try {
    await waitForEnrollment()
  } catch (error) {
    // A failed join must not leave a daemon retrying in the background, or a service that
    // brings it back at every boot (POD-7807).
    await (deps.stopServer ?? stopBackend)().catch(() => {})
    throw new Error(
      `${(error as Error).message}. Stopped the daemon this join started; run the join again once that is fixed.`,
    )
  }
  return { name, ...(warning ? { warning } : {}), result }
}

const JOIN_PROBE_TIMEOUT_MS = 5_000

/**
 * CHECK THE ADDRESS IN A JOIN CODE BEFORE STARTING ANYTHING (POD-7807). A join with a wrong
 * server address used to start the daemon anyway; the daemon then retried in silence while
 * the terminal waited for it. Asks the server's `/version` once.
 *
 * Returns a sentence only for failures that settle the question: the host name does not
 * resolve, or nothing accepts the connection. Anything else (a timeout, a TLS or HTTP error,
 * any answer at all) proves nothing about the daemon's link, so it returns `undefined` and
 * the join goes on to the daemon's own handshake.
 */
export async function probeJoinServer(
  serverUrl: string,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const origin = httpOriginOf(serverUrl)
  if (!origin) return undefined
  try {
    const res = await (opts.fetch ?? fetch)(`${origin}/version`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? JOIN_PROBE_TIMEOUT_MS),
    })
    await res.body?.cancel().catch(() => {})
    return undefined
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } }
    const code = e?.code ?? e?.cause?.code
    const host = new URL(origin).hostname
    if (code === 'ENOTFOUND' || code === 'EAI_NONAME' || code === 'DNSException')
      return `Cannot reach the server in this join code: the name ${host} does not resolve (${code}). Check the address ${serverUrl}.`
    if (code === 'ConnectionRefused' || code === 'ECONNREFUSED')
      return `Cannot reach the server in this join code: ${serverUrl} refused the connection (${code}). Check the address and that the server is running.`
    return undefined
  }
}

/** The checks the flow runs once the server is up: the injected ones, or the real ones. */
function reachabilityChecks(
  io: SetupIO,
  options: {
    checkReachability?: (url: string) => Promise<CheckResult | undefined>
    checkInside?: (url: string, budgetMs?: number) => Promise<boolean>
  },
): ReachabilityChecks {
  return {
    outside:
      options.checkReachability ??
      // The identity is minted by the server's first boot, which just happened.
      ((url) => realCheckReachability(url, io, { waitForIdentityMs: 20_000 })),
    inside: options.checkInside ?? realInsideCheck,
  }
}

/** What {@link hostStep} needs besides the IO; every field is a test seam or a flag. */
interface HostStepOptions extends UrlStepOpts {
  activateImmediately?: boolean
  checkReachability?: (url: string) => Promise<CheckResult | undefined>
  checkInside?: (url: string, budgetMs?: number) => Promise<boolean>
  passwordIsSet?: () => Promise<boolean>
  ensureServer?: (mode: HostMode, port: number) => Promise<EnsureServerResult>
  stopServer?: () => Promise<void>
  onInterrupt?: (handler: () => void) => () => void
}

/** config.json exactly as it is, so a stopped setup can put it back. */
function snapshotConfig(): () => void {
  const path = configPath()
  const before = existsSync(path) ? readFileSync(path) : undefined
  return () => {
    if (before === undefined) rmSync(path, { force: true })
    else writeFileSync(path, before)
    forgetConfig()
  }
}

/**
 * Choose a host mode → make it reachable, checking each address as it is set → set its
 * login password → keep it running (POD-3274).
 *
 * The order a person thinks in. The check needs Podium answering at the address, so setup
 * makes sure a server runs first ({@link ensureServerForSetup}); with no password yet it
 * serves this machine only, so being reachable before the password exposes nothing. The
 * password is set on that running server, and the last step starts Podium for good.
 *
 * STOPPING SAVES NOTHING. A Ctrl-C (in a prompt or while a spinner runs) before the end
 * stops what setup started, removes a tunnel it added, and puts config.json back exactly
 * as it was, so `podium setup` starts over cleanly.
 */
async function hostStep(
  io: SetupIO,
  port: number,
  mode: HostMode,
  setPassword: (password: string) => Promise<void>,
  startBackend: (opts: StartBackendOpts) => Promise<StartBackendResult>,
  options: HostStepOptions = {},
): Promise<void> {
  if (deploymentOwns(io, 'mode') || deploymentOwns(io, 'publicUrl')) return
  const restoreConfig = snapshotConfig()
  const hadTunnel = loadConfig().networkOption === 'cloudflare-tunnel'
  const tunnel = managedTunnelDeps(options.hasCommand ?? commandExists, options.managedTunnel)
  let started = false
  let undone = false
  const undo = async () => {
    if (undone) return
    undone = true
    // Ours to remove only when setup added it; one that ran before keeps running.
    if (!hadTunnel && loadConfig().networkOption === 'cloudflare-tunnel') {
      try {
        tunnel.disable()
      } catch {
        // Nothing to remove.
      }
    }
    if (started) await (options.stopServer ?? stopBackend)()
    restoreConfig()
    io.step('Stopped. Nothing was saved. Run `podium setup` to start over.')
  }
  const unregister = (options.onInterrupt ?? onInterrupt)(() => {
    void undo().finally(() => process.exit(130))
  })
  try {
    const supervisor = loadSupervisorState(stateDir())
    if (!supervisor.enrolledPublicKey && !supervisor.token)
      prepareSetupEnrollment(mode === 'all-in-one', true)
    saveConfig({ ...loadConfig(), mode })

    const spin = io.spinner()
    spin.start('Starting Podium on this machine, so the address can be checked')
    const server = await (options.ensureServer ?? ensureServerForSetup)(mode, port)
    started = server.started
    if (!server.up) {
      spin.error('Podium did not start. See what went wrong with `podium logs`.')
      await undo()
      return
    }
    spin.stop('Podium is running.')

    if (
      (await reachLoop(io, port, mode, reachabilityChecks(io, options), urlStepOpts(options))) ===
      'cancelled'
    ) {
      await undo()
      return
    }
    const offerKeep = await (options.passwordIsSet ?? loginPasswordIsSet)()
    if (!(await passwordStep(io, setPassword, { offerKeep }))) {
      await undo()
      return
    }
    await persistenceStep(io, port, mode, startBackend, {
      activateImmediately: options.activateImmediately,
    })
  } finally {
    unregister()
  }
}

/** The {@link UrlStepOpts} a set of setup options carries. */
function urlStepOpts(options: UrlStepOpts): UrlStepOpts {
  return {
    ...(options.confirmUrlChange ? { confirmUrlChange: true } : {}),
    ...(options.hasCommand ? { hasCommand: options.hasCommand } : {}),
    ...(options.managedTunnel ? { managedTunnel: options.managedTunnel } : {}),
    ...(options.tailscale ? { tailscale: options.tailscale } : {}),
    ...(options.recordPublicUrl ? { recordPublicUrl: options.recordPublicUrl } : {}),
  }
}

/**
 * Fresh-VPS setup used by desktop onboarding. This is intentionally NOT the reconfiguration menu:
 * the machine is a new all-in-one Podium authority, so topology is already decided. Reachability,
 * login protection, and persistence remain because they are required for a safe usable server.
 */
export async function runVpsSetup(io: SetupIO, port: number, deps: SetupDeps = {}): Promise<void> {
  const inspection = inspectConfig()
  if (inspection.state === 'corrupt') {
    io.error(
      `Your config file (${configPath()}) exists but is invalid: ${inspection.error}\n` +
        'Refusing to set up over it. Fix the file, or run `podium setup --repair`.',
    )
    return
  }
  io.intro('Set up this VPS as your always-on Podium')
  await hostStep(
    io,
    port,
    'all-in-one',
    deps.setPassword ?? setLoginPasswordNow,
    deps.startBackend ?? startBackendEngine,
    { ...hostStepOptions(deps), activateImmediately: true },
  )
}

/** The {@link HostStepOptions} a set of {@link SetupDeps} carries. */
function hostStepOptions(deps: SetupDeps): HostStepOptions {
  return {
    ...(deps.hasCommand ? { hasCommand: deps.hasCommand } : {}),
    ...(deps.confirmUrlChange ? { confirmUrlChange: true } : {}),
    ...(deps.activateImmediately ? { activateImmediately: true } : {}),
    ...(deps.checkReachability ? { checkReachability: deps.checkReachability } : {}),
    ...(deps.checkInside ? { checkInside: deps.checkInside } : {}),
    ...(deps.managedTunnel ? { managedTunnel: deps.managedTunnel } : {}),
    ...(deps.tailscale ? { tailscale: deps.tailscale } : {}),
    ...(deps.recordPublicUrl ? { recordPublicUrl: deps.recordPublicUrl } : {}),
    ...(deps.passwordIsSet ? { passwordIsSet: deps.passwordIsSet } : {}),
    ...(deps.ensureServer ? { ensureServer: deps.ensureServer } : {}),
    ...(deps.stopServer ? { stopServer: deps.stopServer } : {}),
    ...(deps.onInterrupt ? { onInterrupt: deps.onInterrupt } : {}),
  }
}

/** Daemon mode: paste the one-line join code (it carries the server URL + pairing code), then
 *  start the daemon (persistence choice) — same as the host path, so the user never has to
 *  manually restart. */
async function joinStep(
  io: SetupIO,
  port: number,
  startBackend: (opts: StartBackendOpts) => Promise<StartBackendResult>,
  waitForEnrollment: () => Promise<void>,
  probe: (serverUrl: string) => Promise<string | undefined> = probeJoinServer,
  stop: () => Promise<void> = stopBackend,
): Promise<void> {
  io.note('Find it on the server, under Machines \u2192 Add machine.', 'Paste the join code')
  // Validated in the prompt, so a typo is corrected in place rather than restarting the step.
  const token = await io.text({
    message: 'Join code',
    validate: (v) => {
      if (v.trim() === '') return 'Paste the join code, or press Ctrl-C to cancel.'
      try {
        decodeJoin(v.trim())
        return undefined
      } catch (e) {
        return (e as Error).message
      }
    },
  })
  if (isCancel(token)) {
    io.step('Cancelled.')
    return
  }
  try {
    const unreachable = await probe(decodeJoin(token.trim()).serverUrl)
    if (unreachable) throw new Error(`${unreachable} Nothing was changed on this machine.`)
    const { name, warning } = await applyJoinToken(token.trim())
    if (warning) io.warn(warning)
    await persistenceStep(io, port, 'daemon', startBackend)
    const spin = io.spinner()
    spin.start('Waiting for the server to accept this machine')
    try {
      await waitForEnrollment()
      spin.stop(`Joined as "${name}".`)
    } catch (e) {
      spin.error((e as Error).message)
      // Same as `setup --join`: no daemon left retrying a server that never accepted it.
      await stop().catch(() => {})
      throw new Error(
        'Stopped the daemon this join started; run the join again once that is fixed.',
      )
    }
  } catch (e) {
    io.error((e as Error).message)
  }
}

/**
 * `podium setup` — the terminal counterpart to the web setup screen. A mode-first menu:
 * host a server here (all-in-one), host the relay only (server), or join a server as a
 * worker (daemon, paste a join code). It runs the same first-run and as a reconfigure, so
 * you can switch mode after the fact; when this box already hosts a server it also offers
 * quick edits (change the URL / change the password) without re-walking the whole flow.
 * (`client` mode isn't here — it's a desktop-app convenience; on a server box you just
 * open the URL in a browser.)
 */
/**
 * `podium setup --repair` (issue #21): an existing-but-invalid config.json is backed up
 * (never deleted) so setup can start fresh without silently destroying operator state.
 * Valid or missing configs are left untouched.
 */
export function repairConfig(): {
  state: 'ok' | 'missing' | 'repaired'
  backupPath?: string
  error?: string
} {
  const res = inspectConfig()
  if (res.state === 'ok') return { state: 'ok' }
  if (res.state === 'missing') return { state: 'missing' }
  return withConfigWriteLock(configPath(), () => {
    // Another owner may repair it while we wait. Never move its newer config.
    const current = inspectConfig()
    if (current.state === 'ok') return { state: 'ok' }
    if (current.state === 'missing') return { state: 'missing' }
    const backupPath = `${configPath()}.invalid-${new Date().toISOString().replace(/[:.]/g, '-')}`
    renameSync(configPath(), backupPath)
    forgetConfig()
    return { state: 'repaired', backupPath, ...(current.error ? { error: current.error } : {}) }
  })
}

export async function runCliSetup(io: SetupIO, port: number, deps: SetupDeps = {}): Promise<void> {
  // A corrupt config would make every apply step throw mid-flow (they refuse destructive
  // writes over an existing-but-invalid file, #21) — surface the repair path up front.
  const inspection = inspectConfig()
  if (inspection.state === 'corrupt') {
    io.error(
      `Your config file (${configPath()}) exists but is invalid: ${inspection.error}\n` +
        'Refusing to set up over it. Fix the file, or run `podium setup --repair` to\n' +
        'back it up and start fresh.',
    )
    return
  }
  const setPassword = deps.setPassword ?? setLoginPasswordNow
  const startBackend = deps.startBackend ?? startBackendEngine
  const waitForEnrollment = deps.waitForEnrollment ?? waitForDaemonEnrollment
  const mode = loadConfig().mode
  const hostsServer = mode === 'all-in-one' || mode === 'server'

  const menu: { value: SetupChoice; label: string; hint: string }[] = [
    {
      value: 'all-in-one',
      label: 'Run the Podium server AND agents here. (Recommended)',
      hint: 'It will serve the web frontend and let our native desktop and mobile apps connect to it.',
    },
    {
      value: 'daemon',
      label: 'Connect to an existing Podium server.',
      hint: 'You want to run agents on this machine.',
    },
    {
      value: 'server',
      label: 'Run ONLY the Podium server and NO agents here.',
      hint: 'You will need to set up an additional machine that will host your agents.',
    },
  ]
  if (hostsServer) {
    menu.push(
      { value: 'url', label: 'Change how this machine is reached (its URL)', hint: '' },
      { value: 'password', label: 'Change the login password', hint: '' },
    )
  }

  const choice = await io.select({
    message: 'What do you want this machine to do?',
    options: menu.map((m) => ({
      value: m.value,
      label: m.label,
      ...(m.hint ? { hint: m.hint } : {}),
    })),
  })

  const hostOptions = hostStepOptions(deps)
  if (choice === 'all-in-one') {
    await hostStep(io, port, 'all-in-one', setPassword, startBackend, hostOptions)
  } else if (choice === 'server') {
    await hostStep(io, port, 'server', setPassword, startBackend, hostOptions)
  } else if (choice === 'daemon') {
    if (deploymentOwns(io, 'mode')) return
    await joinStep(io, port, startBackend, waitForEnrollment, deps.probeJoinServer, deps.stopServer)
  } else if (choice === 'url' && hostsServer) {
    if (deploymentOwns(io, 'publicUrl')) return
    // This box already runs its server, so each new address is checked as it is set.
    const hostMode = mode === 'server' ? 'server' : 'all-in-one'
    await reachLoop(
      io,
      port,
      hostMode,
      reachabilityChecks(io, hostOptions),
      urlStepOpts(hostOptions),
    )
  } else if (choice === 'password' && hostsServer) {
    await passwordStep(io, setPassword, { offerKeep: false })
  } else {
    io.step('Nothing changed.')
  }
}
