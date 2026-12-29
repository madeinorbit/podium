/**
 * THE HARNESS ACCESS CONTRACT'S VALUE (POD-6532,
 * docs/design/harness-access-contract.md §3.1).
 *
 * One plain-data answer to three questions about a harness for one account:
 * which executable runs, which environment it runs with, and which folders hold
 * its state. Built once from the inventory snapshot; nothing here reads the
 * daemon's own `process.env`, `PATH` or `homedir()`.
 *
 * Both types are PLAIN DATA, deliberately: a session can hold one, modules can
 * pass it around and tests can build one by hand. Behaviour lives in functions
 * that take a context.
 */
import { delimiter, dirname, join } from 'node:path'
import type { BuiltinHarnessKind } from '@podium/protocol'
import type { HarnessExecutableSnapshot } from './executable-runtime.js'
import type {
  HarnessContext,
  HarnessHomeRef,
  HarnessInstallation,
} from './harness-context-types.js'
import type {
  AgentManifest,
  HarnessAccountScope,
  HarnessEnvironment,
  HarnessRoots,
} from './manifest.js'
import {
  harnessHasPodiumHome,
  harnessHomeEnv,
  harnessInstanceHomeEnv,
  harnessLoginReadEnv,
  manifestFor,
  serverDriverExecutable,
} from './registry.js'

export type {
  HarnessContext,
  HarnessHomeRef,
  HarnessInstallation,
} from './harness-context-types.js'

/**
 * Build the context for `kind` and the account living in `home`.
 *
 * `home` is the daemon's existing credential home (`credentialHome` in
 * apps/daemon host-runtime; `resolveManagementCredentialHome` for management).
 * `env` is {@link harnessLoginReadEnv} over the snapshot's command environment
 * — the documented "environment the child gets for this account" (POD-2692);
 * no second recipe. It sets the harness's instance selector from `home`, so an
 * ambient `CODEX_HOME` in the daemon never redirects an account's folders.
 *
 * Throws when the snapshot has no executable for `kind`: a context never falls
 * back to a basename on the daemon's PATH.
 */
export function harnessContext(
  snapshot: HarnessExecutableSnapshot,
  kind: BuiltinHarnessKind,
  home: string,
  /**
   * Which side the context is for (managed installs §4.2); the binary follows
   * the home. `person` (the default): the person's own harness folder, which
   * gets the person's install and never Podium's. `podium`: a context the
   * caller moves into a home Podium made ({@link withHarnessHome}), which
   * gets Podium's install when there is one, else the person's. A managed
   * installation left in the person's folder is refused at the child env.
   */
  side: HarnessHomeSide = 'person',
): HarnessContext {
  const installation = harnessInstallation(snapshot, kind, side)
  const account = harnessAccount(kind, home, snapshot.commandEnvironment.env)
  return Object.freeze({
    installation,
    home: account.home,
    env: account.env,
    roots: account.roots,
  })
}

/**
 * Which side of the machine a harness runs on (managed installs §4.2):
 * `person`, the person's own harness folder; `podium`, a home Podium made (the
 * Podium home or a sign-in folder).
 */
export type HarnessHomeSide = 'person' | 'podium'

/**
 * The machine half of {@link harnessContext}: the installation the snapshot
 * verified for `kind` on one side, for a caller that binds a command but reads
 * no account folder (a headless turn's argv, a version probe).
 *
 * `person` (the default) is the person's own install and nothing else: a
 * managed binary never runs in the person's folder (M9). `podium` is Podium's
 * install when the snapshot has one, else the person's.
 *
 * Throws when that side has no install: never a basename on the daemon's PATH.
 */
export function harnessInstallation(
  snapshot: HarnessExecutableSnapshot,
  kind: BuiltinHarnessKind,
  side: HarnessHomeSide = 'person',
): HarnessInstallation {
  const installation = harnessInstallationFor(snapshot, kind, side)
  if (!installation) {
    throw new Error(
      side === 'person' && snapshot.managed?.has(kind)
        ? `harness ${kind} has only Podium's install in command-environment generation ${snapshot.commandEnvironment.generation}, which never runs in your own ${kind} folder`
        : `harness ${kind} is not installed in command-environment generation ${snapshot.commandEnvironment.generation}`,
    )
  }
  return installation
}

/** {@link harnessInstallation}, or undefined when that side has no install. */
export function harnessInstallationFor(
  snapshot: HarnessExecutableSnapshot,
  kind: BuiltinHarnessKind,
  side: HarnessHomeSide = 'person',
): HarnessInstallation | undefined {
  const managed = side === 'podium' ? snapshot.managed?.get(kind) : undefined
  const executable = managed ?? snapshot.executables.get(kind)
  if (!executable) return undefined
  return Object.freeze({
    kind,
    executable: executable.path,
    version: executable.version ?? '',
    generation: snapshot.commandEnvironment.generation,
    provenance: managed ? 'managed' : 'external',
    ...(managed?.release !== undefined ? { release: managed.release } : {}),
    ...(managed?.vendorUpdated ? { vendorUpdated: true } : {}),
  })
}

/**
 * The installation an executable path the snapshot verified belongs to, with
 * its provenance: a managed release folder's executable is `managed`, anything
 * else `external`. For a session that pinned its executable by path.
 */
export function installationAtPath(
  snapshot: HarnessExecutableSnapshot,
  kind: BuiltinHarnessKind,
  executable: string,
): HarnessInstallation {
  const managed = snapshot.managed?.get(kind)
  const external = snapshot.executables.get(kind)
  const match = managed?.path === executable ? managed : undefined
  return Object.freeze({
    kind,
    executable,
    // A pinned path that is not the managed release keeps the person's
    // install's version, as a pinned path always has.
    version: (match ?? external)?.version ?? '',
    generation: snapshot.commandEnvironment.generation,
    provenance: match ? 'managed' : 'external',
    ...(match?.release !== undefined ? { release: match.release } : {}),
    ...(match?.vendorUpdated ? { vendorUpdated: true } : {}),
  })
}

/**
 * The context a session of `kind` on driver `driverId` runs under (POD-6546).
 *
 * The same as {@link harnessContext} for every driver that runs the harness's
 * own executable. A server alternative that declares a SECOND binary (today
 * opencode2's preview server) runs that binary instead: it is resolved in the
 * snapshot's command environment, exactly as the inventory's alternative probe
 * resolves it, and pinned on the context like any other installation. Its
 * version is `''` — the inventory verifies the harness's own executable, not
 * the alternative — so admission probes it live.
 *
 * Throws when the binary is not found: never a basename on the daemon's PATH.
 */
export function harnessDriverContext(
  snapshot: HarnessExecutableSnapshot,
  kind: BuiltinHarnessKind,
  home: string,
  driverId: string,
  /** As for {@link harnessContext}. */
  side: HarnessHomeSide = 'person',
): HarnessContext {
  const binary = serverDriverExecutable(driverId)
  const manifest = manifestFor(kind)
  if (!binary || !manifest || manifest.inventory.executable.names.includes(binary)) {
    return harnessContext(snapshot, kind, home, side)
  }
  const environment = snapshot.commandEnvironment
  const executable = environment.resolve(binary)
  if (!executable) {
    throw new Error(
      `${driverId} needs ${binary}, which is not installed in command-environment generation ${environment.generation}`,
    )
  }
  const account = harnessAccount(kind, home, environment.env)
  return Object.freeze({
    installation: Object.freeze({
      kind,
      executable,
      version: '',
      generation: environment.generation,
      // Found on the command path, as the inventory's alternative probe
      // finds it: the person's.
      provenance: 'external' as const,
    }),
    home: account.home,
    env: account.env,
    roots: account.roots,
  })
}

/**
 * The context for an installation that is already known, never looked up in
 * the snapshot: a session's recorded install (managed installs §6.2), so a
 * daemon that restarted names the binary that really runs, even when the
 * inventory now holds a newer release of it or none. The account half is
 * {@link harnessContext}'s over the snapshot's command environment, so the
 * folders are the ones a fresh context names.
 */
export function harnessContextOn(
  snapshot: Pick<HarnessExecutableSnapshot, 'commandEnvironment'>,
  installation: HarnessInstallation,
  home: string,
): HarnessContext {
  const account = harnessAccount(installation.kind, home, snapshot.commandEnvironment.env)
  return Object.freeze({
    installation: Object.freeze({ ...installation }),
    home: account.home,
    env: account.env,
    roots: account.roots,
  })
}

/**
 * THE ACCOUNT HALF OF {@link harnessContext} (POD-6534, design §3.3 "account
 * scope"), for reads that need no installation: quota, usage history,
 * credential files and transcripts outlive an uninstall, and a logged-in
 * account with no CLI on PATH still has a quota.
 *
 * The SAME recipe as the full context, so the two can never resolve different
 * folders: `env` is {@link harnessLoginReadEnv} over `machineEnv` (the
 * snapshot's command environment), `roots` the adapter's rule over that env.
 * Pass `{}` when no snapshot exists: the folders then come from `home` alone,
 * never from the daemon's own `process.env`.
 *
 * Throws for an unknown kind rather than guessing another harness's layout.
 */
export function harnessAccount(
  kind: BuiltinHarnessKind | string,
  home: string,
  machineEnv: HarnessEnvironment,
): HarnessAccountScope & { readonly env: Readonly<Record<string, string>> } {
  const manifest = manifestFor(kind)
  if (!manifest) throw new Error(`no manifest for harness ${kind}`)
  const env = Object.freeze(definedEnv(harnessLoginReadEnv(kind, home, machineEnv)))
  return Object.freeze({ home, env, roots: Object.freeze(manifest.roots(home, env)) })
}

/**
 * An account scope moved into a Podium home (credential management §10): the
 * harness's directory variable set to `dir` in `env`, and `roots` read again
 * from the adapter's rule over that env. `home` (the account HOME) stays.
 * Quota, usage, transcripts and login reads for one home take this.
 *
 * Throws for a harness without a home variable rather than reading the
 * default directory under another name.
 */
export function withHomeScope<
  Scope extends { readonly home: string; readonly env: HarnessEnvironment },
>(
  kind: BuiltinHarnessKind | string,
  scope: Scope,
  dir: string,
): Scope & { readonly roots: HarnessRoots } {
  const homeEnv = harnessHomeEnv(kind, dir, scope)
  const manifest = manifestFor(kind)
  if (!homeEnv || !manifest) throw new Error(`${kind} keeps no login in a home Podium can make`)
  const env = Object.freeze({ ...scope.env, ...homeEnv }) as Scope['env']
  return Object.freeze({ ...scope, env, roots: Object.freeze(manifest.roots(scope.home, env)) })
}

/**
 * The same context, run in the Podium home `home` (credential management §10).
 * Every launch path that builds a child from a context (terminal, engine,
 * headless turn) then starts the harness in that home, its hooks install
 * there and its observer reads there, because they all read this one value.
 */
export function withHarnessHome(
  context: HarnessContext,
  home: { id: string; dir: string },
): HarnessContext {
  const kind = context.installation.kind
  const scoped = withHomeScope(kind, context, home.dir)
  const env = Object.freeze(harnessHomeEnv(kind, home.dir, context) as Record<string, string>)
  const harnessHome: HarnessHomeRef = Object.freeze({ id: home.id, dir: home.dir, env })
  return Object.freeze({ ...scoped, harnessHome })
}

/**
 * The home's variables as the last word on a child's folders, except one a
 * harness lets a launch point at a folder of its own session
 * (`homeFolders.sessionMayMove`) when the launch's wiring did.
 */
function homeLayer(
  home: HarnessHomeRef,
  manifest: AgentManifest | undefined,
  wiringEnv: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const movable = manifest?.environment.homeFolders?.sessionMayMove ?? []
  const env: Record<string, string> = { ...home.env }
  for (const variable of movable) if (wiringEnv?.[variable]) delete env[variable]
  return env
}

function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value
  return out
}

/**
 * TRANSITIONAL (POD-6532): the adapter's folder rule for a caller that holds a
 * home and env but no context yet. POD-6533 and POD-6534 replace these
 * arguments with the session-pinned or account context; new code should take a
 * {@link HarnessContext} and read `roots` instead.
 *
 * Throws for an unknown kind rather than guessing another harness's layout.
 */
export function harnessRoots(
  kind: BuiltinHarnessKind | string,
  home: string,
  env: HarnessEnvironment,
): HarnessRoots {
  const manifest = manifestFor(kind)
  if (!manifest) throw new Error(`no manifest for harness ${kind}`)
  return manifest.roots(home, env)
}

/** The three env inputs a spawn path brings to {@link harnessChildEnv}. */
export interface HarnessChildEnvLayers {
  /**
   * `spec.env`: what the server put on the spawn frame for this session (the
   * managed account's credential, SP-6454 #216). The ONLY source of
   * "explicitly selected": a credential key found here survives the strip, the
   * same key from anywhere else does not.
   */
  readonly sessionEnv?: Readonly<Record<string, string>> | undefined
  /**
   * Harness wiring for this one launch: the adapter's own invocation env
   * (codex's MCP bearer, opencode's server credentials), instrumentation
   * output, a family's overlay. Never the command env.
   */
  readonly wiringEnv?: Readonly<Record<string, string>> | undefined
  /** Podium's per-session vars (relay pair, browser shim, session id,
   *  instance uuid). They beat everything above them. A `PATH` here is a
   *  PREFIX of Podium-owned folders (the browser shim's), placed after the
   *  Podium CLI's folder and ahead of the composed PATH; it never replaces it. */
  readonly podiumEnv?: Readonly<Record<string, string>> | undefined
}

/** A harness child's environment and the keys the process boundary deletes. */
export interface HarnessChildEnv {
  /** The whole child environment. The strip keys are already absent. */
  readonly env: Record<string, string>
  /**
   * The keys to delete AFTER any outer merge. A process layer that spreads its
   * own environment under `env` (the PTY and podium-host spawns spread the
   * daemon's) must delete these, or the daemon's copy comes back.
   */
  readonly strip: readonly string[]
}

/**
 * THE ONE ENVIRONMENT A HARNESS CHILD GETS (POD-6535, design §3.5).
 *
 * Every spawn path (terminal, engine, headless turn, buffered exec, attach
 * client) builds its child env here. Later layers win:
 *
 *  1. The context's env: the machine command env for this account
 *     ({@link harnessLoginReadEnv}).
 *  2. Inherited foreign credentials removed (see `strip`).
 *  3. `sessionEnv` (`spec.env`).
 *  4. `wiringEnv`, then the adapter's declared `environment.set`.
 *  5. The account `HOME` and the harness's instance selector, from
 *     `context.home`.
 *  6. `podiumEnv`, the desktop-owned `PODIUM_CLI_PATH`, and the PATH prefix:
 *     the Podium CLI's folder, then the account home's bin roots that PATH
 *     does not already hold.
 *
 * Strip rules (applied to the final env, and returned for the boundary):
 *  - `foreignCredentialEnv` keys are removed unless `sessionEnv` holds them.
 *  - `removeInherited` keys are removed whatever their source, `sessionEnv`
 *    included: a parent conversation's identity is never a session's choice.
 *  - `operatorSelectors` the composed env does not hold are returned for the
 *    boundary (a named account's context env never holds the operator's).
 *
 * Provenance is read from `sessionEnv` and nowhere else (F10). A path that
 * asked "is this key in the env I composed?" would find an inherited key there
 * and keep it.
 */
export function harnessChildEnv(
  context: HarnessContext,
  layers: HarnessChildEnvLayers,
): HarnessChildEnv {
  const kind = context.installation.kind
  if (
    context.installation.provenance === 'managed' &&
    harnessHasPodiumHome(kind) &&
    !context.harnessHome
  ) {
    // Managed installs M9: a binary Podium installed never runs in the
    // person's own harness folder.
    throw new Error(
      `Podium's install of ${kind} (${context.installation.executable}) runs only in a home Podium made, never in your own ${kind} folder`,
    )
  }
  const manifest = manifestFor(kind)
  const sessionEnv = layers.sessionEnv ?? {}
  const strip = [
    ...new Set([
      ...(manifest?.inventory.foreignCredentialEnv ?? []).filter((key) => !(key in sessionEnv)),
      ...(manifest?.environment.removeInherited ?? []),
    ]),
  ]
  // Desktop-owned (SP-d6e8): the machine's binding, never one a credential or
  // an adapter supplies.
  const podiumCliPath = context.env.PODIUM_CLI_PATH?.trim()
  const { PATH: podiumPath, ...podiumVars } = layers.podiumEnv ?? {}
  const env: Record<string, string> = {
    ...context.env,
    ...sessionEnv,
    ...layers.wiringEnv,
    ...manifest?.environment.set,
    HOME: context.home,
    ...harnessInstanceHomeEnv(kind, context.home),
    // The session's home outranks every layer above it: a spawn frame, a
    // driver's pinned directory or the instance selector never move a
    // session out of the home its credential lives in.
    ...(context.harnessHome ? homeLayer(context.harnessHome, manifest, layers.wiringEnv) : {}),
    ...podiumVars,
    ...(podiumCliPath ? { PODIUM_CLI_PATH: podiumCliPath } : {}),
  }
  // The sandbox's PATH launcher can run this same release from its receipt,
  // even after an update or when the inventory chose the previous release.
  // A different command in the same shell must still follow its own install.
  if (context.env.PODIUM_MANAGED_AGENT_LAUNCHER) {
    const { provenance, release } = context.installation
    if (provenance === 'managed' && release !== undefined)
      env.PODIUM_MANAGED_AGENT_RELEASE = `${kind}:${release}`
    else delete env.PODIUM_MANAGED_AGENT_RELEASE
  }
  // An operator folder selector the child does not carry (dropped for a named
  // account, or never set) is deleted at the boundary too, so a process layer
  // that spreads the daemon's own env underneath cannot bring the daemon's
  // copy back (POD-6604). One a layer chose, or the machine's own account
  // inherited, is in `env` and stays.
  const unchosen = (manifest?.environment.operatorSelectors ?? []).filter((key) => !(key in env))
  for (const key of strip) delete env[key]
  env.PATH = childPath(env.PATH ?? '', context.home, podiumCliPath, podiumPath)
  return { env, strip: [...new Set([...strip, ...unchosen])] }
}

/**
 * The Podium CLI's folder first, then Podium's own folders (the browser shim),
 * then the account home's install roots the PATH lacks, then PATH as it was. A
 * root PATH already holds keeps its place: the machine's own order is not
 * reshuffled, and a named instance's home, whose roots the machine PATH never
 * holds, still resolves first.
 */
function childPath(
  path: string,
  home: string,
  podiumCliPath: string | undefined,
  podiumPath: string | undefined,
): string {
  const entries = path.split(delimiter).filter(Boolean)
  const roots = [
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.opencode', 'bin'),
  ]
  return [
    ...(podiumCliPath ? [dirname(podiumCliPath)] : []),
    ...(podiumPath ?? '').split(delimiter),
    ...roots.filter((root) => !entries.includes(root)),
    ...entries,
  ]
    .filter((entry, index, all) => entry && all.indexOf(entry) === index)
    .join(delimiter)
}
