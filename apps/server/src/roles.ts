/** The role a server-source file belongs to. Ordered: core < hub < cloud. */
export type ServerModuleRole = 'core' | 'hub' | 'cloud'

/** Import direction: a file may only import files of rank <= its own. */
export const ROLE_RANK: Record<ServerModuleRole, number> = { core: 0, hub: 1, cloud: 2 }

/** Directory prefixes (relative to apps/server/src) that are hub-only. */
export const HUB_PATHS: readonly string[] = ['hub/']

/**
 * Reserved for the private cloud module. Nothing in the OSS repo may import a
 * `cloud/` module path — the cloud composes in exclusively via the plugin seam
 * (`plugins.ts`), from a private build entrypoint outside this tree.
 */
export const CLOUD_PATHS: readonly string[] = ['cloud/']

/**
 * Composition roots: the assembly files that wire core + hub together and gate
 * hub surfaces behind the runtime role config. They may import across roles;
 * nothing else in core may.
 */
export const COMPOSITION_ROOTS: ReadonlySet<string> = new Set([
  'index.ts',
  'server.ts',
  // A workspace's live composition (POD-8101): it builds the registry with the hub's pairing.
  'live/live-composition.ts',
  'router.ts',
])

/** Role of a file path relative to apps/server/src (posix separators). */
export function serverRoleOf(relPath: string): ServerModuleRole {
  if (HUB_PATHS.some((p) => relPath === p.slice(0, -1) || relPath.startsWith(p))) return 'hub'
  if (CLOUD_PATHS.some((p) => relPath === p.slice(0, -1) || relPath.startsWith(p))) return 'cloud'
  return 'core'
}

/** True for the assembly files allowed to import across roles (rule 2 above). */
export function isCompositionRoot(relPath: string): boolean {
  return COMPOSITION_ROOTS.has(relPath)
}

// ---------------------------------------------------------------------------
// Runtime role composition (distinct from the static import grouping above):
// which module groups this PROCESS activates. Core is always on — it has no
// flag. The cloud tier has no flag either: it arrives as `plugins` on
// startServer from a private build entrypoint, never as OSS code.
// ---------------------------------------------------------------------------

/** Which optional module groups a server process activates. */
export interface ServerRoleConfig {
  /**
   * Hub surfaces: inbound daemon pairing (`pair` handshake + machines.pairingCode)
   * and fleet admin (machines.rename/revoke). Off = other machines cannot join this
   * server; its own local daemon (hello) and everything core is unaffected. Reachable
   * only by an explicit role config since POD-309 — see {@link resolveServerRole}.
   */
  hub: boolean
}

/**
 * Resolve the process role: an explicit config wins; otherwise **hub surfaces are on**.
 *
 * RETIREMENT DECISION (POD-309, ADR 5 D2 + D8). This used to read `config.upstream`:
 * a server dialing a hub was a NODE, so inbound pairing was switched off for it. That
 * heuristic named an H2 deployment shape, and H2 is deferred — with
 * the dialer deleted there is no such server, and a heuristic whose input can no longer
 * exist is a branch that reads as policy while being dead code.
 *
 * What replaces it is what ADR 5 D2 already says about H1: the single server IS the
 * rendezvous point for its console clients and its N paired machine daemons, and
 * "daemon pairing and fleet admin STAY" (D5 invariant). So the default is `hub: true` —
 * byte-identical to the behaviour every non-node deployment already had. The explicit
 * override survives untouched: an operator (or a test) can still stand up a
 * pairing-less server, which is the only way `hub: false` was ever reachable
 * deliberately rather than as a side effect of configuring an upstream.
 */
export function resolveServerRole(explicit?: Partial<ServerRoleConfig>): ServerRoleConfig {
  return { hub: explicit?.hub ?? true }
}
