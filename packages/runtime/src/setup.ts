import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import {
  consumeConfigPairCode,
  type EnvSource,
  type FleetUpdateChannel,
  inspectConfig,
  LAYERED_ENV,
  loadConfig,
  type PodiumConfig,
  resolveSetting,
  saveConfig,
} from './config'
import { decodeJoin } from './join'
import {
  fetchVersionIdentity,
  isLocatorInstallationId,
  isLocatorInstallationPublicKey,
} from './server-follow'
import {
  adoptJoinedMachineId,
  hasMachineCredential,
  prepareSetupEnrollment,
} from './setup-enrollment'

export type NetworkOption = 'tailscale-funnel' | 'tailscale-serve' | 'cloudflare-tunnel' | 'manual'

export const NETWORK_OPTIONS: { id: NetworkOption; label: string; note: string }[] = [
  {
    id: 'tailscale-funnel',
    label: 'Tailscale Funnel (public, recommended)',
    note: 'Real cert, reachable from anywhere, no domain. Funnel uses ports 443/8443/10000 and must be enabled in your tailnet ACL.',
  },
  {
    id: 'tailscale-serve',
    label: 'Tailscale Serve (private)',
    note: 'Reachable only from devices on your tailnet.',
  },
  {
    id: 'cloudflare-tunnel',
    label: 'Cloudflare quick tunnel (no Tailscale)',
    note: 'Instant public URL, no account. The URL changes on every restart — demo-grade.',
  },
  { id: 'manual', label: 'Manual reverse proxy', note: 'Caddy/nginx/etc. — paste the https URL.' },
]

export function networkOptionCommand(
  opt: NetworkOption,
  port: number,
): { command: string; hint: string } {
  switch (opt) {
    case 'tailscale-funnel':
      return {
        command: `tailscale funnel ${port}`,
        hint: 'Then paste the https://<host>.<tailnet>.ts.net URL it prints.',
      }
    case 'tailscale-serve':
      return {
        command: `tailscale serve ${port}`,
        hint: 'Then paste the https://<host>.<tailnet>.ts.net URL it prints.',
      }
    case 'cloudflare-tunnel':
      return {
        command: `cloudflared tunnel --url http://127.0.0.1:${port}`,
        hint: 'Then paste the https://<random>.trycloudflare.com URL it prints.',
      }
    case 'manual':
      return { command: '', hint: 'Paste the https:// URL your reverse proxy serves.' }
  }
}

/**
 * The external program a reachability option needs ON THIS MACHINE, and how to get it.
 *
 * `networkOptionCommand` hands back `tailscale funnel 18787` whether or not tailscale
 * exists here, which is the one thing an installer must not do: the operator copies a
 * command that answers `command not found` and has nothing to go on. So the command is
 * paired with the requirement it assumes, and the caller checks it with
 * {@link commandExists} before presenting either.
 *
 * `install` is OPTIONAL on purpose — on an architecture we have no published binary URL
 * for, the honest answer is the docs page, not a download that 404s.
 */
export interface NetworkTool {
  /** The executable to look for on PATH. */
  binary: string
  /** Ready-to-paste install command(s), one per line. Absent when we cannot name one. */
  install?: string
  /** The one-time step between installing and the reachability command working. */
  signIn?: string
  /** Where to read about the other ways to install it. */
  docs: string
}

/** cloudflared's release assets are named by Go's arch, not Node's. An arch with no
 *  published asset yields undefined, which drops the download command and leaves the
 *  docs link — see {@link NetworkTool.install}. */
function cloudflaredArch(arch: string): string | undefined {
  const byNodeArch: Record<string, string> = {
    x64: 'amd64',
    arm64: 'arm64',
    arm: 'arm',
    ia32: '386',
  }
  return byNodeArch[arch]
}

/** Cloudflare's own Linux build of cloudflared for this architecture, from its GitHub
 *  releases — the same file the documented install command downloads. Undefined on an
 *  architecture Cloudflare publishes no build for. */
export function cloudflaredDownloadUrl(arch: string = process.arch): string | undefined {
  const goArch = cloudflaredArch(arch)
  return goArch
    ? `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${goArch}`
    : undefined
}

/** What {@link networkOptionCommand}'s command assumes is already installed. `undefined`
 *  for `manual`, which runs no command of ours. */
export function networkOptionTool(
  opt: NetworkOption,
  arch: string = process.arch,
): NetworkTool | undefined {
  switch (opt) {
    case 'tailscale-funnel':
    case 'tailscale-serve':
      return {
        binary: 'tailscale',
        install: 'curl -fsSL https://tailscale.com/install.sh | sh',
        signIn: 'sudo tailscale up',
        docs: 'https://tailscale.com/kb/1347/installation',
      }
    case 'cloudflare-tunnel': {
      const url = cloudflaredDownloadUrl(arch)
      return {
        binary: 'cloudflared',
        ...(url
          ? {
              install: [
                `curl -fsSL -o cloudflared ${url}`,
                'sudo install -m 0755 cloudflared /usr/local/bin/cloudflared && rm cloudflared',
              ].join('\n'),
            }
          : {}),
        docs: 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
      }
    }
    case 'manual':
      return undefined
  }
}

/**
 * Is `binary` runnable from this shell? A PATH walk rather than spawning `which`/`command
 * -v`: setup asks this while drawing a prompt, and a process spawn per menu entry is both
 * slower and one more thing that can fail for a reason that has nothing to do with the
 * answer. `env` is a parameter so a test never has to mutate the real PATH.
 */
export function commandExists(binary: string, env: EnvSource = process.env): boolean {
  return findCommand(binary, env) !== undefined
}

/** Where on PATH `binary` is, or undefined. The same walk as {@link commandExists}, for a
 *  caller that has to hand the absolute path to a process with a different PATH. */
export function findCommand(binary: string, env: EnvSource = process.env): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, binary)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Not here (or not executable) — keep walking.
    }
  }
  return undefined
}

export function validatePublicUrl(
  url: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  let u: URL
  try {
    u = new URL(url.trim())
  } catch {
    return { ok: false, error: 'Not a valid URL.' }
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { ok: false, error: 'URL must start with http:// or https://.' }
  }
  return { ok: true, normalized: u.toString().replace(/\/$/, '') }
}

export type ServerBindHost = '127.0.0.1' | '0.0.0.0'

export function wssFrom(publicUrl: string): string {
  return publicUrl.replace(/^http(s?):\/\//, (_m, s) => (s ? 'wss://' : 'ws://')).replace(/\/$/, '')
}

/**
 * WHERE THE SERVER AT `serverUrl` SAYS ITS UI LIVES — the one network call in
 * this file.
 *
 * A joined machine has to learn this from the server because the server is the
 * only party that knows it: the operator who split the hosting configured
 * `appUrl` there, and a person pasting a join token or an API address into a
 * setup screen has no reason to know a second URL exists (PDM-34).
 *
 * `/version` is the right place to ask. It is public — the shell and the setup
 * screen both read it BEFORE anyone has logged in, which is exactly when this
 * answer is needed — and it already carries identity-shaped facts.
 *
 * NEVER THROWS, and answers `undefined` for every failure: unreachable, slow,
 * an old server that has no such field, or a value that is not a bare https
 * origin. A join must not fail because of an optional convenience, and a
 * caller's `undefined` already means the right thing — "load the server's own
 * URL", which is every self-hosted install.
 */
export async function fetchRemoteAppUrl(
  serverUrl: string,
  timeoutMs = 3_000,
): Promise<string | undefined> {
  let target: URL
  try {
    target = new URL(
      '/version',
      serverUrl.trim().replace(/^ws(s?):\/\//, (_m, s: string) => `http${s}://`),
    )
  } catch {
    return undefined
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return undefined
  const abort = AbortSignal.timeout(timeoutMs)
  try {
    const response = await fetch(target, { signal: abort, redirect: 'follow' })
    if (!response.ok) return undefined
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return undefined
    const advertised = (body as { appUrl?: unknown }).appUrl
    return typeof advertised === 'string' ? sanitizeUiUrl(advertised) : undefined
  } catch {
    return undefined
  }
}

/**
 * The same question for whatever a user actually pasted — a join TOKEN (which
 * carries the server URL inside it) or a bare server URL.
 *
 * One helper for both because every surface that re-points this box accepts
 * both: `podium set-server`, `podium join-config`, and the setup screen. No
 * caller should have to decode a token just to find the address to ask, and a
 * malformed input stays {@link applyJoin}'s or {@link applyServerUrl}'s error
 * to report in its own words rather than an opaque failure from a network
 * helper.
 */
export async function fetchTargetAppUrl(input: string): Promise<string | undefined> {
  const trimmed = input.trim()
  let serverUrl: string
  try {
    serverUrl = decodeJoin(trimmed).serverUrl
  } catch {
    serverUrl = trimmed
  }
  return fetchRemoteAppUrl(serverUrl)
}

/**
 * WHAT THE SERVER AT `serverUrl` CLAIMS TO BE — its installation id and,
 * when it advertises one, its wire-form public key (POD-4533).
 *
 * The identity a re-pointed box persists next to `serverUrl`/`uiUrl`: when
 * the known URL later goes dark, the locator resolver only adopts a candidate
 * whose `/version` names this same installation. NEVER THROWS — `undefined`
 * for every failure — so a join or re-point never fails because of an
 * optional best-effort probe. An unreachable or silent server, or one older
 * than the advertisement, simply means "no identity learned".
 */
export interface ServerIdentity {
  installationId?: string
  installationPublicKey?: string
}

export async function fetchServerIdentity(
  serverUrl: string,
  timeoutMs = 3_000,
): Promise<ServerIdentity | undefined> {
  const identity = await fetchVersionIdentity({ serverUrl, timeoutMs })
  if (!identity) return undefined
  return identity.installationPublicKey
    ? {
        installationId: identity.installationId,
        installationPublicKey: identity.installationPublicKey,
      }
    : { installationId: identity.installationId }
}

/**
 * The token-or-URL twin of {@link fetchServerIdentity}, for the same callers
 * that use {@link fetchTargetAppUrl}: `podium set-server`, `podium
 * join-config`, and the setup screen.
 */
export async function fetchTargetServerIdentity(
  input: string,
  timeoutMs = 3_000,
): Promise<ServerIdentity | undefined> {
  const trimmed = input.trim()
  let serverUrl: string
  try {
    serverUrl = decodeJoin(trimmed).serverUrl
  } catch {
    serverUrl = trimmed
  }
  return fetchServerIdentity(serverUrl, timeoutMs)
}

/**
 * Patch the paired-server identity onto a config the caller is about to save.
 *
 * `undefined` PRESERVES whatever is there: legacy callers that never probed
 * keep working byte-for-byte as before. A probed answer REPLACES both-or-
 * neither — an installation id without its key, or the reverse, is not an
 * identity, so a partial answer clears rather than keeps a stale half. A box
 * that never learned both halves resolves nothing and dials as it always has.
 */
function withServerIdentity<T extends PodiumConfig>(
  config: T,
  identity: ServerIdentity | undefined,
): T {
  if (identity === undefined) return config
  const { installationId: _previousId, installationPublicKey: _previousKey, ...rest } = config
  if (
    isLocatorInstallationId(identity.installationId) &&
    isLocatorInstallationPublicKey(identity.installationPublicKey)
  ) {
    return {
      ...rest,
      installationId: identity.installationId,
      installationPublicKey: identity.installationPublicKey,
    } as T
  }
  return rest as T
}

/**
 * Accept an advertised UI origin only in the one shape the desktop shell can
 * actually load: a bare `https:` origin.
 *
 * The server validates its own `appUrl` before it advertises it, so this is not
 * a second opinion on a trusted value — it is the guard for the case where what
 * answered was NOT the server we think it was: a captive portal, a proxy error
 * page, an old build. A rejected value leaves `uiUrl` unset, and unset is the
 * behaviour that already works everywhere.
 */
function sanitizeUiUrl(raw: string): string | undefined {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:') return undefined
  if (url.search !== '' || url.hash !== '' || (url.pathname !== '' && url.pathname !== '/')) {
    return undefined
  }
  return url.origin
}

/**
 * Patch `uiUrl` onto a config the caller is about to save.
 *
 * ALWAYS decides the key, never merely adds it: every caller here is re-pointing
 * this box at a server, and a `uiUrl` left over from the previous one would send
 * the desktop window to a UI that talks to somewhere else entirely. So an
 * `undefined` answer REMOVES the key rather than preserving what was there.
 */
function withUiUrl<T extends PodiumConfig>(config: T, uiUrl: string | undefined): T {
  const { uiUrl: _previous, ...rest } = config
  return (uiUrl ? { ...rest, uiUrl } : rest) as T
}

/**
 * Warn when a server URL is a Cloudflare QUICK tunnel (*.trycloudflare.com): those URLs
 * rotate on every cloudflared restart, so every joined daemon goes dark until it is pointed
 * at the new URL (issue #19). Returned (not thrown) — quick tunnels are legitimate for demos.
 *
 * Since POD-4640 the rotation has an owner: `podium tunnel enable` on the server runs
 * podium-tunnel, which keeps cloudflared up and hands each new URL to the server, which
 * publishes it to Podium Connect for joined machines. The manual `set-server` fallback
 * stays in the text: it is still the answer for a server that did not opt in.
 */
export function ephemeralTunnelWarning(url: string): string | undefined {
  let host: string
  try {
    host = new URL(url.trim()).hostname
  } catch {
    return undefined
  }
  if (host === 'trycloudflare.com' || host.endsWith('.trycloudflare.com')) {
    return (
      'This is a Cloudflare QUICK tunnel URL — it changes every time cloudflared restarts. ' +
      'Run `podium tunnel enable` on the server to keep cloudflared running and record each ' +
      'new URL, so joined machines can look it up through Podium Connect; without it, every ' +
      'joined machine loses contact until you run `podium set-server <new-url>` on it. ' +
      'Fine for a demo; use Tailscale or a named tunnel for anything durable.'
    )
  }
  return undefined
}

/**
 * What `podium set-server <input>` points this box at: the server URL it would store, with the
 * pair code and workspace of a join code. Throws for an input that is neither. Also read by the
 * daemon's restart check of an approved `set-server` (POD-8076): the stored URL equals this one
 * once the command ran.
 */
export function serverTargetOf(input: string): {
  serverUrl: string
  pairCode?: string
  workspaceId?: string
  fromJoinCode: boolean
} {
  const trimmed = input.trim()
  // A pasted join code also works — it carries the new URL (and a fresh pair code, which is
  // harmless for an already-paired daemon: the stored token wins at handshake time).
  try {
    const p = decodeJoin(trimmed)
    return {
      serverUrl: p.serverUrl,
      ...(p.pairCode ? { pairCode: p.pairCode } : {}),
      ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
      fromJoinCode: true,
    }
  } catch {
    const v = validatePublicUrl(trimmed.replace(/^ws(s?):\/\//, (_m, s) => `http${s}://`))
    if (!v.ok) throw new Error(`not a server URL or join code: ${v.error}`)
    return { serverUrl: wssFrom(v.normalized), fromJoinCode: false }
  }
}

/**
 * `podium set-server <url-or-join-code>` — rotate ONLY the server URL a daemon/client box
 * dials (issue #19: a rotated tunnel URL must not force a re-setup that wholesale-replaces
 * config). Patches `serverUrl` (and `pairCode` when a join code was pasted) and preserves
 * everything else — updateChannel, persistence, port — and never touches
 * daemon.json (identity/token), so a re-pair is NOT required after a URL rotation.
 * Accepts ws(s):// or http(s):// (http(s) is ws-ified) or a full join code.
 */
export function applyServerUrl(
  input: string,
  /**
   * Where the NEW server says its UI is ({@link fetchRemoteAppUrl}). Decided
   * here rather than preserved: a rotated URL can be a different deployment,
   * and the previous server's UI origin is then simply wrong.
   */
  uiUrl?: string,
  /**
   * What the NEW server says it is ({@link fetchServerIdentity}). `undefined`
   * preserves the stored identity — the locator rescue path re-points within
   * one installation, so it passes nothing here. A probed answer replaces
   * both-or-neither; see {@link withServerIdentity}.
   */
  identity?: ServerIdentity,
): {
  serverUrl: string
  pairCode?: string
  workspaceId?: string
  warning?: string
} {
  assertConfigWritable()
  const prev = loadConfig()
  if (prev.mode !== 'daemon' && prev.mode !== 'client' && prev.mode !== 'supervisor') {
    throw new Error(
      `set-server only applies to a joined (daemon) or client box; this box is ${
        prev.mode ? `mode=${prev.mode}` : 'not configured'
      }. Run \`podium setup\` instead.`,
    )
  }
  const { serverUrl, pairCode, workspaceId, fromJoinCode } = serverTargetOf(input)
  saveConfig(
    withServerIdentity(
      withUiUrl(
        {
          ...prev,
          workspaceId: fromJoinCode ? workspaceId : prev.workspaceId,
          serverUrl,
          ...(pairCode ? { pairCode } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        },
        uiUrl,
      ),
      identity,
    ),
  )
  // No quick-tunnel warning here: a server reached through a Cloudflare quick tunnel runs
  // podium-tunnel, which records each new URL with Podium Connect, and this machine follows it
  // (POD-4640, POD-5921, POD-5969). The warning is for the server's own operator, in setup.
  return {
    serverUrl,
    ...(pairCode ? { pairCode } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  }
}

/**
 * A SERVER MOVE TO PODIUM CLOUD, ON A PAIRED MACHINE (POD-9041): the daemon dials the hosted
 * address and names the hosted workspace from now on. The machine keeps its id and its
 * credential; the old server's installation identity goes with the old server.
 */
export function applyServerMoveToWorkspace(
  publicUrl: string,
  workspaceId: string,
): { serverUrl: string; workspaceId: string } {
  assertConfigWritable()
  const prev = loadConfig()
  if (prev.mode !== 'daemon' && prev.mode !== 'supervisor') {
    throw new Error(
      `a server move only re-points a joined (daemon) box; this box is ${
        prev.mode ? `mode=${prev.mode}` : 'not configured'
      }`,
    )
  }
  const { serverUrl } = serverTargetOf(publicUrl)
  const {
    installationId: _oldInstallationId,
    installationPublicKey: _oldInstallationKey,
    uiUrl: _oldUiUrl,
    ...kept
  } = prev
  saveConfig({
    ...kept,
    desktopMoveSource: prev.desktopMoveSource ?? prev.serverUrl,
    serverUrl,
    workspaceId,
  })
  return { serverUrl, workspaceId }
}

/**
 * Drop a consumed one-shot pair code from config.json after a successful pair (issue #19).
 * Guarded on the exact code so a NEWER code written by a concurrent re-join is never lost.
 * A stale code was previously harmless-but-confusing: it made the config look "unpaired".
 */
export function consumePairCode(code: string): void {
  consumeConfigPairCode(code)
}

/**
 * Refuse a destructive write over an EXISTING-but-invalid config.json (issue #21): what
 * looks like a fresh box to loadConfig may be an operator's broken-but-recoverable config;
 * every setup mutation goes through here so it can't be silently clobbered. Exported for
 * the server-transfer lifecycle, which performs the same guarded writes.
 */
export function assertConfigWritable(): void {
  const res = inspectConfig()
  if (res.state === 'corrupt') {
    throw new Error(
      `config.json exists but is invalid (${res.error}). Refusing to overwrite it — ` +
        'fix the file, or run `podium setup --repair` to back it up and start fresh.',
    )
  }
}

/**
 * A key the ENVIRONMENT set is not writable from setup.
 *
 * Refusing beats writing a value the environment overrides anyway: a silent
 * no-op reads as success in the wizard and in the CLI, and leaves the box
 * running something else entirely. Same shape and same sentence as
 * `InstanceService.setChannel` has used for PODIUM_UPDATE_CHANNEL since
 * POD-1882 — this generalizes it to the keys a hosted deployment owns.
 */
function assertNotForced(key: 'mode' | 'publicUrl', env: EnvSource, owns: string): void {
  if (resolveSetting(key, {}, env).source !== 'env') return
  throw new Error(
    `${LAYERED_ENV[key]} is set in this deployment's environment; the deployment owns ${owns}.`,
  )
}

/** The mode belongs to the deployment when `PODIUM_MODE` is set. */
export function assertModeWritable(env: EnvSource = process.env): void {
  assertNotForced('mode', env, 'the mode')
}

/** The public URL belongs to the deployment when `PODIUM_PUBLIC_URL` is set. */
export function assertPublicUrlWritable(env: EnvSource = process.env): void {
  assertNotForced('publicUrl', env, 'the public URL')
}

export function applySetup(input: {
  publicUrl: string
  mode?: 'all-in-one' | 'server'
  port?: number
  bindHost?: ServerBindHost
  networkOption?: NetworkOption
  /** Acknowledge that replacing an already-set public URL strands joined machines. */
  confirmUrlChange?: boolean
}): PodiumConfig {
  assertConfigWritable()
  assertModeWritable()
  assertPublicUrlWritable()
  const prev = loadConfig()
  /**
   * ONE PUBLIC URL, AND CHANGING IT IS DELIBERATE.
   *
   * The URL is embedded into every join token already issued and into every
   * paired device's record; replacing it strands all of them with no way back.
   * The flow that would replace it — re-running setup — is also the flow an
   * operator runs for entirely unrelated reasons, so the change has to be
   * asked for rather than fallen into. Writing the SAME URL stays idempotent,
   * so a re-run that changes nothing is never blocked.
   */
  if (
    prev.publicUrl !== undefined &&
    prev.publicUrl !== '' &&
    prev.publicUrl !== input.publicUrl &&
    input.confirmUrlChange !== true
  ) {
    throw new Error(
      `public URL is already set to ${prev.publicUrl}; changing it strands every joined ` +
        'machine. Re-run with --confirm-url-change to change it anyway.',
    )
  }
  // Explicit mode wins (the web reachability step now runs for BOTH all-in-one and server-only).
  // Else preserve an already-chosen host mode — a relay-only `server` box setting its URL later
  // (e.g. from Settings → Machines) must stay `server`. First run (mode unset) defaults to
  // all-in-one, the main-instance path.
  const mode = input.mode ?? (prev.mode === 'server' ? 'server' : 'all-in-one')
  // A box that hosts a server again says so itself (POD-9199).
  const { serverMovedTo: _serverMovedTo, ...kept } = prev
  const cfg: PodiumConfig = {
    ...kept,
    mode,
    publicUrl: input.publicUrl,
    ...(input.networkOption === undefined ? {} : { networkOption: input.networkOption }),
    ...(input.port === undefined ? {} : { port: input.port }),
    ...(input.bindHost === undefined ? {} : { bindHost: input.bindHost }),
    // Web setup can't start the backend from inside the serving process (stopping
    // the old one would kill the request in flight), but it CAN record the
    // choice — and since POD-333 that is all there is to record. The next
    // `podium` invocation sees a managed config whose backend is not up and
    // brings it up; there is no separate "intent" field and no plan state for
    // the gap (issue #20, retired). A box that already chose keeps its choice.
    //
    // ONLY ON FIRST RUN, and this condition is load-bearing (POD-2766). `persistence`
    // is BOOT-RELEVANT: the running server compares it against the value it booted
    // with and declares itself stale when they differ. Back-filling it on EVERY
    // call meant `setup.complete` — which also carries the login password — wrote a
    // process-shape field on a box that had never asked for one, and a password
    // change tripped a topology guard and blocked the data plane behind it.
    //
    // It is not merely a redundant write either. POD-333 made absence an ANSWER at
    // config v2: a configured box that names no `persistence` is one that is not
    // headless-managed (the desktop sidecar, a container running the binary
    // directly). Writing `systemd` over that answer tells the box something untrue
    // about itself. `prev.mode` unset is the only moment nobody has answered yet.
    ...(prev.mode === undefined && prev.persistence === undefined ? unansweredPersistence() : {}),
  }
  saveConfig(cfg)
  return cfg
}

/**
 * The `persistence` a setup records when nothing has answered yet: `systemd`, but only
 * for a headless Linux box. The desktop shell owns its backend's process, and its join
 * wrote `systemd` into a Mac's config (POD-5983); no other platform has a systemd.
 */
function unansweredPersistence(
  env: EnvSource = process.env,
  platform: NodeJS.Platform = process.platform,
): { persistence?: 'systemd' } {
  return platform === 'linux' && env.PODIUM_DESKTOP_SUPERVISED !== '1'
    ? { persistence: 'systemd' }
    : {}
}

/** The answer {@link applyPublicUrl} gives a local caller: never a throw. */
export type ApplyPublicUrlResult =
  | { ok: true; publicUrl: string; changed: boolean }
  | { ok: false; reason: 'invalid' | 'refused'; error: string }

/**
 * Set THIS SERVER'S public URL on behalf of a local program — the write behind
 * the server's control socket (POD-4640), whose first caller is the quick-tunnel
 * utility recording a rotated trycloudflare URL.
 *
 * NOT `applyServerUrl` (`podium set-server`): that re-points a daemon or client
 * at some server and throws on a hosting box. This box IS the server, so the
 * write is {@link applySetup}, with every guard it carries: a corrupt config is
 * not overwritten, PODIUM_PUBLIC_URL/PODIUM_MODE in the environment refuse, and
 * replacing a different live URL needs `confirmUrlChange` — the caller says so
 * explicitly, exactly as `podium setup --confirm-url-change` does.
 *
 * Only a hosting box: a daemon or client has no public URL of its own, and
 * applySetup would otherwise quietly turn it into an all-in-one.
 *
 * The same URL writes nothing and reports `changed: false`, so a caller that
 * repeats itself costs no config churn and no republish.
 */
export function applyPublicUrl(
  url: string,
  opts: { confirmUrlChange?: boolean } = {},
): ApplyPublicUrlResult {
  const valid = validatePublicUrl(url)
  if (!valid.ok) return { ok: false, reason: 'invalid', error: valid.error }
  const publicUrl = valid.normalized
  let prev: PodiumConfig
  try {
    prev = loadConfig()
  } catch (error) {
    return { ok: false, reason: 'refused', error: (error as Error).message }
  }
  if (prev.mode !== 'all-in-one' && prev.mode !== 'server') {
    return {
      ok: false,
      reason: 'refused',
      error: `this box is ${prev.mode ? `mode=${prev.mode}` : 'not configured'}; only a server has a public URL`,
    }
  }
  if (prev.publicUrl === publicUrl) return { ok: true, publicUrl, changed: false }
  try {
    applySetup({
      publicUrl,
      mode: prev.mode,
      ...(opts.confirmUrlChange === true ? { confirmUrlChange: true } : {}),
    })
  } catch (error) {
    return { ok: false, reason: 'refused', error: (error as Error).message }
  }
  return { ok: true, publicUrl, changed: true }
}

/**
 * Apply a one-paste join code (carries the server URL + pairing code) → a daemon config.
 * The single source of truth for "join a server", shared by the CLI (`podium join-config`
 * / `podium setup`) and the web setup's `setup.join` tRPC. Throws on a malformed token.
 * PATCHES the existing config (issue #20 — a wholesale replace made `install.sh --channel
 * edge --join …` silently revert to stable): preserves updateChannel, port, persistence,
 * updateFeed; drops only the host-mode fields a daemon must not keep (publicUrl/networkOption)
 * and any stale pairCode.
 */
export function applyJoin(
  token: string,
  /** Where the joined server says its UI is ({@link fetchRemoteAppUrl}). */
  uiUrl?: string,
  /** What the joined server says it is ({@link fetchServerIdentity}). */
  identity?: ServerIdentity,
): { name: string; warning?: string } {
  assertConfigWritable()
  assertModeWritable()
  const p = decodeJoin(token)
  // Before the config names the server: a refused id leaves this machine as it was.
  if (p.machineId !== undefined) adoptJoinedMachineId(p.machineId)
  const {
    publicUrl: _hostOnly,
    bindHost: _hostBind,
    networkOption: _hostNetworkOption,
    pairCode: _stale,
    workspaceId: _staleWorkspaceId,
    ...prev
  } = loadConfig()
  saveConfig(
    withServerIdentity(
      withUiUrl(
        {
          ...prev,
          mode: 'daemon',
          serverUrl: p.serverUrl,
          pairCode: p.pairCode,
          ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
          ...(p.podiumManaged !== undefined ? { podiumManaged: p.podiumManaged } : {}),
          // See applySetup: web/join-config surfaces can't start the backend themselves,
          // so they record the CHOICE and the next `podium` invocation brings it up.
          // CLI setup overwrites it right after with the effective result.
          ...(prev.persistence ? {} : unansweredPersistence()),
        },
        uiUrl,
      ),
      identity,
    ),
  )
  // No quick-tunnel warning for the joining machine; see applyServerUrl (POD-5969).
  return { name: p.name ?? 'this machine' }
}

/**
 * Set a deployment mode that needs no reachability flow: all-in-one without a public URL
 * ("skip"), client (connect to a remote server), or server-only. Shared by the web setup's
 * `setup.connect` tRPC (daemon uses applyJoin; all-in-one with reachability uses applySetup).
 * Client mode requires a server URL.
 */
export function applyMode(input: {
  mode: 'all-in-one' | 'client' | 'server'
  serverUrl?: string
  /** Where the connected server says its UI is ({@link fetchRemoteAppUrl}). */
  uiUrl?: string
  /** What the connected server says it is ({@link fetchServerIdentity}). */
  identity?: ServerIdentity
}): PodiumConfig {
  assertConfigWritable()
  assertModeWritable()
  const serverUrl = input.serverUrl?.trim()
  if (input.mode === 'client' && !serverUrl) {
    throw new Error('client mode needs a server URL')
  }
  const prev = loadConfig()
  const cfg: PodiumConfig = withServerIdentity(
    withUiUrl(
      {
        ...prev,
        mode: input.mode,
        ...(serverUrl ? { serverUrl } : {}),
        // The browser's "Skip for now" lands here on a fresh box (POD-7924), and it is as
        // much a first answer as `applySetup`'s: without it the next start ran unmanaged
        // and `podium restart` installed no service. Same first-run-only rule, host modes only.
        ...(input.mode !== 'client' && prev.mode === undefined && prev.persistence === undefined
          ? unansweredPersistence()
          : {}),
      },
      input.uiUrl,
    ),
    input.identity,
  )
  saveConfig(cfg)
  return cfg
}

/**
 * Persist the ordinary local all-in-one default before a trusted launcher boots the server.
 * Existing choices always win, and an invalid config is left untouched for `setup --repair`.
 */
export function applyLocalSetupDefault(): 'applied' | 'configured' | 'blocked' {
  // The environment already answered. Writing `all-in-one` underneath it would
  // put a contradicting value in the file that readiness then has to ignore —
  // and `blocked` is already the value a launcher reads as "do not assume a
  // local default", which is exactly the right instruction here.
  if (resolveSetting('mode', {}, process.env).source === 'env') return 'blocked'
  const inspection = inspectConfig()
  if (inspection.state === 'corrupt') return 'blocked'
  const config = inspection.config
  if (config.mode) {
    // A mode saved without an enrollment (the web setup's applyMode, or a build that
    // did not recognise the desktop's own launch) leaves this machine's daemon with no
    // credential for good; the same trusted local launch that would have enrolled it does so.
    if (config.mode !== 'all-in-one' || hasMachineCredential()) return 'configured'
    try {
      prepareSetupEnrollment(true, true)
      return 'applied'
    } catch {
      return 'blocked'
    }
  }
  try {
    prepareSetupEnrollment(true, true)
    saveConfig({ ...config, mode: 'all-in-one' })
    return 'applied'
  } catch {
    // A read-only or otherwise unwritable state dir must fall back to explicit setup rather
    // than making a launcher crash or claiming the default was durable when it was not.
    return 'blocked'
  }
}

/** Current fleet default update channel; defaults to 'stable' when unset. */
export function getUpdateChannel(): FleetUpdateChannel {
  return loadConfig().updateChannel ?? 'stable'
}

/** Persist the fleet default update channel and return the resulting value. */
export function setUpdateChannel(channel: FleetUpdateChannel): FleetUpdateChannel {
  saveConfig({ ...loadConfig(), updateChannel: channel })
  return channel
}
