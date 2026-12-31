/**
 * `podium install-finish` — everything the installer does AFTER the signature-verified
 * binary is on disk (POD-3274).
 *
 * install.sh is a bootstrap: args, platform, the tools needed to download and verify, the
 * download, the Ed25519 check, the extraction. Then it `exec`s this. The verified binary is
 * both the trust boundary and the UI boundary, so from here on the install runs from signed
 * code and is drawn with clack — including the boxes around anything the operator has to copy.
 *
 * Every step is IDEMPOTENT. If this dies partway the operator has a binary on disk and a
 * documented way forward: run it again.
 *
 * Not in `podium help`: install.sh is the only caller.
 */
import { loadConfig, type PodiumConfig } from '@podium/runtime/config'
import { applyChannel as realApplyChannel } from './cli-channel'
import {
  loginPasswordIsSet,
  runCliSetup as realRunCliSetup,
  runJoinSetup as realRunJoinSetup,
  runVpsSetup as realRunVpsSetup,
  type SetupDeps,
  type StartBackendResult,
} from './cli-setup'
import { installAgents as realInstallAgents } from './install-agents'
import { pathHint as realPathHint, persistPath as realPersistPath } from './install-path'
import {
  probeSupervision as realProbeSupervision,
  type SupervisionProbe,
} from './install-supervision'
import type { SetupIO } from './setup-ui'

// `dev` is a hand-cut build published onto the standing `dev` GitHub release, for trying an
// installer or a daemon change end to end. It is a DOWNLOAD BASE. The machine still follows
// the dev UPDATE channel afterwards, whose feed is a source server's own — so an installed
// dev box takes no updates from GitHub. That split is deliberate (see release-target.ts) and
// the closing report says it out loud rather than leaving the operator to find out.
const CHANNELS = ['stable', 'edge', 'dev'] as const
export type InstallChannel = (typeof CHANNELS)[number]

export interface InstallFinishOptions {
  channel: InstallChannel
  instance: string
  /** Where the payload landed. */
  dest: string
  /** The directory holding the launcher. */
  bin: string
  /** The launcher's name: `podium`, or `podium-<instance>`. */
  command: string
  agents: string[]
  vps: boolean
  modifyPath: boolean
  interactive: boolean
  /** From `PODIUM_JOIN_TOKEN`, never argv — see `parseInstallFinishArgs`. */
  joinToken?: string
}

type InstallConfig = Pick<PodiumConfig, 'mode' | 'publicUrl' | 'persistence' | 'serverUrl'>

export interface InstallFinishDeps {
  applyChannel?: (channel: string) => void
  persistPath?: (bin: string, home?: string) => { written: string[]; persisted: boolean }
  probeSupervision?: () => SupervisionProbe
  installAgents?: (io: SetupIO, ids: string[]) => Promise<unknown>
  runJoinSetup?: (
    token: string,
    persistence: 'systemd' | 'detached',
    port: number,
  ) => Promise<{ name: string; warning?: string; result: StartBackendResult }>
  /** Takes the setup options too, so what this flow ASKS FOR is observable rather than
   *  buried in a default that a test can only reach by mocking the module. */
  runCliSetup?: (io: SetupIO, port: number, setupDeps: SetupDeps) => Promise<void>
  runVpsSetup?: (io: SetupIO, port: number) => Promise<void>
  isTTY?: () => boolean
  readConfig?: () => InstallConfig
  passwordIsSet?: () => Promise<boolean>
  home?: string
  port?: number
  /** The PATH to test the bin dir against; injected so a test need not mutate process.env. */
  pathOf?: () => string
}

const DEFAULT_PORT = 18787

/**
 * Parse what install.sh passes. Kept strict — an unknown flag is a bug in the handoff, and
 * silently ignoring it would install a differently-configured box than the operator asked for.
 */
export function parseInstallFinishArgs(
  argv: string[],
  env: NodeJS.ProcessEnv,
): InstallFinishOptions | { error: string } {
  const o: Partial<InstallFinishOptions> = {
    channel: 'stable',
    instance: 'default',
    agents: [],
    vps: false,
    modifyPath: true,
    interactive: true,
  }
  const need = (i: number, flag: string): string | undefined => {
    const v = argv[i + 1]
    return v === undefined || v.startsWith('--') ? undefined : v
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--channel': {
        const v = need(i, arg)
        if (v === undefined) return { error: 'install-finish: --channel requires a value' }
        if (!CHANNELS.includes(v as InstallChannel))
          return {
            error: `install-finish: unknown channel '${v}' (use: ${CHANNELS.join(' | ')})`,
          }
        o.channel = v as InstallChannel
        i++
        break
      }
      case '--instance': {
        const v = need(i, arg)
        if (v === undefined) return { error: 'install-finish: --instance requires an ID' }
        o.instance = v
        i++
        break
      }
      case '--dest':
      case '--bin':
      case '--command': {
        const v = need(i, arg)
        if (v === undefined) return { error: `install-finish: ${arg} requires a value` }
        o[arg.slice(2) as 'dest' | 'bin' | 'command'] = v
        i++
        break
      }
      case '--agents': {
        const v = need(i, arg)
        if (v === undefined) return { error: 'install-finish: --agents requires a value' }
        o.agents = v.split(',').filter(Boolean)
        i++
        break
      }
      case '--vps':
        o.vps = true
        break
      case '--no-modify-path':
        o.modifyPath = false
        break
      case '--no-interactive':
        o.interactive = false
        break
      // Accepted and INERT. install.sh has always taken these and nothing has ever read the
      // value; whether they should mean something is POD-3309's call, not this flow's.
      case '--managed':
      case '--shared':
        break
      case '--join':
        return {
          error:
            'install-finish: --join is not a flag — pass the token as PODIUM_JOIN_TOKEN so it ' +
            'stays out of /proc/*/cmdline',
        }
      default:
        return { error: `install-finish: unknown arg '${arg}'` }
    }
  }
  for (const required of ['dest', 'bin', 'command'] as const) {
    if (!o[required]) return { error: `install-finish: --${required} is required` }
  }
  const token = env.PODIUM_JOIN_TOKEN?.trim()
  return { ...(o as InstallFinishOptions), ...(token ? { joinToken: token } : {}) }
}

export async function runInstallFinish(
  io: SetupIO,
  opts: InstallFinishOptions,
  deps: InstallFinishDeps = {},
): Promise<void> {
  const applyChannel = deps.applyChannel ?? ((c: string) => void realApplyChannel(c))
  const persistPath = deps.persistPath ?? realPersistPath
  const probeSupervision = deps.probeSupervision ?? realProbeSupervision
  const runJoinSetup = deps.runJoinSetup ?? realRunJoinSetup
  const runCliSetup = deps.runCliSetup ?? realRunCliSetup
  const runVpsSetup = deps.runVpsSetup ?? ((i: SetupIO, p: number) => realRunVpsSetup(i, p))
  const isTTY = deps.isTTY ?? (() => process.stdin.isTTY === true)
  const port = deps.port ?? DEFAULT_PORT
  const readConfig = deps.readConfig ?? loadConfig

  // FIRST, always (R4): every later step — and every future `podium update` — reads it, and
  // a box that installed from edge but records stable will silently drift onto stable.
  applyChannel(opts.channel)

  let persisted = false
  if (opts.modifyPath) {
    const res = persistPath(opts.bin, deps.home)
    persisted = res.persisted
    if (res.written.length > 0) io.success(`Added ${opts.bin} to your PATH for new shells`)
  }

  const config = readConfig()
  const hostsServer = config.mode === 'server' || config.mode === 'all-in-one'
  // Setup writes the role before joining any network or setting a password. The saved
  // supervisor choice marks a managed install even when it is stopped. For a foreground
  // server, ask the running instance about its stored login credential.
  // A machine that belongs to another server is configured as well (POD-9588): setup would open
  // with "Run the Podium server here" chosen, and Enter would cut it off from that server.
  const joinedElsewhere =
    (config.mode === 'daemon' || config.mode === 'client' || config.mode === 'supervisor') &&
    config.serverUrl !== undefined
  const keepSettings =
    !opts.joinToken &&
    (joinedElsewhere ||
      (hostsServer &&
        (config.persistence !== undefined ||
          (await (deps.passwordIsSet ?? loginPasswordIsSet)()))))

  const supervision = probeSupervision()
  if (!keepSettings && !supervision.systemd) {
    io.warn(
      `No systemd service — ${supervision.why}.\n` +
        'Podium will run detached instead: working now, but not restarted after a reboot.',
    )
    if (supervision.fix) io.step(supervision.fix)
  }

  const persistence = supervision.systemd ? 'systemd' : 'detached'
  let joined: string | undefined
  /** Whether THIS run configured the box — a pre-existing config is a different sentence. */
  let setupRan = false
  if (opts.joinToken) {
    // Non-interactive by construction: the hub already decided this machine's role, so there
    // is nothing to ask. A failure here must PROPAGATE — install.sh exits non-zero on it,
    // because a machine that did not join is not a machine the operator can use.
    const spin = io.spinner()
    spin.start('Joining your Podium')
    try {
      const { name, warning, result } = await runJoinSetup(opts.joinToken, persistence, port)
      spin.stop(`Joined as "${name}".`)
      if (warning) io.warn(warning)
      if (result.message) io.step(result.message)
      joined = name
    } catch (e) {
      spin.error((e as Error).message)
      throw e
    }
  } else if (!keepSettings && opts.interactive && isTTY()) {
    // The `< /dev/tty` handoff is what makes this reachable from `curl … | sh`: one paste
    // gets a configured Podium instead of an install followed by a second command.
    // `activateImmediately` because this machine is being configured as part of being
    // INSTALLED: the backend's first boot has to already see the persistence choice, or the
    // box comes up `activation_pending / restart_required` with its data plane blocked. See
    // SetupDeps. (`runVpsSetup` asks for it on its own — every VPS is a fresh install.)
    if (opts.vps) await runVpsSetup(io, port)
    else await runCliSetup(io, port, { activateImmediately: true })
    setupRan = true
  }

  // AFTER pairing, deliberately (install.sh:430-441). A one-use join code is short-lived, and
  // downloading three vendor CLIs onto a bare machine is slow enough to expire one. Pairing
  // first also lets the daemon copy credentials and publish inventory while these install.
  if (opts.agents.length > 0) {
    await (deps.installAgents ?? realInstallAgents)(io, opts.agents)
  }

  report(io, opts, {
    joined,
    setupRan,
    persisted,
    supervision,
    config: readConfig(),
    keepSettings,
    pathOf: deps.pathOf,
  })
}

/**
 * The closing report. Everything an operator has to COPY goes through `command()` (R9).
 *
 * A join or fresh setup starts a backend. Reinstalling over a configured server
 * replaces the files while it keeps its existing settings and supervisor.
 */
function report(
  io: SetupIO,
  opts: InstallFinishOptions,
  state: {
    joined: string | undefined
    setupRan: boolean
    persisted: boolean
    supervision: SupervisionProbe
    config: InstallConfig
    keepSettings: boolean
    pathOf?: () => string
  },
): void {
  const hint = realPathHint(opts.bin, state.persisted, opts.command, state.pathOf?.())
  const running = `${opts.command} status\n${opts.command} stop`
  const runningCaption = 'What is running here, and how to stop it:'
  if (state.joined) {
    io.success('This machine has joined your Podium.')
    io.step(
      state.supervision.systemd
        ? 'The daemon runs as a systemd user service, so it survives reboots.'
        : 'The daemon is running detached.',
    )
    io.command(running, runningCaption)
  } else if (state.setupRan && state.config.mode) {
    io.success('Podium is set up and running on this machine.')
    io.step(
      state.supervision.systemd
        ? 'It runs as a systemd user service, so it survives reboots.'
        : 'It is running detached.',
    )
    // The URL first: on a host it is the one thing the operator came here for, and it is a
    // thing to COPY, so it gets the same box a command does.
    if (state.config.publicUrl) io.command(state.config.publicUrl, 'Open your Podium at:')
    io.command(running, runningCaption)
  } else if (state.keepSettings) {
    io.success(
      state.config.serverUrl
        ? `Podium files updated. This machine still belongs to ${state.config.serverUrl}. ` +
            `To change that, run ${opts.command} setup.`
        : 'Podium files updated. Existing server settings kept.',
    )
    if (state.config.publicUrl) io.command(state.config.publicUrl, 'Open your Podium at:')
    io.command(`${opts.command} status`, 'Check this instance:')
  } else if (state.config.mode) {
    // Re-installed over a box that was already configured and nothing here started it.
    io.success('Podium is installed. This machine was already configured.')
    io.command(running, runningCaption)
  } else {
    io.success('Podium is installed.')
    io.command(opts.command, 'Run this to configure this machine and open the web UI:')
  }
  // SAID, not left to be discovered by waiting. A `dev` install is a hand-cut build, and the
  // box now FOLLOWS dev — whose update feed is a source server's own rather than GitHub
  // (release-target.ts). Nothing will ever offer this machine a newer build. That is right for
  // a box installed to try something, and a silence an operator would read as "up to date".
  if (opts.channel === 'dev') {
    io.warn(
      'This machine follows the dev channel: its builds are cut by hand, and its updates ' +
        'come from a source server rather than from GitHub. It will not update itself.',
    )
  }
  // Last, because it is the one thing left for the operator to do in THIS shell.
  if (hint) {
    const exportIdx = hint.indexOf('export PATH=')
    if (exportIdx >= 0) io.command(hint.slice(exportIdx), hint.slice(0, exportIdx).trim())
    else io.warn(hint)
  }
  io.outro(state.joined || (state.setupRan && state.config.mode) ? 'Ready.' : 'Installed.')
}
