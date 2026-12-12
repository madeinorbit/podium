import { randomUUID } from 'node:crypto'
import type { HostMachine } from '../../host-machine'
import { resolveAboveDatabase, type SettingsRepository } from '../../store/settings'
import { LOGIN_POLICY_COMMAND, type SettingsAuditRepository } from '../../store/settings-audit'
import type { UserAccountRow } from '../../store/users'

/**
 * THE INSTANCE SERVICE — one L3 seam over the deployment's own configuration.
 *
 * The eight instance commands (`setup.*`, `auth.*`, `telemetry.*`) are the only
 * family in this cutover whose implementation is NOT a method on a service in
 * `RegistryModules`. They call module-level functions in `@podium/runtime/setup`,
 * `@podium/telemetry` and `apps/server/src/auth-store` — process-wide functions
 * over `config.json` and the password store, with no instance to inject.
 *
 * That is exactly why this adapter exists rather than the handlers importing
 * those modules directly. The derived-family builder hands a handler its SERVICE
 * and nothing else, and the property that buys — a handler cannot reach state it
 * was not given — is only real if every family plays by it. A handler that
 * imported `setPassword` at module scope would be reaching around the seam in the
 * one file nobody would think to check.
 *
 * So the reach-through is confined HERE, in one named place, with the same shape
 * every other family's service has. Everything below is a straight forward to the
 * shipped function; there is no logic in this file, deliberately.
 */

import { IdentityRefused } from '@podium/identity'
import type { ServerReadiness, UserId } from '@podium/model'
import { LoginEmail } from '@podium/model'
import { hashPassword } from '@podium/runtime/auth-store'
import {
  type FleetUpdateChannel,
  LAYERED_KEYS,
  LAYERED_SCOPES,
  type LayeredKey,
  loadConfig,
  resolvePublicUrl,
  resolveSetting,
  resolveTranscriptLakeSetting,
  type SettingSource,
} from '@podium/runtime/config'
import {
  applyJoin,
  applyMode,
  applySetup,
  fetchRemoteAppUrl,
  fetchServerIdentity,
  fetchTargetAppUrl,
  fetchTargetServerIdentity,
  NETWORK_OPTIONS,
  networkOptionCommand,
  validatePublicUrl,
} from '@podium/runtime/setup'
import type { TelemetryEmitter, TelemetryStarEvent, TelemetryStarSurface } from '@podium/telemetry'
import { readTelemetryState, shouldAskForConsent } from '@podium/telemetry'
import { TRPCError } from '@trpc/server'
import { serverBuildVersion } from '../../build-version'
import { type MemberCredentials, MemberHasNoAccount } from '../../identity/member-credentials'
import {
  HostedModeRefusal,
  SELF_HOSTED_CAPABILITIES,
  type ServerCapabilities,
} from '../../server-mode'

/** Only these layered keys belong to the request's workspace. */
const WORKSPACE_SETUP_KEYS = [
  'updateChannel',
  'transcriptLake',
  'connectEnabled',
  'telemetryUsage',
  'telemetryCrash',
  'authOpenMode',
  'telemetryInstallId',
  'telemetrySince',
] as const satisfies readonly LayeredKey[]
type WorkspaceSetupKey = (typeof WORKSPACE_SETUP_KEYS)[number]
type WorkspaceSettingSource = 'settings' | 'default'

/** Hosted reads deliberately carry no installation identity or host configuration. */
export interface HostedSetupInfo {
  scope: 'workspace'
  transcriptLake: 'on' | 'off'
  transcriptLakeSource: WorkspaceSettingSource
}

export interface HostedSetupChannel {
  scope: 'workspace'
  channel: FleetUpdateChannel
  envForced: false
  channelSource: WorkspaceSettingSource
  configured: FleetUpdateChannel
}

export type HostedSetupProvenance = Record<
  WorkspaceSetupKey,
  { source: WorkspaceSettingSource; env?: never }
> &
  Partial<Record<Exclude<LayeredKey, WorkspaceSetupKey>, never>>

/** The one optional dependency that is genuinely per-request rather than
 *  process-wide: the telemetry emitter, present only when the server was
 *  assembled with one. `telemetry.preview` renders the REAL pending report from
 *  it so what the user is shown cannot drift from what is sent. */
export interface InstanceLoginPolicy {
  loginRequired: boolean
  loginRequiredReason: 'hosted' | 'several-members' | null
}

export interface InstanceDeps {
  /** Installation capabilities; omitted only by standalone self-hosted fixtures. */
  readonly capabilities?: ServerCapabilities | undefined
  /** Whether this server owns an install. Omitted only in standalone service fixtures. */
  readonly hostMachine?: HostMachine
  readonly settings?: SettingsRepository | undefined
  /** The security trail: open mode turned on or off is recorded there (POD-8457). */
  readonly audit?: Pick<SettingsAuditRepository, 'append'> | undefined
  readonly emitter?: Pick<TelemetryEmitter, 'buildUsageReport' | 'recordGithubStar'> | undefined
  /**
   * THE ACCOUNT SEAM (POD-1554). `auth.*` stopped being process-wide the moment a
   * password belonged to a person rather than to the box, so this service now takes
   * the users repository and the caller's id. Both come from `FamilyState`; neither
   * is resolved here, and there is deliberately no second principal-to-user path at
   * this seam — `callerUserId(ctx)` in derived-family.ts is the only one.
   */
  readonly users?: InstanceAccountStore | undefined
  readonly callerUserId?: UserId | undefined
  /**
   * The caller's password and address, through their account of the identity
   * package (POD-6746). Absent, which is a server assembled without an identity
   * core: every credential write refuses and nobody has a password.
   */
  readonly credentials?: MemberCredentials | undefined
  /** `credentialsRequired()` from the composition root — see AuthRouteOptions.loginRequired. */
  readonly loginRequired?: (() => boolean | Promise<boolean>) | undefined
  readonly loginPolicy?: (() => Promise<InstanceLoginPolicy>) | undefined
  readonly hostLocalRequest?: boolean | undefined
  /**
   * Called after the fleet default channel is written (POD-1882). Machines with
   * no pin of their own resolve against that value, so their projected channel
   * and target go stale the instant it changes; the composition root uses this
   * to re-resolve targets and re-broadcast, rather than leaving the UI on the
   * previous answer until some unrelated broadcast happens along.
   *
   * ASYNC AND AWAITED, not fire-and-forget: the new channel's target has to be
   * loaded BEFORE the projection goes out, or clients get the new channel beside
   * the old channel's target chip and no second broadcast ever corrects it.
   */
  readonly onFleetChannelChanged?: ((channel: FleetUpdateChannel) => Promise<void>) | undefined
  /**
   * Called after `setup.complete` wrote a DIFFERENT public URL (POD-4640). The
   * composition root prods the Connect publisher with it, so the new URL is
   * published now rather than on the publisher's next 5-minute tick — the same
   * prod the server's control socket gives a rotated tunnel URL.
   */
  readonly onPublicUrlChanged?: (() => void) | undefined
  /** The Connect stable link, when this server has one to offer (POD-5921). */
  readonly tunnelHealth?:
    | (() => import('@podium/runtime/tunnel-health').TunnelHealth | null)
    | undefined
  readonly stableLink?: (() => Promise<string | undefined>) | undefined
  /**
   * Live readiness, for `setup.activate` (POD-2766). READ AT APPLY, not captured
   * at construction: the whole point of the command is that it refuses an
   * instance that is no longer activation-pending, and a snapshot taken when the
   * service was built would let a second click on a stale screen restart a
   * deployment that had already recovered.
   */
  readonly readiness?: (() => ServerReadiness) | undefined
  /**
   * Replace this process so it adopts the config on disk — `requestCoordinatorRestart`
   * from the composition root, which resolves to the source redeploy unit or the
   * installed process-manager restart. Optional because a server can be assembled
   * without one (tests, the in-process MCP caller), and `activate` refuses rather
   * than pretending it restarted.
   */
  readonly requestCoordinatorRestart?: (() => void | Promise<void>) | undefined
  /**
   * `activate`'s fallback when there is no coordinator restart (POD-7924): a
   * parentless launcher hands the activation to a detached `podium restart`.
   * Answers `unavailable` when this install is not one that command can manage.
   */
  readonly handOffActivation?: (() => Promise<'handed-off' | 'unavailable'>) | undefined
  /**
   * The stored "mirror transcripts to this server" toggle (PDM-26), or
   * `undefined` when nobody has set it. It is the BOTTOM layer under
   * `PODIUM_TRANSCRIPT_LAKE` and `config.transcriptLake`, so `info()` can report
   * the effective value together with the layer that decided it. Read through a
   * function because a Settings write must be followed without a restart.
   */
  readonly transcriptMirrorSetting?:
    | (() => boolean | undefined | Promise<boolean | undefined>)
    | undefined
  /**
   * SETUP RECORDS THE HOST GRANTEE (POD-4179). Completing setup is the act that
   * gives the server's own machine row its personal grantee — the caller — when
   * the row is still unowned. Optional: an instance assembled without machines
   * (tests, the in-process MCP caller) simply records nothing.
   */
  readonly completeHostSetup?:
    | ((ownerUserId: UserId, agentExecution: boolean, passwordHash?: string) => Promise<void>)
    | undefined
  readonly grantHostMachine?: ((ownerUserId: UserId) => Promise<boolean>) | undefined
}

/** The slice of `UsersRepository` the auth commands need. */
export interface InstanceAccountStore {
  get(userId: UserId): UserAccountRow | undefined | Promise<UserAccountRow | undefined>
  writeProfile(userId: UserId, name: string, avatar: string | null): void | Promise<void>
}

/** The native updater must use the deployment's advertised HTTPS edge, not the page origin.
 *
 * An all-in-one desktop deliberately loads its page over loopback HTTP. Deriving the manifest
 * from that origin writes an endpoint Tauri release builds refuse, even when the deployment has
 * a usable public URL. This server-owned answer is the endpoint producer for the native writer.
 */
export function desktopUpdaterEndpoint(
  channel: FleetUpdateChannel,
  publicUrl: string | undefined,
): string | undefined {
  if (channel !== 'dev' || !publicUrl) return undefined
  let parsed: URL
  try {
    parsed = new URL(publicUrl)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:') return undefined
  return `${publicUrl.replace(/\/+$/, '')}/updates/feed/dev/latest.json`
}

export class InstanceService {
  constructor(private readonly deps: InstanceDeps) {}

  // ---- setup ----

  private get hostSetup(): boolean {
    return (this.deps.capabilities ?? SELF_HOSTED_CAPABILITIES).hostSetup
  }

  private requireHostSetup(): void {
    if (!this.hostSetup) {
      throw new HostedModeRefusal('host-setup')
    }
  }

  /** Resolve workspace preferences without consulting the shared host's file or environment. */
  private async workspaceSetting<K extends WorkspaceSetupKey>(key: K) {
    const resolved = resolveSetting(key, {}, {}, await this.deps.settings?.layered())
    const source: WorkspaceSettingSource = resolved.source === 'settings' ? 'settings' : 'default'
    return { value: resolved.value, source }
  }

  /**
   * Current deployment identity, for Settings → Access.
   *
   * Every layered value is reported with the LAYER that answered (PDM-26), so a
   * control can render disabled and say which variable is holding it rather than
   * offering a write the environment overrides.
   */
  async info() {
    if (!this.hostSetup) {
      const transcriptLake = await this.workspaceSetting('transcriptLake')
      return {
        scope: 'workspace',
        transcriptLake: transcriptLake.value,
        transcriptLakeSource: transcriptLake.source,
      } satisfies HostedSetupInfo
    }
    const c = loadConfig()
    const mode = resolveSetting('mode', c)
    const publicUrl = resolveSetting('publicUrl', c)
    const appUrl = resolveSetting('appUrl', c)
    const allowedOrigins = resolveSetting('allowedOrigins', c)
    const transcriptLake = resolveTranscriptLakeSetting(
      await this.deps.transcriptMirrorSetting?.(),
      c,
    )
    return {
      mode: mode.value ?? null,
      modeSource: mode.source,
      publicUrl: publicUrl.value ?? null,
      publicUrlSource: publicUrl.source,
      /**
       * Where the web UI is served from, when it is not this server (PDM-26).
       * `null` is the ordinary self-hosted answer and means "here"; the desktop
       * shell reads this to know where to navigate.
       */
      appUrl: appUrl.value ?? null,
      appUrlSource: appUrl.source,
      allowedOrigins: allowedOrigins.value,
      allowedOriginsSource: allowedOrigins.source,
      transcriptLake: transcriptLake.value,
      transcriptLakeSource: transcriptLake.source,
      networkOption: c.networkOption ?? null,
      serverUrl: c.serverUrl ?? null,
      /**
       * `https://connect.podium.do/to/<installationId>` (POD-5921): a browser
       * bookmark that follows this server when its address changes. `null`
       * when Connect publishing is off or this box is not a server.
       */
      stableLink: (await this.deps.stableLink?.()) ?? null,
      ...(c.networkOption === 'cloudflare-tunnel'
        ? { tunnelHealth: this.deps.tunnelHealth?.() ?? null }
        : {}),
      // Must stay the literal `process.env.PODIUM_APP_VERSION` read (build-bun
      // --define); the Machines panel compares each daemon's reported version
      // against this. [POD-838]
      appVersion: serverBuildVersion(),
    }
  }

  options() {
    return NETWORK_OPTIONS
  }

  commandFor(
    option: 'tailscale-funnel' | 'tailscale-serve' | 'cloudflare-tunnel' | 'manual',
    port: number,
  ) {
    return networkOptionCommand(option, port)
  }

  /**
   * The EFFECTIVE fleet default, not merely what config.json says. POD-1882:
   * `PODIUM_UPDATE_CHANNEL` wins over config in `resolveUpdateChannel`, which is
   * what MachinesService resolves machines against — so reporting the config
   * value here would let Settings → Updates display, and accept a write of, a
   * channel the fleet is not actually on. `envForced` is what lets the UI say so
   * instead of offering a mutation that cannot take effect.
   */
  async channel() {
    if (!this.hostSetup) {
      const resolved = await this.workspaceSetting('updateChannel')
      return {
        scope: 'workspace',
        channel: resolved.value,
        envForced: false,
        channelSource: resolved.source,
        configured: resolved.value,
      } satisfies HostedSetupChannel
    }
    const config = loadConfig()
    const layered = await this.deps.settings?.layered()
    const resolved = resolveSetting('updateChannel', config, process.env, layered)
    const channel = resolved.value
    const scope = resolveSetting('updateScope', config)
    return {
      channel,
      // DERIVED from provenance rather than a second `process.env` read, so the
      // rule that decides the channel and the flag that describes it cannot
      // drift apart. The field, its name and the UI it drives are unchanged.
      envForced: resolved.source === 'env' || resolved.source === 'file',
      channelSource: resolved.source,
      configured: layered?.updateChannel ?? config.updateChannel ?? 'stable',
      /**
       * WHO REPLACES THIS SERVER'S BINARY (PDM-26). Under `fleet-only` the
       * Updates section hides the server-update affordance instead of offering
       * a button whose step nothing will ever take.
       */
      updateScope: this.deps.hostMachine === null ? ('fleet-only' as const) : scope.value,
      updateScopeSource: scope.source,
      desktopUpdateEndpoint: desktopUpdaterEndpoint(channel, resolvePublicUrl(config)),
    }
  }

  /**
   * WHICH LAYER ANSWERED, for every key that has an env layer.
   *
   * ONE query rather than a per-key `envForced` boolean bolted onto whichever
   * read happened to need it first. The web reads this once and every settings
   * control asks it the same question, so a control cannot offer a write the
   * environment overrides — which is the exact failure `envForced` was added
   * for on one key, and would have been re-added for on five more.
   *
   * NAMES, NEVER VALUES: it reports the variable a key reads and which layer
   * won, not what any of them contain.
   */
  async provenance(): Promise<
    HostedSetupProvenance | Record<LayeredKey, { source: SettingSource; env?: string }>
  > {
    if (!this.hostSetup) {
      const out = {} as HostedSetupProvenance
      for (const key of WORKSPACE_SETUP_KEYS)
        out[key] = { source: (await this.workspaceSetting(key)).source }
      return out
    }
    const config = loadConfig()
    const layered = await this.deps.settings?.layered()
    const out = {} as Record<LayeredKey, { source: SettingSource; env?: string }>
    for (const key of LAYERED_KEYS) {
      const resolved = resolveSetting(key, config, process.env, layered)
      out[key] = resolved.env
        ? { source: resolved.source, env: resolved.env }
        : { source: resolved.source }
    }
    return out
  }

  /**
   * Refuse a mutation the environment owns.
   *
   * Refusing beats writing a value the environment overrides: a silent no-op
   * reads as success in the UI and leaves the deployment somewhere else. One
   * shape, one sentence, and it always names the variable to unset.
   */
  private assertNotForced(key: LayeredKey, thing: string, remedy = `the ${thing}`): void {
    // Only the layers above the database can force a key: no settings read.
    const resolved = resolveAboveDatabase(key)
    if (
      resolved.source !== 'env' &&
      !(resolved.source === 'file' && LAYERED_SCOPES[key] === 'instance')
    )
      return
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        `${resolved.source === 'file' ? 'config.json' : resolved.env} overrides the ` +
        `configured ${thing}. Unset it to choose ${remedy} from Settings.`,
    })
  }

  /**
   * The first-run "make this instance reachable" step. MOVED VERBATIM from the
   * router procedure — the validation order matters and is preserved: URL first,
   * then the no-password acknowledgement, then `applySetup`, then telemetry
   * (AFTER applySetup, so a consent write can never be lost to the config
   * round-trip that follows it), then the password LAST.
   */
  async complete(input: {
    publicUrl: string
    networkOption?:
      | 'tailscale-funnel'
      | 'tailscale-serve'
      | 'cloudflare-tunnel'
      | 'manual'
      | undefined
    mode?: 'all-in-one' | 'server' | undefined
    password?: string | undefined
    acknowledgeNoPassword?: true | undefined
    telemetry?: { usage: 'on' | 'off'; crash: 'on' | 'off' } | undefined
    /**
     * Acknowledge that replacing an already-set public URL strands every joined
     * machine (PDM-26). The first URL never needs it, and writing the same URL
     * again is idempotent — so this is only ever collected when the operator is
     * actually changing a live deployment's address.
     */
    confirmUrlChange?: boolean | undefined
  }) {
    this.requireHostSetup()
    // The deployment owns these when it set them, and a refusal that names the
    // variable beats a write that is overridden on the next read.
    this.assertNotForced('publicUrl', 'public URL')
    this.assertNotForced('mode', 'mode')
    const v = validatePublicUrl(input.publicUrl)
    if (!v.ok) throw new TRPCError({ code: 'BAD_REQUEST', message: v.error })
    // RAW, NOT TRIMMED (POD-1148). Nothing else in the product trims: `/auth/login` verifies
    // the string as typed and `auth.setPassword` hashes it as given. Trimming only here meant a
    // password pasted with a leading or trailing space — the ordinary password-manager case —
    // was stored as a string its owner could never enter again, and made this command and
    // Settings → Account store DIFFERENT credentials for identical keystrokes. Trimming at
    // login instead would be worse: it would silently rewrite what people already have and
    // break any password that legitimately contains whitespace. Empty is still no password.
    const password = input.password
    // Neither a new password NOR an explicit no-password ack is required when one
    // is ALREADY set — that's "keep the current password" (e.g. setting the URL
    // later from Settings → Machines). It is only a mandatory choice on a fresh,
    // password-less instance.
    // "Already set" is now the CALLER having a credential, not a file existing.
    if (!password && !input.acknowledgeNoPassword && !(await this.callerHasPassword())) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Confirm running without a login password.',
      })
    }
    const previousPublicUrl = loadConfig().publicUrl
    const cfg = applySetup({
      publicUrl: v.normalized,
      ...(input.networkOption ? { networkOption: input.networkOption } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.confirmUrlChange ? { confirmUrlChange: true } : {}),
    })
    if (cfg.publicUrl !== previousPublicUrl) this.deps.onPublicUrlChanged?.()
    // Honours the kill switches: an env that says "do not track" wins over an
    // answer the UI should not have collected.
    if (input.telemetry && shouldAskForConsent()) await this.setConsent(input.telemetry)
    const passwordHash = password ? await hashPassword(password) : undefined
    if (this.deps.completeHostSetup && this.deps.callerUserId) {
      await this.deps.completeHostSetup(this.deps.callerUserId, cfg.mode !== 'server', passwordHash)
    } else {
      if (passwordHash) {
        const { credentials, callerUserId } = this.requireCredentials()
        await this.credentialWrite(() => credentials.setPasswordHash(callerUserId, passwordHash))
      }
      if (this.deps.grantHostMachine && this.deps.callerUserId) {
        await this.deps.grantHostMachine(this.deps.callerUserId)
      }
    }
    return cfg
  }

  /** Daemon onboarding: one pasted join code becomes daemon config. The same core
   *  `applyJoin` the CLI uses, so web and terminal flows stay identical.
   *
   *  ASKS THE SERVER BEING JOINED WHERE ITS UI IS first (PDM-34). The token
   *  carries the server URL and nothing else; on a split-hosted deployment the
   *  UI is a second origin, and this is the moment the machine can be told —
   *  the desktop shell that restarts next reads the answer out of config and
   *  has no way to ask for itself. Never fails the join: an unreachable or
   *  silent server yields `undefined`, which means "the UI is the server", the
   *  behaviour every self-hosted install already has. */
  async join(code: string) {
    this.requireHostSetup()
    this.assertNotForced('mode', 'mode')
    const token = code.trim()
    const [uiUrl, identity] = await Promise.all([
      fetchTargetAppUrl(token),
      fetchTargetServerIdentity(token),
    ])
    try {
      return applyJoin(token, uiUrl, identity)
    } catch (e) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: (e as Error).message })
    }
  }

  /** See {@link join} for why the remote is asked for its `appUrl` here. Only a
   *  client points at a remote; the local modes have no server to ask, and
   *  passing `undefined` for them is also what clears a `uiUrl` left behind by
   *  a previous connection. */
  async connect(input: {
    mode: 'all-in-one' | 'client' | 'server'
    serverUrl?: string | undefined
  }) {
    this.requireHostSetup()
    this.assertNotForced('mode', 'mode')
    const serverUrl = input.mode === 'client' ? input.serverUrl : undefined
    const [uiUrl, identity] = serverUrl
      ? await Promise.all([fetchRemoteAppUrl(serverUrl), fetchServerIdentity(serverUrl)])
      : [undefined, undefined]
    let cfg: ReturnType<typeof applyMode>
    try {
      cfg = applyMode({ ...input, uiUrl, identity })
    } catch (e) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: (e as Error).message })
    }
    // A HOST MODE CHOSEN HERE IS A FINISHED SETUP OF THIS MACHINE (POD-7924). The
    // browser's "Skip for now" ends here, not in `complete`, and only `complete`
    // enrolled the host: the same-machine daemon then had no credential at all.
    // Same enrollment `complete` does, without a password.
    if (input.mode !== 'client' && this.deps.completeHostSetup && this.deps.callerUserId) {
      await this.deps.completeHostSetup(this.deps.callerUserId, input.mode !== 'server')
    }
    return cfg
  }

  async setChannel(channel: FleetUpdateChannel) {
    // Refusing beats writing a value the environment overrides: a silent no-op
    // would read as success in the UI and leave the fleet elsewhere. The
    // sentence is unchanged; only the rule behind it moved (PDM-26).
    if (this.hostSetup) this.assertNotForced('updateChannel', 'channel', 'the fleet default')
    await this.updateDeployment({ updateChannel: channel })
    // A machine with no pin of its own resolves against this value, so its
    // projected channel and target are stale the moment it changes. AWAIT the
    // re-resolve so the mutation only answers once the fleet's new target is
    // loaded and broadcast — the caller's returned channel and the clients'
    // projection then describe the same moment (POD-1882).
    await this.deps.onFleetChannelChanged?.(channel)
    return await this.channel()
  }

  /**
   * ADOPT THE SAVED CONFIG BY REPLACING THIS PROCESS (POD-2766).
   *
   * The command that keeps the remedy in front of the failure. `activation_pending`
   * blocks the data plane because this process is running config nobody asked it to
   * run; the restart that ends it used to be reachable only by getting a shell on
   * the box, so an operator looking at the readiness screen from a browser had no
   * way to comply with what the screen told them to do.
   *
   * THREE REFUSALS, EACH LOAD-BEARING:
   *
   * 1. NOT ACTIVATION-PENDING. This is not a general restart button, and refusing
   *    here is what stops it from becoming one — on a healthy instance there is
   *    nothing to activate, and a remote bounce lever is exactly what the control
   *    plane must not hand out. It also makes a double-click safe: by the time a
   *    second call arrives the state has usually already moved.
   * 2. NOT AN ADMIN. The contract's floor, enforced here because this family
   *    authorizes in its service (see `setLoginRequired`, which verifies the
   *    caller's own credential rather than leaning on the router). A member with a
   *    session must not be able to drop everyone else's transport.
   * 3. NO RESTART CAPABILITY. An installation that cannot replace its own process
   *    says so, rather than answering "restarting" and leaving the operator
   *    watching a screen that will never change.
   */
  async activate() {
    this.requireHostSetup()
    const readiness = this.deps.readiness?.()
    if (!readiness) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'This server cannot report its own readiness, so it cannot activate a change.',
      })
    }
    if (readiness.state !== 'activation_pending') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'This instance is already running its saved setup; there is nothing to activate.',
      })
    }
    await this.requireAdmin()
    const restart = this.deps.requestCoordinatorRestart
    const cannotRestart = () =>
      new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'This Podium installation cannot restart itself. Run `podium restart` on the server ' +
          'to activate the saved setup.',
      })
    if (restart) {
      // AWAITED. The installed shape's restart asks its supervisor over the private
      // line and reports machine-cannot-restart by REJECTING (POD-3763). Left
      // un-awaited, that refusal becomes an unhandled rejection and this call
      // answers "restarting" to an operator whose server is not going anywhere.
      await restart()
    } else {
      // NO PARENT, BUT A LAUNCHER (POD-7924): the `podium` an operator started after
      // an install without a terminal. It hands the activation to `podium restart`,
      // which replaces this process with the install the saved setup describes.
      const handOff = this.deps.handOffActivation
      if (!handOff || (await handOff()) !== 'handed-off') throw cannotRestart()
    }
    // What the caller should now expect, and the identity being left behind — both
    // already public on /readiness, so this returns no new fact.
    return {
      state: 'restarting' as const,
      stale: readiness.stale ?? [],
      from: serverBuildVersion(),
    }
  }

  // ---- auth ----

  /**
   * WHO IS ASKING, and their own credential — never the instance's, because after
   * POD-1554 the instance does not have one. `deps.callerUserId` is
   * `FamilyState.caller.userId`, which `callerUserId(ctx)` in derived-family.ts
   * already resolved from the transport principal and which THROWS when there is
   * no authenticated human. That throw is why nothing below re-checks for one: an
   * unauthenticated caller cannot reach these methods at all.
   */
  private async callerHasPassword(): Promise<boolean> {
    const userId = this.deps.callerUserId
    return userId ? ((await this.deps.credentials?.hasPassword(userId)) ?? false) : false
  }

  /**
   * "Confirm with your current password": refused when the caller has a
   * password and `current` is not it. A caller without one passes (bootstrap).
   */
  private async confirmCurrentPassword(
    credentials: MemberCredentials,
    callerUserId: UserId,
    current: string | undefined,
  ): Promise<void> {
    if (!(await credentials.hasPassword(callerUserId))) return
    if (!(current && (await credentials.verifyPassword(callerUserId, current)))) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'current password is incorrect' })
    }
  }

  /** A member whose row has no account yet cannot hold a password or an address. */
  private async credentialWrite(write: () => Promise<void>): Promise<void> {
    try {
      await write()
    } catch (error) {
      if (error instanceof MemberHasNoAccount) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message })
      }
      throw error
    }
  }

  /** Instance policy and whether this caller can change it. Never credential material. */
  async status() {
    const policy = (await this.deps.loginPolicy?.()) ?? {
      loginRequired: (await this.deps.loginRequired?.()) ?? false,
      loginRequiredReason: null,
    }
    return {
      ...policy,
      hostLocalRequest: this.deps.hostLocalRequest === true,
      loginPolicySource: (
        (await this.deps.settings?.resolve('authOpenMode')) ?? resolveSetting('authOpenMode')
      ).source,
      hasOwnCredential: await this.callerHasPassword(),
      canManageInstance:
        this.deps.callerUserId !== undefined &&
        (await this.deps.users?.get(this.deps.callerUserId))?.role === 'admin',
    }
  }

  async profile() {
    const { users, callerUserId } = this.requireAccountStore()
    const member = await users.get(callerUserId)
    if (!member) throw new TRPCError({ code: 'UNAUTHORIZED' })
    // This is the same public member record used by Members; no credentials.
    return member
  }

  /** A member edits only their own name; keep their existing avatar. */
  async setDisplayName(input: { displayName: string }) {
    const { users, callerUserId } = this.requireAccountStore()
    const member = await users.get(callerUserId)
    if (!member) throw new TRPCError({ code: 'UNAUTHORIZED' })
    const displayName = input.displayName.trim()
    if (!displayName || displayName.length > 200) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Enter a name of 1–200 characters.' })
    }
    await users.writeProfile(callerUserId, displayName, member.avatar ?? null)
    return { displayName }
  }

  async setEmail(input: { email: string; current?: string | undefined }) {
    const { credentials, callerUserId } = this.requireCredentials()
    const email = LoginEmail.parse(input.email)
    await this.confirmCurrentPassword(credentials, callerUserId, input.current)
    try {
      // The address is the account's identifier; apply-membership copies it to
      // the member row in the same transaction.
      await this.credentialWrite(() => credentials.setEmail(callerUserId, email))
    } catch (error) {
      if (error instanceof IdentityRefused && error.code === 'email-taken') {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Email is already used in this workspace.',
        })
      }
      if (error instanceof IdentityRefused && error.code === 'email-invalid') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Enter a valid email address.' })
      }
      // Drizzle may wrap SQLite's constraint error in a query error.
      let cause: unknown = error
      while (cause instanceof Error) {
        if (/UNIQUE constraint failed:.*users\.email|users_email_unique/.test(cause.message)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Email is already used in this workspace.',
          })
        }
        cause = cause.cause
      }
      throw error
    }
    return { email }
  }

  /** MY OWN password. Requires the CURRENT one when the caller already has a
   *  credential — defends against a hijacked session. A caller with none yet skips
   *  the check (bootstrap). Shipped behaviour, now scoped to one account. */
  async setPassword(input: { current?: string | undefined; next: string }) {
    const { credentials, callerUserId } = this.requireCredentials()
    await this.confirmCurrentPassword(credentials, callerUserId, input.current)
    await this.credentialWrite(() => credentials.setPassword(callerUserId, input.next))
    return { loginRequired: (await this.deps.loginRequired?.()) ?? true }
  }

  /**
   * INSTANCE POLICY (POD-1554). Turning login off does NOT delete anyone's
   * credential — it writes the instance settings row — so turning it back on
   * restores every account's existing password rather than making everyone
   * re-enrol. `current` is the CALLER's own password, verified for the same
   * hijacked-session reason as `setPassword`.
   */
  async setLoginRequired(input: {
    required: boolean
    current: string
    acknowledgeNoPassword?: true | undefined
  }) {
    if (!input.required && this.deps.hostLocalRequest !== true) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Turn off sign-in from the server machine itself.',
      })
    }
    if (!input.required && !input.acknowledgeNoPassword) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Confirm running without a login password.',
      })
    }
    const { credentials, callerUserId } = this.requireCredentials()
    await this.confirmCurrentPassword(credentials, callerUserId, input.current)
    this.assertNotForced('authOpenMode', 'login policy')
    await this.updateDeployment({ authOpenMode: !input.required })
    // Who let everyone in, or closed the door again (POD-8457). Never the password.
    await this.deps.audit?.append({
      command: LOGIN_POLICY_COMMAND,
      outcome: 'applied',
      actorKind: 'user',
      actorId: callerUserId,
      onBehalfOf: callerUserId,
      detail: { required: input.required },
      redactedPaths: ['current'],
      createdAt: new Date().toISOString(),
    })
    return { loginRequired: (await this.deps.loginRequired?.()) ?? input.required }
  }

  /** The `admin` floor, enforced where this family enforces everything else — in
   *  the service. `status().canManageInstance` is the same question asked for the
   *  UI; this is the one that refuses. */
  private async requireAdmin() {
    const { users, callerUserId } = this.requireAccountStore()
    if ((await users.get(callerUserId))?.role !== 'admin') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only an admin can restart this instance.',
      })
    }
  }

  /** A server assembled without a user store serves no credential writes. Refusing
   *  is the honest answer: there is no account for the password to belong to. */
  private requireAccountStore() {
    const users = this.deps.users
    const callerUserId = this.deps.callerUserId
    if (!users || !callerUserId) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'account store unavailable' })
    }
    return { users, callerUserId }
  }

  /** The same refusal for a server assembled without an identity core. */
  private requireCredentials() {
    const credentials = this.deps.credentials
    const callerUserId = this.deps.callerUserId
    if (!credentials || !callerUserId) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'account store unavailable' })
    }
    return { credentials, callerUserId }
  }

  // ---- telemetry ----

  private requireSettings(): SettingsRepository {
    if (!this.deps.settings)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Instance settings store is unavailable.',
      })
    return this.deps.settings
  }

  private async updateDeployment(
    values: Parameters<SettingsRepository['updateDeployment']>[0],
    firstConsentIdentity?: { installId: string; since: number },
  ): Promise<void> {
    // Announced to nobody (POD-8187): the machine process follows the instance preferences
    // record this write changes (`live/settings-follower.ts`).
    await this.requireSettings().updateDeployment(values, firstConsentIdentity)
  }

  async telemetryState() {
    return readTelemetryState((await this.deps.settings?.telemetryConfig()) ?? loadConfig())
  }

  async setConsent(input: { usage?: 'on' | 'off' | undefined; crash?: 'on' | 'off' | undefined }) {
    this.requireSettings()
    if (input.usage !== undefined) this.assertNotForced('telemetryUsage', 'usage consent')
    if (input.crash !== undefined) this.assertNotForced('telemetryCrash', 'crash consent')
    await this.updateDeployment(
      {
        ...(input.usage === undefined ? {} : { telemetryUsage: input.usage }),
        ...(input.crash === undefined ? {} : { telemetryCrash: input.crash }),
      },
      { installId: randomUUID(), since: Date.now() },
    )
    return await this.telemetryState()
  }

  async resetInstallId() {
    this.assertNotForced('telemetryInstallId', 'telemetry identity')
    this.assertNotForced('telemetrySince', 'telemetry identity clock')
    await this.updateDeployment({ telemetryInstallId: randomUUID(), telemetrySince: Date.now() })
    return await this.telemetryState()
  }

  /** One showing or click of the GitHub star card. Silent with no emitter. */
  async recordGithubStar(input: {
    event: TelemetryStarEvent
    surface: TelemetryStarSurface
  }): Promise<{ ok: true }> {
    await this.deps.emitter?.recordGithubStar(input.event, input.surface)
    return { ok: true }
  }

  /** The example report the Privacy page shows — rendered from the REAL emitter
   *  where one exists, so what the user is shown cannot drift from what is sent;
   *  null while there is no install id (every tier off, or a kill switch set). */
  async previewReport() {
    return (await this.deps.emitter?.buildUsageReport()) ?? null
  }
}
