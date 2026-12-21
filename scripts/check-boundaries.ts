/**
 * Dependency-boundary lint (Phase 0 guardrail — see ARCHITECTURE.md "Dependency
 * direction" and docs/offline-sync-architecture.md §4).
 *
 * Rules enforced over apps/, packages/ and scripts/ source:
 *
 *  1. No app→app imports. Grandfathered allowance: `apps/web` may import from
 *     `@podium/server` **type-only** (the `AppRouter` type for the tRPC client).
 *  2. `@podium/harness` and `@podium/process` may only be
 *     imported by `apps/daemon`, `scripts/`, and their own packages (including
 *     their tests); agent-bridge may also reach pty and harness. Importing any of
 *     them means driving real agent processes / PTYs, which is a host capability.
 *     Servers read transcripts via `@podium/harness/store` and the driver
 *     contract via `@podium/harness/driver` instead.
 *     See {@link AGENT_HOST_CONSUMERS}.
 *  3. `@podium/protocol` and `@podium/model` are leaf packages — they import
 *     no other workspace package. `@podium/runtime` is a near-leaf
 *     runtime-plumbing package: it may import only `@podium/protocol` and
 *     `@podium/model` (e.g. the model's `normalizeOriginUrl`) — never another
 *     app or a non-leaf package.
 *  4. `packages/*` never import from `apps/*` (by name or by relative path).
 *  5. `apps/cli` is a normal app under rule 1: it must not import apps/server
 *     or apps/daemon (no allowance). The runnable entry that injects the
 *     in-process host modules is scripts/cli.ts — scripts/ may compose apps.
 *  6. Server role tiers (docs/offline-sync-architecture.md §4, manifest in
 *     apps/server/src/roles.ts): within apps/server/src, core never imports
 *     hub, and NOTHING imports cloud/ (the private module composes only via
 *     the plugins.ts seam). Composition roots (index/server/router.ts) and
 *     test files may import hub — never cloud.
 *  7. `@podium/model` is the single home for the entity-pure predicates it
 *     exports (issue stage/authz, snooze/defer, worktree/machine identity,
 *     session dedup + priority, git identity): no OTHER `packages/*` source
 *     file may declare a top-level `export function`/`export const` with the
 *     same name — that shape is a redefinition, the exact bug this rule
 *     catches (client-core's viewmodels used to hand-copy several of these).
 *     Re-exporting a model binding (`export { x } from '@podium/model'` or
 *     `export { x }` after `import { x } from '@podium/model'`) is fine and
 *     encouraged; only a NEW declaration under the same name is flagged.
 *  8. `@podium/runtime` browser-safety is enforced two ways instead of being a
 *     purely hand-maintained barrel convention:
 *       (a) `apps/web` (the one literal browser bundle) may import ONLY the
 *           bare `@podium/runtime` specifier — never a subpath
 *           (`@podium/runtime/config`, `/sqlite`, …). Every node-only concern
 *           lives behind an explicit subpath by convention, so this makes
 *           that convention a build failure instead of a docstring.
 *       (b) `packages/runtime/src/index.ts` (the root barrel) may not VALUE-
 *           export (as opposed to type-only) a sibling file that itself
 *           directly imports a Node builtin (`node:*`) — the one-hop check
 *           that would catch e.g. flipping `export type {...} from
 *           './config.js'` to a value `export *`.
 *     What this does NOT do: a full transitive import-graph closure (so a
 *     two-hop leak — the barrel re-exporting a file that re-exports a
 *     node-tainted file — would slip through). That's judged not cleanly
 *     feasible for the payoff here (packages/runtime/src/index.ts is tiny
 *     and reviewed by hand on every change); (a) + (b) cover the actual
 *     historical failure mode (a subpath import creeping into apps/web, or a
 *     barrel re-export widening from type-only to a value). The barrel's own
 *     doc comment still carries the discipline in prose for anyone editing it.
 *  9. Host edge vs agent command relay (ADR 7 D2, the named port rule in
 *     `packages/protocol/src/planes/port-rule.ts`): the daemon's agent-relay
 *     handler and its host-edge handlers (hook ingest, codex/grok hooks,
 *     browser-open) may not import each other — the relay bakes session
 *     identity into its URL path, so crossing the channels re-homes identity.
 *     Composition roots that wire both are fine; a handler reaching across is
 *     not.
 * 10. The sync kernel's REPLICA ROLE (`packages/sync/src/replica/`) is
 *     direction-locked (POD-369): it imports nothing outside its own directory
 *     — save for the single neutral unit-of-work port `packages/sync/src/span.ts`
 *     (POD-1146), which is neither a merge policy nor an adapter and is the ONE
 *     definition site both kernel roles share — and its comment-stripped
 *     source contains no visibility/authorization or conflict-resolution
 *     evaluation. A replica that can answer "may this principal see X" is a
 *     second authorization surface; a replica that can pick a conflict winner is
 *     arbitrating. Both are forbidden by ADR 1 D1 / ADR 2 Amendment 1 D12.7.
 *
 * 11. CONSOLE OWNERSHIP (POD-1905): product source under `apps/` and
 *     `packages/` logs through `@podium/logger`, not `console.*`. Exempt are
 *     the places where console output IS the product — CLI stdout, the logger
 *     package itself, perf harnesses, the logging module's own degrade notices
 *     — plus tests (by DIRECTORY, not by glob) and the build tier. The full
 *     reasoning, and what the rule deliberately cannot see, sits with
 *     {@link checkConsoleOwnership}.
 *
 * 13. The STORE BOUNDARY family (POD-3252, epic POD-3221): four rules over the
 *     repositories — no raw SQLite handle (`@podium/runtime/sqlite`,
 *     `.prepare(`, a whole raw statement on `db.all/get/run/values` except the
 *     marked UPDATE-conflict builder gap), no `PRAGMA`/`sqlite_master`/`ATTACH`
 *     inside a `sql` body, no drizzle
 *     transaction outside the store's `transact` port, drizzle imported only
 *     from persistence, and no `sql.raw` of a non-literal. Before the drizzle
 *     conversion they are Stage A's COMPLETENESS PROOF, gated by the shrinking
 *     {@link STAGE_A_UNCONVERTED} ledger; after it they are the permanent guard
 *     that keeps the hosted server able to run on Turso. Full reasoning, the
 *     exemptions and what is deliberately NOT banned:
 *     docs/gates/pod-3252-store-boundary-lint.md.
 *
 * 17. A repository may not capture `this.db` in a local. Today that getter
 *     returns one fixed drizzle instance, so this rule guards NOTHING in the
 *     current runtime. B1 makes it resolve `currentTx() ?? this.rootDb` on every
 *     access; a local would resolve only once and could silently keep using the
 *     wrong connection after an await crosses a transaction boundary.
 * 18. `FLIP_UNDELETED` is B1's deletion ledger. It lists every transitional
 *     construct the flip must remove and fails if an entry's construct is
 *     already gone, so the list cannot retain optimistic slack. B1's exit gate
 *     is the same mechanically visible condition as Stage A's: the ledger is
 *     empty.
 *
 *  19. A hand-written `sql` fragment used in a select projection may not carry an
 *     outer-table Column into its own FROM scope; use `sql.identifier`.
 *
 *  20. The TERMINAL OBJECTS family (POD-4437, closing issue of POD-4414): five
 *     per-file rules pinning the six runtime objects (podium-host,
 *     DurableProcess, Terminal, RuntimeDriver, Session, Viewer) to the places
 *     the layers page says, with the import direction enforced so the
 *     structure cannot drift back — `terminal-objects-process`,
 *     `-terminal`, `-driver`, `-server` and `-primitives`, defined beside
 *     `checkFile` below.
 *
 *  21. HISTORY FROM DISK (POD-4784, ADR 10 Decision B): a driver family's
 *     `transcript.history` never reads its protocol client — history is
 *     at-rest data over `transcriptSourceFromGrammar`, the protocol stream
 *     carries deltas only. Defined beside `checkFile` below as
 *     `history-from-disk`.
 *
 *  22. Pool runtime boundaries (POD-5546, epic POD-4286 §4): client-graph
 *     imports no client-core engine values, including its root barrel;
 *     product apps import no pool
 *     diagnostics, including types. See checkClientGraphBoundaries.
 *
 * Alongside these (and rule 12, `sync-browser-reach`, documented at its own
 * definition) sits the ARCHITECTURE MANIFEST (POD-296,
 * scripts/architecture-manifest.ts): tags per workspace and a dependency matrix
 * derived from them. The two families coexist until POD-335 retires each legacy
 * rule against an equivalent manifest constraint.
 *
 * BOTH families are gated by the one phase-mapped allowlist in
 * scripts/boundary-allowlist.ts: a violation listed there (and within its count)
 * WARNS; anything new, over count, or left slack after a fix FAILS. So rule 2's
 * two known server→agent-bridge imports are grandfathered (POD-740) instead of
 * failing every branch, without opening the door to new ones.
 *
 * Run:
 *  - `bun run lint:boundaries` — everything, and the BLOCKING CI step. It is
 *    also wired into `bun run lint`, which is `continue-on-error` while
 *    biome's backlog is burned down; that bundle is not what gates.
 *  - `bun run lint:architecture` — the manifest alone (`--manifest-only`), the
 *    BLOCKING CI step. Separate precisely because `bun run lint` cannot block.
 *
 * Pure matching logic is exported for the vitest suite in
 * `scripts/check-boundaries.test.ts`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { isCompositionRoot, ROLE_RANK, serverRoleOf } from '../apps/server/src/roles'
import { reportApiBoundary, runApiBoundary } from './api-boundary'
import {
  applyAllowlist,
  applyManifestPolicy,
  BROWSER_ENTRYPOINTS,
  browserEntrypointsOf,
  checkAuthzSingleHome,
  checkManifestEdge,
  checkManifestRole,
  clauseIsTypeOnly,
  extractImports,
  findHarnessBranching,
  findRetiredFile,
  findRetiredImports,
  type ImportRef,
  isHarnessFixturePath,
  isTestFile,
  loadHarnessLiterals,
  MANIFEST,
  PLANE_SPLIT_ENTRIES,
  partitionAllowlist,
  resolveModulePath,
  stripComments,
  tagsFor,
  type Violation,
  workspaceOf,
} from './architecture-manifest'
import { BOUNDARY_ALLOWLIST } from './boundary-allowlist'
import { checkIssuePredicates } from './check-issue-predicates'
import {
  HARNESS_AMBIENT_ALLOWLIST,
  HARNESS_AMBIENT_BASELINE_OS_TOOL,
  HARNESS_AMBIENT_BASELINE_TO_MIGRATE,
  type HarnessAmbientAccess,
  type HarnessAmbientAllowlistEntry,
} from './harness-ambient-allowlist'
import {
  HARNESS_BASELINE_LEAK_COUNT,
  HARNESS_BASELINE_POLICY_COUNT,
  HARNESS_BASELINE_TOTAL,
  HARNESS_BOUNDARY_ALLOWLIST,
  type HarnessBoundaryAllowlistEntry,
} from './harness-boundary-allowlist'

// The import-scanning primitives and the Violation shape live in
// ./architecture-manifest — both rule families need them, and the dependency
// runs one way (this file -> the manifest). Re-exported here so existing
// consumers and scripts/check-boundaries.test.ts keep importing them from the
// path they always have.
export type { ImportRef, Violation }
export { clauseIsTypeOnly, extractImports, stripComments, workspaceOf }

// ---------------------------------------------------------------------------
// Workspace map
// ---------------------------------------------------------------------------

const APP_PACKAGES: Record<string, string> = {
  '@podium/cli': 'apps/cli',
  '@podium/daemon': 'apps/daemon',
  '@podium/desktop': 'apps/desktop',
  '@podium/mobile': 'apps/mobile',
  '@podium/server': 'apps/server',
  '@podium/web': 'apps/web',
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const SERVER_SRC = 'apps/server/src/'

/** apps/server/src-relative posix path of `file`, or null when outside it. */
function serverSrcRel(file: string): string | null {
  return file.startsWith(SERVER_SRC) ? file.slice(SERVER_SRC.length) : null
}

const MODEL_HOME = 'packages/model'

/** Matches a top-level `export function NAME` / `export const NAME =`
 *  declaration. Deliberately does NOT match `export { NAME }` or
 *  `export { NAME } from '...'` — those re-export an existing binding rather
 *  than declaring a new one, which is exactly the pattern a model consumer
 *  (e.g. client-core re-exporting a model predicate under its original name
 *  for backward-compatible call sites) is expected to use.
 *
 *  The leading `[ \t]*` is what makes this survive `stripComments`, which blanks
 *  a comment to spaces IN PLACE rather than deleting it (POD-296). A block
 *  comment closed immediately before `export` on the same line, with no space
 *  between, leaves blanks where it stood — and a bare `^export` then misses it
 *  entirely (POD-755). `[ \t]` rather than `\s` so it cannot cross a newline. */
const TOP_LEVEL_DECL_RE = /^[ \t]*export (?:function|const)\s+([A-Za-z_$][\w$]*)/gm

/** Names @podium/model exports as a top-level function/const (its entity
 *  predicates and pure logic) — read live from packages/model/src so the set
 *  never drifts from the actual package. Returns an empty set (rule 7 no-op)
 *  if the directory can't be read (e.g. a unit test sandboxing the repo).
 *
 *  RECURSIVE on purpose (POD-299): model organises its sources into
 *  entities/ ids/ identity/ authz/ predicates/ annotations/ user-state/, so a
 *  top-level-only scan would have silently reduced this rule to the two files
 *  that stayed at the root — a dark gate that reads as "no violations". */
export function loadModelExportNames(repoRoot: string): Set<string> {
  const names = new Set<string>()
  const walk = (dir: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.tsx?$/.test(entry.name) || isTestFile(entry.name)) continue
      for (const m of stripComments(readFileSync(full, 'utf8')).matchAll(TOP_LEVEL_DECL_RE)) {
        const name = m[1]
        if (name) names.add(name)
      }
    }
  }
  walk(join(repoRoot, MODEL_HOME, 'src'))
  return names
}

/**
 * Every cross-package `@podium/*` import must be a DECLARED dependency of the
 * importing workspace (POD-1131).
 *
 * This closes a hole the other rules could not see. All of them reason about
 * DECLARED edges — layer order, platform tags, leaf purity — so an import whose
 * package.json entry is simply MISSING is invisible to the whole gate: there is no
 * edge to judge.
 *
 * Under isolated linking with `hoist = false` such an import no longer resolves at
 * all — the workspace symlink is never created, so it fails outright. This rule is
 * still what you want in front of that: it names the offending file, the specifier
 * and the workspace whose package.json needs the entry, whereas the raw failure is
 * a bare module-not-found or a TS2307 that can surface in an UNRELATED consumer's
 * scoped typecheck long after the edit that caused it. POD-300 produced exactly that:
 * import specifiers moved to `@podium/model`, the dependency lists did not, and
 * `packages/harness` silently imported a package it never declared until an
 * unrelated app's typecheck broke.
 *
 * Reads package.json rather than trusting the import graph, and uses readFileSync
 * over shell grep because one NUL byte makes grep answer "no match".
 */
export function checkDeclaredDeps(repoRoot: string): Violation[] {
  const violations: Violation[] = []
  const manifests = new Map<string, { name?: string; deps: Set<string> }>()
  for (const rootDir of ['apps', 'packages']) {
    const root = join(repoRoot, rootDir)
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const ws = `${rootDir}/${entry.name}`
      const pj = join(repoRoot, ws, 'package.json')
      if (!existsSync(pj)) continue
      const parsed = JSON.parse(readFileSync(pj, 'utf8')) as {
        name?: string
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      manifests.set(ws, {
        name: parsed.name,
        deps: new Set([
          ...Object.keys(parsed.dependencies ?? {}),
          ...Object.keys(parsed.devDependencies ?? {}),
        ]),
      })
    }
  }
  const known = new Set([...manifests.values()].map((m) => m.name).filter(Boolean) as string[])
  for (const [ws, { name, deps }] of manifests) {
    const srcDir = join(repoRoot, ws, 'src')
    if (!existsSync(srcDir)) continue
    for (const abs of walk(srcDir)) {
      const file = relative(repoRoot, abs).split(sep).join('/')
      const source = readFileSync(abs, 'utf8')
      for (const ref of extractImports(source)) {
        const spec = ref.specifier
        if (!spec.startsWith('@podium/')) continue
        // Only workspace packages: a published @podium/* dep is a normal dep.
        if (!known.has(spec) || spec === name || deps.has(spec)) continue
        violations.push({
          file,
          specifier: spec,
          rule: 'declared-deps',
          message: `${file}: imports '${spec}' but ${ws}/package.json does not declare it — it resolves via hoisting today and breaks an unrelated workspace's typecheck tomorrow (POD-1131)`,
        })
      }
    }
  }
  return violations
}

// ---- Rule 9 — host edge vs agent command relay (ADR 7 D2) -------------------
//
// The NAMED port rule of `packages/protocol/src/planes/port-rule.ts`, enforced
// on the import graph as ADR 7's POD-387 item 4 requires: "agent-relay handler
// must not import host-hook handlers or vice versa". The relay bakes session
// identity into its URL path, so a host callback that reaches for relay code
// (or a relay that reaches for hook code) re-homes identity, confuses authz and
// breaks `PODIUM_NO_RELAY` hermetic tests — the failure,
// and each re-derived independently.
//
// Both sets are deliberately narrow: the handler modules themselves, not their
// composition roots. `apps/daemon/src/daemon.ts` wires both and is not a
// violation — assembling two separated channels is what a composition root is
// for.
const AGENT_RELAY_MODULES = new Set<string>(['apps/daemon/src/agent-relay.ts'])

const HOST_EDGE_MODULES = new Set<string>([
  'apps/daemon/src/hook-ingest.ts',
  'apps/daemon/src/codex-hooks.ts',
  'apps/daemon/src/grok-hooks.ts',
  'apps/daemon/src/browser-open.ts',
])

const hostEdgeSideOf = (file: string): 'agent-relay' | 'host' | null =>
  AGENT_RELAY_MODULES.has(file) ? 'agent-relay' : HOST_EDGE_MODULES.has(file) ? 'host' : null

/**
 * Runs over the two module sets rather than per-file like most rules (same
 * shape as rule 8b): the sets are small and named, and reading them directly
 * keeps the rule's subject obvious to anyone who edits it.
 */
export function checkHostEdgeSeparationAll(repoRoot: string): Violation[] {
  const violations: Violation[] = []
  for (const file of [...AGENT_RELAY_MODULES, ...HOST_EDGE_MODULES]) {
    let source: string
    try {
      source = readFileSync(join(repoRoot, file), 'utf8')
    } catch {
      // A renamed module is a stale rule entry, not a violation; the ratchet
      // catches drift the other way (a new cross-import) which is what matters.
      continue
    }
    for (const ref of extractImports(source)) {
      const violation = hostEdgeCrossImport(repoRoot, file, ref)
      if (violation) violations.push(violation)
    }
  }
  return violations
}

function hostEdgeCrossImport(repoRoot: string, file: string, ref: ImportRef): Violation | null {
  const from = hostEdgeSideOf(file)
  if (from === null || !ref.specifier.startsWith('.')) return null
  const targetAbs = resolveTsSibling(repoRoot, file, ref.specifier)
  if (!targetAbs) return null
  const target = relative(repoRoot, targetAbs).split(sep).join('/')
  const to = hostEdgeSideOf(target)
  if (to === null || to === from) return null
  return {
    file,
    specifier: ref.specifier,
    rule: 'host-edge-separation',
    message: `${file}: the ${from} channel must not import the ${to} channel ('${ref.specifier}' → ${target}) — ADR 7 D2 keeps host↔server traffic separate from the agent command relay; give the host feature its own typed frames instead`,
  }
}

/** Resolve a relative specifier from `fromFile` (repo-relative posix path,
 *  './config.js' style) to the .ts source file it actually names on disk. */
function resolveTsSibling(repoRoot: string, fromFile: string, specifier: string): string | null {
  const abs = resolve('/', dirname(join(repoRoot, fromFile)), specifier).replace(/\.js$/, '')
  for (const candidate of [`${abs}.ts`, `${abs}.tsx`, join(abs, 'index.ts')]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * The workspaces that must stay PRINCIPAL-FREE libraries (POD-397 / POD-325 AC).
 * They describe SOFTWARE and drive PROCESSES; they never answer "who is acting,
 * and for whom".
 */
const PRINCIPAL_FREE_WORKSPACES: readonly string[] = [
  // POD-2019's authorization-taint lint, kept through the POD-4469 dissolve:
  // the contract's principal-free argument moved into `packages/harness` with
  // the driver tree, and the consumer restriction narrowed to the host entry
  // (`@podium/harness/driver/host`, daemon only) in scripts/architecture-manifest.ts.
  // `SessionSpec`'s account selector names a harness-native login (which
  // `~/.codex/auth.json` to spawn under), not a principal, and carries no user
  // id, grant or visibility class. Authorization belongs at the server
  // projection boundary (POD-1079), which is above this package — and stating
  // it as a lint keeps a future driver from reaching for an authz type when
  // what it actually wants is an account.
  'packages/harness',
  'packages/pty',
]

/**
 * Identifiers that carry a principal, an authorization decision, or a visibility
 * class. Matched as whole words in a workspace's IMPORT CLAUSES only — this is a
 * "what did you pull in" rule, not a full taint analysis.
 *
 * DELIBERATELY EXCLUDES `HarnessCapabilities`. That is the harness CAPABILITY
 * DESCRIPTOR ("does this CLI support an argv prompt?") and has
 * nothing to do with an authorization capability. The two senses of the word
 * collide exactly here, which is why the exclusion is written down rather than
 * left to whoever next reads a failure.
 */
const PRINCIPAL_IDENTIFIERS: readonly string[] = [
  'UserId',
  'Principal',
  'EnvelopePrincipal',
  'envelopePrincipal',
  'OperatorPrincipal',
  'CurrentUser',
  'OnBehalfOf',
  'Grant',
  'PairingGrant',
  'pairingGrant',
  'VisibilityClass',
  'AuthzContext',
  'IssueAuthz',
  'authorize',
  'requirePermission',
]

const PRINCIPAL_RE = new RegExp(`\\b(${PRINCIPAL_IDENTIFIERS.join('|')})\\b`)

/**
 * Rule: packages/harness and packages/pty must not import
 * a principal, user, grant or visibility type.
 *
 * WHY IT IS A LINT rather than a review note: the pressure to break this is
 * ordinary and arrives one call site at a time — someone threads a `currentUser`
 * into a manifest or a discovery call to make something compile, and the harness
 * layer quietly becomes an authorization layer. Per docs/multi-user-readiness.md
 * §3.1.1 the harness/model inventory is OWNED COMPUTE whose scoping is applied at
 * the SERVER PROJECTION BOUNDARY (POD-1079); the daemon side runs as a system
 * principal, which per §3.1.6 S5 may read across owners but never acts as a person
 * and never widens anyone's visibility. If a call site seems to need a principal
 * here, the fix is to push it out to the caller.
 */
export function checkPrincipalFree(file: string, source: string): Violation[] {
  const workspace = PRINCIPAL_FREE_WORKSPACES.find((w) => file.startsWith(`${w}/`))
  if (!workspace) return []
  const violations: Violation[] = []
  const stripped = stripComments(source)
  // Import CLAUSES only: a local variable happening to be called `grant` is not a
  // boundary violation, and this rule should not pretend to know about one.
  const clauses = stripped.matchAll(
    /\b(?:import|export)\s+(?:type\s+)?(\{[^}]*\}|[A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]/g,
  )
  for (const m of clauses) {
    const clause = m[1] ?? ''
    const specifier = m[2] ?? ''
    const hit = PRINCIPAL_RE.exec(clause)
    if (!hit) continue
    violations.push({
      file,
      specifier,
      rule: 'harness-principal-free',
      message: `${file}: imports '${hit[1]}' from '${specifier}' — ${workspace} must stay a principal-free library (no operator, user id, grant or visibility class). Authorization belongs at the server projection boundary (POD-1079); push the principal out to the caller. See docs/multi-user-readiness.md §3.1.1.`,
    })
  }
  return violations
}

// ---------------------------------------------------------------------------
// Harness vendor boundary (POD-4467, epic POD-4414 §5).
//
// Rule: no vendor-specific operational behaviour outside
// `packages/harness/src/adapters/` and `packages/harness/src/driver/families/`.
// The mechanical gate is the identifier lint: a harness literal (the closed
// set from packages/model/src/entities/agent.ts BuiltinHarnessKind, plus
// display names) as a quoted string literal outside the two homes is a
// violation. Comments, test files, fixtures, e2e and historical migrations
// are excluded. The authoritative definition itself is excluded.
//
// Follows POD-2019's shape (checkPrincipalFree): a pure per-file check plus a
// seeded allow-list with a shrink-only ratchet (see
// scripts/harness-boundary-allowlist.ts). Do NOT move code here — the lint is
// the fence; the moves are later phases.
// ---------------------------------------------------------------------------

/** The two homes vendor behaviour may live in (POD-4414 §5). Neither exists
 *  yet — adapters/ arrives with the per-harness directories, driver/families/
 *  with phase 1.5 — so today every literal outside them is a seeded violation.
 *  That is the point: the fence is up before the moves. */
export const HARNESS_VENDOR_HOMES: readonly string[] = [
  'packages/harness/src/adapters/',
  'packages/harness/src/driver/families/',
]

/** The ONE definition site — excluded, it IS the definition, not a leak. */
export const HARNESS_VENDOR_DEFINITION = 'packages/model/src/entities/agent.ts'

export const HARNESS_VENDOR_RULE = 'harness-vendor-boundary'

/**
 * Display names, alongside the closed kind set. Manifests declare
 * `displayName` per harness (`Claude`, `Codex`, `Grok`, `opencode`, `Cursor`,
 * `Pi`); the phone and web pickers label them (`Claude Code`, `Codex`,
 * `Grok`, `OpenCode`, `Cursor`, `Pi`). A file that hardcodes only a label
 * and no kind is still vendor behaviour (it must come from the served
 * descriptor in phase 4.1), so both spellings are gated. Case-sensitive:
 * `opencode` (kind, manifest) and `OpenCode` (picker label) are distinct.
 */
export const HARNESS_DISPLAY_NAMES: readonly string[] = [
  'Claude Code',
  'Claude',
  'Codex',
  'Grok',
  'OpenCode',
  'Cursor',
  'Pi',
]

/** The full gated set: kinds (live) + display names. */
export function harnessVendorLiterals(kinds: readonly string[]): readonly string[] {
  const seen = new Set<string>(kinds)
  for (const display of HARNESS_DISPLAY_NAMES) seen.add(display)
  return [...seen]
}

export function loadHarnessVendorLiterals(repoRoot: string): readonly string[] {
  return harnessVendorLiterals(loadHarnessLiterals(repoRoot))
}

function isHarnessVendorExcluded(file: string): boolean {
  if (HARNESS_VENDOR_HOMES.some((home) => file.startsWith(home))) return true
  if (file === HARNESS_VENDOR_DEFINITION) return true
  // The gate itself must name the literals to enforce them — documenting the
  // prohibition must not trip it, same shape as the sync kernel's comment
  // exclusion (and the harness-branching note about prose quoting a comparison).
  if (file === 'scripts/check-boundaries.ts') return true
  if (file === 'scripts/harness-boundary-allowlist.ts') return true
  if (file === 'scripts/architecture-manifest.ts') return true
  if (isTestFile(file)) return true
  if (file.includes('/migrations/')) return true
  if (file.includes('__fixtures__') || file.endsWith('.fixtures.ts')) return true
  if (file.includes('/e2e/') || file.includes('.e2e.')) return true
  if (isHarnessFixturePath(file)) return true
  return false
}

export { isHarnessFixturePath } from './architecture-manifest'

/**
 * Cursor homonyms are unrelated to the Cursor harness: sync pagination, the desktop pointer,
 * mobile find, feed paging and authority positions. Classify exact syntax per file, never a
 * whole file, so a harness comparison in the same file still fires.
 */
function nonHarnessCursorLiteralPositions(file: string, source: string): ReadonlySet<number> {
  const homes = new Set([
    'packages/sync/src/replica/cache-state.ts',
    'packages/sync/src/adapters/sqlite/sync-repository.ts',
    'packages/sync/src/replica/loader.ts',
    'packages/client-core/src/replica-assembly/assembly.ts',
    'apps/cli/src/desktop-cli.ts',
    'apps/daemon/src/desktop/manager.ts',
    'apps/mobile/src/lib/conversation-presentation.ts',
    'apps/daemon/src/db/item-positions.ts',
    'apps/server/src/gateway/feed-position.ts',
    'apps/server/src/modules/workspace-package/tables.ts',
    'apps/server/src/store/chat-items.ts',
    'apps/server/src/store/events.ts',
    'packages/harness/src/driver/read-on.ts',
    'apps/server/src/workspace-composition.ts',
    'packages/protocol/src/messages/desktop.ts',
  ])
  const allowed = new Set<number>()
  if (!homes.has(file)) return allowed
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const path = (node: ts.Node | undefined): string | undefined => {
    if (node && ts.isIdentifier(node)) return node.text
    if (node && ts.isPropertyAccessExpression(node)) {
      const root = path(node.expression)
      return root === undefined ? undefined : `${root}.${node.name.text}`
    }
    return undefined
  }
  const variableOf = (node: ts.Node): string | undefined => {
    for (let parent = node.parent; parent; parent = parent.parent)
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
    return undefined
  }
  const classify = (node: ts.StringLiteralLike): boolean => {
    const parent = node.parent
    if (file === 'packages/sync/src/replica/cache-state.ts') {
      if (
        !ts.isVariableDeclaration(parent) ||
        path(parent.name) !== 'CURSOR_META_KEY' ||
        parent.initializer !== node
      )
        return false
      const declarations = parent.parent
      const statement = declarations.parent
      return (
        ts.isVariableDeclarationList(declarations) &&
        (declarations.flags & ts.NodeFlags.Const) !== 0 &&
        ts.isVariableStatement(statement) &&
        statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ===
          true
      )
    }
    if (file === 'packages/sync/src/adapters/sqlite/sync-repository.ts') {
      if (
        !ts.isCallExpression(parent) ||
        parent.arguments.length !== 2 ||
        parent.arguments[1] !== node
      )
        return false
      return (
        path(parent.expression) === 'param' &&
        path(parent.arguments[0]) === 't.changes.seq' &&
        variableOf(node) === 'changesAfter'
      )
    }
    if (file === 'packages/sync/src/replica/loader.ts') {
      if (!ts.isCaseClause(parent) || !ts.isCaseBlock(parent.parent)) return false
      const branch = parent.parent.parent
      if (!ts.isSwitchStatement(branch) || path(branch.expression) !== 'event.type') return false
      for (let owner: ts.Node | undefined = branch.parent; owner; owner = owner.parent) {
        if (!ts.isMethodDeclaration(owner)) continue
        const parameter = owner.parameters[0]
        return (
          path(owner.name) === 'onEvent' &&
          owner.parameters.length === 1 &&
          parameter !== undefined &&
          path(parameter.name) === 'event' &&
          parameter.type?.getText(parsed) === 'ReplicaEvent' &&
          ts.isClassDeclaration(owner.parent) &&
          owner.parent.name?.text === 'CollectionLoader'
        )
      }
      return false
    }
    if (file === 'apps/cli/src/desktop-cli.ts') {
      return (
        ts.isCaseClause(parent) ||
        (ts.isArrayLiteralExpression(parent) &&
          parent.elements.includes(node) &&
          variableOf(node) === 'COMMANDS')
      )
    }
    if (file === 'apps/daemon/src/desktop/manager.ts') return ts.isCaseClause(parent)
    if (file === 'apps/server/src/modules/workspace-package/tables.ts') {
      // The steward's cursor row key in the autoinc reference table, not the harness.
      return (
        ts.isPropertyAssignment(parent) &&
        ts.isIdentifier(parent.name) &&
        parent.name.text === 'equals' &&
        parent.initializer === node
      )
    }
    if (
      file === 'apps/server/src/store/chat-items.ts' ||
      file === 'packages/harness/src/driver/read-on.ts'
    ) {
      // A transcript item's cursor field (type key), not the harness.
      return ts.isLiteralTypeNode(parent)
    }
    if (file === 'apps/server/src/store/events.ts') {
      // A runtime event item's cursor field (JSON path), not the harness.
      return (
        ts.isArrayLiteralExpression(parent) &&
        parent.elements.length === 3 &&
        parent.elements.every((element) => ts.isStringLiteral(element)) &&
        parent.elements[0]!.getText(parsed) === "'item'" &&
        parent.elements[1]!.getText(parsed) === "'item'" &&
        parent.elements[2] === node
      )
    }
    if (file === 'apps/mobile/src/lib/conversation-presentation.ts') {
      return ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InKeyword
    }
    if (
      file === 'apps/server/src/gateway/feed-position.ts' ||
      file === 'apps/server/src/workspace-composition.ts' ||
      file === 'apps/daemon/src/db/item-positions.ts'
    ) {
      return ts.isLiteralTypeNode(parent)
    }
    if (file === 'packages/protocol/src/messages/desktop.ts') {
      if (
        ts.isCallExpression(parent) &&
        parent.arguments[0] === node &&
        path(parent.expression) === 'z.literal'
      )
        return true
      return (
        ts.isArrayLiteralExpression(parent) &&
        parent.elements.includes(node) &&
        ['DESKTOP_AGENT_ACTIONS', 'DESKTOP_PERSON_ACTIONS'].includes(variableOf(node) ?? '')
      )
    }
    if (
      !ts.isBinaryExpression(parent) ||
      parent.right !== node ||
      parent.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
      path(parent.left) !== 'event.type'
    )
      return false
    for (let owner: ts.Node | undefined = parent.parent; owner; owner = owner.parent) {
      if (!ts.isArrowFunction(owner)) continue
      const property = owner.parent
      if (
        !ts.isPropertyAssignment(property) ||
        path(property.name) !== 'onEvent' ||
        owner.parameters.length !== 1 ||
        path(owner.parameters[0]?.name) !== 'event'
      )
        return false
      const options = property.parent
      const kernel = options.parent
      return (
        ts.isObjectLiteralExpression(options) &&
        ts.isNewExpression(kernel) &&
        path(kernel.expression) === 'KernelReplica' &&
        kernel.arguments?.[0] === options
      )
    }
    return false
  }
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && node.text === 'cursor' && classify(node))
      allowed.add(node.getStart(parsed))
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return allowed
}

/**
 * Flag harness literals as quoted string literals outside the two homes.
 *
 * Matched as `'<literal>'` (single, double or backtick, same quote both
 * sides), NOT as substrings — `pi` collides with ordinary words, so only an
 * exact quoted `'pi'` counts, never `api`, `pip` or `pixel`. Comments are
 * blanked first (stripComments preserves line numbers), so documenting the
 * prohibition cannot trip it. One violation per occurrence, so the allow-list
 * counts occurrences and a new literal in an already-listed file still fails.
 */
export function checkHarnessVendorLiterals(
  file: string,
  source: string,
  literals: readonly string[],
): Violation[] {
  if (literals.length === 0) return []
  if (isHarnessVendorExcluded(file)) return []
  // Only product source the walker yields; docs never reach here, but a
  // direct call with a docs path stays quiet rather than noisy.
  if (!file.startsWith('apps/') && !file.startsWith('packages/') && !file.startsWith('scripts/')) {
    return []
  }
  const stripped = stripComments(source)
  const alternation = [...literals]
    .sort((a, b) => b.length - a.length)
    .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const re = new RegExp(`(['"\`])(${alternation})\\1`, 'g')
  const homonymCursorPositions = nonHarnessCursorLiteralPositions(file, stripped)
  const violations: Violation[] = []
  for (const m of stripped.matchAll(re)) {
    const quote = m[1] ?? ''
    const literal = m[2] ?? ''
    if (!literal) continue
    if (literal === 'cursor' && homonymCursorPositions.has(m.index)) continue
    void quote
    const line = stripped.slice(0, m.index).split('\n').length
    violations.push({
      file,
      specifier: literal,
      rule: HARNESS_VENDOR_RULE,
      message: `${file}:${line}: harness literal '${literal}' outside ${HARNESS_VENDOR_HOMES.join(' and ')} — vendor behaviour stays behind the boundary (POD-4414 §5); the identifier may flow as a value, but operational behaviour keyed on it belongs in an adapter or driver family. See scripts/harness-boundary-allowlist.ts.`,
    })
  }
  return violations
}

/**
 * The ratchet for the seeded allow-list. Known literals warn; anything NEW
 * (file not listed, or over its count), any SLACK (fewer than listed, or
 * zero — stale entry that must be removed/lowered) fails. Same shape as
 * applyAllowlist, but over literal occurrences grouped by file, and scoped to
 * this rule so the two families never declare each other's entries dead.
 *
 * Coverage is keyed BY FILE, and one file may carry two entries with
 * different categories (POD-4601: packages/runtime/src/settings.ts holds
 * five provider-namespace leaks plus one policy default). The entries'
 * counts sum to the file's allowance; the lint itself counts occurrences,
 * not categories, so it cannot tell which half shrank — slack on a split
 * file names the file and its summed counts, and whoever holds the ground
 * lowers the entry whose literal went away.
 */
export function applyHarnessBoundaryAllowlist(
  violations: readonly Violation[],
  allowlist: readonly HarnessBoundaryAllowlistEntry[] = HARNESS_BOUNDARY_ALLOWLIST,
): { warnings: Violation[]; errors: Violation[]; stale: string[] } {
  const allowed = new Map<string, HarnessBoundaryAllowlistEntry[]>()
  for (const entry of allowlist) {
    allowed.set(entry.file, [...(allowed.get(entry.file) ?? []), entry])
  }
  const allowedCount = (file: string): number =>
    (allowed.get(file) ?? []).reduce((n, e) => n + e.count, 0)
  const seen = new Map<string, Violation[]>()
  for (const v of violations) {
    if (v.rule !== HARNESS_VENDOR_RULE) continue
    seen.set(v.file, [...(seen.get(v.file) ?? []), v])
  }
  const warnings: Violation[] = []
  const errors: Violation[] = []
  for (const [file, group] of seen) {
    if (!allowed.has(file)) {
      errors.push(...group)
      continue
    }
    const count = allowedCount(file)
    warnings.push(...group.slice(0, count))
    errors.push(...group.slice(count))
  }
  const stale: string[] = []
  for (const [file, entries] of allowed) {
    const actual = seen.get(file)?.length ?? 0
    const count = entries.reduce((n, e) => n + e.count, 0)
    if (entries.length === 1) {
      if (actual === 0) {
        stale.push(
          `allowlist entry [${HARNESS_VENDOR_RULE}] ${file} is dead (0 literals) — remove it from scripts/harness-boundary-allowlist.ts`,
        )
      } else if (actual < count) {
        stale.push(
          `allowlist entry [${HARNESS_VENDOR_RULE}] ${file} allows ${count} but only ${actual} remain — lower the count to ${actual} to hold the ground you gained`,
        )
      }
    } else if (actual === 0) {
      stale.push(
        `allowlist entries [${HARNESS_VENDOR_RULE}] ${file} are dead (0 literals) — remove them from scripts/harness-boundary-allowlist.ts`,
      )
    } else if (actual < count) {
      stale.push(
        `allowlist entries [${HARNESS_VENDOR_RULE}] ${file} allow ${count} but only ${actual} remain — lower the entries' counts to sum ${actual} (the lint counts occurrences, not categories, so lower the entry whose literal went away)`,
      )
    }
  }
  return { warnings, errors, stale }
}

/**
 * The shrink-only guard on the allow-list itself. Per-file counts already stop
 * new literals from passing quietly, but bumping the allow-list in the same
 * commit would admit them — so the seeded totals are baselines the file may
 * only go down from. A `leak` total that grew fails, as does a policy or
 * combined total that grew. The list can only shrink.
 *
 * The reverse drift fails too (POD-4493): a baseline that EXCEEDS the seeded
 * total is 70 literals of slack a lane could refill before the lint objects,
 * so `lint:boundaries` itself refuses it — constants must equal the seeded
 * sums, not just bound them from above. Without this the vitest file is the
 * only witness, and the lean gate never selects it for an allow-list edit.
 */
export function checkHarnessAllowlistTotals(
  allowlist: readonly HarnessBoundaryAllowlistEntry[] = HARNESS_BOUNDARY_ALLOWLIST,
  baselineLeak: number = HARNESS_BASELINE_LEAK_COUNT,
  baselinePolicy: number = HARNESS_BASELINE_POLICY_COUNT,
  baselineTotal: number = HARNESS_BASELINE_TOTAL,
): string[] {
  const leak = allowlist.filter((e) => e.category === 'leak').reduce((n, e) => n + e.count, 0)
  const policy = allowlist.filter((e) => e.category === 'policy').reduce((n, e) => n + e.count, 0)
  const total = leak + policy
  const problems: string[] = []
  if (leak > baselineLeak) {
    problems.push(
      `harness allow-list leak total grew: ${leak} > baseline ${baselineLeak} — leaks may only shrink (remove entries or lower counts as code moves into adapters/families)`,
    )
  }
  if (policy > baselinePolicy) {
    problems.push(
      `harness allow-list policy total grew: ${policy} > baseline ${baselinePolicy} — policy entries stay; new vendor behaviour belongs in adapters/families, not in policy`,
    )
  }
  if (total > baselineTotal) {
    problems.push(
      `harness allow-list total grew: ${total} > baseline ${baselineTotal} — the list can only shrink`,
    )
  }
  if (baselineLeak > leak) {
    problems.push(
      `harness baseline constants exceed the seeded allow-list by ${baselineLeak - leak} (leak): baseline ${baselineLeak} > seeded ${leak} — lower HARNESS_BASELINE_LEAK_COUNT to ${leak}`,
    )
  }
  if (baselinePolicy > policy) {
    problems.push(
      `harness baseline constants exceed the seeded allow-list by ${baselinePolicy - policy} (policy): baseline ${baselinePolicy} > seeded ${policy} — lower HARNESS_BASELINE_POLICY_COUNT to ${policy}`,
    )
  }
  if (baselineTotal > total) {
    problems.push(
      `harness baseline constants exceed the seeded allow-list by ${baselineTotal - total} (total): baseline ${baselineTotal} > seeded ${total} — lower HARNESS_BASELINE_TOTAL to ${total}`,
    )
  }
  // Every entry must carry its category's pointer: leaks name the removing
  // issue/lane, policy points at the policy module. Unsure = leak.
  for (const entry of allowlist) {
    if (!entry.reason || entry.reason.trim().length === 0) {
      problems.push(
        `allowlist entry ${entry.file} has no reason — every entry needs a one-line reason (unsure = leak)`,
      )
    }
    if (entry.category === 'leak' && (!entry.issue || entry.issue.trim().length === 0)) {
      problems.push(
        `allowlist entry ${entry.file} is leak but names no removing issue — leaks must name the issue/lane that removes them`,
      )
    }
    if (entry.category === 'policy' && (!entry.policy || entry.policy.trim().length === 0)) {
      problems.push(
        `allowlist entry ${entry.file} is policy but points at no policy module — policy must point at the module that owns the preference`,
      )
    }
  }
  return problems
}

// ---------------------------------------------------------------------------
// Harness ambient access (POD-6545, design docs/design/harness-access-contract.md
// §3.6). Freezes today's direct machine access in harness code so it can only
// go down while the access-contract migration (POD-6520) runs.
//
// Scope A, the adapters and driver families: every value import of
// `node:child_process`/`child_process`, every `Bun.spawn`/`Bun.spawnSync`,
// every `homedir()`/`os.homedir` and every `process.env` read. A harness
// reaches the machine through the context it is handed, not through the
// daemon's own process.
//
// Scope B, apps/daemon/src: string literals naming a harness state folder
// (`.codex`, `.claude`, `.grok`, `.pi/agent`). Folder rules belong to the
// adapters' `roots`, never to daemon code.
//
// Counted per (file, access) against scripts/harness-ambient-allowlist.ts with
// the vendor rule's ratchet: above the count fails, below it fails until the
// count is lowered. Read off the TypeScript AST, so comments and prose never
// count and a type-only import of `ChildProcess` is not machine access.
// ---------------------------------------------------------------------------

export const HARNESS_AMBIENT_RULE = 'harness-ambient-access'

/** Scope A: where harness code lives. */
export const HARNESS_AMBIENT_HARNESS_SCOPE: readonly string[] = [
  'packages/harness/src/adapters/',
  'packages/harness/src/driver/families/',
]

/** Scope B: the daemon, which must not know where a harness keeps its state. */
export const HARNESS_AMBIENT_DAEMON_SCOPE = 'apps/daemon/src/'

/**
 * A literal names a harness state folder when one of its path segments is
 * `.codex`, `.claude` or `.grok`, or it holds `.pi` as a segment that ends the
 * literal or continues with `agent` (`'.pi/agent'`, and the split
 * `join(home, '.pi', 'agent')`). `.claude.json` is a file, `.codexrc` is not a
 * segment, and neither counts.
 */
const HARNESS_STATE_FOLDER_RE =
  /(?:^|[\\/])(?:\.(?:codex|claude|grok)(?=$|[\\/])|\.pi(?=$|[\\/]agent(?:$|[\\/])))/

function isHarnessAmbientExcluded(file: string): boolean {
  if (!/\.tsx?$/.test(file) || file.endsWith('.d.ts')) return true
  if (isTestFile(file)) return true
  if (file.includes('__fixtures__') || /\.fixtures?\.tsx?$/.test(file)) return true
  if (/(^|\/)test-support\.tsx?$/.test(file)) return true
  return false
}

/** Which scope a file falls in, or null when the rule does not look at it. */
export function harnessAmbientScopeOf(file: string): 'harness' | 'daemon' | null {
  if (isHarnessAmbientExcluded(file)) return null
  if (HARNESS_AMBIENT_HARNESS_SCOPE.some((root) => file.startsWith(root))) return 'harness'
  if (file.startsWith(HARNESS_AMBIENT_DAEMON_SCOPE)) return 'daemon'
  return null
}

const AMBIENT_WHAT: Record<HarnessAmbientAccess, string> = {
  'child-process': 'child_process import',
  'bun-spawn': 'Bun.spawn',
  homedir: 'homedir()',
  'process-env': 'process.env read',
  'state-folder': 'harness state folder literal',
}

const AMBIENT_FIX: Record<'harness' | 'daemon', string> = {
  harness:
    'a harness reaches the machine through the context it is handed (account home, environment, selected installation), not through the daemon process',
  daemon: "where a harness keeps its state is the adapter's `roots` rule, not daemon code",
}

/**
 * Every direct machine access in one file, one violation per occurrence (so
 * the allow-list counts occurrences and a second use in a listed file fails).
 * `specifier` carries the access kind, which the allow-list keys on.
 */
export function checkHarnessAmbientAccess(file: string, source: string): Violation[] {
  const scope = harnessAmbientScopeOf(file)
  if (scope === null) return []
  // Cheap pre-filter: most files never mention any of it.
  if (
    scope === 'harness'
      ? !/child_process|bun|homedir|process/i.test(source)
      : !/\.(?:codex|claude|grok|pi)/.test(source)
  ) {
    return []
  }
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const violations: Violation[] = []
  const hit = (node: ts.Node, access: HarnessAmbientAccess, detail: string): void => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    violations.push({
      file,
      specifier: access,
      rule: HARNESS_AMBIENT_RULE,
      message: `${file}:${line}: ${AMBIENT_WHAT[access]} (${detail}) — ${AMBIENT_FIX[scope]} (docs/design/harness-access-contract.md §3.6). See scripts/harness-ambient-allowlist.ts.`,
    })
  }
  const isChildProcess = (node: ts.Node | undefined): boolean =>
    node !== undefined &&
    ts.isStringLiteralLike(node) &&
    (node.text === 'node:child_process' || node.text === 'child_process')
  // Names `node:os` is bound to here (`import * as os`, `import os`), so
  // `os.homedir` counts under any alias and `opts.homedir` (a field) does not.
  const osNames = new Set<string>(['os'])
  const homedirNames = new Set<string>(['homedir'])
  for (const statement of sf.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteralLike(statement.moduleSpecifier) &&
      (statement.moduleSpecifier.text === 'node:os' || statement.moduleSpecifier.text === 'os')
    ) {
      const clause = statement.importClause
      if (clause?.name) osNames.add(clause.name.text)
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        osNames.add(clause.namedBindings.name.text)
      }
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          if ((element.propertyName ?? element.name).text === 'homedir') {
            homedirNames.add(element.name.text)
          }
        }
      }
    }
  }
  // `homedir` (under any import alias) as a value: called, or passed on
  // (`getHome = homedir`). Its
  // import specifier, a property key and a declared name are not uses.
  const isHomedirValue = (node: ts.Identifier): boolean => {
    const parent = node.parent
    if (ts.isImportSpecifier(parent) || ts.isImportClause(parent)) return false
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false
    if (
      (ts.isPropertyAssignment(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isPropertySignature(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isMethodSignature(parent) ||
        ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isBindingElement(parent)) &&
      parent.name === node
    ) {
      return false
    }
    return true
  }
  const visit = (node: ts.Node): void => {
    if (scope === 'harness') {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        node.moduleSpecifier.text === 'bun' &&
        !node.importClause?.isTypeOnly &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        // `import { spawn, $ } from 'bun'` is Bun.spawn by another spelling.
        for (const element of node.importClause.namedBindings.elements) {
          const imported = (element.propertyName ?? element.name).text
          if (!element.isTypeOnly && /^(?:spawn|spawnSync|\$)$/.test(imported)) {
            hit(element, 'bun-spawn', `import { ${imported} } from 'bun'`)
          }
        }
      } else if (ts.isImportDeclaration(node) && isChildProcess(node.moduleSpecifier)) {
        const clause = node.importClause
        const typeOnly =
          clause !== undefined &&
          (clause.isTypeOnly ||
            (clause.name === undefined &&
              clause.namedBindings !== undefined &&
              ts.isNamedImports(clause.namedBindings) &&
              clause.namedBindings.elements.length > 0 &&
              clause.namedBindings.elements.every((e) => e.isTypeOnly)))
        if (!typeOnly) hit(node, 'child-process', node.moduleSpecifier.getText(sf))
      } else if (
        ts.isExportDeclaration(node) &&
        !node.isTypeOnly &&
        isChildProcess(node.moduleSpecifier)
      ) {
        hit(node, 'child-process', node.moduleSpecifier?.getText(sf) ?? '')
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
        isChildProcess(node.arguments[0])
      ) {
        hit(node, 'child-process', node.getText(sf))
      } else if (ts.isPropertyAccessExpression(node)) {
        const target = node.expression
        const name = node.name.text
        if (
          ts.isIdentifier(target) &&
          target.text === 'Bun' &&
          /^(?:spawn|spawnSync|\$)$/.test(name)
        ) {
          hit(node, 'bun-spawn', `Bun.${name}`)
        } else if (name === 'homedir' && ts.isIdentifier(target) && osNames.has(target.text)) {
          hit(node, 'homedir', node.getText(sf))
        } else if (
          name === 'env' &&
          ((ts.isIdentifier(target) && target.text === 'process') ||
            (ts.isPropertyAccessExpression(target) && target.name.text === 'process'))
        ) {
          hit(node, 'process-env', 'process.env')
        }
      } else if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === 'env'
      ) {
        hit(node, 'process-env', node.getText(sf))
      } else if (ts.isIdentifier(node) && homedirNames.has(node.text) && isHomedirValue(node)) {
        hit(node, 'homedir', node.text)
      }
    } else if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      // Module specifiers name modules, not folders.
      !(ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)) &&
      HARNESS_STATE_FOLDER_RE.test(node.text)
    ) {
      hit(node, 'state-folder', JSON.stringify(node.text))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

const ambientKey = (file: string, access: string): string => `${file}\u0000${access}`

/**
 * The ratchet, the vendor rule's semantics keyed by (file, access): a use the
 * allow-list does not cover (file or access not listed, or over its count)
 * fails; an entry holding more than remains (slack, or dead at zero) fails
 * with "lower the count" until it is lowered. Only this rule's violations are
 * read, so the two harness families never declare each other's entries dead.
 */
export function applyHarnessAmbientAllowlist(
  violations: readonly Violation[],
  allowlist: readonly HarnessAmbientAllowlistEntry[] = HARNESS_AMBIENT_ALLOWLIST,
): { warnings: Violation[]; errors: Violation[]; stale: string[] } {
  const allowed = new Map<string, number>()
  for (const entry of allowlist) {
    const key = ambientKey(entry.file, entry.access)
    allowed.set(key, (allowed.get(key) ?? 0) + entry.count)
  }
  const seen = new Map<string, Violation[]>()
  for (const v of violations) {
    if (v.rule !== HARNESS_AMBIENT_RULE) continue
    const key = ambientKey(v.file, v.specifier)
    seen.set(key, [...(seen.get(key) ?? []), v])
  }
  const warnings: Violation[] = []
  const errors: Violation[] = []
  for (const [key, group] of seen) {
    const count = allowed.get(key) ?? 0
    warnings.push(...group.slice(0, count))
    errors.push(...group.slice(count))
  }
  const stale: string[] = []
  for (const [key, count] of allowed) {
    const [file, access] = key.split('\u0000')
    const actual = seen.get(key)?.length ?? 0
    if (actual === 0) {
      stale.push(
        `allowlist entry [${HARNESS_AMBIENT_RULE}] ${file} (${access}) is dead (0 uses) — remove it from scripts/harness-ambient-allowlist.ts and lower the baseline`,
      )
    } else if (actual < count) {
      stale.push(
        `allowlist entry [${HARNESS_AMBIENT_RULE}] ${file} (${access}) allows ${count} but only ${actual} remain — lower the count to ${actual} to hold the ground you gained`,
      )
    }
  }
  return { warnings, errors, stale }
}

/**
 * The shrink-only guard on the allow-list itself, as for the vendor rule: a
 * category total above its baseline fails (raising a count cannot admit new
 * access), and a baseline above the seeded total fails (no slack to refill).
 * Every entry carries its category pointer: `to-migrate` names the issue that
 * removes it, `os-tool` says why the OS tool is not harness access.
 */
export function checkHarnessAmbientAllowlistTotals(
  allowlist: readonly HarnessAmbientAllowlistEntry[] = HARNESS_AMBIENT_ALLOWLIST,
  baselineToMigrate: number = HARNESS_AMBIENT_BASELINE_TO_MIGRATE,
  baselineOsTool: number = HARNESS_AMBIENT_BASELINE_OS_TOOL,
): string[] {
  const sum = (category: string): number =>
    allowlist.filter((e) => e.category === category).reduce((n, e) => n + e.count, 0)
  const problems: string[] = []
  for (const [category, seeded, baseline, constant] of [
    ['to-migrate', sum('to-migrate'), baselineToMigrate, 'HARNESS_AMBIENT_BASELINE_TO_MIGRATE'],
    ['os-tool', sum('os-tool'), baselineOsTool, 'HARNESS_AMBIENT_BASELINE_OS_TOOL'],
  ] as const) {
    if (seeded > baseline) {
      problems.push(
        `harness ambient allow-list ${category} total grew: ${seeded} > baseline ${baseline} — the list can only shrink; route the access through the harness context instead`,
      )
    } else if (baseline > seeded) {
      problems.push(
        `harness ambient baseline exceeds the seeded allow-list (${category}): baseline ${baseline} > seeded ${seeded} — lower ${constant} to ${seeded}`,
      )
    }
  }
  for (const entry of allowlist) {
    if (!Number.isInteger(entry.count) || entry.count <= 0) {
      problems.push(
        `allowlist entry ${entry.file} (${entry.access}) has count ${entry.count} — remove the entry instead`,
      )
    }
    if (entry.category === 'to-migrate' && !entry.issue?.trim()) {
      problems.push(
        `allowlist entry ${entry.file} (${entry.access}) is to-migrate but names no removing issue`,
      )
    }
    if (entry.category === 'os-tool' && !entry.reason?.trim()) {
      problems.push(
        `allowlist entry ${entry.file} (${entry.access}) is os-tool but gives no reason — say which OS tool and why it is not harness access`,
      )
    }
  }
  return problems
}

/** Scope A and B files only — what `--harness-ambient-only` walks. */
export function runHarnessAmbientCheck(repoRoot: string): Violation[] {
  const violations: Violation[] = []
  for (const root of [...HARNESS_AMBIENT_HARNESS_SCOPE, HARNESS_AMBIENT_DAEMON_SCOPE]) {
    const dir = join(repoRoot, root)
    if (!existsSync(dir)) continue
    for (const abs of walk(dir)) {
      const file = relative(repoRoot, abs).split(sep).join('/')
      violations.push(...checkHarnessAmbientAccess(file, readFileSync(abs, 'utf8')))
    }
  }
  return violations
}

/** Applies the allow-list and prints; true when the rule fails. */
function reportHarnessAmbient(violations: readonly Violation[]): boolean {
  const ambient = applyHarnessAmbientAllowlist(violations, HARNESS_AMBIENT_ALLOWLIST)
  const totals = checkHarnessAmbientAllowlistTotals(HARNESS_AMBIENT_ALLOWLIST)
  if (ambient.warnings.length > 0) {
    console.warn(
      `\nharness ambient access — ${ambient.warnings.length} allowlisted use(s) (warn, see scripts/harness-ambient-allowlist.ts)`,
    )
  }
  if (ambient.stale.length > 0 || totals.length > 0) {
    console.error(`\nharness ambient access — the ratchet only goes down:\n`)
    for (const s of ambient.stale) console.error(`  ${s}`)
    for (const t of totals) console.error(`  ${t}`)
  }
  if (ambient.errors.length > 0) {
    console.error(`\nNEW ${HARNESS_AMBIENT_RULE} violations (${ambient.errors.length}):\n`)
    for (const v of ambient.errors) console.error(`  [${v.rule}] ${v.message}`)
    console.error(
      '\nThese are not in scripts/harness-ambient-allowlist.ts (or exceed the declared count). Take the value from the harness context; the allow-list is a ratchet, it only goes down.',
    )
  }
  return ambient.errors.length > 0 || ambient.stale.length > 0 || totals.length > 0
}

// ---------------------------------------------------------------------------
// Harness own-adapter boundary (POD-4530, epic POD-4414 §5 rule 4 as amended
// by the 3.R review, D6 — human decision 2026-09-22).
//
// Spec §5 says "nothing in a mechanism imports a specific adapter, only the
// Adapter type". The amendment: a driver family whose directory is named after
// a harness MAY import its own adapter directory and no other; the terminal
// family, driver/host.ts, driver/runtime.ts, store/, inventory/ and
// observer.ts may NOT import any specific adapter.
//
// TWO ARMS, because the decision has two halves and either alone is a gate
// that cannot say no:
//
//  (a) FORBIDDEN IMPORTERS — the decision's list. Any import resolving into
//      adapters/<h>/ (h a shipped harness) from one of these is a violation,
//      value or type-only: naming the adapter's internals in the shared entry
//      is the coupling, and values AND types must flow through the manifest or
//      the registry instead (the store-raw-handle rule counts type-only for
//      the same reason).
//  (b) OWN-ADAPTER ONLY — a driver family directory may import adapters/<h>
//      only where h is the family's own adapter. The terminal family owns no
//      adapter, so every adapter import there fails under this arm too.
//
// WHAT IS NOT COVERED, said rather than left to be discovered:
//
//  - adapters/ importing adapters/ (shared grammar helpers, e.g.
//    codex/transcript reaching claude-code/transcript): the decision
//    constrains mechanisms and families reaching in, not adapters sharing.
//  - registry.ts: the ONE composition root joining all adapters (spec §7:
//    "one registry line" per harness). Without this the registry itself — the
//    design's join point — would be the first violation.
//  - store/ reading a TRANSCRIPT GRAMMAR (adapters/<h>/transcript.ts): the
//    Store stays the one reader of transcript grammars (POD-4522, spec §6
//    step 4, and the transcript-boundary guard's own "Store → grammar"
//    direction). A store/ import of any other adapter module still fails.
//  - tests and fixtures: they wire real grammars on purpose.
//  - everything else (the root barrel, discovery/, manifests/,
//    accept-correlation.ts, shared family helpers): out of scope. The decision
//    enumerates the importer set; widening the set is a follow-up, not a
//    silent extension of this rule.
// ---------------------------------------------------------------------------

export const HARNESS_OWN_ADAPTER_RULE = 'harness-own-adapter'

const HARNESS_SRC_DIR = 'packages/harness/src/'
const HARNESS_ADAPTERS_DIR = 'packages/harness/src/adapters/'
const HARNESS_FAMILIES_DIR = 'packages/harness/src/driver/families/'
const HARNESS_REGISTRY_FILE = 'packages/harness/src/registry.ts'

/** The decision's forbidden importers (3.R D6, plus driver/runtime.ts). */
function isOwnAdapterForbiddenImporter(file: string): boolean {
  return (
    file === `${HARNESS_SRC_DIR}driver/host.ts` ||
    file === `${HARNESS_SRC_DIR}driver/runtime.ts` ||
    file.startsWith(`${HARNESS_FAMILIES_DIR}terminal/`) ||
    file.startsWith(`${HARNESS_SRC_DIR}store/`) ||
    file.startsWith(`${HARNESS_SRC_DIR}inventory/`) ||
    file === `${HARNESS_SRC_DIR}observer.ts`
  )
}

export interface HarnessOwnAdapterCtx {
  /** Shipped harness kinds: adapters/<h>/ is "a specific adapter" iff h is here. */
  kinds: readonly string[]
  /** Driver family dir -> the adapter dir named after the same harness. */
  familyAdapter: ReadonlyMap<string, string>
}

export function loadHarnessOwnAdapterCtx(repoRoot: string): HarnessOwnAdapterCtx {
  return {
    kinds: loadHarnessLiterals(repoRoot),
    familyAdapter: loadFamilyAdapterMap(repoRoot),
  }
}

/**
 * Driver family dir -> adapter dir, DERIVED rather than listed (POD-4518's
 * shape): each adapters/<h>/index.ts declares the driverIds its manifest
 * serves (`driverId: '...'` on the runtime axis), and a family dir F is named
 * after h iff one of h's driverIds IS F or starts with F + '-'. The '-'
 * boundary is load-bearing: family 'opencode' must not claim
 * 'opencode2-server'. Exact matches resolve before prefix matches, and both
 * passes run over sorted directories, so the map is deterministic.
 *
 * Adding a harness (adapters/<name>/ plus a driverId naming its family)
 * grows this map with no edit to the rule — that is the property a
 * hand-written list would lose on the first new harness.
 */
export function loadFamilyAdapterMap(repoRoot: string): Map<string, string> {
  const driverIdsByAdapter = new Map<string, string[]>()
  const adaptersDir = join(repoRoot, 'packages/harness/src/adapters')
  let adapterDirs: string[] = []
  try {
    adapterDirs = readdirSync(adaptersDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          entry.name !== 'shared' &&
          entry.name !== 'fixture',
      )
      .map((entry) => entry.name)
      .sort()
  } catch {
    return new Map()
  }
  for (const adapter of adapterDirs) {
    let index: string
    try {
      index = readFileSync(join(adaptersDir, adapter, 'index.ts'), 'utf8')
    } catch {
      continue
    }
    const ids = [...stripComments(index).matchAll(/driverId\s*:\s*['"]([^'"]+)['"]/g)]
      .map((match) => match[1])
      .filter((id): id is string => id !== undefined)
    driverIdsByAdapter.set(adapter, ids)
  }
  const familiesDir = join(repoRoot, 'packages/harness/src/driver/families')
  let familyDirs: string[] = []
  try {
    familyDirs = readdirSync(familiesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return new Map()
  }
  const map = new Map<string, string>()
  for (const family of familyDirs) {
    const exact = [...driverIdsByAdapter].find(([, ids]) => ids.includes(family))
    if (exact !== undefined) {
      map.set(family, exact[0] as string)
      continue
    }
    const prefixed = [...driverIdsByAdapter].find(([, ids]) =>
      ids.some((id) => id.startsWith(`${family}-`)),
    )
    if (prefixed !== undefined) map.set(family, prefixed[0] as string)
  }
  return map
}

/**
 * Resolve a relative specifier against its importer to a repo-relative posix
 * path, syntactically (no filesystem access): `../adapters/pi/stream.js`
 * from `packages/harness/src/driver/host.ts` is
 * `packages/harness/src/adapters/pi/stream`. Extensionless and `.js`
 * spellings resolve identically; an unresolvable import is a type error, not
 * this rule's business, so resolution never fails — it normalises.
 */
function resolveHarnessRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const base = specifier.replace(/\.js$/, '')
  const parts = [...fromFile.split('/').slice(0, -1), ...base.split('/')]
  const out: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

function isHarnessOwnAdapterExcluded(file: string): boolean {
  if (isTestFile(file)) return true
  // Named test-support helpers (e.g. managed-install.test-support.ts) are not
  // collected as tests but are test scaffolding, never shipped capability code;
  // they legitimately import every adapter's own test fixture.
  if (/\.test-support\.tsx?$/.test(file)) return true
  if (
    file.includes('__fixtures__/') ||
    /(?:^|\/)fixtures\//.test(file) ||
    file.endsWith('.fixtures.ts')
  ) {
    return true
  }
  return false
}

export function checkHarnessOwnAdapter(
  file: string,
  source: string,
  ctx: HarnessOwnAdapterCtx = loadHarnessOwnAdapterCtx(process.cwd()),
): Violation[] {
  if (!file.startsWith(HARNESS_SRC_DIR) || isHarnessOwnAdapterExcluded(file)) return []
  // Adapters share helpers freely; the registry is the one composition root.
  if (file.startsWith(HARNESS_ADAPTERS_DIR) || file === HARNESS_REGISTRY_FILE) return []
  // Without the closed harness set there is nothing to judge "a specific
  // adapter" against. loadHarnessLiterals has its own drift guard
  // (architecture-manifest.test.ts asserts the full set on the real repo),
  // so an empty set here is a sandbox, not a passing rule.
  if (ctx.kinds.length === 0) return []
  const kinds = new Set(ctx.kinds)
  let family: string | undefined
  if (file.startsWith(HARNESS_FAMILIES_DIR)) {
    const rest = file.slice(HARNESS_FAMILIES_DIR.length)
    // Shared family helpers beside the family dirs are out of scope: the
    // decision enumerates the importer set, and widening it silently is how a
    // rule absorbs the next incident instead of catching it.
    if (!rest.includes('/')) return []
    family = rest.slice(0, rest.indexOf('/'))
  }
  const forbidden = isOwnAdapterForbiddenImporter(file)
  if (family === undefined && !forbidden) return []
  const violations: Violation[] = []
  for (const ref of extractImports(source)) {
    const target = resolveHarnessRelative(file, ref.specifier)
    if (target === null || !target.startsWith(HARNESS_ADAPTERS_DIR)) continue
    const adapter = target.slice(HARNESS_ADAPTERS_DIR.length).split('/')[0]
    if (adapter === undefined || adapter === '' || !kinds.has(adapter)) continue
    if (family !== undefined) {
      if (ctx.familyAdapter.get(family) === adapter) continue
      violations.push({
        file,
        specifier: ref.specifier,
        rule: HARNESS_OWN_ADAPTER_RULE,
        message: `${file}: driver family '${family}' imports adapters/${adapter}/ ('${ref.specifier}') — a family may import only its OWN adapter (spec §5 rule 4, 3.R D6). Take the value through the manifest or the registry instead.`,
      })
      continue
    }
    // The Store stays the one reader of transcript grammars (POD-4522): the
    // sqlite/file-chain sources consume adapters/<h>/transcript.ts, which is
    // a rule-2 narrow reader, not an adapter import. Any other adapter module
    // from store/ is still refused below.
    const basename = target.split('/').at(-1)
    if (file.startsWith(`${HARNESS_SRC_DIR}store/`) && basename === 'transcript') continue
    violations.push({
      file,
      specifier: ref.specifier,
      rule: HARNESS_OWN_ADAPTER_RULE,
      message: `${file}: imports adapters/${adapter}/ ('${ref.specifier}') — the terminal family, driver/host.ts, driver/runtime.ts, store/, inventory/ and observer.ts may not import any specific adapter (spec §5 rule 4, 3.R D6). Hand the value through the manifest or the registry instead.`,
    })
  }
  return violations
}

/** Workspace a specifier points at, or null for external/std imports. */
function targetWorkspace(file: string, specifier: string): string | null {
  if (specifier.startsWith('@podium/')) {
    const name = specifier.split('/').slice(0, 2).join('/')
    const appPackage = APP_PACKAGES[name]
    if (appPackage !== undefined) return appPackage
    return `packages/${name.slice('@podium/'.length)}`
  }
  if (specifier.startsWith('.')) {
    const abs = resolve('/', dirname(file), specifier)
    const rel = relative('/', abs).split(sep).join('/')
    return workspaceOf(rel)
  }
  return null
}

/** Check one file's imports against all boundary rules. Pure — used by tests.
 *  `modelExportNames` (rule 7) defaults to empty, i.e. a no-op, so existing
 *  call sites (and most tests) that don't pass it are unaffected. */

/**
 * Rule 9 — the sync kernel's REPLICA ROLE is direction-locked (POD-369; ADR 1 D1,
 * ADR 2 Amendment 1 D12.7).
 *
 * The replica applies an ordering somebody else decided. Two things it must never
 * acquire, expressed as one lint because they are the same mistake at two scales:
 *
 *  (a) **No merge policy, no arbitration.** Conflict resolution is the Authority's
 *      job. The replica's imports are therefore restricted to its own directory:
 *      it takes storage and transport as injected PORTS, so any cross-package
 *      import at all is either a merge/domain policy leaking in or a concrete
 *      adapter it is not allowed to know about.
 *  (b) **No visibility or authorization evaluation.** Under private-by-default the
 *      authority computes the slice; the replica applies it. The moment this code
 *      can answer "may this principal see X" it has become a second, untrusted
 *      authorization surface — the thing ADR 3 D7's posture forbids and no
 *      client-side code can be trusted to hold.
 *
 * (b) is checked over comment-stripped source (the manifest's shared
 * `stripComments`) so that DOCUMENTING the prohibition — which that code does at
 * length — does not trip the lint that enforces it.
 */
const REPLICA_ROLE_DIR = 'packages/sync/src/replica/'

/**
 * The ONE module the replica role may reach outside its directory (POD-1146).
 *
 * ADR 2 D10's unit of work must have a single definition site, and it must sit
 * where NEITHER kernel role imports the other: inside `replica/` the outbox would
 * have to import the replica, which is the edge POD-369 and POD-370 deliberately
 * removed. So the span port lives one level up and this rule names it exactly.
 *
 * It is an EXACT PATH and not a prefix, and that is the whole safety of it. A
 * directory exception (`packages/sync/src/ports/`) would let a future file that
 * happens to land beside the span carry a merge policy or a concrete adapter into
 * the replica under the same waiver. This list may only grow by someone editing
 * this constant, which is the review checkpoint the rule exists to force.
 */
const REPLICA_NEUTRAL_PORTS: ReadonlySet<string> = new Set(['packages/sync/src/span.ts'])

/**
 * Package imports the replica role may take (POD-1251).
 *
 * `@podium/model` is L0 field vocabulary — change ops, target fields, provenance
 * — not arbitration and not a storage adapter. The direction rule exists to keep
 * merge policy and concrete adapters OUT; composing the change envelope from the
 * model's one definition of those fields is exactly the opposite of restating
 * them inside the role. A second package name here needs the same justification.
 */
const REPLICA_ALLOWED_PACKAGES: ReadonlySet<string> = new Set(['@podium/model'])

/** Evaluation verbs. A call or a declaration either way — both are the same bug. */
const REPLICA_FORBIDDEN_EVAL =
  /\b(canSee|maySee|mayView|isVisibleTo|visibleTo|evaluateVisibility|filterVisible|hasGrant|grantsFor|checkAccess|checkIssueAccess|authorize|resolveCapability|mergePolicy|resolveConflict|arbitrate|lastWriteWins|mergeFields|pickWinner)\s*\(/

/**
 * Rule 11 — the sync KERNEL has zero SQLite/Bun/DOM (POD-305; ADR 2's layered
 * persistence ownership, POD-279 review finding 5).
 *
 * This is POD-305's acceptance criterion as a LINT rather than as a claim,
 * because the import that breaks it will be added by somebody who never read the
 * comment saying not to.
 *
 * The layering it enforces:
 *
 *   KERNEL   `packages/sync/src/**` (everything else)  ports + state machines.
 *   ADAPTER  `packages/sync/src/adapters/**`           the one place a storage
 *                                                      technology is named.
 *
 * SCOPED TO EXACTLY THE THREE TECHNOLOGIES THE CRITERION NAMES, and this is a
 * decision worth stating because the first draft was broader and wrong. Written
 * as "no infrastructure", it also caught `node:fs` in `mirror.ts` (the
 * transcript-lake writer) and `upstream.ts` (the node→hub dialer) — neither of
 * which is a kernel role, both of which legitimately touch files, and one of
 * which POD-309 deletes outright. A rule that needs three exclusions to pass on
 * the day it lands is a rule that will be widened by exclusion afterwards. So it
 * says what the criterion says: SQLite, Bun, DOM. `mirror.ts` and `upstream.ts`
 * pass because reading a file is not any of those three, and no exclusion — and
 * therefore no allowlist entry — is needed for them.
 *
 * TWO PROHIBITIONS, and the second is the one that rots first:
 *
 *  (a) NO SQLITE, BUN OR DOM. A kernel that knows what a database is cannot be
 *      instantiated by the next storage backend without being edited, and one
 *      that knows what a `window` is cannot run on the server.
 *  (b) NO REACHING INTO `adapters/` FROM KERNEL SOURCE. The dependency points
 *      one way: the adapter implements the kernel's ports, the kernel never
 *      names the adapter. Without (b), (a) is bypassed by importing a helper
 *      from the adapter that re-exports the thing.
 *
 * TESTS ARE HELD TO (a) AND EXEMPT FROM (b), deliberately. A kernel test that
 * wires the REAL adapter is proving the port against real technology, which is
 * the most valuable test in the package — but it must take that wiring as a
 * FIXTURE from the layer that owns the technology rather than importing SQLite
 * itself. A test is exactly where a database import first looks harmless, and a
 * kernel test that has one is one refactor away from a kernel MODULE that does.
 *
 * `index.ts` is exempt from (b) and only from (b): a package barrel names every
 * layer by definition — that is what a barrel is — and `@podium/sync`'s public
 * surface legitimately includes the SQLite repository apps/server constructs.
 * What matters is that no kernel MODULE reaches for it, which is what the rule
 * still checks everywhere else.
 */
const SYNC_KERNEL_DIR = 'packages/sync/src/'
const SYNC_ADAPTER_DIR = 'packages/sync/src/adapters/'
const SYNC_PACKAGE_BARREL = 'packages/sync/src/index.ts'

/** SQLite, Bun and DOM — the three the criterion names, and nothing else. */
const KERNEL_FORBIDDEN_SPECIFIER =
  /^(?:bun:|@podium\/runtime\/sqlite$|better-sqlite3|drizzle-orm(?:\/|$))/

/** DOM reached through a global rather than an import — the form no import
 *  check can see, and the one a browser-shaped helper arrives as. */
const KERNEL_FORBIDDEN_DOM =
  /\b(?:window|document|localStorage|sessionStorage|navigator|indexedDB|HTMLElement)\b/

function checkSyncKernelPurity(file: string, source: string): Violation[] {
  if (!file.startsWith(SYNC_KERNEL_DIR)) return []
  if (file.startsWith(SYNC_ADAPTER_DIR)) return []
  const violations: Violation[] = []
  const isTest = file.endsWith('.test.ts')
  for (const ref of extractImports(source)) {
    if (KERNEL_FORBIDDEN_SPECIFIER.test(ref.specifier)) {
      violations.push({
        file,
        specifier: ref.specifier,
        rule: 'sync-kernel-purity',
        message: `${file}: the sync kernel imports '${ref.specifier}' — SQLite, Bun and DOM are the adapter's, not the kernel's. Infrastructure lives in ${SYNC_ADAPTER_DIR}; the kernel takes storage and transactions as injected ports (POD-305, ADR 2 layered persistence ownership).`,
      })
      continue
    }
    if (isTest || file === SYNC_PACKAGE_BARREL) continue
    const resolved = ref.specifier.startsWith('.')
      ? relative('/', resolve('/', dirname(file), ref.specifier))
          .split(sep)
          .join('/')
      : ref.specifier
    if (resolved.startsWith(SYNC_ADAPTER_DIR)) {
      violations.push({
        file,
        specifier: ref.specifier,
        rule: 'sync-kernel-purity',
        message: `${file}: the sync kernel imports the SQLite adapter ('${ref.specifier}'). The dependency points one way — the adapter implements the kernel's ports, never the reverse — and without this the no-SQLite rule is bypassed by re-export. Tests may wire the real adapter; kernel source may not.`,
      })
    }
  }
  // Checked over COMMENT-STRIPPED source, so that DOCUMENTING the prohibition —
  // which this package does at length — does not trip the lint enforcing it.
  // Same treatment rule 9 gives its evaluation verbs, and for the same reason.
  const dom = KERNEL_FORBIDDEN_DOM.exec(stripComments(source))
  if (dom) {
    violations.push({
      file,
      specifier: dom[0],
      rule: 'sync-kernel-purity',
      message: `${file}: '${dom[0]}' is a DOM global. The sync kernel runs on the server and in a worker as well as in a browser; reaching a DOM global makes it instantiable in exactly one of them (POD-305).`,
    })
  }
  return violations
}

function checkReplicaDirection(file: string, source: string): Violation[] {
  if (!file.startsWith(REPLICA_ROLE_DIR)) return []
  const violations: Violation[] = []
  const isTest = file.endsWith('.test.ts')
  for (const ref of extractImports(source)) {
    if (ref.specifier.startsWith('.')) {
      const abs = resolve('/', dirname(file), ref.specifier)
      const rel = relative('/', abs).split(sep).join('/')
      if (rel.startsWith(REPLICA_ROLE_DIR)) continue
      // Extensionless by convention here, so both spellings resolve to the same
      // module and both must be checked against the exact-path allowlist.
      if (REPLICA_NEUTRAL_PORTS.has(rel) || REPLICA_NEUTRAL_PORTS.has(`${rel}.ts`)) continue
      // Tests exercise the Replica over the shared conformance fixtures and the
      // browser adapter's host signals. They are never shipped in the role;
      // production replica source stays locked to its own directory.
      if (
        isTest &&
        (rel.startsWith('packages/sync/src/conformance/') ||
          rel.startsWith('packages/sync/src/adapters/browser/'))
      )
        continue
      violations.push({
        file,
        specifier: ref.specifier,
        rule: 'replica-direction',
        message: `${file}: the Replica role imports '${ref.specifier}' outside ${REPLICA_ROLE_DIR}. It takes storage and transport as injected ports; reaching outside is how a merge policy or a concrete adapter gets in (ADR 1 D1).`,
      })
      continue
    }
    if (isTest && ref.specifier === 'vitest') continue
    if (REPLICA_ALLOWED_PACKAGES.has(ref.specifier)) continue
    violations.push({
      file,
      specifier: ref.specifier,
      rule: 'replica-direction',
      message: `${file}: the Replica role imports '${ref.specifier}'. The replica never arbitrates and never evaluates visibility, so it depends on nothing but its own ports (ADR 1 D1, ADR 2 Amendment 1 D12.7).`,
    })
  }
  const code = stripComments(source)
  const evaluation = REPLICA_FORBIDDEN_EVAL.exec(code)
  if (evaluation) {
    violations.push({
      file,
      specifier: evaluation[1] ?? 'visibility evaluation',
      rule: 'replica-direction',
      message: `${file}: '${evaluation[1]}(' is an arbitration or visibility decision. The Authority computes the slice and resolves conflicts; the Replica applies what it is given (ADR 2 Amendment 1 D12.7).`,
    })
  }
  return violations
}

// ---------------------------------------------------------------------------
// Rule 12 — `sync-browser-reach` (POD-307)
// ---------------------------------------------------------------------------
//
// `packages/sync` is tagged NEUTRAL (see the long note beside its entry in
// scripts/architecture-manifest.ts). Neutral is UNCONSTRAINED by the platform
// rule, so on its own the retag would let apps/web import the bare barrel —
// which value-exports the Authority, the Ledger, `mirror.ts` and the SQLite
// repository. This rule is the half that makes the retag honest, and it lands in
// the same commit as the retag for that reason.
//
// TWO HALVES, because either alone is a gate that cannot say no:
//
//  (a) A browser-safe workspace may reach `@podium/sync` only through a DECLARED
//      browser entrypoint. The bare barrel and every undeclared subpath fail.
//      This is rule 8a's shape (apps/web + @podium/runtime), generalised to every
//      browser-safe workspace because ADR 6 puts a client adapter on mobile too.
//
//  (b) Each declared entrypoint's TRANSITIVE import closure must contain no Node.
//      Rule 8b deliberately stops at one hop; this one does not, and the
//      difference is load-bearing: (a) alone would be satisfied by an entrypoint
//      that re-exports `authority/index`, and a declaration list nobody verifies
//      is exactly the mechanism-present/coverage-absent shape. An entrypoint whose
//      graph cannot be WALKED is reported too — an unresolvable import silently
//      truncates the closure, and a truncated closure is green for the wrong
//      reason.
//
// WHAT (b) DOES NOT COVER, stated rather than left to be discovered: npm
// dependencies are checked only against the short list below. A browser-hostile
// npm package outside it would pass this rule. That is the job of
// `scripts/audit-browser-reach.ts`, which bundles each entrypoint with a real
// browser-target bundler — source text and a running bundler, paired, because
// each is blind where the other sees.
//
// Type-only imports are exempt, matching checkManifestEdge: they are erased at
// build and create no bundle edge.

/**
 * The browser-safe surface of `@podium/sync`: specifier → source entry module.
 *
 * Adding a row here is a DECISION that the module's whole import closure is
 * browser-safe, and (b) then holds you to it. `packages/sync/package.json` must
 * carry the matching `exports` entry — asserted in scripts/check-boundaries.test.ts,
 * because a rule permitting a specifier Node cannot resolve is a rule that
 * permits nothing.
 */
/** npm specifiers the closure check knows are node-only. Short and explicit —
 *  see the note above on what this deliberately does not attempt. */
const BROWSER_FORBIDDEN_NPM: ReadonlySet<string> = new Set([
  'ws',
  'better-sqlite3',
  'drizzle-orm',
  'fake-indexeddb',
])

/**
 * Rule `manifest-browser-reach` (a) — a browser-safe workspace may reach a
 * NEUTRAL workspace only through a declared browser entrypoint.
 *
 * POD-335 generalised this from `@podium/sync` to every neutral workspace, which
 * is what retires legacy rule 8a: "apps/web may import only the bare
 * @podium/runtime specifier, never a subpath" is the same sentence with the
 * subject widened, and `@podium/runtime` is now one row of
 * {@link BROWSER_ENTRYPOINTS} rather than a rule of its own.
 */
export function checkBrowserReach(file: string, ref: ImportRef): Violation | null {
  if (ref.typeOnly || isTestFile(file)) return null
  const spec = ref.specifier
  if (!spec.startsWith('@podium/')) return null
  const to = podiumWorkspaceOf(spec)
  if (tagsFor(to)?.platform !== 'neutral') return null
  const from = workspaceOf(file)
  if (from === to) return null
  if (tagsFor(from)?.platform !== 'browser-safe') return null
  if (BROWSER_ENTRYPOINTS.has(spec)) return null
  const allowed = browserEntrypointsOf(to)
  return {
    file,
    specifier: spec,
    rule: 'manifest-browser-reach',
    message:
      spec === `@podium/${to.slice(to.indexOf('/') + 1)}`
        ? `${file}: browser-safe ${from} imports the ${spec} BARREL. ${to} is tagged NEUTRAL — its barrel value-exports the node-only half — so a browser bundle would inline Node code. Import a declared browser entrypoint instead: ${browserEntrypointsOf(to).join(', ')}.`
        : `${file}: browser-safe ${from} imports '${spec}', which is not a declared browser entrypoint of ${to}. ${to} is tagged NEUTRAL — it has a browser half and a node-only half — so only its declared surface is reachable from a bundle. Declared: ${allowed.length > 0 ? allowed.join(', ') : 'none'}. Adding one is a decision: declare it in BROWSER_ENTRYPOINTS (scripts/architecture-manifest.ts) and its whole import closure is then held to no-Node.`,
  }
}

/** Resolve a relative specifier against a repo-relative importer, trying the
 *  extensionless spellings this repo uses. Returns null when nothing exists —
 *  which (b) reports rather than skips. */
function resolveRelativeModule(repoRoot: string, fromFile: string, spec: string): string | null {
  const base = relative('/', resolve('/', dirname(fromFile), spec))
    .split(sep)
    .join('/')
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
    if (candidate.endsWith('.ts') || candidate.endsWith('.tsx') || candidate.endsWith('.json')) {
      if (existsSync(join(repoRoot, candidate))) return candidate
    }
  }
  return null
}

/**
 * Rule `manifest-browser-reach` (b) — the transitive closure of every declared
 * browser entrypoint is Node-free.
 *
 * Runs over the declared set rather than per-file. This is the half that makes a
 * declaration mean something: (a) alone would be satisfied by an entrypoint that
 * re-exports the Authority, and a list nobody verifies is mechanism-presence,
 * not coverage. It also SUBSUMES legacy rule 8b, which checked the same property
 * one hop deep and said so in its own doc — a barrel re-exporting a file that
 * re-exports a node-tainted file slipped through it and does not slip through
 * this.
 *
 * An entrypoint whose graph cannot be WALKED is reported too: an unresolvable
 * import silently truncates the closure, and a truncated closure is green for
 * the wrong reason.
 */
export function checkBrowserGraphAll(repoRoot: string): Violation[] {
  const violations: Violation[] = []
  for (const [specifier, entry] of BROWSER_ENTRYPOINTS) {
    const seen = new Set<string>()
    const queue: string[] = [entry]
    while (queue.length > 0) {
      const file = queue.shift() as string
      if (seen.has(file)) continue
      seen.add(file)
      let source: string
      try {
        source = readFileSync(join(repoRoot, file), 'utf8')
      } catch {
        violations.push({
          file: entry,
          specifier,
          rule: 'manifest-browser-reach',
          message: `${entry}: declared browser entrypoint of '${specifier}' does not exist — a missing entry makes the closure check vacuously green. Create it or remove the row from BROWSER_ENTRYPOINTS.`,
        })
        continue
      }
      for (const ref of extractImports(source)) {
        if (ref.typeOnly) continue
        const spec = ref.specifier
        if (spec.startsWith('.')) {
          const target = resolveRelativeModule(repoRoot, file, spec)
          if (target === null) {
            violations.push({
              file,
              specifier: spec,
              rule: 'manifest-browser-reach',
              message: `${file}: reachable from browser entrypoint '${specifier}' and imports '${spec}', which resolves to no file here. An unresolvable import TRUNCATES the closure, so the no-Node claim would be green for the wrong reason.`,
            })
            continue
          }
          queue.push(target)
          continue
        }
        const bad =
          spec.startsWith('node:') ||
          spec.startsWith('bun:') ||
          spec.startsWith('@podium/runtime/') ||
          BROWSER_FORBIDDEN_NPM.has(spec) ||
          (spec.startsWith('@podium/') &&
            tagsFor(podiumWorkspaceOf(spec))?.platform === 'node-only')
        if (bad) {
          violations.push({
            file,
            specifier: spec,
            rule: 'manifest-browser-reach',
            message: `${file}: reachable from browser entrypoint '${specifier}' and imports '${spec}' — a browser bundle would inline Node code. The workspace is tagged NEUTRAL on the strength of this closure staying Node-free; move the dependency behind a port the composition root injects.`,
          })
        }
      }
    }
  }
  return violations
}

/**
 * Rule `manifest-plane-leak` — a plane-split package's browser barrel does not
 * reach the other plane, however the symbols are named (POD-2470).
 *
 * The forbidden set is DERIVED at check time from what the restricted entry
 * re-exports, and the walk is TRANSITIVE. Both properties are load-bearing and
 * each covers a hole the other leaves:
 *
 *   DERIVED, because the leak this rule is named after arrived as a NEW family.
 *     A list would have needed someone to remember it; reading `daemon.ts`
 *     protects the next family the moment that file picks it up.
 *
 *   ON THE EDGE, because the first version of this guard compared export NAMES
 *     and a one-line alias walked through it —
 *     `export { RuntimeEvent as BrowserRuntimeEvent } from './runtime'` rebuilds
 *     the dependency while exposing no name the namespace check was watching
 *     for. The edge is the thing that costs bytes, so the edge is the thing to
 *     assert on.
 *
 *   TRANSITIVE, because the original leak was two hops — `index -> sync ->
 *     runtime`, `sync.ts` parsing one interaction schema out of the daemon-plane
 *     module. A scan of the barrel alone would have been green through the whole
 *     incident.
 *
 * Type-only edges are exempt, matching {@link checkBrowserGraphAll}: they are
 * erased at build and put nothing in a bundle.
 *
 * VACUOUS-GREEN GUARDS, since a closure rule that finds nothing looks identical
 * whether it is satisfied or broken. An entry file that does not exist, an
 * import that resolves to no file (a truncated closure), and a restricted entry
 * that re-exports NOTHING (an empty forbidden set) are each reported rather than
 * skipped.
 */
export function checkPlaneLeakAll(repoRoot: string): Violation[] {
  const violations: Violation[] = []
  for (const [barrel, restricted] of PLANE_SPLIT_ENTRIES) {
    const read = (file: string, why: string): string | null => {
      try {
        return readFileSync(join(repoRoot, file), 'utf8')
      } catch {
        violations.push({
          file,
          specifier: barrel,
          rule: 'manifest-plane-leak',
          message: `${file}: ${why} of the plane split '${barrel}' does not exist, which makes this rule vacuously green. Create it or remove the row from PLANE_SPLIT_ENTRIES (scripts/architecture-manifest.ts).`,
        })
        return null
      }
    }

    // The other plane is whatever the restricted entry re-exports. Derived,
    // never listed — see the note above.
    const restrictedSource = read(restricted, 'the restricted entry')
    if (restrictedSource === null) continue
    const otherPlane = new Set<string>()
    for (const ref of extractImports(restrictedSource)) {
      if (ref.typeOnly || !ref.specifier.startsWith('.')) continue
      const target = resolveRelativeModule(repoRoot, restricted, ref.specifier)
      if (target !== null) otherPlane.add(target)
    }
    if (otherPlane.size === 0) {
      violations.push({
        file: restricted,
        specifier: barrel,
        rule: 'manifest-plane-leak',
        message: `${restricted}: re-exports no module of its own, so the forbidden set for '${barrel}' is EMPTY and this rule passes without checking anything. If the plane split is gone, remove the row from PLANE_SPLIT_ENTRIES (scripts/architecture-manifest.ts) deliberately rather than leaving a guard that cannot fail.`,
      })
      continue
    }

    // Walk the barrel's closure, remembering how each module was first reached
    // so a failure can name the whole chain rather than only its endpoint.
    const selfWorkspace = workspaceOf(barrel)
    const cameFrom = new Map<string, string>()
    const seen = new Set<string>()
    const queue: string[] = [barrel]
    while (queue.length > 0) {
      const file = queue.shift() as string
      if (seen.has(file)) continue
      seen.add(file)
      if (otherPlane.has(file)) {
        const chain = [file]
        for (let at = file; cameFrom.has(at); ) {
          at = cameFrom.get(at) as string
          chain.unshift(at)
        }
        violations.push({
          file: chain[1] ?? barrel,
          specifier: file,
          rule: 'manifest-plane-leak',
          message: `${file} belongs to the plane '${restricted}' owns, and the browser barrel '${barrel}' reaches it: ${chain.join(' -> ')}. Eager schemas are built at module scope, so this edge puts the WHOLE module in every browser bundle and no bundler can shake it out — which is a size regression that names no cause when it lands. Import it from the restricted entry instead, or move the browser-facing part into its own module and re-export that from both. Renaming on the way through (\`export { X as Y } from\`) rebuilds the same edge and is refused for the same reason.`,
        })
        continue
      }
      const source = read(file, 'a module reachable from the barrel')
      if (source === null) continue
      for (const ref of extractImports(source)) {
        if (ref.typeOnly) continue
        const spec = ref.specifier
        if (!spec.startsWith('.')) {
          // A module in the closure importing its OWN workspace by PACKAGE
          // specifier steps outside this walk, which follows relative imports —
          // and the far side of that step is the restricted entry itself. From
          // inside packages/protocol, `export * from '@podium/protocol/daemon'`
          // rebuilds the whole leak by a route no relative-import rule can see.
          // Refused as a class rather than special-cased to the daemon subpath:
          // the barrel has no reason to reach its own package by name.
          if (spec.startsWith('@podium/') && podiumWorkspaceOf(spec) === selfWorkspace) {
            violations.push({
              file,
              specifier: spec,
              rule: 'manifest-plane-leak',
              message: `${file}: reachable from the browser barrel '${barrel}' and imports '${spec}' — its OWN workspace, by package specifier. That edge leaves the relative-import closure this rule walks, so it can route around the plane split entirely: the package's restricted subpath reached this way puts the other plane back into every browser bundle with no relative edge to find. Import the module relatively.`,
            })
          }
          continue
        }
        const target = resolveRelativeModule(repoRoot, file, spec)
        if (target === null) {
          violations.push({
            file,
            specifier: spec,
            rule: 'manifest-plane-leak',
            message: `${file}: reachable from the browser barrel '${barrel}' and imports '${spec}', which resolves to no file here. An unresolvable import TRUNCATES the closure, so the no-leak claim below it would be green for the wrong reason.`,
          })
          continue
        }
        if (!cameFrom.has(target)) cameFrom.set(target, file)
        queue.push(target)
      }
    }
  }
  return violations
}

/** `@podium/foo` / `@podium/foo/bar` → the workspace path the manifest tags. */
function podiumWorkspaceOf(specifier: string): string {
  const name = specifier.slice('@podium/'.length).split('/')[0] ?? ''
  return tagsFor(`packages/${name}`) !== null ? `packages/${name}` : `apps/${name}`
}

const SESSION_BINDING_CONSUMER =
  /^(?:apps\/daemon\/src\/session-observers\.ts|apps\/daemon\/src\/control\/[^/]+\.ts)$/
const SESSION_BINDING_DELEGATION_ACCESS =
  /(?:\.\s*(onBehalfOf|actor|scope)\b|\b(onBehalfOf|actor|scope)\s*:)/g

export function checkSessionBindingFieldAccess(file: string, source: string): Violation[] {
  if (!SESSION_BINDING_CONSUMER.test(file) || file.endsWith('.test.ts')) return []
  const violations: Violation[] = []
  for (const match of stripComments(source).matchAll(SESSION_BINDING_DELEGATION_ACCESS)) {
    const field = match[1] ?? match[2]
    if (!field) continue
    violations.push({
      file,
      specifier: field,
      rule: 'session-binding-field-access',
      message: `${file}: reads or writes SessionBinding delegation field '${field}' directly. Observers and control handlers consume SessionBinding; alias and delegation field names stay in the binding module and manifests (POD-416).`,
    })
  }
  return violations
}

// ---------------------------------------------------------------------------
// Rules 13-16 — the STORE BOUNDARY family (POD-3252, epic POD-3221)
//
// Four rules that together do two jobs. Before the drizzle conversion they are
// the COMPLETENESS PROOF for Stage A: a repository is converted when it no
// longer holds a raw SQLite handle, and nothing but a lint can tell you that
// about forty files at once (method §2, first row — "completeness comes from
// the compiler and a lint, never from grep or memory"). After the conversion
// they are the PERMANENT GUARD: the constructs banned here are the ones a
// remote connection cannot rely on, or that belong to the driver and the
// migrations alone, and the hosted server runs on Turso (spec §2.7, §6 rules
// 1-2, §7 decision 5).
//
// WHAT IS NOT BANNED, said explicitly because the temptation is to ban more.
// Under the one-dialect decision (spec §7.5 — SQLite everywhere, bun:sqlite
// locally, Turso remotely) both drivers accept rowid ordering, `INSERT OR
// REPLACE`, `INSERT OR IGNORE`, `ON CONFLICT`, `RETURNING`, `GLOB`,
// `lastInsertRowid` and the JSON functions. None of them is a portability
// problem and none is flagged. The `sql` TAG itself is not banned either:
// spec §6 rule 1 says fragments inside builder queries are fine anywhere;
// what is banned is a WHOLE raw statement handed to drizzle's raw-execution
// methods. And the per-site "an `OR REPLACE` conversion must name every
// column" check stays a REVIEWER rule — it is a property of the column list
// against the schema, which source text cannot see.
//
// THE ONLY UNANSWERED SITE-LEVEL ALLOWLIST is a line carrying
// `// DECISION POD-<n>` (method §4). A worker that meets a site no rule covers
// converts it in the most literal form, marks the line, and files the decision
// issue; Stage A's exit gate requires zero markers, so every decision marker is
// a filed question rather than a permanent excuse.
//
// One ANSWERED statement-shape exception also exists: drizzle's SQLite UPDATE
// builder cannot express SQLite's `OR <conflict-algorithm>` clause. A whole raw
// UPDATE carrying that clause is allowed only when its call span carries the
// permanent `UPDATE-CONFLICT STATEMENT POD-3406` token. The lint checks BOTH the
// token and the statement shape, so copying the token cannot excuse another raw
// query. {@link STORE_BOUNDARY_DECISION_MARKER} and
// {@link UPDATE_CONFLICT_STATEMENT_MARKER}.
// ---------------------------------------------------------------------------

/**
 * The directories held to rule 13. Exact, and deliberately not "everything
 * that touches SQLite": these are the places the epic converts, so a violation
 * here is unconverted code, and a violation outside here is a different
 * question with a different answer.
 */
const STORE_BOUNDARY_ROOTS: readonly string[] = [
  'apps/server/src/store/',
  'packages/sync/src/adapters/sqlite/',
  'packages/sync/src/adapters/pg/',
]

/** The one FILE outside those directories that is a repository (spec §6 rule 2). */
const STORE_BOUNDARY_FILES: ReadonlySet<string> = new Set([
  'apps/server/src/modules/operations/store.ts',
])

/**
 * The SearchIndex port — the two modules that own FTS5, by EXACT PATH.
 *
 * FTS5 stays behind the search port (spec §2.7): `MATCH` is not a builder
 * construct, the index is a virtual table drizzle has no model for, and the
 * queries are whole raw statements by nature. So these two are exempt from
 * rule 13's raw-statement clauses and are the only place rule 16 allows
 * `sql.raw` at all.
 *
 * A SET OF PATHS, NOT A GLOB, on purpose. `store/conversations/` also holds
 * `mirror.ts` and `registry.ts`, which are ordinary repositories; a
 * `conversations/**` exemption would carry them along and nobody would notice.
 * Adding a third search module is then an edit to this line, which is a
 * decision someone makes rather than one the rule absorbs.
 */
const SEARCH_INDEX_PORT: ReadonlySet<string> = new Set([
  'apps/server/src/store/conversations/index.ts',
  'apps/server/src/store/conversations/transcript-index.ts',
])

/**
 * The executor's DRIVER SEAM — the three modules that legitimately name the raw
 * handle, and the only permanent exemption from rule 12's raw-handle clauses.
 *
 * `bun-driver.ts` is the driver: its whole job is to turn the router's
 * per-statement callbacks into `prepare`/`run` on a bun:sqlite connection.
 * `driver.ts` is the interface it implements, and it imports `SqlParam` /
 * `SqlRunResult` — the parameter and result vocabulary every driver needs,
 * including the libsql one E.5 adds. `harness.ts` is the deterministic
 * interleaving harness (POD-3248): test scaffolding whose every importer is a
 * `.test.ts`, but whose filename does not say so, so the test-directory
 * exemption cannot see it. Named here rather than renamed, because renaming it
 * is the executor owner's call and not this rule's business.
 *
 * SPEC §6 RULE 2 SAYS "exactly one file (`store/executor/bun-driver.ts`)" — a
 * single line to allow rather than a package boundary to reason about. As
 * landed (POD-3248, 5dce237f3) it is three, for the reason above; the count is
 * the only part that moved, not the shape.
 *
 * `sync-drizzle.ts` IS THE FOURTH, and it is a seam rather than a holdover.
 * Stage A's converted repositories run their statements through a drizzle
 * instance built OVER the handle, and the adapter that builds it is the one
 * place that must name both sides — that is the whole point of concentrating it
 * in a single file. It cannot sit on {@link STAGE_A_UNCONVERTED} instead:
 * entries there are files a wave converts and then deletes its own line for,
 * and nothing ever converts this one. Absent from both lists it painted
 * `lint:boundaries` red on the integration branch for every wave at once
 * (POD-3394 measured it with its own changes reverted, so it predates the
 * wave). If the seam's shape changes and this module goes, this line goes with
 * it.
 *
 * `executor.ts` IS DELIBERATELY ABSENT even though it imports `SqlDatabase`
 * today. That import is `readonly legacy: SqlDatabase | undefined` — the
 * executor's legacy field, which Stage A's exit gate deletes by name (method
 * §5, Phase A exit). So it sits in {@link STAGE_A_UNCONVERTED} instead, which
 * makes the ledger's last remaining line the exit gate itself: when the field
 * goes, the ledger empties, and both halves of the gate are one check.
 */
const RAW_HANDLE_OWNERS: ReadonlySet<string> = new Set([
  'apps/server/src/store/executor/driver.ts',
  'apps/server/src/store/executor/bun-driver.ts',
  'apps/server/src/store/executor/harness.ts',
  'apps/server/src/store/executor/sync-drizzle.ts',
  // The sync package's test harness, and the SAME case as `harness.ts` above:
  // scaffolding that opens a real database, whose filename does not end in
  // `.test.ts` so the test-directory exemption cannot see it. Verified rather
  // than assumed — its 23 importers are all `.test.ts` except the two
  // `conformance.ts` suites, and those are themselves imported only by tests.
  // It is here rather than on STAGE_A_UNCONVERTED because nothing converts it:
  // a ledger entry that can never clear would block Stage A's exit gate for
  // ever (POD-3416).
  'packages/sync/src/adapters/sqlite/test-support.ts',
  // Legacy boot maintenance, deliberately on the raw boot connection before
  // the store executor exists: secure_delete/VACUUM/WAL checkpoint and the
  // pre-vault plaintext cleanup are driver-level operations no repository
  // query layer can express (POD-7252, POD-7044, POD-8457).
  'apps/server/src/store/legacy-plaintext.ts',
  'apps/server/src/store/legacy-plaintext-jobs.ts',
  'apps/server/src/store/native-login-transfer-sweep.ts',
])

/**
 * THE FILES ALLOWED TO OPEN A TRANSACTION — rule 16's exemption, spec §6 rule 22.
 *
 * A driver IS the transaction port's implementation, so
 * `client.transaction("write")` inside a `DriverSession.begin` is the rule being
 * OBEYED, not broken. Without this list rule 16 flags the one site that must
 * make the call, which is what POD-3342 spotted.
 *
 * BY NAME, NEVER BY DIRECTORY, and that is the whole design. `store/executor/`
 * also holds the scheduler and the executor itself, and neither may ever open a
 * raw transaction — a directory exemption would stop the rule watching the two
 * files it most needs to watch. Same shape as {@link RAW_HANDLE_OWNERS} above,
 * and for the same reason: a list is honest about being a list. Exempting by
 * SYMBOL — "only inside a `DriverSession.begin`" — is the theoretically right
 * answer and is refused on checkability, because it needs the callee's declaring
 * type and a name-matching scan cannot carry that (POD-3257).
 *
 * `bun-driver.ts` IS LISTED THOUGH IT DOES NOT TRIP THE RULE TODAY, and that is
 * deliberate rather than padding. It escapes only because bun:sqlite's
 * `BEGIN IMMEDIATE` is a raw statement rather than a `client.transaction()`
 * call — luck, not design. Listing it now means E.5's real libsql driver adds
 * itself to a list that already says what the list is for, instead of
 * discovering the rule on its first day.
 *
 * `packages/sync/src/adapters/sqlite/test-support.ts` is the test composition
 * of the same port: `createTestSyncQueries` implements `createOrJoinTransaction`
 * with drizzle's `transaction` (immediate, nested as savepoints). That call is
 * the port being obeyed for in-memory sync tests, the same role bun-driver has
 * in production. Named, not a `adapters/sqlite/**` glob — `sync-repository.ts`
 * beside it must stay covered.
 *
 * THE SPIKE GETS NO BLANKET EXEMPTION (spec §6 rule 22). Its driver is named
 * here like any other driver; `run-proofs.ts` is named because it drives raw
 * transactions DELIBERATELY — the probes measuring the server's idle budget and
 * whether a raw batch is atomic have to go around the port, since going through
 * it would answer their own question. The directory around them stays covered.
 */
/**
 * The daemon database's folder (POD-7685) is a persistence layer of its own, with its own
 * transaction port: `DaemonDatabase.transaction` in `open.ts` issues `BEGIN IMMEDIATE` and
 * joins nested calls. Inside the folder `db.transaction(` is that port, not drizzle's.
 */
const DAEMON_DATABASE_ROOT = 'apps/daemon/src/db/'

const TRANSACTION_OPENERS: ReadonlySet<string> = new Set([
  'apps/server/src/store/executor/bun-driver.ts',
  'apps/server/src/store/spike/turso-append/libsql-driver.ts',
  'apps/server/src/store/spike/turso-append/run-proofs.ts',
  'packages/sync/src/adapters/sqlite/test-support.ts',
])

/** The runtime's SQLite shim: the raw handle, by any subpath spelling. */
const RUNTIME_SQLITE_SPECIFIER = /^@podium\/runtime\/sqlite(?:\/|$)/

/** drizzle, by any subpath spelling (`drizzle-orm`, `drizzle-orm/sqlite-core`, …). */
const DRIZZLE_SPECIFIER = /^drizzle-orm(?:\/|$)/

/**
 * The one allowlist token (method §4). Checked against the RAW source line, not
 * the comment-stripped one, because it IS a comment.
 */
const STORE_BOUNDARY_DECISION_MARKER = /\/\/\s*DECISION POD-\d+/

/**
 * Rule 1's one permanent whole-statement builder-gap token (POD-3406).
 *
 * This is deliberately not a `DECISION` marker: the policy is answered and
 * Stage A's exit gate counts unanswered markers to zero. The statement still
 * has to match {@link UPDATE_CONFLICT_SQL}; the token alone grants nothing.
 */
const UPDATE_CONFLICT_STATEMENT_MARKER = /^\s*\/\/\s*UPDATE-CONFLICT STATEMENT POD-3406\b/

/** `.prepare(` — a prepared statement is a raw handle by definition. */
// THE DISCRIMINATOR IS THE ARGUMENT, not the method — the same rule rule 1 uses
// for `.all(sql`…`)` two definitions down. A raw connection prepare ALWAYS takes
// the SQL: `database.prepare('SELECT …')`. Drizzle's builder prepare takes
// NOTHING: `db.insert(t).values({…}).prepare()`. Matching `.prepare(` lexically
// flagged the second, which is the FIX for POD-3419's row-loop cost — a hoisted
// prepared statement is the thing that removes 98% of the per-call builder
// overhead, so the rule was refusing the remedy. POD-3419 reported it rather than
// marking it or moving the code, which is why this is a rule fix and not an
// exemption. Verified: the empty-paren form appears in exactly one file in the
// tree, and every raw prepare opens with a quote or a template.
const PREPARE_CALL = /\.\s*prepare\s*\(\s*[^)\s]/

/**
 * A WHOLE raw statement handed to one of drizzle's four raw-execution methods.
 *
 * The discriminator is the ARGUMENT, not the method: `db.all(sql`SELECT …`)`
 * is a raw statement wearing a builder's clothes, while `.where(sql`…`)` is a
 * fragment inside a builder query and is explicitly allowed (spec §6 rule 1).
 * So the pattern requires the `sql` tag to open the argument list.
 */
// `(?:<[^<>()]*>)?` IS NOT DECORATION: `db.all<{ site: string }>(sql`…`)` is the
// same banned call with a type argument, and without this the rule reads straight
// past it. Found by defeat-testing the four spellings rather than by review
// (POD-3404); only the bare one was caught.
const RAW_EXECUTION_CALL = /\.\s*(all|get|run|values)\s*(?:<[^<>()]*>)?\s*\(\s*sql\s*`/

/**
 * The SQLite UPDATE conflict clause drizzle's update builder cannot express.
 * All five algorithms are one grammar feature and therefore one policy; the
 * two current sites use IGNORE. Anchoring at the template body's first token
 * prevents a later `UPDATE OR ...` fragment from laundering another statement.
 */
const UPDATE_CONFLICT_SQL = /^\s*UPDATE\s+OR\s+(?:ROLLBACK|ABORT|FAIL|IGNORE|REPLACE)\b/i

/**
 * Constructs banned INSIDE a `sql` template body. Each belongs to the driver or
 * to the migrations, and none of the three survives a remote connection as
 * written: `PRAGMA` is a parse error on Turso for `busy_timeout`,
 * `journal_mode` and `wal_checkpoint` (measured, POD-3251), `sqlite_master` is
 * schema introspection the migrations own, and `ATTACH` names a second local
 * file that does not exist at the other end of a network.
 */
const DRIVER_ONLY_SQL = /\b(PRAGMA|sqlite_master|sqlite_schema|ATTACH)\b/i

/** drizzle's own transaction method, on any receiver. */
const DRIZZLE_TRANSACTION_CALL = /\b[A-Za-z_$][\w$]*\s*\.\s*transaction\s*\(/

/** `sql.raw(` — the one drizzle construct that splices a value in UNBOUND. */
const SQL_RAW_CALL = /\bsql\s*\.\s*raw\s*\(/

/**
 * A string literal written down IN FULL and nothing else: a quoted string, or a
 * template with no `${…}` hole. Anchored at BOTH ends, because the whole point
 * is that the argument is exhaustively readable — `'a' + b` opens with a
 * literal and is not one.
 */
const SQL_RAW_STRING_LITERAL =
  /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\$]|\\.|\$(?!\{))*`)$/

/** Where drizzle may be imported (spec §6 rule 2). */
const DRIZZLE_IMPORT_ROOTS: readonly string[] = [
  'apps/server/src/store/',
  'apps/server/src/migrations/',
  'packages/sync/src/adapters/sqlite/',
  'packages/sync/src/adapters/pg/',
  // The shared identity package defines its tables and its own statements for
  // both the server's SQLite store and the cloud's Postgres (POD-6744).
  'packages/identity/src/',
  // The daemon's own database (POD-7685): its schema, migrator and access layer.
  // `scripts/audit-daemon-db.ts` keeps drizzle out of the rest of apps/daemon.
  DAEMON_DATABASE_ROOT,
]

/** Sync's schema/query compilers are persistence; their routers and siblings are not. */
const DRIZZLE_PERSISTENCE_FILES = new Set([
  'apps/server/src/sync/collection-sql.ts',
  'apps/server/src/sync/row-records.ts',
  'apps/server/src/sync/record-sources.ts',
  'apps/server/src/sync/workspace-capture.ts',
  'apps/server/src/sync/capture-pg.ts',
  'apps/server/src/sync/asking-pg.ts',
])

/**
 * STAGE A's CONVERSION LEDGER — the repository files that still hold a raw
 * SQLite handle, one exact path per line, and the whole reason this family can
 * be armed BEFORE the conversion instead of after it.
 *
 * WHY IT EXISTS. Rule 13 is the completeness proof for Stage A (method §2,
 * first row), and a proof that is only switched on once the work is finished
 * proves nothing while the work is happening: forty agents convert forty files
 * in parallel over several waves, and the question each of them has to be able
 * to answer is "is MY file done", which a rule that runs nowhere cannot answer.
 * Armed with no ledger it would instead paint `bun run lint:boundaries` — the
 * BLOCKING CI step (ci.yml) and Phase 0's own exit gate — red for every worker
 * on the integration branch until the last wave lands.
 *
 * WHAT IT IS NOT. It is not an allowlist of VIOLATIONS, and it does not
 * weaken the "the only unanswered allowlist is `// DECISION POD-<n>`" rule
 * (method §4), which is about SITES. It is the Stage A worklist expressed as code: a file
 * in it is not yet converted and is checked by rules 14-16 and by rule 13's
 * `sql`-body clause but not by rule 13's raw-handle clauses; a file out of it
 * is held to the whole family. Nothing here excuses a construct — it names a
 * FILE that has not been started.
 *
 * WHY IT CANNOT ROT, which is the property that matters. Two checks in
 * {@link checkStoreBoundaryLedger} make the ledger monotone:
 *   - a listed file that no longer has a raw-handle violation FAILS. So the
 *     agent that converts `store/issues.ts` cannot leave its line behind; the
 *     build tells it to delete the line in the same commit. Slack cannot
 *     accumulate, which is how the count is trustworthy as a progress measure.
 *   - a listed file that does not exist FAILS, so a rename cannot silently
 *     turn an entry into a permanent no-op.
 * There are no COUNTS here, only paths, precisely so that a partial conversion
 * cannot be recorded as progress: a file is unconverted until it holds no raw
 * handle at all.
 *
 * STAGE A IS COMPLETE WHEN THIS ARRAY IS EMPTY. That is the gate, it is one
 * `length === 0`, and it is what {@link checkStoreBoundaryLedger} reports.
 *
 * DERIVED, NOT HAND-WRITTEN (2026-09-03, at POD-3252): the initial contents are
 * exactly the files rule 13 flagged on the branch tip, printed by the rule
 * itself. A hand-built list would have been a second opinion about which files
 * are unconverted, and the rule's opinion is the one that gates.
 */
export const STAGE_A_UNCONVERTED: readonly string[] = []

export type FlipUndeletedEntry = Readonly<{
  file: string
  construct: string
  issue: `POD-${number}`
  target: Readonly<{ kind: 'whole-file' }> | Readonly<{ kind: 'code'; pattern: RegExp }>
}>

/**
 * B1's DELETION LEDGER — transitional constructs that must not survive the
 * asynchronous flip, each tied to the issue that owns its removal.
 *
 * This is the same two-sided ratchet as {@link STAGE_A_UNCONVERTED}. A surviving
 * construct is truthful unfinished work and stays quiet while B1 is underway;
 * an entry whose construct (or whole file) is already gone FAILS, forcing the
 * entry to leave in the same change. That prevents the list from quietly
 * claiming work remains after it was done. B1 IS COMPLETE ONLY WHEN THIS ARRAY
 * IS EMPTY: a non-empty ledger is the phase's exit-gate evidence that deletion
 * work remains, not an allowlist and not documentation.
 *
 * Patterns run over comment-stripped source. A comment that remembers a deleted
 * symbol is not the transitional machinery itself and must never keep an entry
 * looking live.
 */
export const FLIP_UNDELETED: readonly FlipUndeletedEntry[] = []

const inStoreBoundary = (file: string): boolean =>
  STORE_BOUNDARY_FILES.has(file) || STORE_BOUNDARY_ROOTS.some((root) => file.startsWith(root))

/**
 * Lines carrying the one allowlist token. Read off the RAW source, because the
 * marker IS a comment and {@link stripComments} has already blanked it by the
 * time a rule looks at a line.
 */
function decisionMarkedLines(source: string): ReadonlySet<number> {
  const marked = new Set<number>()
  source.split('\n').forEach((line, i) => {
    if (STORE_BOUNDARY_DECISION_MARKER.test(line)) marked.add(i + 1)
  })
  return marked
}

function unwrapTransparentExpression(expression: ts.Expression): ts.Expression {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function isThisDb(expression: ts.Expression): boolean {
  const current = unwrapTransparentExpression(expression)
  return (
    ts.isPropertyAccessExpression(current) &&
    current.expression.kind === ts.SyntaxKind.ThisKeyword &&
    current.name.text === 'db'
  )
}

/**
 * Rule 17 — a repository must resolve `this.db` at the statement, never capture
 * it in a local.
 *
 * THIS GUARDS NOTHING TODAY. Repository `db` getters currently return one fixed
 * instance, so `const db = this.db` and a later `this.db` are equivalent. B1
 * changes the getter to `currentTx() ?? this.rootDb`, evaluated on EVERY access.
 * A captured local then remembers an old answer across an await that opens or
 * leaves a transaction span. The types stay identical and no exception is
 * raised; the write simply reaches the wrong connection and can survive the
 * rollback around it. The rule is armed now so the pattern cannot spread before
 * the semantic flip makes it dangerous.
 *
 * This is syntax-aware rather than a grep. Comments are stripped, and only a
 * variable whose WHOLE initializer is `this.db` (modulo parentheses/type
 * wrappers) is a capture. `const row = this.db\n  .select()...` initializes the
 * local with the query RESULT, so its initializer is a call expression and is
 * deliberately allowed.
 */
export function checkRepositoryDbCapture(file: string, source: string): Violation[] {
  if (!inStoreBoundary(file) || isTestFile(file) || !source.includes('this.db')) return []
  const code = stripComments(source)
  const sourceFile = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const violations: Violation[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isThisDb(node.initializer)
    ) {
      const line =
        sourceFile.getLineAndCharacterOfPosition(node.initializer.getStart(sourceFile)).line + 1
      violations.push({
        file,
        specifier: node.name.text,
        rule: 'repository-db-capture',
        message: `${file}:${line}: local \`${node.name.text}\` captures \`this.db\` once. This is harmless only while the getter returns one fixed instance; at B1 it resolves the enclosing transaction on every access, so a captured copy can silently use a stale connection across an await and let a write survive the surrounding rollback. Chain the statement directly from \`this.db\` instead (POD-3221 B1).`,
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return violations
}

function sqlTaggedTemplate(expression: ts.Expression): ts.TaggedTemplateExpression | null {
  let current = unwrapTransparentExpression(expression)
  while (
    ts.isCallExpression(current) &&
    ts.isPropertyAccessExpression(current.expression) &&
    (current.expression.name.text === 'as' || current.expression.name.text === 'mapWith')
  ) {
    current = unwrapTransparentExpression(current.expression.expression)
  }
  return ts.isTaggedTemplateExpression(current) &&
    ts.isIdentifier(current.tag) &&
    current.tag.text === 'sql'
    ? current
    : null
}

function directTemplateExpressions(template: ts.TemplateLiteral): readonly ts.Expression[] {
  return ts.isNoSubstitutionTemplateLiteral(template)
    ? []
    : template.templateSpans.map((span) => span.expression)
}

function directColumnReference(
  expression: ts.Expression,
): { table: string; column: string; node: ts.PropertyAccessExpression } | null {
  const current = unwrapTransparentExpression(expression)
  if (!ts.isPropertyAccessExpression(current)) return null
  const table = unwrapTransparentExpression(current.expression)
  return ts.isIdentifier(table)
    ? { table: table.text, column: current.name.text, node: current }
    : null
}

/**
 * Rule 19 — a hand-written projection fragment with its own FROM must spell an
 * outer identifier explicitly.
 *
 * drizzle's single-table `buildSelection` rewrites every TOP-LEVEL Column chunk
 * in a projected SQL fragment to a bare identifier. Inside the fragment's own
 * FROM scope that bare name binds to the inner table first. Adding a same-named
 * inner column can therefore change a correct count to zero without changing
 * this query and without producing an error.
 *
 * The check follows locally named projection objects and fragments, because
 * both real sites use those readable shapes. It deliberately inspects only the
 * fragment selected by `.select(...)`: a fragment in WHERE is rendered by a
 * different drizzle path, and a fragment composed one level inside another is
 * not a top-level Column chunk. Standalone identifiers interpolated into the
 * fragment are its inner drizzle tables; their columns are safe. A Column from
 * any other table is an outer reference and must instead be expressed through
 * `sql.identifier`, which is not a Column chunk and survives the rewrite.
 */
export function checkProjectionSqlIdentifiers(file: string, source: string): Violation[] {
  if (!inStoreBoundary(file) || isTestFile(file)) return []
  if (!source.includes('sql') || !/\bFROM\b/i.test(source)) return []

  const code = stripComments(source)
  const sourceFile = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const declarations = new Map<string, ts.Expression>()
  const tableBindings = new Set<string>()
  const selectedFragments = new Map<number, ts.TaggedTemplateExpression>()

  const collectBindings = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(?:^|\/)(?:schema|server-tables)$/.test(node.moduleSpecifier.text) &&
      node.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        if (!element.isTypeOnly) tableBindings.add(element.name.text)
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      declarations.set(node.name.text, node.initializer)
      const initializer = unwrapTransparentExpression(node.initializer)
      if (
        ts.isCallExpression(initializer) &&
        ts.isIdentifier(initializer.expression) &&
        ['alias', 'sqliteTable', 'sqliteView'].includes(initializer.expression.text)
      ) {
        tableBindings.add(node.name.text)
      }
    }
    ts.forEachChild(node, collectBindings)
  }
  collectBindings(sourceFile)

  const collectProjection = (expression: ts.Expression, seen: ReadonlySet<string>): void => {
    const current = unwrapTransparentExpression(expression)
    const fragment = sqlTaggedTemplate(current)
    if (fragment !== null) {
      selectedFragments.set(fragment.getStart(sourceFile), fragment)
      return
    }
    if (ts.isIdentifier(current)) {
      if (seen.has(current.text)) return
      const initializer = declarations.get(current.text)
      if (initializer === undefined) return
      collectProjection(initializer, new Set([...seen, current.text]))
      return
    }
    if (!ts.isObjectLiteralExpression(current)) return
    for (const property of current.properties) {
      if (ts.isPropertyAssignment(property)) collectProjection(property.initializer, seen)
      else if (ts.isShorthandPropertyAssignment(property)) collectProjection(property.name, seen)
      else if (ts.isSpreadAssignment(property)) collectProjection(property.expression, seen)
    }
  }

  const collectSelects = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'select' &&
      node.arguments.length === 1
    ) {
      collectProjection(node.arguments[0] as ts.Expression, new Set())
    }
    ts.forEachChild(node, collectSelects)
  }
  collectSelects(sourceFile)

  const violations: Violation[] = []
  for (const fragment of selectedFragments.values()) {
    const literalText = fragment.template.getText(sourceFile)
    if (!/\bFROM\b/i.test(literalText)) continue
    const expressions = directTemplateExpressions(fragment.template)
    const innerTables = new Set(
      expressions.flatMap((expression) => {
        const current = unwrapTransparentExpression(expression)
        return ts.isIdentifier(current) && tableBindings.has(current.text) ? [current.text] : []
      }),
    )
    for (const expression of expressions) {
      const column = directColumnReference(expression)
      if (column === null || !tableBindings.has(column.table) || innerTables.has(column.table))
        continue
      const line =
        sourceFile.getLineAndCharacterOfPosition(column.node.getStart(sourceFile)).line + 1
      const specifier = `${column.table}.${column.column}`
      violations.push({
        file,
        specifier,
        rule: 'projection-sql-identifier',
        message: `${file}:${line}: projected hand-written SQL has its own FROM but interpolates outer column \`${specifier}\` as a Column. drizzle emits that identifier bare in a join-free query, so an inner table with a same-named \`${column.column}\` column silently captures it. Spell the outer table and column with \`sql.identifier\` (POD-3221 spec §6 rule 36b).`,
      })
    }
  }
  return violations
}

/**
 * The bodies of `sql` tagged templates, so that a rule can read what a
 * statement SAYS rather than only which module it came from — the brief's
 * "scans template bodies, not only import lines".
 *
 * `${…}` holes are dropped rather than kept: an interpolation is a bound
 * parameter or a column reference, never the `PRAGMA` keyword, and keeping the
 * text inside them would read a neighbouring identifier as part of the
 * statement. Nesting is counted so a hole containing its own template (a
 * fragment built from a fragment, which the epic's batching work produces)
 * closes at the right brace.
 */
/**
 * The text between `code[open]` (an open paren) and its matching close paren,
 * or null when the parens do not balance before the end of the file. Brackets
 * and braces are counted too, so an argument containing `f(x[y(1)])` closes
 * where a paren-only counter would already have stopped.
 */
function balancedArgument(code: string, open: number): string | null {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    const ch = code[i]
    // Quotes and template bodies are data, not delimiters: a `)` inside a SQL
    // string or a `(` inside a template must not close or open the call.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      for (i += 1; i < code.length; i++) {
        if (code[i] === '\\') i++
        else if (code[i] === quote) break
      }
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return code.slice(open + 1, i)
    }
  }
  return null
}

export function sqlTemplateBodies(source: string): { body: string; line: number }[] {
  const code = stripComments(source)
  const bodies: { body: string; line: number }[] = []
  const opener = /\bsql\s*`/g
  let m: RegExpExecArray | null = opener.exec(code)
  while (m !== null) {
    const start = m.index + m[0].length
    let i = start
    let body = ''
    let closed = false
    while (i < code.length) {
      const ch = code[i]
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') {
        closed = true
        break
      }
      if (ch === '$' && code[i + 1] === '{') {
        let depth = 1
        i += 2
        while (i < code.length && depth > 0) {
          if (code[i] === '{') depth++
          else if (code[i] === '}') depth--
          i++
        }
        body += ' '
        continue
      }
      body += ch
      i++
    }
    // An unterminated template means the scanner lost the thread; reporting the
    // fragment it did read would be a guess, so it is dropped and the next
    // opener is searched for after the one that failed.
    if (closed) bodies.push({ body, line: code.slice(0, m.index).split('\n').length })
    opener.lastIndex = closed ? i + 1 : m.index + m[0].length
    m = opener.exec(code)
  }
  return bodies
}

/** Rule 13's raw-handle clauses, WITHOUT the Stage A ledger applied. */
function rawHandleViolations(file: string, source: string): Violation[] {
  const violations: Violation[] = []
  const marked = decisionMarkedLines(source)
  const lines = stripComments(source).split('\n')
  const add = (line: number, specifier: string, why: string): void => {
    if (marked.has(line)) return
    violations.push({
      file,
      specifier,
      rule: 'store-raw-handle',
      message: `${file}:${line}: ${why} The repositories run on the executor's query layer, not on a connection: what is banned here is what a remote connection cannot rely on, or what belongs to the driver and the migrations alone (POD-3221 spec §2.7, §6 rules 1-2). If no rule covers this site, convert it literally, mark the line \`// DECISION POD-<n>\` and file the decision issue (method §4).`,
    })
  }
  for (const ref of extractImports(source)) {
    if (!RUNTIME_SQLITE_SPECIFIER.test(ref.specifier)) continue
    // Type-only counts. `import type { SqlDatabase }` is a repository still
    // NAMING the raw handle in its own signature, which is exactly the field
    // Stage A's exit gate deletes; erasure at build time is not the point.
    const line = lines.findIndex((l) => l.includes(ref.specifier)) + 1
    add(line || 1, ref.specifier, `imports '${ref.specifier}' — the raw SQLite handle.`)
  }
  // MATCHED OVER THE WHOLE SOURCE, NOT PER LINE. Both patterns already allow
  // `\s*` between their tokens, and `\s` spans newlines — but testing them one
  // line at a time threw that away, so biome wrapping a long call across two
  // lines made the rule see nothing:
  //
  //     this.db.run(            <- `.run(` ends the line, `sql` starts the next
  //       sql`UPDATE OR IGNORE …`,
  //     )
  //
  // POD-3395 found two such sites reporting clean and marked them anyway rather
  // than take the free pass. A ban that a formatter can switch off is not a ban.
  // The line reported is where the CALL STARTS, which is also the line a
  // `// DECISION` marker has to sit on for `marked` to exempt it.
  const stripped = lines.join('\n')
  const lineAt = (index: number): number => stripped.slice(0, index).split('\n').length
  for (const m of stripped.matchAll(new RegExp(PREPARE_CALL.source, 'g'))) {
    add(lineAt(m.index ?? 0), '.prepare(', 'prepares a statement on a raw connection.')
  }
  // A MARKER ANYWHERE IN THE STATEMENT'S LINE SPAN COVERS IT [POD-3393].
  //
  // These rules report the line the CALL STARTS on, and `marked` is keyed by
  // line. A statement too long for one line cannot carry a trailing marker
  // there: biome moves a trailing `// DECISION …` off `this.db.run(` and onto a
  // line INSIDE the call. POD-3403's site is ten lines of SQL and hits exactly
  // that, so the marker's line and the reported line can never be equal. The
  // only remaining way to silence the rule would be to hoist the statement into
  // a variable so `.run(statement)` stops matching — which silences the BAN and
  // lets the ledger call the file converted when it is not.
  const spanLines = (start: number): readonly [number, number] => {
    let depth = 0
    let i = start
    for (; i < stripped.length; i++) {
      const ch = stripped[i]
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) break
      }
    }
    return [lineAt(start), lineAt(Math.min(i, stripped.length - 1))]
  }
  const spanIsDecisionMarked = (start: number): boolean => {
    const [from, to] = spanLines(start)
    for (let line = from; line <= to; line++) if (marked.has(line)) return true
    return false
  }
  const sourceLines = source.split('\n')
  const spanHasUpdateConflictMarker = (start: number): boolean => {
    const [from, to] = spanLines(start)
    for (let line = from; line <= to; line++) {
      if (UPDATE_CONFLICT_STATEMENT_MARKER.test(sourceLines[line - 1] ?? '')) return true
    }
    return false
  }
  const constant = CONSTANT_IDENTIFIER_STATEMENTS.get(file)
  const spanHasConstantToken = (start: number): boolean => {
    if (constant === undefined) return false
    const [from, to] = spanLines(start)
    for (let line = from; line <= to; line++) {
      if ((sourceLines[line - 1] ?? '').includes(constant.token)) return true
    }
    return false
  }
  for (const m of stripped.matchAll(new RegExp(RAW_EXECUTION_CALL.source, 'g'))) {
    const start = m.index ?? 0
    const at = lineAt(start)
    if (spanIsDecisionMarked(start)) continue
    if (spanHasConstantToken(start)) continue
    const statementBody = stripped.slice(start + m[0].length)
    if (UPDATE_CONFLICT_SQL.test(statementBody) && spanHasUpdateConflictMarker(start)) continue
    add(
      at,
      `.${m[1]}(sql\`…\`)`,
      `hands a WHOLE raw statement to drizzle's \`.${m[1]}()\`. A \`sql\` fragment inside a builder query is fine; a whole statement belongs behind the search port unless it is an \`UPDATE OR <conflict-algorithm>\` carrying the \`UPDATE-CONFLICT STATEMENT POD-3406\` token.`,
    )
  }
  return violations
}

// ---------------------------------------------------------------------------
// Cache-owning tables — a writer outside the owner must ANNOUNCE (POD-3362).
//
// WHAT THIS FIXES, stated as the two claims it separates. POD-3247 replaced a
// `prepare` wrapper that recognised writes by reading SQL text with an
// announcement the store makes (`store/table-writes.ts`). The SEAM works when
// it is called — `store/repos-read-cost.test.ts` drives it with no repository
// involved, and replacing the callback with a no-op fails both of its tests.
// The GUARANTEE did not follow: `TableWrites.wrote()` is a call a writer makes
// or does not make, and until this rule nothing in the tree read the writer's
// source to ask. POD-3292 found the gap; the same test file proves it, at the
// pre-announcement assertion that a bypassing write serves a STALE read.
//
// So the failure this rule refuses is precise: a future write to `repos` or
// `repo_prefixes` from outside `ReposRepository` — the shape every statement
// the async query layer runs through an executor has — that omits the
// announcement, after which `listRepos()` serves rows the write already made
// wrong, indefinitely and silently. That bug reached a live instance once
// already (POD-1638, the boot machine-identity upgrade).
//
// THE OWNER IS EXEMPT BECAUSE IT IS GUARDED HARDER, not because it is trusted.
// `apps/server/src/store/repos.ts` has its own source scan in
// `apps/server/src/store-repos-registry-cache-writers.test.ts`, which requires
// the OPPOSITE ordering: inside the class the invalidation goes BEFORE the
// write (and with no cached read in between), because a read taken in the
// window between write and drop re-holds the stale rows. Outside the class the
// announcement goes AFTER the write, for the same reason read from the other
// side: announcing first leaves the write itself inside the window. Two
// directions, one window; this rule checks the outside one.
//
// WHAT IT CANNOT SEE, said rather than left to be discovered. It reads source
// text, not types and not execution order:
//   - a write whose table name arrives through a variable or a `${…}` hole is
//     invisible, as is a `wrote(table)` whose argument is not a literal;
//   - a branch that skips the announcement at runtime reads as announced here;
//   - `.wrote(` is matched on any receiver, so a same-named method on some
//     other object would satisfy it. Resolving the declaring TYPE is the
//     theoretically right answer and is refused on checkability for the reason
//     this file has already recorded twice (POD-3257, and {@link
//     TRANSACTION_OPENERS}): a name-matching scan cannot carry a type.
// The ceiling is real and the rule is still worth having, because the failure
// it is written for is the ORDINARY one — a new writer that never thought
// about a cache at all, spelled the way every other writer in the store is.
//
// ITS CORRECT COUNT ON THIS TREE IS ZERO, which is the condition under which a
// green means nothing. `scripts/check-boundaries.test.ts` therefore drives it
// against a forgetting writer in each spelling it claims to catch; a rule whose
// only evidence is a clean tree has proven that it ran, not that it works.
// ---------------------------------------------------------------------------

/**
 * The tables a repository holds a CACHED READ of, each with the file that owns
 * that cache and the schema symbol drizzle writes it through.
 *
 * A MAP, NOT A DIRECTORY OR A HEURISTIC. There is no way to detect from source
 * that a table has a cache over it — the cache is a private field and the
 * subscription is a loop over string names. So the set is declared, one line
 * per table, and adding a cache means adding the line. That is the honest
 * shape: the rule fails closed for what is listed and is silent about what is
 * not, rather than pretending to a completeness it cannot have.
 *
 * `repos` and `repo_prefixes` are the two POD-3247's constructor subscribes to
 * (`store/repos.ts`, `for (const table of ['repos', 'repo_prefixes'])`).
 */
const CACHE_OWNED_TABLES: ReadonlyMap<string, { owner: string; schemaSymbol: string }> = new Map([
  ['repos', { owner: 'apps/server/src/store/repos.ts', schemaSymbol: 'repos' }],
  ['repo_prefixes', { owner: 'apps/server/src/store/repos.ts', schemaSymbol: 'repoPrefixes' }],
])

/**
 * Boot-time schema and data movement, exempt as a TREE.
 *
 * The migrations write both tables and are exempt for a reason the writers-test
 * already states: they run before the repository serves its first read, so
 * there is no held read to go stale. This is the one place a directory
 * exemption is right rather than lazy — every file under it runs at that phase
 * by definition, which is not true of `store/executor/`.
 */
const CACHE_ANNOUNCEMENT_EXEMPT_ROOTS: readonly string[] = ['apps/server/src/migrations/']

/** `<anything>.wrote(<args>)` — the announcement, on any receiver. */
const TABLE_WRITES_ANNOUNCEMENT = /\.\s*wrote\s*\(/g

/** A string literal written out in full, the only spelling of a table name this rule reads. */
const QUOTED_TABLE_NAME = /'([^'\\]*)'|"([^"\\]*)"|`([^`\\$]*)`/g

/** Offsets of the announcements naming `table`, in the comment-stripped source. */
function announcementOffsets(code: string, table: string): number[] {
  const offsets: number[] = []
  TABLE_WRITES_ANNOUNCEMENT.lastIndex = 0
  let call: RegExpExecArray | null = TABLE_WRITES_ANNOUNCEMENT.exec(code)
  while (call !== null) {
    const args = balancedArgument(code, call.index + call[0].length - 1)
    if (args !== null) {
      QUOTED_TABLE_NAME.lastIndex = 0
      let name: RegExpExecArray | null = QUOTED_TABLE_NAME.exec(args)
      while (name !== null) {
        if ((name[1] ?? name[2] ?? name[3]) === table) {
          offsets.push(call.index)
          break
        }
        name = QUOTED_TABLE_NAME.exec(args)
      }
    }
    call = TABLE_WRITES_ANNOUNCEMENT.exec(code)
  }
  return offsets
}

/**
 * Offsets of the WRITES to `table`, in both spellings a converted store has.
 *
 * TWO SPELLINGS, BECAUSE THE EPIC HAS TWO. A Stage A repository issues the
 * statement as SQL text (`INSERT OR IGNORE INTO repos …`); a converted one
 * writes through drizzle's builder (`db.update(repos)`), where the table is a
 * schema SYMBOL and the string never appears. A rule that read only one of them
 * would go quiet at exactly the conversion this epic is performing — which is
 * the moment it most needs to be loud.
 *
 * The SQL clause matches the verb and the table together. `repos` and
 * `repo_prefixes` are ordinary English words that appear in this repository's
 * prose and in its string-literal documentation tables, so a bare name match
 * would be noise; requiring `INSERT INTO`/`UPDATE`/`DELETE FROM` in front makes
 * a hit a statement rather than a mention.
 */
function tableWriteSites(code: string, table: string, schemaSymbol: string): number[] {
  const quote = String.raw`["'\[\`]?`
  const patterns = [
    new RegExp(String.raw`\b(?:INSERT|REPLACE)\s+(?:OR\s+\w+\s+)?INTO\s+${quote}${table}\b`, 'gi'),
    new RegExp(String.raw`\bUPDATE\s+(?:OR\s+\w+\s+)?${quote}${table}\b`, 'gi'),
    new RegExp(String.raw`\bDELETE\s+FROM\s+${quote}${table}\b`, 'gi'),
    // The builder form. An optional `<ns>.` prefix covers `schema.repos`, the
    // namespace-import spelling the migrations' schema is read through.
    new RegExp(
      String.raw`\.\s*(?:insert|update|delete)\s*\(\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?${schemaSymbol}\s*[,)]`,
      'g',
    ),
  ]
  const offsets: number[] = []
  for (const pattern of patterns) {
    let hit: RegExpExecArray | null = pattern.exec(code)
    while (hit !== null) {
      offsets.push(hit.index)
      hit = pattern.exec(code)
    }
  }
  return offsets.sort((a, b) => a - b)
}

/**
 * Rule POD-3362 — a write to a cache-owning table, from outside the file that
 * owns the cache, must be followed by the store's per-table announcement.
 */
export function checkCacheTableAnnouncement(file: string, source: string): Violation[] {
  if (!file.startsWith('apps/') && !file.startsWith('packages/')) return []
  if (isTestFile(file)) return []
  if (CACHE_ANNOUNCEMENT_EXEMPT_ROOTS.some((root) => file.startsWith(root))) return []
  const code = stripComments(source)
  const marked = decisionMarkedLines(source)
  const lineOf = (offset: number): number => code.slice(0, offset).split('\n').length
  const violations: Violation[] = []
  for (const [table, { owner, schemaSymbol }] of CACHE_OWNED_TABLES) {
    if (file === owner) continue
    const writes = tableWriteSites(code, table, schemaSymbol)
    if (writes.length === 0) continue
    const last = writes[writes.length - 1] as number
    if (announcementOffsets(code, table).some((offset) => offset > last)) continue
    if (marked.has(lineOf(last))) continue
    const announced = announcementOffsets(code, table).length > 0
    violations.push({
      file,
      specifier: table,
      rule: 'cache-table-announcement',
      message: `${file}:${lineOf(last)}: writes \`${table}\` from outside ${owner}, which holds a cached read of it, ${announced ? `and every \`.wrote('${table}')\` in this file comes BEFORE that write — a read taken in the window between the write and the announcement re-holds rows the write already made wrong.` : `and never announces it. \`listRepos()\` would keep serving the pre-write rows indefinitely; that exact bug reached a live instance once (POD-1638).`} Raise the store's per-table announcement AFTER the write — \`store.tableWrites.wrote('${table}')\` (POD-3247, \`store/table-writes.ts\`). If no rule covers this site, mark the line \`// DECISION POD-<n>\` and file the decision issue (method §4).`,
    })
  }
  return violations
}

/**
 * Rule 13 — no raw handles, and no driver-only construct in a `sql` body, over
 * the store directories, the operations store and the sync SQLite adapter.
 */
/**
 * STAGE A'S AMENDED EXIT GATE (R2 coordinator decision, 2026-09-05).
 *
 * The original gate was "STAGE_A_UNCONVERTED is empty", which the V3 review
 * (H1) showed is unreachable while Stage A owns it: converted repositories
 * still execute on the raw handle through `clientOverWrapper` until B1 rebinds
 * `syncQueries`, so deleting the probe or the executor's `legacy` field early
 * takes the probe's consumers to zero and reddens three query-count tests.
 *
 * The gate is now: every surviving ledger entry must ALSO be in
 * {@link FLIP_UNDELETED}, i.e. it is a deletion B1 already owns. The obligation
 * moves rather than being waived, and this check is what stops it being waived
 * by accident — a Stage A entry that B1 does not own fails here.
 */
export function checkStageAExitOwnership(): Violation[] {
  const flipOwned = new Set(FLIP_UNDELETED.map((entry) => entry.file))
  return STAGE_A_UNCONVERTED.filter((file) => !flipOwned.has(file)).map((file) => ({
    file,
    specifier: file,
    rule: 'store-boundary-ledger',
    message: `${file}: still in STAGE_A_UNCONVERTED but NOT in FLIP_UNDELETED. Stage A's exit gate allows a surviving ledger entry only when B1 already owns its deletion. Either convert this file now, or add it to FLIP_UNDELETED with the issue that deletes it (POD-3221 spec §, R2 amendment).`,
  }))
}

export function checkStoreRawHandles(
  file: string,
  source: string,
  unconverted: readonly string[] = STAGE_A_UNCONVERTED,
): Violation[] {
  if (!inStoreBoundary(file)) return []
  if (isTestFile(file)) return []
  if (SEARCH_INDEX_PORT.has(file)) return []
  if (RAW_HANDLE_OWNERS.has(file)) return []
  const violations: Violation[] = []
  if (!unconverted.includes(file)) violations.push(...rawHandleViolations(file, source))
  // The `sql`-body clause runs even on an UNCONVERTED file. Nothing about
  // being mid-conversion makes a `PRAGMA` acceptable, and a converted-looking
  // `sql` template is exactly where one would arrive unnoticed.
  const marked = decisionMarkedLines(source)
  for (const { body, line } of sqlTemplateBodies(source)) {
    const hit = DRIVER_ONLY_SQL.exec(body)
    if (!hit || marked.has(line)) continue
    violations.push({
      file,
      specifier: hit[1] ?? 'driver-only SQL',
      rule: 'store-raw-handle',
      message: `${file}:${line}: the \`sql\` body names '${hit[1]}'. \`PRAGMA\`, \`sqlite_master\` and \`ATTACH\` belong to the driver and the migrations: on Turso \`busy_timeout\`, \`journal_mode\` and \`wal_checkpoint\` are hard SQL parse errors (measured, POD-3251), schema introspection is the migrations' job, and a second database file does not exist at the far end of a network (POD-3221 spec §2.7).`,
    })
  }
  return violations
}

/**
 * Rule 14 — drizzle's own `db.transaction` / `tx.transaction` is forbidden.
 *
 * The store's `transact` port is the only transaction boundary, because the
 * boundary is where the epic's guarantees live: the scheduler issues `BEGIN
 * IMMEDIATE` on bun:sqlite and `client.transaction("write")` on libsql, and a
 * raw `BEGIN` on Turso executes successfully and is then silently useless —
 * each `execute()` is its own stream (measured, POD-3251). drizzle's own
 * transaction takes neither route: its bun-sqlite transaction defaults to
 * DEFERRED and its libsql transaction relies on a deprecated default (spec §6
 * rule 7). A caller that reaches it gets no write lane, no busy retry, no
 * post-commit tail and no savepoint discipline.
 *
 * SCOPE: everywhere a drizzle handle can be in scope, which — given rule 15 —
 * is exactly the store boundary plus any file importing drizzle. That is a
 * derived closure rather than a name list, and it is what keeps IndexedDB out:
 * `packages/sync/src/adapters/indexeddb/store.ts` calls
 * `db.transaction([...ALL_STORES], 'readwrite')`, which is the browser's
 * IDBDatabase API and has nothing to do with this rule. It is excluded because
 * it cannot hold a drizzle handle, not because its name was recognised.
 *
 * THE DRIVERS ARE EXEMPT BY NAME — see {@link TRANSACTION_OPENERS}. A driver is
 * the port's implementation, so the call this rule flags is the call it exists
 * to require of exactly those files (spec §6 rule 22, answering POD-3342).
 *
 * `scripts/` is out, for rules 14, 15 and 16 alike and for the same two
 * reasons: it is the build tier every other rule in this file already excludes
 * (see the console-ownership block), and this lint's own fixtures live in
 * `scripts/check-boundaries.test.ts`. That second reason is not squeamishness —
 * {@link stripComments} does not strip STRING literals, so a fixture source
 * held in a template literal reads to {@link extractImports} as a real import,
 * and a rule that fired on the text of its own test would have to be written
 * around rather than written.
 */
export function checkDrizzleTransaction(file: string, source: string): Violation[] {
  if (!file.startsWith('apps/') && !file.startsWith('packages/')) return []
  if (TRANSACTION_OPENERS.has(file)) return []
  if (file.startsWith(DAEMON_DATABASE_ROOT)) return []
  // Tests construct drizzle handles directly for fixtures and concurrency
  // proofs; the store-boundary transaction port governs shipped repositories.
  if (isTestFile(file)) return []
  // packages/identity owns its TransactionPort and types its drizzle handles
  // without `.transaction` (types.ts); its `runtime.transaction` /
  // `database.transaction` calls are that port, not drizzle's.
  if (file.startsWith('packages/identity/src/')) return []
  // Cheap first, because this rule's scope is derived from the import list and
  // {@link extractImports} over every file in apps/ and packages/ is the most
  // expensive thing in this script. The pre-filter runs on the RAW source, so
  // it is a strict superset of what the rule can flag — a mention inside a
  // comment costs one wasted scan and can never cost a miss.
  if (!DRIZZLE_TRANSACTION_CALL.test(source)) return []
  const importsDrizzle = extractImports(source).some((ref) => DRIZZLE_SPECIFIER.test(ref.specifier))
  if (!inStoreBoundary(file) && !importsDrizzle) return []
  const violations: Violation[] = []
  const marked = decisionMarkedLines(source)
  stripComments(source)
    .split('\n')
    .forEach((line, i) => {
      const hit = DRIZZLE_TRANSACTION_CALL.exec(line)
      if (!hit || marked.has(i + 1)) return
      violations.push({
        file,
        specifier: hit[0].trim(),
        rule: 'store-transaction-port',
        message: `${file}:${i + 1}: '${hit[0].trim()}' is drizzle's own transaction. The store's \`transact\` port is the only transaction boundary — it is what issues \`BEGIN IMMEDIATE\` / \`client.transaction("write")\`, applies the bounded busy retry, and runs the post-commit tail; drizzle's own defaults to DEFERRED on bun-sqlite and to a deprecated default on libsql (POD-3221 spec §6 rule 7).`,
      })
    })
  return violations
}

/**
 * Rule 15 — drizzle is imported only from the store, the operations store, the
 * migrations and the sync engine adapters (spec §6 rule 2).
 *
 * The rule the other three lean on: it is what makes "a drizzle handle can only
 * exist in persistence" a fact rather than a convention, and therefore what
 * makes rule 14's derived scope a closure rather than a guess. Repositories
 * return the domain row types in `store/types.ts`; a module that imports
 * drizzle to name a row type is a module that has the query layer's types in
 * its signature.
 *
 * `scripts/` IS OUT OF SCOPE, deliberately and not by oversight. It is the
 * build tier for every other rule in this file (see the console-ownership block
 * above), `scripts/new-migration.ts` and `scripts/build-drizzle-manifest.ts`
 * are exactly the tooling that legitimately knows about drizzle, and this
 * lint's own fixtures live in `scripts/check-boundaries.test.ts` — a rule that
 * fired on the string in its own test would be self-defeating.
 */
export function checkDrizzleImportHome(file: string, source: string): Violation[] {
  // Superset pre-filter, same reason as rule 14: every specifier this rule can
  // flag matches /^drizzle-orm(\/|$)/ and so contains this substring.
  if (!source.includes('drizzle-orm')) return []
  if (isTestFile(file)) return []
  if (!file.startsWith('apps/') && !file.startsWith('packages/')) return []
  if (STORE_BOUNDARY_FILES.has(file)) return []
  if (DRIZZLE_IMPORT_ROOTS.some((root) => file.startsWith(root))) return []
  if (DRIZZLE_PERSISTENCE_FILES.has(file)) return []
  const violations: Violation[] = []
  const marked = decisionMarkedLines(source)
  const lines = stripComments(source).split('\n')
  for (const ref of extractImports(source)) {
    if (!DRIZZLE_SPECIFIER.test(ref.specifier)) continue
    const line = lines.findIndex((l) => l.includes(ref.specifier)) + 1 || 1
    if (marked.has(line)) continue
    violations.push({
      file,
      specifier: ref.specifier,
      rule: 'drizzle-import-home',
      message: `${file}:${line}: imports '${ref.specifier}' outside persistence. drizzle may be imported only from ${DRIZZLE_IMPORT_ROOTS.join(', ')} and apps/server/src/modules/operations/store.ts; everywhere else takes the domain row types in apps/server/src/store/types.ts (POD-3221 spec §6 rule 2).`,
    })
  }
  return violations
}

/**
 * Rule 16 — `sql.raw` of a non-literal, outside the SearchIndex port.
 *
 * `sql.raw` splices its argument into the statement UNBOUND: it is the one
 * drizzle construct that can turn a value into SQL. A string literal written in
 * the source is a decision the author made and a reviewer can read; anything
 * else — an identifier, a call, a template with a `${…}` hole — is a value
 * whose provenance the rule cannot see, and "never `sql.raw` of user input"
 * (spec §6 rule 1) is not a property source text can check one call at a time.
 * So the rule bans the CAPABILITY rather than trying to trace the argument: if
 * it is not literally written down, it is refused.
 *
 * The SearchIndex port is exempt because dynamic identifiers are what it is
 * for — an FTS5 column filter and a table name chosen per index.
 */
/**
 * WHOLE STATEMENTS WHOSE IDENTIFIERS ARE PROGRAM CONSTANTS — rule 33's exemption.
 *
 * Apart from rule 1's marked UPDATE-conflict builder gap, rule 1 allows a whole
 * raw statement only behind the search port. POD-3404 is a site that is genuinely
 * a whole statement and genuinely not a search: a boot
 * integrity scan built as a UNION ALL of one EXISTS arm per entry in a SOURCE
 * CONSTANT. Rewriting it as one statement per table turns ONE round trip into
 * FOURTEEN at boot, which rule 24 says is the finding rather than the fix.
 *
 * TWO KEYS, BOTH REQUIRED: the listed file AND the token at the call or in
 * its immediately preceding comment (stable under formatting). A
 * listed file cannot quietly grow a second raw statement, and the token pasted
 * into an unlisted file does nothing. The token is deliberately NOT
 * `// DECISION POD-<n>`: a decision marker means UNANSWERED and Stage A's exit
 * gate counts those to zero. This one is answered, so it needs a spelling that
 * survives the gate.
 *
 * `derivedBy` IS THE PRECONDITION, not a citation: the identifiers are safe only
 * because that test derives the same set from the schema and fails when a table
 * grows a machine column without joining the constant. If the test goes, this
 * entry's argument goes with it.
 */
const CONSTANT_IDENTIFIER_STATEMENTS: ReadonlyMap<string, { token: string; derivedBy: string }> =
  new Map([
    [
      'apps/server/src/store/machines.ts',
      {
        token: 'CONSTANT-IDENTIFIER STATEMENT POD-3404',
        derivedBy: 'apps/server/src/store/machines-sentinel-scan.test.ts',
      },
    ],
    // The collection fetch (POD-7085): each statement's text is compiled from
    // the record declarations and the schema (`sync/collection-shapes.ts`),
    // one prepared statement per shape, and every value an instance carries is
    // bound as a placeholder. The deriving test compiles every declared rule
    // with a hostile argument and asserts it is bound, never in the text, and
    // that every audited shape builds from its key alone.
    [
      'apps/server/src/store/collections.ts',
      {
        token: 'CONSTANT-IDENTIFIER STATEMENT POD-7085',
        derivedBy: 'apps/server/src/sync/collection-fetch.test.ts',
      },
    ],
    // Workspace purge (POD-8495): every identifier comes from the generated
    // workspace manifest and SELF_REFERENCES; values stay bound or come from
    // the workspace-scope constant. `workspace-purge.test.ts` holds the
    // manifest and foreign-key guard.
    [
      'apps/server/src/store/workspace-purge.ts',
      {
        token: 'CONSTANT-IDENTIFIER STATEMENT POD-8495',
        derivedBy: 'apps/server/src/store/workspace-purge.test.ts',
      },
    ],
    // Settings audit retention (POD-8457): one Postgres SECURITY DEFINER
    // function call in a MATERIALIZED CTE; the audit retention test derives
    // the age/cutoff behaviour and the schema guard owns the function.
    [
      'apps/server/src/store/settings-audit.ts',
      {
        token: 'CONSTANT-IDENTIFIER STATEMENT POD-8457',
        derivedBy: 'apps/server/src/store/settings-audit-retention.test.ts',
      },
    ],
    // Conversation segment refresh (POD-7433): a MATERIALIZED offered_files
    // rowset updating fixed schema columns; the workspace conversation suite
    // exercises the refresh and its predicate.
    [
      'apps/server/src/store/conversations/registry.ts',
      {
        token: 'CONSTANT-IDENTIFIER STATEMENT POD-7433',
        derivedBy: 'apps/server/src/store/conversations/conversations.workspace.test.ts',
      },
    ],
    // Workspace package export/import (POD-9039): table and column identifiers
    // come from the generated schema plan; values and row data stay bound. The
    // package suite derives and exercises each statement on both engines.
    [
      'apps/server/src/store/workspace-package.ts',
      {
        token: 'CONSTANT-IDENTIFIER STATEMENT POD-9039',
        derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
      },
    ],
  ])

/** A schema/dialect compiler site, bounded by owner, exact argument and occurrence count. */
export interface SqlCompilerSite {
  readonly file: string
  readonly owner: string
  readonly argument: string
  readonly count: number
  readonly derivedBy: string
  readonly reason: string
}

/** Reviewed compiler expressions only; values and neighboring raw calls are still refused. */
export const SQL_COMPILER_SITES: readonly SqlCompilerSite[] = [
  {
    file: 'apps/server/src/migrations/pg/pg-only-tables.ts',
    owner: 'transcriptText',
    argument: 'searchVectorOf(`left("content", ${TRANSCRIPT_SEARCH_CHARACTERS})`)',
    count: 1,
    derivedBy: 'apps/server/src/migrations/pg/schema-parity.test.ts',
    reason: 'The generated search vector is derived from the schema and fixed search-text bound.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'assemble',
    argument: "tail.map((cte) => `, ${cte}`).join('')",
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'assemble',
    argument: 'WRITE_CTE',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'updateForm',
    argument: 'OLD_CTE',
    count: 2,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'updateForm',
    argument: 'oldColumns',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'updateForm',
    argument: 'name',
    count: 2,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'updateForm',
    argument: 'WRITE_CTE',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'updateForm',
    argument: 'join',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'updateForm',
    argument: 'returning',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'insertForm',
    argument: 'WRITE_CTE',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'insertForm',
    argument: 'returning',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'deleteForm',
    argument: 'WRITE_CTE',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    owner: 'deleteForm',
    argument: 'returning',
    count: 1,
    derivedBy: 'apps/server/src/sync/capture-pg.test.ts',
    reason:
      'The capture compiler uses quoted schema identifiers and fixed CTE names; caller data stays in Drizzle parameters.',
  },
  {
    file: 'apps/server/src/store/events.ts',
    owner: 'SQLITE_PAYLOAD',
    argument: "`'$.${path.join('.')}'`",
    count: 1,
    derivedBy: 'apps/server/src/store/events-golden.test.ts',
    reason:
      'Finite runtime-event field paths compile to the engine expression; event payload values remain bound.',
  },
  {
    file: 'apps/server/src/store/events.ts',
    owner: 'SQLITE_PAYLOAD',
    argument: "`'$.${field}'`",
    count: 1,
    derivedBy: 'apps/server/src/store/events-golden.test.ts',
    reason:
      'Finite runtime-event field paths compile to the engine expression; event payload values remain bound.',
  },
  {
    file: 'apps/server/src/store/events.ts',
    owner: 'PG_PAYLOAD',
    argument: "`'{${path.join(',')}}'`",
    count: 1,
    derivedBy: 'apps/server/src/store/events-golden.test.ts',
    reason:
      'Finite runtime-event field paths compile to the engine expression; event payload values remain bound.',
  },
  {
    file: 'apps/server/src/store/events.ts',
    owner: 'PG_PAYLOAD',
    argument: "`'${field}'`",
    count: 2,
    derivedBy: 'apps/server/src/store/events-golden.test.ts',
    reason:
      'Finite runtime-event field paths compile to the engine expression; event payload values remain bound.',
  },
  {
    file: 'apps/server/src/store/workspace-package.ts',
    owner: "writeExpression",
    argument: "String(i)",
    count: 1,
    derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
    reason:
      'Finite schema-derived column index in the package writer; the value is a loop position, not caller input.',
  },
  {
    file: 'apps/server/src/store/workspace-package.ts',
    owner: "writeExpression",
    argument: "`'$[${i}]'`",
    count: 1,
    derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
    reason:
      'Finite schema-derived JSON path in the SQLite package writer; the position is a loop index.',
  },
  {
    file: 'apps/server/src/store/workspace-package.ts',
    owner: "writeExpression",
    argument: "column.pgType",
    count: 1,
    derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
    reason:
      'Postgres column type from the generated schema plan; identifiers stay schema-derived.',
  },
  {
    file: 'apps/server/src/store/workspace-package.ts',
    owner: "setSelfReferences",
    argument: "collation",
    count: 1,
    derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
    reason:
      'Postgres collation from the generated schema plan; identifiers stay schema-derived.',
  },
  {
    file: 'apps/server/src/store/workspace-package.ts',
    owner: "setSelfReferences",
    argument: "type",
    count: 1,
    derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
    reason:
      'Postgres column type from the generated schema plan; identifiers stay schema-derived.',
  },
  {
    file: 'apps/server/src/store/workspace-package.ts',
    owner: "literal",
    argument: "`'${text.replaceAll(\"'\", \"''\")}'`",
    count: 1,
    derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
    reason:
      'Constant SQL string literal from the reviewed implied-job case table; quotes are escaped.',
  },
  {
    file: 'apps/server/src/store/workspace-package.ts',
    owner: "scheduleImpliedJobs",
    argument: "text.replaceAll('{C}', pg ? ' COLLATE \"C\"' : '')",
    count: 1,
    derivedBy: 'apps/server/src/modules/workspace-package/workspace-package.test.ts',
    reason:
      'Constant schema identifier and collation from the reviewed implied-job case table.',
  },
  {
    file: 'apps/server/src/store/executor/pg-drizzle.ts',
    owner: 'StorePgDatabase.raw',
    argument: 'query',
    count: 1,
    derivedBy: 'apps/server/src/store/executor/pg-driver.test.ts',
    reason:
      'The private Drizzle adapter compiles a trusted statement string; bound values are handed to the query client separately.',
  },
  {
    file: 'apps/server/src/store/conversations/search-pg.ts',
    owner: 'conversationMatches',
    argument: 'conversationSearchVector((name) => `c."${name}"`)',
    count: 1,
    derivedBy: 'apps/server/src/store/conversations/search-contract.test.ts',
    reason:
      'The search expression is the schema-owned vector over fixed conversation columns; search terms stay bound.',
  },
  {
    file: 'apps/server/src/store/person-memory.ts',
    owner: 'recallFacts',
    argument: 'memoryFactSearchVector((name) => `f."${name}"`)',
    count: 1,
    derivedBy: 'apps/server/src/store/person-memory.test.ts',
    reason:
      'The recall FTS expression is the schema-owned search vector over fixed memory-fact columns; query terms stay bound.',
  },
  {
    file: 'apps/server/src/migrations/session-asks-user.ts',
    owner: 'askingSelect',
    argument:
      "`SELECT workspace_id, session_id,\n    CASE WHEN deleted_at IS NULL AND archived = ${d.bool(false)} AND (\n      offered OR ${phase} IN ('needs_user', 'errored')\n      OR (${phase} = 'idle' AND ${idle} IN ('question', 'approval'))\n    ) THEN ${d.bool(true)} ELSE ${d.bool(false)} END AS asks\n    FROM (\n      SELECT ${row('workspace_id')}, ${row('id')} AS session_id, ${row('deleted_at')}, ${row('archived')},\n        EXISTS (SELECT 1 FROM ${relation('offers')} AS o\n          WHERE ${same('o')} AND o.created_at <> ${d.timestampFloor}\n            AND o.input_seen_at IS NULL) AS offered,\n        ${d.jsonObject(row('agent_state_json'))} AS agent_state\n      FROM `",
    count: 1,
    derivedBy: 'apps/server/src/store/session-asks-user.test.ts',
    reason:
      'The asks_user view compiler is the schema-owned dialect renderer; identifiers are fixed and the census test compares its output to the installed schema.',
  },
  {
    file: 'apps/server/src/migrations/session-asks-user.ts',
    owner: 'askingSelect',
    argument: "d.name === 'pg' ? ') AS __asks_state' : ')'",
    count: 1,
    derivedBy: 'apps/server/src/store/session-asks-user.test.ts',
    reason:
      'The asks_user view closes its FROM relation with the dialect-specific alias; the census test compares it to the installed schema.',
  },
]

const sqlArgumentKey = (argument: string): string =>
  stripComments(argument).replace(/\s+/g, ' ').trim()
const sqlCompilerKey = (owner: string, argument: string): string =>
  `${owner}\0${sqlArgumentKey(argument)}`

/** Find the actual declaring function/method, or outer variable for a data declaration. */
function sqlCompilerOwner(call: ts.Node, source: ts.SourceFile): string {
  let variable = ''
  for (let node: ts.Node | undefined = call.parent; node; node = node.parent) {
    if (ts.isFunctionDeclaration(node) && node.name) return node.name.text
    if (ts.isMethodDeclaration(node)) {
      const parent = node.parent
      const klass = ts.isClassDeclaration(parent) ? parent.name?.text : undefined
      return klass ? `${klass}.${node.name.getText(source)}` : node.name.getText(source)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) variable = node.name.text
  }
  return variable
}

function sqlCompilerCalls(
  file: string,
  source: string,
): Array<{ owner: string; argument: string; line: number }> {
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const calls: Array<{ owner: string; argument: string; line: number }> = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'sql' &&
      node.expression.name.text === 'raw'
    ) {
      calls.push({
        owner: sqlCompilerOwner(node, parsed),
        argument: node.arguments[0]!.getText(parsed),
        line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return calls
}

/** A removed site cannot leave capacity behind for a later compiler expression. */
export function sqlCompilerSiteProblems(file: string, source: string): string[] {
  const sites = SQL_COMPILER_SITES.filter((site) => site.file === file)
  if (sites.length === 0) return []
  const calls = sqlCompilerCalls(file, source)
  return sites.flatMap((site) => {
    const actual = calls.filter(
      (call) =>
        sqlCompilerKey(call.owner, call.argument) === sqlCompilerKey(site.owner, site.argument),
    ).length
    return actual === site.count
      ? []
      : [`${site.owner}: expected ${site.count}, found ${actual}: ${site.argument}`]
  })
}

function sqlCompilerAllowances(file: string, source: string): Map<string, number> {
  const sites = SQL_COMPILER_SITES.filter((site) => site.file === file)
  const remaining = new Map(
    sites.map((site) => [sqlCompilerKey(site.owner, site.argument), site.count]),
  )
  const allowed = new Map<string, number>()
  if (sites.length === 0) return allowed
  for (const call of sqlCompilerCalls(file, source)) {
    const site = sqlCompilerKey(call.owner, call.argument)
    const count = remaining.get(site) ?? 0
    if (count === 0) continue
    remaining.set(site, count - 1)
    const key = `${call.line}\0${sqlArgumentKey(call.argument)}`
    allowed.set(key, (allowed.get(key) ?? 0) + 1)
  }
  return allowed
}

export function checkSqlRawLiteral(file: string, source: string): Violation[] {
  // Superset pre-filter, same reason as rule 14.
  if (!SQL_RAW_CALL.test(source)) return []
  if (!file.startsWith('apps/') && !file.startsWith('packages/')) return []
  if (SEARCH_INDEX_PORT.has(file)) return []
  if (isTestFile(file)) return []
  const compiler = sqlCompilerAllowances(file, source)
  const violations: Violation[] = []
  const marked = decisionMarkedLines(source)
  const code = stripComments(source)
  const call = new RegExp(SQL_RAW_CALL.source, 'g')
  let m: RegExpExecArray | null = call.exec(code)
  while (m !== null) {
    const line = code.slice(0, m.index).split('\n').length
    // The WHOLE argument, not its first token. Checking only the start passes
    // `sql.raw('a' + b)` — a concatenation that opens with a literal — which is
    // exactly the defeat this rule exists to refuse, and a fixture pins it.
    const argument = balancedArgument(code, m.index + m[0].length - 1)
    // Rule 33's exemption fires HERE, in the rule that actually reports this
    // site. My first two attempts hooked it to the raw-EXECUTION rule, which
    // never sees `sql.raw(...)` at all and so was inert both times.
    const constant = CONSTANT_IDENTIFIER_STATEMENTS.get(file)
    const sourceLines = source.split('\n')
    const previous = sourceLines[line - 2] ?? ''
    const tokenOnLine =
      constant !== undefined &&
      ((sourceLines[line - 1] ?? '').includes(constant.token) ||
        (/^\s*\/\//.test(previous) && previous.includes(constant.token)))
    const compilerKey = `${line}\0${sqlArgumentKey(argument ?? '')}`
    const compilerRemaining = compiler.get(compilerKey) ?? 0
    if (compilerRemaining > 0) compiler.set(compilerKey, compilerRemaining - 1)
    if (
      argument !== null &&
      !SQL_RAW_STRING_LITERAL.test(argument.trim()) &&
      !marked.has(line) &&
      !tokenOnLine &&
      compilerRemaining === 0
    ) {
      violations.push({
        file,
        specifier: 'sql.raw',
        rule: 'sql-raw-literal',
        message: `${file}:${line}: \`sql.raw\` of something other than a string literal written in this file. \`sql.raw\` splices its argument into the statement UNBOUND, so an identifier, a call or a template with a hole is an injection the reviewer cannot rule out by reading the line (POD-3221 spec §6 rule 1). Bind the value as a parameter, or move the statement behind the SearchIndex port.`,
      })
    }
    m = call.exec(code)
  }
  return violations
}

/**
 * The ledger's own ratchet — what stops {@link STAGE_A_UNCONVERTED} from
 * rotting into a permanent exemption list.
 *
 * Three things are checked, and each answers a way a shrinking list stops
 * shrinking:
 *   - SLACK. A listed file with no raw-handle violation left has been
 *     converted, and its line must go in the same commit. Without this the
 *     list would only ever be as accurate as somebody remembering to prune it,
 *     and the count — which is Stage A's progress measure and its exit gate —
 *     would drift upward of the truth.
 *   - STALE. A listed file that does not exist is a rename or a deletion that
 *     turned an entry into a silent no-op.
 *   - OUT OF SCOPE. A listed file outside the store boundary is exempting
 *     nothing, because rule 13 never looked at it.
 *
 * Deliberately NOT allowlistable and NOT ratcheted itself: these three are
 * always errors. An entry here is a claim about work not yet done, and a claim
 * that has stopped being true is worse than no claim at all.
 */
export function checkStoreBoundaryLedger(
  repoRoot: string,
  unconverted: readonly string[] = STAGE_A_UNCONVERTED,
): Violation[] {
  const violations: Violation[] = []
  for (const file of unconverted) {
    if (!inStoreBoundary(file)) {
      violations.push({
        file,
        specifier: file,
        rule: 'store-boundary-ledger',
        message: `${file}: listed in STAGE_A_UNCONVERTED but outside the store boundary (${[...STORE_BOUNDARY_ROOTS, ...STORE_BOUNDARY_FILES].join(', ')}), so it exempts nothing — rule 13 never looked at it. Delete the line.`,
      })
      continue
    }
    const abs = join(repoRoot, file)
    if (!existsSync(abs)) {
      violations.push({
        file,
        specifier: file,
        rule: 'store-boundary-ledger',
        message: `${file}: listed in STAGE_A_UNCONVERTED but does not exist. A renamed or deleted file leaves an entry that exempts nothing and can never be paid off; delete the line, or list the new path if the file moved.`,
      })
      continue
    }
    if (rawHandleViolations(file, readFileSync(abs, 'utf8')).length === 0) {
      violations.push({
        file,
        specifier: file,
        rule: 'store-boundary-ledger',
        message: `${file}: listed in STAGE_A_UNCONVERTED but holds no raw handle — it is CONVERTED. This is the SIGNAL a wave reports, not a line a wave deletes: STAGE_A_UNCONVERTED is shared by every wave and the coordinator removes entries when landing each one, so a converting branch shows this finding until then and that is expected. Stage A is complete when the array is empty (POD-3221 method §5, Phase A exit).`,
      })
    }
  }
  return violations
}

/**
 * B1's deletion-ledger ratchet. Surviving entries are expected while the phase
 * is underway; missing constructs are failures because they make the ledger
 * overstate the work left and leave a slot nobody is forced to remove.
 */
export function checkFlipUndeleted(
  repoRoot: string,
  entries: readonly FlipUndeletedEntry[] = FLIP_UNDELETED,
): Violation[] {
  const violations: Violation[] = []
  const codeByFile = new Map<string, string>()
  for (const entry of entries) {
    const abs = join(repoRoot, entry.file)
    if (!existsSync(abs)) {
      violations.push({
        file: entry.file,
        specifier: entry.construct,
        rule: 'flip-undeleted',
        message: `${entry.file}: FLIP_UNDELETED names ${entry.construct} (${entry.issue}), but the file no longer exists. The deletion ratchet has moved: remove this entry in the same change. B1 is complete only when FLIP_UNDELETED is empty.`,
      })
      continue
    }
    if (entry.target.kind === 'whole-file') continue
    let code = codeByFile.get(entry.file)
    if (code === undefined) {
      code = stripComments(readFileSync(abs, 'utf8'))
      codeByFile.set(entry.file, code)
    }
    const pattern = new RegExp(
      entry.target.pattern.source,
      entry.target.pattern.flags.replace(/[gy]/g, ''),
    )
    if (pattern.test(code)) continue
    violations.push({
      file: entry.file,
      specifier: entry.construct,
      rule: 'flip-undeleted',
      message: `${entry.file}: FLIP_UNDELETED names ${entry.construct} (${entry.issue}), but comment-stripped source no longer contains it. The deletion ratchet has moved: remove this entry in the same change. B1 is complete only when FLIP_UNDELETED is empty.`,
    })
  }
  return violations
}

/**
 * Check one file against the rules that are NOT the architecture manifest.
 *
 * POD-335 emptied most of this. What used to live here — app→app, agent-host
 * consumers, leaf/near-leaf allow-lists, packages-never-apps, cli-no-apps,
 * server role tiers, model single-home and runtime browser-safety — are now
 * MANIFEST constraints derived from workspace tags, one retirement per
 * documented equivalent (docs/gates/pod-335-boundary-lint-end-state.md).
 *
 * What remains is the set of rules that are NOT dependency-matrix facts: they
 * are about the SHAPE of code inside one place (a replica that must not
 * arbitrate, a kernel that must not name a database, a UI that must not touch
 * storage directly), and no tag on a workspace could express them.
 */
/**
 * A PROMISE IS ALWAYS TRUTHY, so an async callback handed to an array method
 * that CONSUMES A BOOLEAN silently disables the test it looks like it performs.
 * `.filter(async …)` keeps every element; `.find(async …)` returns the first
 * one; `.some` is always true, `.every` vacuously true, and a `.sort` comparator
 * returning a promise orders nothing.
 *
 * This is not hypothetical and it is why the rule exists. POD-3221's async flip
 * turned `acceptedSpinoff`'s predicate in `attention.ts` async while propagating
 * store reads; the filter then matched EVERY issue regardless of title, repo or
 * parent, so a spinoff could re-home onto an unrelated issue. Six sites acquired
 * the defect and NOT ONE TEST FAILED — the filter still returns a non-empty
 * array, so every assertion about "some result" still holds. Only the compiler
 * can catch this class, and only if something tells it to look.
 *
 * `.map(async …)` is DELIBERATELY NOT LISTED: it yields promises for a
 * `Promise.all`, which is the correct idiom, and flagging it would bury this
 * rule in false positives.
 */
const BOOLEAN_CONSUMING_ARRAY_METHODS = new Set([
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'some',
  'every',
  'sort',
])

export function checkAsyncBooleanPredicate(file: string, source: string): Violation[] {
  if (!/\.(?:filter|find|findIndex|findLast|findLastIndex|some|every|sort)\s*\(/.test(source)) {
    return []
  }
  const violations: Violation[] = []
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const isAsync = (node: ts.Node): boolean =>
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      BOOLEAN_CONSUMING_ARRAY_METHODS.has(node.expression.name.text) &&
      node.arguments.length > 0 &&
      isAsync(node.arguments[0] as ts.Node)
    ) {
      const method = node.expression.name.text
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
      violations.push({
        file,
        specifier: method,
        rule: 'async-boolean-predicate',
        message: `${file}:${line}: '.${method}()' is given an ASYNC callback — it returns a Promise, which is always truthy, so the predicate never actually decides anything (.filter keeps everything, .find returns the first element, .some/.every are vacuous, .sort orders nothing). No test catches this because the call still returns a plausible non-empty result. Resolve the async work BEFORE the loop and keep the predicate synchronous (POD-3221 spec rule 51/49).`,
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return violations
}

/**
 * An `await` INSIDE AN ARRAY LITERAL passed to `Promise.all` / `allSettled` /
 * `race` / `any` runs the elements ONE AT A TIME.
 *
 * ```ts
 * await Promise.all([f(), f()])              // concurrent — two calls in flight
 * await Promise.all([await f(), await f()])  // SEQUENTIAL — one, then the other
 * ```
 *
 * Array literal elements are evaluated left to right, and an `await` suspends
 * before the next element is constructed. `Promise.all` then receives values
 * that have already settled and has nothing left to interleave.
 *
 * THIS IS NOT A MISSING AWAIT AND NOT A DECLINED ONE (POD-3221 rules 57 and 59).
 * The await is locally harmless — same value, same type, clean under biome and
 * the compiler. What it changes is the semantics of the ENCLOSING expression, so
 * the tell is never the call site; it is the `Promise.all` a line or two above.
 * Nothing else in this repo's toolchain looks at that.
 *
 * THE DAMAGE IS WORST WHERE IT IS SILENT. The async flip `9f0d5c33e` made this
 * edit across sibling test files, and every site it touched was a test whose
 * named property IS concurrency — single-flight, dedup, in-flight guards,
 * two-tab collisions. Some went red. `updates/operation.test.ts` ("gives two
 * concurrent starts one operation") stayed GREEN: run sequentially, the second
 * start still hits the already-running branch, so the assertion holds while the
 * race it is named for is no longer exercised. A concurrency test quietly
 * converted into a sequential one is worse than a deleted one, because it goes
 * on reporting success. The class was found twice by accident, months apart, and
 * never by a gate — which is why it is a gate now.
 *
 * WHAT THIS RULE DELIBERATELY DOES NOT FLAG, so the ceiling is stated rather
 * than discovered:
 *   - an await inside a NESTED FUNCTION BODY in an element (`(async () => await
 *     f())()`). That await runs when the function runs; it does not serialise
 *     the literal. The scan stops at function boundaries for this reason.
 *   - a non-literal argument (`Promise.all(list)`). Resolving `list` needs types
 *     and a whole-program pass; `check-promise-truthiness.ts` is where that kind
 *     of check lives.
 *   - `.map(async …)` yielding promises, which is the correct idiom.
 */
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race', 'any'])

/**
 * A NESTED WRITE SCOPE OPENED INSIDE A PARALLEL COMBINATOR (POD-6625).
 *
 * ```ts
 * await Promise.all(rows.map(async (m) => await commitMessages(writer, …)))  // refused
 * for (const m of rows) await commitMessages(writer, …)                     // one at a time
 * ```
 *
 * Inside a unit of work (every `sync.submit` write, POD-6525) a commit — a
 * module's `commit*` helper, a writer's `commit`, `transact`,
 * `createOrJoinTransaction`, `unitOfWork` — is a SAVEPOINT on that unit, and
 * savepoints are a stack: while one branch's savepoint is open, the executor
 * refuses every other statement on the unit with
 * `ParallelNestedTransactionError` and the whole write rolls back. Run in
 * parallel, two branches that each open one collide as soon as there are two
 * rows; a fixture with one row passes. That is how the live inbox read failed
 * while its tests stayed green: `mailbox.readInbox` marked each row read in its
 * own commit under `Promise.all`.
 *
 * Plain statements in parallel are fine (they share the unit's frame), and so
 * is a combinator over top-level transactions outside any unit — but source
 * text cannot tell the two apart, so a combinator that opens scopes on purpose
 * says so with a `// DECISION POD-…` marker on its line.
 *
 * Unlike the sequential rule above, nested function bodies ARE entered: the
 * callback handed to `.map` is exactly the code that runs concurrently. The
 * ceiling, said rather than left to be found: only DIRECT calls are seen. A
 * branch that reaches a commit through a service method it calls is beyond a
 * source-text rule; the oracle tests driving each write through the real entry
 * point and executor are the guard for that.
 */
const NESTED_SCOPE_OPENER =
  /^(?:commit[A-Z]\w*|commit|transact|createOrJoinTransaction|unitOfWork)$/

export function checkParallelNestedScope(file: string, source: string): Violation[] {
  if (!file.startsWith('apps/') && !file.startsWith('packages/')) return []
  if (/\.test\.tsx?$/.test(file)) return []
  if (!/Promise\s*\.\s*(?:all|allSettled|race|any)\s*\(/.test(source)) return []
  const violations: Violation[] = []
  const marked = decisionMarkedLines(source)
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const calleeName = (call: ts.CallExpression): string | undefined => {
    const callee = unwrapTransparentExpression(call.expression)
    if (ts.isIdentifier(callee)) return callee.text
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text
    return undefined
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Promise' &&
      PROMISE_COMBINATORS.has(node.expression.name.text) &&
      node.arguments.length > 0
    ) {
      const combinator = node.expression.name.text
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
      const openers: string[] = []
      const scan = (inner: ts.Node): void => {
        if (ts.isCallExpression(inner)) {
          const name = calleeName(inner)
          if (name !== undefined && NESTED_SCOPE_OPENER.test(name)) openers.push(name)
        }
        ts.forEachChild(inner, scan)
      }
      scan(node.arguments[0] as ts.Node)
      if (openers.length > 0 && !marked.has(line)) {
        violations.push({
          file,
          specifier: `Promise.${combinator}`,
          rule: 'parallel-nested-scope',
          message: `${file}:${line}: 'Promise.${combinator}()' runs branches that each open a write scope ('${[...new Set(openers)].join("', '")}'). Inside a unit of work every such scope is a savepoint on the unit, and savepoints are a stack: with two branches the executor refuses the second with ParallelNestedTransactionError and the whole write rolls back (POD-6625). Open them one at a time (a \`for … of\` with \`await\`). If this combinator only ever runs outside a unit, say so with a '// DECISION POD-…' marker on this line.`,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return violations
}

export function checkSequentialPromiseCombinator(file: string, source: string): Violation[] {
  if (!/Promise\s*\.\s*(?:all|allSettled|race|any)\s*\(\s*\[/.test(source)) return []
  const violations: Violation[] = []
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )

  /**
   * EVERY `await` this element evaluates before the next element is built —
   * not just the first. A conditional element holds one per branch
   * (`shared ? await a() : await b()`, which is how `git-state.ts:135` spelled
   * it), each is separately serialising, and each is a separate `await` a
   * reader has to delete. Reporting only the first would under-report the fix.
   *
   * Nested function bodies are NOT entered: their awaits are deferred to
   * whenever that function is called, so they cost no concurrency here. That
   * exemption is the difference between this rule and a text scan.
   */
  const serialisingAwaits = (element: ts.Node): ts.AwaitExpression[] => {
    const found: ts.AwaitExpression[] = []
    const scan = (node: ts.Node): void => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        return
      }
      if (ts.isAwaitExpression(node)) found.push(node)
      ts.forEachChild(node, scan)
    }
    scan(element)
    return found
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Promise' &&
      PROMISE_COMBINATORS.has(node.expression.name.text) &&
      node.arguments.length > 0 &&
      ts.isArrayLiteralExpression(node.arguments[0] as ts.Node)
    ) {
      const combinator = node.expression.name.text
      const literal = node.arguments[0] as ts.ArrayLiteralExpression
      for (const element of literal.elements) {
        for (const offender of serialisingAwaits(element)) {
          const line =
            sourceFile.getLineAndCharacterOfPosition(offender.getStart(sourceFile)).line + 1
          violations.push({
            file,
            specifier: `Promise.${combinator}`,
            rule: 'sequential-promise-combinator',
            message: `${file}:${line}: this element of the array passed to 'Promise.${combinator}()' is AWAITED, so it finishes before the next element is even started — the calls run one at a time and 'Promise.${combinator}' receives values that have already settled. Nothing here is concurrent. Delete the inner 'await' (the combinator already awaits); if you meant these to run in sequence, use separate statements and say so. (POD-3221 spec rule 59.)`,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return violations
}

// ---------------------------------------------------------------------------
// Terminal objects boundary (POD-4437, closing issue of POD-4414).
//
// The six runtime objects — podium-host, DurableProcess, Terminal,
// RuntimeDriver, Session, Viewer — end the epic in the places the layers page
// says (docs/plans/pod-4414-terminal-layers-in-code.html §2, as amended by
// user decision 2026-09-28: REVIEW-4438 A1/A4/A5/A6/D, ADR 10 "Construction
// and failure ownership"). The workspace-granular manifest already pins the
// coarse direction (packages/pty consumers, harness deps, packages-never-apps);
// these five per-file rules pin the FINER edges the manifest cannot see because
// both ends sit inside one allowed workspace edge:
//
//  - terminal-objects-process:   packages/pty/src names no session/protocol/
//                                daemon/driver identity (POD-3915 rule).
//  - terminal-objects-terminal:  apps/daemon/src/terminal never takes the
//                                durable door, a driver, or harness knowledge.
//  - terminal-objects-driver:    driver families receive the EngineProcessOwner
//                                port (or a Terminal); they hold no process
//                                primitive, no host socket, no journal.
//  - terminal-objects-server:    apps/server product code never imports daemon
//                                or process code (tests decided below).
//  - terminal-objects-primitives: no file outside packages/pty reaches a
//                                process primitive except through the package.
//
// TEST-FILE DECISION (explicit, per the issue's coordinator note): contract
// tests that drive daemon internals on purpose — e.g.
// apps/server/src/store/terminal-answer-contract.test.ts, which pins the
// server↔daemon seam by importing the daemon's runtime/host re-export — are
// EXEMPT via isTestFile. They are the seam's characterization, not product
// coupling, and the exemption is visible here rather than in an allowlist.
//
// TYPE-ONLY COUNTS everywhere below. A type import is erased at build but the
// naming is still the coupling these rules pin: a SessionId type in the
// process kernel, or a daemon type in a driver, is the session layer leaking
// into a place that must stay harness-/daemon-agnostic.
//
// FENCE with POD-4737 (live): this section and its tests are POD-4437's; the
// harness-literal scanner's path filter and scripts/harness-boundary-allowlist.ts
// are POD-4737's. Touching those needs a mail to POD-4414 first.
// ---------------------------------------------------------------------------

export const TERMINAL_OBJECTS_PROCESS_RULE = 'terminal-objects-process'
export const TERMINAL_OBJECTS_TERMINAL_RULE = 'terminal-objects-terminal'
export const TERMINAL_OBJECTS_DRIVER_RULE = 'terminal-objects-driver'
export const TERMINAL_OBJECTS_SERVER_RULE = 'terminal-objects-server'
export const TERMINAL_OBJECTS_PRIMITIVES_RULE = 'terminal-objects-primitives'

/** The process kernel's directory (package name `@podium/process`). */
const PROCESS_SRC_DIR = 'packages/pty/src/'
/** The daemon's Terminal surface. */
const DAEMON_TERMINAL_DIR = 'apps/daemon/src/terminal/'
/** Driver implementations (contract in `@podium/harness/driver`, construction
 *  in `/driver/host`; families under `driver/families/`). */
const DRIVER_DIR = 'packages/harness/src/driver/'
/** The daemon-side session mirror that composes the objects. */
const DAEMON_SESSION_DIR = 'apps/daemon/src/session/'
/** Daemon-side driver wiring (NOT a driver: builds TerminalHostPorts). */
const DAEMON_RUNTIME_DIR = 'apps/daemon/src/runtime/'

/**
 * Resolve a relative specifier against its importer to a repo-relative posix
 * path, syntactically (no filesystem access). An unresolvable import is a type
 * error, not this family's business, so resolution never fails — it normalises.
 */
function resolveTerminalObjectsRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const base = specifier.replace(/\.js$/, '')
  const parts = [...fromFile.split('/').slice(0, -1), ...base.split('/')]
  const out: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

/** Import CLAUSES naming one of `names` as a whole word (type-only counts). */
function clauseNamesAny(clause: string, names: ReadonlySet<string>): string | null {
  for (const m of clause.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
    const name = m[1]
    if (name !== undefined && names.has(name)) return name
  }
  return null
}

/**
 * Rule terminal-objects-process — the process kernel stays identity-free.
 *
 * `@podium/process/*` (packages/pty/src) names no SessionId, no protocol
 * frame, no daemon context and no driver (POD-3915 rule, layers §2 row
 * DurableProcess). The kernel is harness-agnostic by construction: the moment
 * it can name a session it can special-case one, and the session layer exists
 * precisely so nothing below it does.
 */
export function checkTerminalObjectsProcess(file: string, source: string): Violation[] {
  if (!file.startsWith(PROCESS_SRC_DIR) || isTestFile(file)) return []
  const violations: Violation[] = []
  const FORBIDDEN_NAMES = new Set(['SessionId', 'DaemonContext'])
  for (const ref of extractImports(source)) {
    const spec = ref.specifier
    if (spec === '@podium/protocol' || spec.startsWith('@podium/protocol/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_PROCESS_RULE,
        message: `${file}: the process kernel imports '${spec}' — protocol frames belong to the layers above; the kernel names no frame (POD-3915, layers §2). Take the bytes, not the envelope.`,
      })
      continue
    }
    if (spec === '@podium/daemon' || spec.startsWith('@podium/daemon/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_PROCESS_RULE,
        message: `${file}: the process kernel imports '${spec}' — daemon context flows down to the kernel, never up from it (POD-3915, layers §2).`,
      })
      continue
    }
    if (spec === '@podium/harness' || spec.startsWith('@podium/harness/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_PROCESS_RULE,
        message: `${file}: the process kernel imports '${spec}' — drivers live above the kernel; the kernel names no driver (layers §2).`,
      })
      continue
    }
    const target = resolveTerminalObjectsRelative(file, spec)
    if (
      target !== null &&
      (target.startsWith('apps/daemon/') || target.startsWith('packages/harness/'))
    ) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_PROCESS_RULE,
        message: `${file}: the process kernel reaches '${spec}' (→ ${target}) — daemon and harness code live above the kernel (POD-3915, layers §2).`,
      })
    }
  }
  // Clauses are checked in a second pass so one violation per offending import,
  // not per rule arm: the specifier arms above already reported their file.
  for (const m of stripComments(source).matchAll(
    /\b(?:import|export)\s+(?:type\s+)?(\{[^}]*\}|[A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]/g,
  )) {
    const clause = m[1] ?? ''
    const specifier = m[2] ?? ''
    const hit = clauseNamesAny(clause, FORBIDDEN_NAMES)
    if (!hit) continue
    // A specifier already reported above owns its violation; the name check
    // adds only the cases the specifier arms cannot see (SessionId from
    // @podium/model, which the kernel legitimately imports for other names).
    if (
      specifier === '@podium/protocol' ||
      specifier.startsWith('@podium/protocol/') ||
      specifier === '@podium/daemon' ||
      specifier.startsWith('@podium/daemon/') ||
      specifier === '@podium/harness' ||
      specifier.startsWith('@podium/harness/')
    ) {
      continue
    }
    violations.push({
      file,
      specifier,
      rule: TERMINAL_OBJECTS_PROCESS_RULE,
      message: `${file}: imports '${hit}' from '${specifier}' — the process kernel names no session identity and no daemon context (POD-3915, layers §2). Push the identity out to the caller.`,
    })
  }
  return violations
}

/**
 * Rule terminal-objects-terminal — the Terminal is a surface, not a door.
 *
 * apps/daemon/src/terminal/** may import the attachment/screen face
 * (`@podium/process/screen`), model vocabulary and protocol terminal frames.
 * It must never import the durable door (`@podium/process/durable`), any
 * driver, or harness manifests: a surface cannot open or reap a process and
 * knows nothing about what the bytes mean (layers §1b Terminal row; the
 * object's own header in terminal.ts states the same direction).
 *
 * NOT an allow-list on purpose: model-vocabulary types (Geometry) flow
 * everywhere and node builtins are nobody's object, so the rule bans the
 * object-violating edges rather than enumerating the innocent ones.
 */
export function checkTerminalObjectsTerminal(file: string, source: string): Violation[] {
  if (!file.startsWith(DAEMON_TERMINAL_DIR) || isTestFile(file)) return []
  const violations: Violation[] = []
  for (const ref of extractImports(source)) {
    const spec = ref.specifier
    if (spec === '@podium/process/durable' || spec.startsWith('@podium/process/durable/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_TERMINAL_RULE,
        message: `${file}: the Terminal imports '${spec}' — the durable door belongs to the Session; the Terminal only holds the attachment it is handed (layers §1b/§2, Terminal.attach is the one factory).`,
      })
      continue
    }
    if (spec === '@podium/harness' || spec.startsWith('@podium/harness/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_TERMINAL_RULE,
        message: `${file}: the Terminal imports '${spec}' — a surface knows no driver and no harness manifest (layers §2 Terminal row).`,
      })
      continue
    }
    const target = resolveTerminalObjectsRelative(file, spec)
    if (
      target !== null &&
      (target.startsWith(DAEMON_RUNTIME_DIR) || target.startsWith(DRIVER_DIR))
    ) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_TERMINAL_RULE,
        message: `${file}: the Terminal reaches '${spec}' (→ ${target}) — driver wiring lives beside the Terminal, never inside it (layers §2 Terminal row).`,
      })
    }
  }
  return violations
}

/**
 * Rule terminal-objects-driver — drivers ASK the session's engine port.
 *
 * A headless driver never holds a process primitive, a podium-host socket or
 * the engine's socket path, and never writes the binding journal. It asks the
 * session's engine port (EngineProcessOwner, implemented by
 * apps/daemon/src/session/engines.ts SessionEngineScope) to start, re-attach
 * or stop its engine (amended 2026-09-28, REVIEW-4438 A1). A headed driver
 * receives the Terminal port at bind. Mechanically: no `@podium/process`
 * import (the durable door), no reach into apps/daemon (the scope and the
 * journal store live there), no child_process (the grep-count table pins 0).
 *
 * What this does NOT ban, said rather than left to be discovered (REVIEW-4438
 * D): a driver family MAY own its own protocol listener — the OpenCode
 * free-port probe, the terminal family's hook receiver — so `node:net` and
 * `node:http` are nobody's violation. What no family may touch is
 * podium-host's socket, which is reachable only through the banned door.
 */
export function checkTerminalObjectsDriver(file: string, source: string): Violation[] {
  if (!file.startsWith(DRIVER_DIR) || isTestFile(file)) return []
  // The contract entries are DESCRIPTION (the server imports them to project
  // the contract onto the wire); the no-primitive rule binds the
  // implementations — families, host construction, the runtime registries.
  // Description files name no primitive by construction, so scoping them out
  // keeps the rule on the code that could actually take one.
  if (
    file === 'packages/harness/src/driver/contract.ts' ||
    file === 'packages/harness/src/driver/events.ts' ||
    file === 'packages/harness/src/driver/runtime.ts' ||
    file === 'packages/harness/src/driver/binding.ts' ||
    file === 'packages/harness/src/driver/session-spec.ts'
  ) {
    return []
  }
  const violations: Violation[] = []
  for (const ref of extractImports(source)) {
    const spec = ref.specifier
    if (spec === '@podium/process' || spec.startsWith('@podium/process/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_DRIVER_RULE,
        message: `${file}: a driver imports '${spec}' — drivers never take the durable door; the session performs every start, re-attach and stop through the EngineProcessOwner port (ADR 10 "Construction and failure ownership", REVIEW-4438 A1).`,
      })
      continue
    }
    if (spec === '@podium/daemon' || spec.startsWith('@podium/daemon/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_DRIVER_RULE,
        message: `${file}: a driver imports '${spec}' — the session's scope and binding-journal store live in the daemon; families take the EngineProcessOwner port, never the daemon module (REVIEW-4438 A1).`,
      })
      continue
    }
    if (spec === 'node:child_process' || spec === 'child_process') {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_DRIVER_RULE,
        message: `${file}: a driver imports '${spec}' — drivers hold no process primitive; spawning is the session's act through the engine port (layers §2 RuntimeDriver row).`,
      })
      continue
    }
    const target = resolveTerminalObjectsRelative(file, spec)
    if (target !== null && target.startsWith('apps/daemon/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_DRIVER_RULE,
        message: `${file}: a driver reaches '${spec}' (→ ${target}) — daemon code (SessionEngineScope, the binding journal) is the session's side; families take the port (REVIEW-4438 A1).`,
      })
    }
  }
  return violations
}

/**
 * Rule terminal-objects-server — the server decides, the daemon executes.
 *
 * apps/server product code never imports daemon or process code: no
 * `@podium/process` (the durable door; note the directory/package split —
 * packages/pty is the directory, `@podium/process` the specifier), no
 * `@podium/daemon`, no relative reach into apps/daemon or packages/pty/src.
 * Restarts of either side are independent events, which holds only while the
 * server holds neither a process nor a socket (layers §1b ServerSession row).
 * Harness knowledge stays with the harness-vendor-boundary rule (POD-4737's
 * fence); this rule is the daemon/process half only.
 */
export function checkTerminalObjectsServer(file: string, source: string): Violation[] {
  if (!file.startsWith('apps/server/') || !file.startsWith('apps/server/src/')) return []
  if (isTestFile(file)) return []
  const violations: Violation[] = []
  for (const ref of extractImports(source)) {
    const spec = ref.specifier
    if (spec === '@podium/process' || spec.startsWith('@podium/process/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_SERVER_RULE,
        message: `${file}: the server imports '${spec}' — the server holds no process; it decides lifetime policy and the daemon executes it (layers §1b ServerSession row).`,
      })
      continue
    }
    if (spec === '@podium/daemon' || spec.startsWith('@podium/daemon/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_SERVER_RULE,
        message: `${file}: the server imports '${spec}' — the server talks to its daemon mirror through the seam (control + stream ports), never through daemon code (layers §3).`,
      })
      continue
    }
    const target = resolveTerminalObjectsRelative(file, spec)
    if (
      target !== null &&
      (target.startsWith('apps/daemon/') || target.startsWith('packages/pty/src/'))
    ) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_SERVER_RULE,
        message: `${file}: the server reaches '${spec}' (→ ${target}) — daemon and process code are the machine's side; the server side ends at the seam (layers §3).`,
      })
    }
  }
  return violations
}

/**
 * Rule terminal-objects-primitives — nothing reaches a process primitive
 * except through the package.
 *
 * No file outside packages/pty reaches a process primitive (pty backends,
 * podium-host, the abduco attach client) by any route but the `@podium/process` package door —
 * which the manifest's consumer restriction already holds to apps/daemon and
 * the build tier. This rule closes the other route: a relative import that
 * walks into packages/pty/src bypasses the package entirely, and a bare
 * `node-pty` specifier skips both gates. scripts/ is exempt (L5 build tier
 * composes everything: scripts/build-bun.ts packages the Rust host), and
 * tests are exempt (integration scaffolding drives the real backend).
 */
export function checkTerminalObjectsPrimitives(file: string, source: string): Violation[] {
  if (file.startsWith('scripts/') || workspaceOf(file) === 'scripts') return []
  if (file.startsWith(PROCESS_SRC_DIR) || isTestFile(file)) return []
  const violations: Violation[] = []
  for (const ref of extractImports(source)) {
    const spec = ref.specifier
    if (spec === 'node-pty' || spec.startsWith('node-pty/')) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_PRIMITIVES_RULE,
        message: `${file}: imports '${spec}' — pty backends live in @podium/process and are reached through its door by its consumers (layers §2). Nothing outside the process package names a backend directly.`,
      })
      continue
    }
    const target = resolveTerminalObjectsRelative(file, spec)
    if (target !== null && target.startsWith(PROCESS_SRC_DIR)) {
      violations.push({
        file,
        specifier: spec,
        rule: TERMINAL_OBJECTS_PRIMITIVES_RULE,
        message: `${file}: reaches '${spec}' (→ ${target}) — a relative walk into the process kernel bypasses the @podium/process package door and its consumer restriction (layers §2). Import the package subpath instead.`,
      })
    }
  }
  return violations
}

/**
 * Rule history-from-disk — agent history is read from disk, never from the
 * live protocol (POD-4784, ADR 10 Decision B).
 *
 * History is at-rest data: no family answers transcript.history from a
 * protocol call or from process memory; the protocol stream carries deltas
 * only. Mechanically: a `history` implementation inside a `transcript: { … }`
 * object under `packages/harness/src/driver/families/` must never read its
 * protocol client — no `session.client`, no `makeClient`-built client, no
 * `fetch(`, no JSON-RPC `.call(`, no transport write, and none of the
 * per-protocol history-shaped literals (`thread/read`, `/message`,
 * `session/load`). The Store read (`host.readHistory`,
 * `host.readTranscript`, `deps.transcript.readHistory`, or the shared
 * `readEngineHistoryFromGrammar` over `transcriptSourceFromGrammar`) is the
 * one port every family receives.
 *
 * SCOPE is the function BODY, not the file: the same runtime files
 * legitimately drive their protocol clients everywhere else (turns,
 * interrupts, health, export), so an import-level ban would refuse the
 * driver itself. Only the history body is held.
 *
 * WHAT THIS DOES NOT SEE, said rather than left to be discovered: a history
 * implementation that delegates by NAME (`transcript: { history }` with the
 * function defined elsewhere) carries no body to inspect and is skipped — the
 * families all inline theirs, so an outline would be the novelty worth a
 * review look anyway. Comment-stripped, like every other source-shape rule
 * here, so that DOCUMENTING the prohibition — which the history bodies do at
 * length (`thread/read` returns exactly what the file holds) — cannot trip
 * the lint enforcing it.
 */
export const HISTORY_FROM_DISK_RULE = 'history-from-disk'

/** Protocol-client signals forbidden inside a driver's history body. */
const HISTORY_PROTOCOL_CLIENT_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: 'session.client', re: /\bsession\s*\.\s*client\b/ },
  { label: 'client', re: /\bclient\b/ },
  { label: 'makeClient', re: /\bmakeClient\b/ },
  { label: 'createClient', re: /\bcreate\w*Client\s*\(/ },
  { label: 'fetch(', re: /\bfetch\s*\(/ },
  { label: '.call(', re: /\.\s*call\s*\(/ },
  { label: 'transport', re: /\btransport\b/ },
  { label: 'thread/read', re: /thread\/read/ },
  { label: 'threadRead', re: /\bthreadRead\b/ },
  { label: '/message', re: /\/message\b/ },
  { label: 'session/load', re: /session\/load/ },
  { label: 'CODEX_METHODS', re: /\bCODEX_METHODS\b/ },
  { label: 'GROK_ACP_METHODS', re: /\bGROK_ACP_METHODS\b/ },
]

function isHistoryFromDiskExcluded(file: string): boolean {
  if (isTestFile(file)) return true
  if (
    file.includes('__fixtures__/') ||
    /(?:^|\/)fixtures\//.test(file) ||
    file.endsWith('.fixtures.ts')
  ) {
    return true
  }
  return false
}

export function checkHistoryFromDisk(file: string, source: string): Violation[] {
  if (!file.startsWith(HARNESS_FAMILIES_DIR) || isHistoryFromDiskExcluded(file)) return []
  if (!source.includes('transcript') || !source.includes('history')) return []
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const violations: Violation[] = []
  const checkHistoryBody = (historyNode: ts.Node, bodyText: string): void => {
    const code = stripComments(bodyText)
    for (const { label, re } of HISTORY_PROTOCOL_CLIENT_PATTERNS) {
      if (!re.test(code)) continue
      const line =
        sourceFile.getLineAndCharacterOfPosition(historyNode.getStart(sourceFile)).line + 1
      violations.push({
        file,
        specifier: label,
        rule: HISTORY_FROM_DISK_RULE,
        message: `${file}:${line}: transcript.history reads '${label}' — history is at-rest data: no family answers transcript.history from a protocol call or from process memory; the protocol stream carries deltas only (ADR 10 Decision B, POD-4784). Delegate to the injected Store port (host.readHistory) over transcriptSourceFromGrammar instead.`,
      })
      return
    }
  }
  const checkTranscriptObject = (members: ts.NodeArray<ts.Node>): void => {
    for (const member of members) {
      let historyNode: ts.Node | undefined
      let body: ts.Node | undefined
      if (
        (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) &&
        member.name !== undefined &&
        ts.isIdentifier(member.name) &&
        member.name.text === 'history'
      ) {
        historyNode = member
        body = member.body
      } else if (
        ts.isPropertyAssignment(member) &&
        ts.isIdentifier(member.name) &&
        member.name.text === 'history'
      ) {
        const init = member.initializer
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          historyNode = member
          body = init.body
        }
      } else if (
        ts.isPropertyDeclaration(member) &&
        member.name !== undefined &&
        ts.isIdentifier(member.name) &&
        member.name.text === 'history' &&
        member.initializer !== undefined &&
        (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
      ) {
        historyNode = member
        body = member.initializer.body
      }
      if (historyNode === undefined || body === undefined) continue
      checkHistoryBody(historyNode, body.getText(sourceFile))
    }
  }
  const visit = (node: ts.Node): void => {
    const transcriptMembers = (init: ts.Expression): ts.NodeArray<ts.Node> | undefined => {
      const current = ts.isParenthesizedExpression(init) ? init.expression : init
      return ts.isObjectLiteralExpression(current) ? current.properties : undefined
    }
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'transcript'
    ) {
      const members = transcriptMembers(node.initializer)
      if (members) checkTranscriptObject(members)
    } else if (
      ts.isMethodDeclaration(node) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'transcript' &&
      node.body
    ) {
      // A `transcript()` method returning an object — not a shape the families
      // use today, but the same hold applies if one ever arrives.
      const ret = node.body.statements.find(ts.isReturnStatement)?.expression
      if (ret) {
        const members = transcriptMembers(ret)
        if (members) checkTranscriptObject(members)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return violations
}

/** Hot paths consume explicitly injected ports (hot-path-ports.ts), never
 * import a repository. This participates in the whole-repo sweep. */
export function checkHotPathStoreBoundary(file: string, source: string): Violation[] {
  if (isTestFile(file) || file === 'apps/server/src/gateway/feed-test-plumbing.ts') return []
  const hot =
    file.startsWith('apps/server/src/gateway/') ||
    [
      'apps/server/src/modules/sessions/daemon-lifecycle.ts',
      'apps/server/src/modules/messages/scheduler.ts',
      'apps/server/src/feed-visibility.ts',
    ].includes(file)
  if (!hot) return []
  return extractImports(source).flatMap((ref) => {
    const target = ref.specifier.startsWith('.')
      ? relative(process.cwd(), resolve(dirname(file), ref.specifier))
          .split(sep)
          .join('/')
      : ref.specifier.replace(/^@podium\/server(?:\/src)?(?=\/|$)/, 'apps/server/src')
    if (!/^apps\/server\/src\/store(?:[/.]|$)/.test(target)) return []
    // The operation scope carries memo slots and their operation lifetime only. It
    // imports no database and supplies no repository reads or writes.
    if (target === 'apps/server/src/store/executor/operation-scope') return []
    return [
      {
        rule: 'hot-path-store-boundary',
        file,
        specifier: ref.specifier,
        message:
          'Hot paths receive a named port (hot-path-ports.ts); store imports belong to composition and persistence.',
      },
    ]
  })
}

/** The pool takes runtime ports, never engine values. App product code takes
 * pool APIs, never fixture oracles. Tests and explicitly separate harnesses
 * can wire those implementations; shipped app code cannot reach the retained
 * oracles or test workspace. */
export function checkClientGraphBoundaries(file: string, source: string): Violation[] {
  if (isTestFile(file) || /\/harness\//.test(file)) return []
  // Vite/Vitest configs are build-tier tooling (workspaceOf === 'scripts'), not
  // shipped app code; they may consume the pool's perf meter plugin.
  if (workspaceOf(file) === 'scripts') return []
  const graph = file.startsWith('packages/client-graph/src/')
  const app = file.startsWith('apps/')
  if (!graph && !app) return []
  const ast = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const refs: ImportRef[] = []
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const named = clause?.namedBindings
      refs.push({
        specifier: node.moduleSpecifier.text,
        typeOnly:
          !!clause?.isTypeOnly ||
          (!!clause &&
            !clause.name &&
            !!named &&
            ts.isNamedImports(named) &&
            named.elements.length > 0 &&
            named.elements.every((element) => element.isTypeOnly)),
      })
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const named = node.exportClause
      refs.push({
        specifier: node.moduleSpecifier.text,
        typeOnly:
          node.isTypeOnly ||
          (!!named &&
            ts.isNamedExports(named) &&
            named.elements.length > 0 &&
            named.elements.every((element) => element.isTypeOnly)),
      })
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      refs.push({ specifier: node.moduleReference.expression.text, typeOnly: node.isTypeOnly })
    } else if (ts.isImportTypeNode(node)) {
      // An import() type is erased. Apps still may not name diagnostics types.
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
        refs.push({ specifier: node.argument.literal.text, typeOnly: true })
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteralLike(arg)) refs.push({ specifier: arg.text, typeOnly: false })
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  const violations: Violation[] = []
  for (const ref of refs) {
    const path = resolveModulePath(file, ref.specifier)
    // The root barrel re-exports the engine. Neutral values must name their
    // own subpath so a barrel cannot hide an engine value dependency.
    if (
      graph &&
      !ref.typeOnly &&
      (/^@podium\/client-core(?:$|\/(?:engine|runtime-root)(?:\/|$))/.test(ref.specifier) ||
        (path !== null &&
          /^packages\/client-core\/src(?:$|\/index$|\/(?:engine|runtime-root)(?:\/|$))/.test(path)))
    ) {
      violations.push({
        file,
        specifier: ref.specifier,
        rule: 'client-graph-engine-values',
        message: `${file}: the pool may not import engine values or the client-core root barrel ('${ref.specifier}'). Take a runtime port or use a neutral client-core subpath; engine types are allowed (POD-4286 §4).`,
      })
    }
    if (
      app &&
      (/^@podium\/client-graph\/diagnostics(?:\/|$)/.test(ref.specifier) ||
        (path !== null &&
          /^(?:packages\/client-graph\/(?:src\/)?diagnostics|tests\/worklist)(?:\/|$)/.test(
            path,
          )) ||
        /^@podium\/worklist-tests(?:\/|$)/.test(ref.specifier))
    ) {
      violations.push({
        file,
        specifier: ref.specifier,
        rule: 'apps-client-graph-diagnostics',
        message: `${file}: product apps may not import pool diagnostics ('${ref.specifier}'), including types. Use the pool's product API; fixture oracles belong in tests or harnesses (POD-4286 §4).`,
      })
    }
  }
  return violations
}

export function checkFile(
  file: string,
  source: string,
  ownAdapterCtx?: HarnessOwnAdapterCtx,
): Violation[] {
  return [
    ...checkClientGraphBoundaries(file, source),
    ...checkIssuePredicates(file, source),
    ...checkHarnessOwnAdapter(file, source, ownAdapterCtx),
    ...checkTerminalObjectsProcess(file, source),
    ...checkTerminalObjectsTerminal(file, source),
    ...checkTerminalObjectsDriver(file, source),
    ...checkTerminalObjectsServer(file, source),
    ...checkTerminalObjectsPrimitives(file, source),
    ...checkHistoryFromDisk(file, source),
    ...checkHotPathStoreBoundary(file, source),
    ...checkReplicaDirection(file, source),
    ...checkStoreRawHandles(file, source),
    ...checkRepositoryDbCapture(file, source),
    ...checkProjectionSqlIdentifiers(file, source),
    ...checkAsyncBooleanPredicate(file, source),
    ...checkSequentialPromiseCombinator(file, source),
    ...checkParallelNestedScope(file, source),
    ...checkDrizzleTransaction(file, source),
    ...checkDrizzleImportHome(file, source),
    ...checkSqlRawLiteral(file, source),
    ...checkCacheTableAnnouncement(file, source),
    ...checkSyncKernelPurity(file, source),
    ...checkSessionBindingFieldAccess(file, source),
    ...checkUiStorageOwnership(file, source),
    ...checkConsoleOwnership(file, source),
  ]
}

// ---------------------------------------------------------------------------
// Console ownership (POD-1905, chunk 6 of the logging strategy —
// docs/superpowers/specs/2026-08-11-logging-strategy-plan.md).
//
// Diagnostics go through `@podium/logger`; `console.*` is reserved for the
// places where console output IS the product. Without this rule the sweep is a
// one-time tidy: every chunk before it converted call sites that nothing stops
// being re-added, and a diagnostic written to `console` in a detached server or
// a phone goes nowhere at all — no file, no ring buffer, no forwarding.
//
// WHAT IS OUT OF SCOPE, said rather than left to be inferred:
//   - `scripts/` and `apps/<x>/scripts/**` (both are `workspaceOf` === 'scripts'
//     via APP_BUILD_TIER_RE). Build and audit tooling prints to a terminal by
//     definition; there is no sink to route it to.
//   - RUST. `apps/desktop/src-tauri`'s `println!`/`eprintln!` are not reachable
//     by this check at all — `walk()` only yields `.ts`/`.tsx`. The desktop
//     crate's own stderr mirror lives inside its logging module and is that
//     sink's business; nothing here claims to police it.
//   - Bare REFERENCES to a console method. The pattern matches a CALL, so
//     `apps/server/src/migrations/restore.ts`'s `stdout: (s: string) => void =
//     console.log` — an injected CLI-output default, the plan's first named
//     exemption — is outside it by construction rather than by listing.
//     `const c = console; c.log(x)` would evade it too; that is the accepted
//     ceiling of a source-text rule, not an oversight.
// ---------------------------------------------------------------------------

/** Trees held to the rule. `scripts` is absent on purpose (see the block above). */
const CONSOLE_PRODUCT_ROOTS = ['apps/', 'packages/'] as const

/**
 * Directory-shaped carve-outs, checked as PATH SEGMENTS rather than as a
 * `*.test.ts` glob — POD-1906's review found the glob would have swept
 * `apps/server/src/test-support/capture-logs.ts` and the daemon/web fixtures,
 * which are test infrastructure that simply is not named `.test.ts`.
 * `isTestFile` already covers `.test.`/`.spec.` and `test/ tests/ __tests__/`;
 * these are the two segment names it does not know about.
 */
const CONSOLE_TEST_DIR_SEGMENTS = ['test-support', 'fixtures'] as const

/**
 * Workspaces where console output is the product, exempt WHOLESALE:
 *
 *  - `apps/cli` — every line it prints is the user's answer. The plan says so
 *    in as many words ("CLI user-facing output explicitly stays"), and chunk 2
 *    already routed the CLI's non-user-facing diagnostics (detached spawns, the
 *    safety net) through the logger, so what is left here is output.
 *  - `packages/logger` — the console sink cannot log through itself.
 */
const CONSOLE_EXEMPT_WORKSPACES: ReadonlySet<string> = new Set(['apps/cli', 'packages/logger'])

/**
 * Exact files where console output is the feature. Each needs a positive reason
 * of the same kind as the ones here — "console output IS what this produces" —
 * never "converting it was awkward".
 */
const CONSOLE_EXEMPT_FILES: ReadonlySet<string> = new Set([
  // THE IMPORTANT TWO (whole-epic review): the degraded-notice escape hatches
  // inside the logging module itself. Routing them through the logger builds
  // the log-about-logging loop they exist to break — the forwarding sink
  // reporting that forwarding is degraded, through the degraded sink.
  'packages/client-core/src/logging/forward-sink.ts',
  'packages/client-core/src/logging/crash.ts',
  // Perf harnesses: their measurements ARE console output, and this one uses
  // `console.table`, which the pattern below deliberately covers (any method,
  // not an enumerated list) — so the exemption has to be explicit rather than
  // arriving free because nobody thought of `table`.
  'packages/client-core/src/perf/switch-trace.ts',
  // Console output behind its own enable flag — the diagnostics ARE the feature.
  'packages/terminal-client/src/terminal-diagnostics.ts',
  // Build-time stdout belongs to the CLI category.
  // Test-fixture BUILD output. Named as well as covered by the `test-support`
  // segment above, because it is the file the plan called out by path.
  'apps/server/src/test-support/pre-migrated-store.build.ts',
  // The Turso append proof's measurement harness (POD-3250): the round-trip and
  // latency table it prints IS its product, same category as the perf harnesses
  // above. It is a spike, not wired into the server, and nothing imports it.
  'apps/server/src/store/spike/turso-append/run-proofs.ts',
  // The same spike's CONCURRENCY check (POD-3358). Its product is the two-arm
  // verdict it prints — two runs at once, namespaced and then deliberately
  // shared — which is evidence a human reads, not a log a service emits.
  'apps/server/src/store/spike/turso-append/namespace-check.ts',
  // The same spike's DEFEAT check (POD-3357). Its product is the defeat list it
  // prints: for each invariant `run-proofs.ts` asserts, the same proof run again
  // with that invariant deliberately broken, shown going red. A human reads the
  // table to decide whether the hosted gate is evidence or decoration.
  'apps/server/src/store/spike/turso-append/defeat-check.ts',
  // Mobile e2e probes (POD-5615): each probe drives the app and prints its
  // diagnostics for a human to read — the printed evidence IS the product,
  // not a log a service emits.
  'apps/mobile/e2e/pod1251-chrome-diag.ts',
  'apps/mobile/e2e/pod1251-jump.ts',
  'apps/mobile/e2e/pod1251-open-pin.ts',
  'apps/mobile/e2e/pod1251-probe.ts',
  'apps/mobile/e2e/pod1251-serve.ts',
  'apps/mobile/e2e/pod1251-touch.ts',
  'apps/mobile/e2e/pod1251-watch.ts',
  'apps/mobile/e2e/pod1356-deck-filter.ts',
  'apps/mobile/e2e/pod1358-inspector.ts',
  'apps/mobile/e2e/pod1666-composer-inset.ts',
  // Web e2e shot/probe scripts (POD-5615): screenshot, probe and verify scripts
  // whose printed progress and diagnostics are the evidence a human reads.
  'apps/web/e2e/pod1158-diag.ts',
  'apps/web/e2e/pod1158-live-webkit.ts',
  'apps/web/e2e/pod1158-unroll-engine.ts',
  'apps/web/e2e/pod1160-probe.ts',
  'apps/web/e2e/pod1192-harness-sweep.ts',
  'apps/web/e2e/pod1192-live-shelf.ts',
  'apps/web/e2e/pod1192-shelf-flicker.ts',
  'apps/web/e2e/pod1192-smoke.ts',
  'apps/web/e2e/pod1201-shots.ts',
  'apps/web/e2e/pod1203-coldstart-shots.ts',
  'apps/web/e2e/pod1213-shelf-align.ts',
  'apps/web/e2e/pod1224-rail.ts',
  'apps/web/e2e/pod1225-shots.ts',
  'apps/web/e2e/pod1253-harness.ts',
  'apps/web/e2e/pod1253-preroll-rep.ts',
  'apps/web/e2e/pod1253-raf-control.ts',
  'apps/web/e2e/pod1253-sidebar-probe.ts',
  'apps/web/e2e/pod1253-sidebar-shot.ts',
  'apps/web/e2e/pod1253-spawn-hover.ts',
  'apps/web/e2e/pod1253-spawn-label.ts',
  'apps/web/e2e/pod1271-status-picker-shots.ts',
  'apps/web/e2e/pod1285-newtask-shots.ts',
  'apps/web/e2e/pod1289-shots.ts',
  'apps/web/e2e/pod1298-errorpage-shots.ts',
  'apps/web/e2e/pod1306-spine.ts',
  'apps/web/e2e/pod1320-shot.ts',
  'apps/web/e2e/pod1457-dock-launch.ts',
  'apps/web/e2e/pod1469-agent-chip.ts',
  'apps/web/e2e/pod1469-composer-shots.ts',
  'apps/web/e2e/pod1469-review-verify.ts',
  'apps/web/e2e/pod1469-sidebar-shot.ts',
  'apps/web/e2e/pod1470-sidebar-menu.ts',
  'apps/web/e2e/pod1607-idle-cost.ts',
  'apps/web/e2e/pod1618-dock-rename-shots.ts',
  'apps/web/e2e/pod1669-verify.ts',
  'apps/web/e2e/pod1859-cost-shots.ts',
  // Web dev-harness proofs and profiles (POD-5615): the printed tables, profiles
  // and replay verdicts ARE the product — evidence a human reads, same category
  // as the perf harnesses above.
  'apps/web/harness/account-switch-proof.ts',
  'apps/web/harness/conversation-stream-ab.ts',
  'apps/web/harness/full-screen-click-profile.ts',
  'apps/web/harness/full-screen-profile-analyze.ts',
  'apps/web/harness/heap-owners-selftest.ts',
  'apps/web/harness/heap-owners.ts',
  'apps/web/harness/idle-cost-entry.tsx',
  'apps/web/harness/issue-board-controls.ts',
  'apps/web/harness/issue-board-proof.ts',
  'apps/web/harness/issue-board-replay.ts',
  'apps/web/harness/issue-chips-proof.ts',
  'apps/web/harness/issue-record-memory.ts',
  'apps/web/harness/live-sidebar-profile.ts',
  'apps/web/harness/mission-layout-guard.ts',
  'apps/web/harness/old-vs-new-cpu.ts',
  'apps/web/harness/pool-memory-report.ts',
  'apps/web/harness/pool-memory.ts',
  'apps/web/harness/selection-runtime.ts',
  'apps/web/harness/sidebar-acceptance.ts',
  'apps/web/harness/sidebar-actions-proof.ts',
  'apps/web/harness/sidebar-renderer-proof.ts',
  'apps/web/harness/speed-gate.ts',
  'apps/web/harness/workspace-private-replay.ts',
  // Feature proof and replay files (POD-5615): browser evidence and operator
  // replay scripts whose printed output is the verdict.
  // API types build script (POD-5615): build-time stdout, same category as the
  // test-fixture build output above.
  'packages/api-types/build.ts',
  // Client-graph diagnostics replays (POD-5615): offline replay and measurement
  // tools whose printed evidence is the product.
  'packages/client-graph/scripts/sidebar-burst-profile.ts',
  'packages/client-graph/scripts/large-answer-profile.ts',
  // Client-graph pool development guards: warn-once diagnostics asserted on
  // console.warn by read-warnings.test.ts and phone-body-readers.test.ts.
  'packages/client-graph/src/shared/raw-relation-warnings.ts',
  'packages/client-graph/src/collections.ts',
  // iOS startup reporter: writes one native OSLog line, falling back to
  // console.info when the optional native writer is absent.
  'apps/mobile/src/lib/startup-reporter.ios.ts',
  // Child-process entry for live database file reads: stderr is its error
  // channel to the parent process.
  'apps/server/src/migrations/live-file-child.ts',
])

/**
 * A console METHOD CALL — any method, `table` and `dir` and `group` included.
 * `\s*` around the dot so a line-broken call cannot slip past; no leading
 * boundary guard, so `globalThis.console.warn(...)` is caught too.
 */
const CONSOLE_METHOD_CALL = /\bconsole\s*\.\s*[A-Za-z_$][\w$]*\s*\(/

/**
 * Rule `console-ownership`: product source logs through `@podium/logger`.
 * Comment-stripped, like every other source-shape rule here, so that
 * DOCUMENTING the prohibition — which this file and docs/agents/logging.md both
 * do at length — cannot trip the lint enforcing it.
 */
export function checkConsoleOwnership(file: string, source: string): Violation[] {
  if (isTestFile(file)) return []
  if (workspaceOf(file) === 'scripts') return []
  if (!CONSOLE_PRODUCT_ROOTS.some((p) => file.startsWith(p))) return []
  if (CONSOLE_EXEMPT_WORKSPACES.has(workspaceOf(file))) return []
  if (CONSOLE_EXEMPT_FILES.has(file)) return []
  // Dev-harness fixtures and perf scaffolding are not shipped product code;
  // their shot/probe output is evidence read by a human (see
  // isHarnessFixturePath).
  if (isHarnessFixturePath(file)) return []
  const segments = file.split('/')
  if (CONSOLE_TEST_DIR_SEGMENTS.some((d) => segments.includes(d))) return []
  const hit = CONSOLE_METHOD_CALL.exec(stripComments(source))
  if (!hit) return []
  return [
    {
      file,
      specifier: hit[0].replace(/\s*\($/, ''),
      rule: 'console-ownership',
      message: `${file}: '${hit[0].replace(/\s*\($/, '')}' — product code logs through @podium/logger, not the console (POD-1905). Use \`createLogger('<pkg>:<module>')\` and pass structured fields; see docs/agents/logging.md. If console output IS this file's product (CLI stdout, a perf harness, the logger's own degrade notice), add it to CONSOLE_EXEMPT_FILES here with the reason.`,
    },
  ]
}

// ---------------------------------------------------------------------------
// Architecture manifest (POD-296) — the tag-derived matrix, run alongside the
// legacy rules above. See scripts/architecture-manifest.ts for the tags and why
// the two rule families coexist (POD-335 retires the legacy eight, each only
// once an equivalent manifest constraint exists).
// ---------------------------------------------------------------------------

/** Classifier engine is harness-core-internal; provider rules stay private to their owning manifest. */
export function checkHarnessClassifierBoundary(file: string, source: string): Violation[] {
  const violations: Violation[] = []
  for (const ref of extractImports(source)) {
    if (
      ref.specifier.includes('agent-state/transcript-classifier') &&
      !file.startsWith('packages/harness/')
    ) {
      violations.push({
        file,
        specifier: ref.specifier,
        rule: 'harness-classifier-boundary',
        message: `${file}: classifier engine is internal to packages/harness`,
      })
    }
    if (
      ref.specifier.includes('claude-code-classifier') &&
      file !== 'packages/harness/src/adapters/claude-code/index.ts' &&
      file !== 'packages/harness/src/manifests/claude-code-classifier.ts'
    ) {
      violations.push({
        file,
        specifier: ref.specifier,
        rule: 'harness-classifier-boundary',
        message: `${file}: Claude classifier rules are private to the Claude manifest`,
      })
    }
  }
  return violations
}

/**
 * THE SERVER MOVE'S TRANSPORT IS ITS OWN (POD-8122). `apps/server/src/modules/server-transfer/
 * transport.ts` sends the ten request frames of a server move and nothing else: it is the one
 * request transport besides machine commands and machine queries, kept because the database
 * that holds command rows is what a move carries. No file outside its module may import it, so
 * no other feature can grow a second request broker on it.
 */
export const SERVER_MOVE_TRANSPORT_RULE = 'server-move-transport-private'
const SERVER_MOVE_MODULE = 'apps/server/src/modules/server-transfer/'

export function checkServerMoveTransportPrivate(file: string, source: string): Violation[] {
  if (file.startsWith(SERVER_MOVE_MODULE)) return []
  return extractImports(source)
    .filter((ref) => /(^|\/)server-transfer\/transport(\.[jt]s)?$/.test(ref.specifier))
    .map((ref) => ({
      file,
      specifier: ref.specifier,
      rule: SERVER_MOVE_TRANSPORT_RULE,
      message: `${file}: the server move's transport is private to ${SERVER_MOVE_MODULE} (POD-8122); a request to a machine is a machine command or a machine query`,
    }))
}

// ---------------------------------------------------------------------------
// UI storage ownership (POD-329) — the only places that may call localStorage /
// AsyncStorage method APIs are the ui-state module and the replica persistence
// adapter family (plus platform composition roots that inject storage).
//
// Theme pre-auth raw access lives inside ui-state.ts via read/writePreAuthTheme.
// A new composition root that injects window.localStorage into createReplica
// must be added to SANCTIONED_UI_STORAGE_FILES with a reason comment stating
// why the next entry would need the same justification (POD-1251 standard).
// ---------------------------------------------------------------------------

/**
 * Exact product files permitted to call localStorage / AsyncStorage methods.
 * Adding an entry requires the same positive reason as the others: either the
 * sole UI-state owner, the replica persistence adapter, or a composition root
 * that *injects* storage into that adapter (never a feature component).
 */
const SANCTIONED_UI_STORAGE_FILES: ReadonlySet<string> = new Set([
  // Sole UI persistence module — including the theme pre-auth exception.
  'packages/client-core/src/ui-state.ts',
  // Replica persistence adapter family.
  'packages/client-core/src/replica/async-storage.ts',
  'packages/client-core/src/replica/principal-storage.ts',
  'packages/client-core/src/replica/contract.ts',
  'packages/client-core/src/replica/kernel/side-cache.ts',
  'packages/client-core/src/replica/kernel/facade.ts',
  // Platform composition roots that inject storage into the replica factory.
  // NEXT entry must be a composition root that wires StorageApi into createReplica
  // (or its AsyncStorage twin), never a feature surface that reads a key ad hoc.
  'apps/web/src/lib/kernelReplica.ts',
  'apps/web/src/lib/use-kernel-replica.ts',
  'apps/mobile/src/client/MobileClientProvider.tsx',
  // Accounts profile-metadata browser adapter (POD-5615): the same category as
  // the replica adapter family — installation records available BEFORE a
  // principal replica opens, so they cannot route through it. Server profiles
  // choose the scoped keys; credentials and UI state keep separate owners.
  'packages/client-core/src/accounts/storage.ts',
  // Update restart handoff, single measured key (POD-5615, owned by POD-2225):
  // the watched-operation id crosses one restart, principal or no principal,
  // and every ui-state home is closed to it by a guard that exists for a
  // reason (see the file's own exception note). POD-2225's measurement moves
  // it; until answered, this entry holds the one key and licenses no second.
  'apps/web/src/features/updates/use-update-state.ts',
])

/** Product trees held to the storage-ownership rule (tests are exempt). */
const UI_STORAGE_PRODUCT_PREFIXES = [
  'apps/web/src/',
  'apps/mobile/src/',
  'packages/client-core/src/',
  'packages/terminal-client/src/',
] as const

/** Method access only — bare mentions and comments are not a finding. */
const UI_STORAGE_METHOD_CALL =
  /(?:(?:globalThis|window)\.)?localStorage\s*\??\.(?:getItem|setItem|removeItem|clear)\b|\bAsyncStorage\s*\??\.(?:getItem|setItem|removeItem|multiGet|multiSet|getAllKeys|clear)\b/

/**
 * Rule: UI storage ownership (POD-329). Feature code routes every persisted
 * key through ui-state / the replica adapter; direct browser or RN storage
 * method calls outside the sanctioned set are a hard failure.
 */
export function checkUiStorageOwnership(file: string, source: string): Violation[] {
  if (isTestFile(file)) return []
  if (!UI_STORAGE_PRODUCT_PREFIXES.some((p) => file.startsWith(p))) return []
  if (SANCTIONED_UI_STORAGE_FILES.has(file)) return []
  // Comment-stripped so documenting the prohibition cannot trip the rule.
  if (!UI_STORAGE_METHOD_CALL.test(stripComments(source))) return []
  return [
    {
      file,
      specifier: 'localStorage|AsyncStorage',
      rule: 'ui-storage-ownership',
      message: `${file}: direct localStorage/AsyncStorage method access is reserved for packages/client-core/src/ui-state.ts and the replica persistence adapter (POD-329). Route the key through ui-state or inject storage at a composition root.`,
    },
  ]
}

/**
 * Rule `feature-single-home` — a workspace's OWNED features have exactly one
 * definition site (POD-335, generalising legacy rule 7).
 *
 * The manifest's `features` tag has always declared ownership and the unit tests
 * have always asserted it is exclusive; what it lacked was an ENFORCEMENT ARM
 * over source. Legacy rule 7 was that arm for one workspace, hard-coded:
 * `@podium/model` is the single home for the predicates it exports, and no
 * `packages/*` file may DECLARE a top-level binding under the same name.
 *
 * TWO THINGS CHANGE HERE, and both make it stricter rather than merely tidier:
 *
 *  1. The home is read from the MANIFEST (`featureHome`) instead of a constant,
 *     so moving a feature moves its rule with it.
 *  2. `apps/*` is held to it too. Rule 7 only ever looked at `packages/*`, which
 *     is the wrong half: a server module re-declaring `issueStageOf` is exactly
 *     as much a second definition as a client one, and rather more likely.
 *
 * Re-EXPORTING the home's binding stays fine and is encouraged — the pattern is
 * `export { x } from '@podium/model'`, which declares nothing. Only a NEW
 * declaration under an owned name is flagged.
 */
const FEATURE_SINGLE_HOME_WORKSPACE = 'packages/model'

export function checkFeatureSingleHome(
  file: string,
  source: string,
  ownedNames: ReadonlySet<string>,
): Violation[] {
  if (ownedNames.size === 0) return []
  if (!file.startsWith('packages/') && !file.startsWith('apps/')) return []
  if (file.startsWith(`${FEATURE_SINGLE_HOME_WORKSPACE}/`)) return []
  if (isTestFile(file)) return []
  const home = tagsFor(FEATURE_SINGLE_HOME_WORKSPACE)
  const violations: Violation[] = []
  for (const m of stripComments(source).matchAll(TOP_LEVEL_DECL_RE)) {
    const name = m[1]
    if (name && ownedNames.has(name)) {
      violations.push({
        file,
        specifier: name,
        rule: 'feature-single-home',
        message: `${file}: redefines '${name}', which ${FEATURE_SINGLE_HOME_WORKSPACE} already exports. That workspace OWNS ${(home?.features ?? []).join(', ')} in the architecture manifest, and ownership is exclusive — import the binding from '@podium/model' instead. Re-exporting the imported binding is fine; declaring a new one under the same name is a second definition that is free to drift.`,
      })
    }
  }
  return violations
}

/**
 * Rule `manifest-open-entrypoint` — the declared open surface of a
 * capability-restricted workspace stays narrow and ENUMERABLE (POD-335).
 *
 * `packages/harness` restricts its consumers to the machine host and the build
 * tier, and declares one open entrypoint (`@podium/harness/metadata`) that
 * anyone may import. This rule is what keeps that declaration from becoming the
 * hole it would otherwise be:
 *
 *  (a) NO STAR RE-EXPORT. `export * from './registry.js'` in an open entrypoint
 *      would re-open the whole package in one line, silently, and the diff would
 *      look like a tidy-up.
 *  (b) NO PROCESS-DRIVING EXPORT NAME, and no direct import of a process API.
 *
 * WHY THIS IS A SURFACE CHECK AND NOT A CLOSURE CHECK, stated rather than left
 * to be discovered: the metadata functions resolve through `AGENT_MANIFESTS`,
 * and the manifests' own closure legitimately reaches `node:child_process`, so a
 * transitive walk would refuse the entire surface and prove nothing about it.
 * What is provable is that the surface cannot WIDEN without someone editing an
 * explicit named list — which is precisely the review checkpoint the exception
 * exists to force. The complementary guarantee comes from
 * `manifest-consumers`: everything except the named entrypoints is still shut.
 */
const PROCESS_DRIVING_EXPORT_RE =
  /\b(launch|spawn|exec|execute|probe|attach|detach|kill|terminate|write|send|drive|resume|start|stop)[A-Z]\w*/

const PROCESS_API_SPECIFIERS = /^(?:node:child_process|node-pty|execa|@podium\/pty)/

export function checkOpenEntrypoints(repoRoot: string): Violation[] {
  const violations: Violation[] = []
  for (const [workspace, tags] of Object.entries(MANIFEST)) {
    for (const specifier of tags.openEntrypoints ?? []) {
      const rel = specifier.slice(specifier.indexOf('/', '@podium/'.length) + 1)
      const file = `${workspace}/src/${rel}.ts`
      let source: string
      try {
        source = readFileSync(join(repoRoot, file), 'utf8')
      } catch {
        violations.push({
          file,
          specifier,
          rule: 'manifest-open-entrypoint',
          message: `${file}: declared open entrypoint '${specifier}' of ${workspace} does not exist — a missing module makes this check vacuously green. Create it or remove the entry from openEntrypoints in scripts/architecture-manifest.ts.`,
        })
        continue
      }
      const stripped = stripComments(source)
      if (/\bexport\s*\*\s*from\b/.test(stripped)) {
        violations.push({
          file,
          specifier,
          rule: 'manifest-open-entrypoint',
          message: `${file}: an open entrypoint may not \`export *\` — that re-opens the whole capability-restricted package in one line. List every export by name, so widening the surface is an edit someone has to make deliberately.`,
        })
      }
      for (const m of stripped.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:,|\}|$)/gm)) {
        const name = m[1] ?? ''
        if (PROCESS_DRIVING_EXPORT_RE.test(name)) {
          violations.push({
            file,
            specifier,
            rule: 'manifest-open-entrypoint',
            message: `${file}: exports '${name}' from the open entrypoint '${specifier}'. The open surface carries FACTS ABOUT SOFTWARE ("what is this CLI, what can it do, what did it write"), never ACTIONS ON A HOST. An action belongs on the machine host (apps/daemon), which is what ${workspace}'s consumer restriction names.`,
          })
        }
      }
      for (const ref of extractImports(stripped)) {
        if (PROCESS_API_SPECIFIERS.test(ref.specifier) && !ref.typeOnly) {
          violations.push({
            file,
            specifier: ref.specifier,
            rule: 'manifest-open-entrypoint',
            message: `${file}: the open entrypoint '${specifier}' directly imports the process API '${ref.specifier}'. That is the capability the consumer restriction exists to contain.`,
          })
        }
      }
    }
  }
  return violations
}

/** Check one file against the MANIFEST rules (layer, platform, role, harness). */
export function checkManifestFile(
  file: string,
  source: string,
  harnessLiterals: readonly string[] = [],
  ownedNames: ReadonlySet<string> = new Set(),
): Violation[] {
  // Dev-harness entries, shot scripts and perf scaffolding are fixtures, never
  // shipped product (POD-4737 D4): they may compose server/mobile fixtures and
  // branch on fixture harnesses to render a scene.
  if (isHarnessFixturePath(file)) return []
  const violations: Violation[] = [
    ...findHarnessBranching(file, source, harnessLiterals),
    ...checkHarnessClassifierBoundary(file, source),
    ...checkServerMoveTransportPrivate(file, source),
    // POD-333 — the deleted compatibility shims stay deleted: neither the file
    // nor an import that resolves to it may come back.
    ...findRetiredFile(file),
    ...findRetiredImports(file, source),
    // POD-329 ownership also runs under the architecture-manifest path so
    // `lint:architecture` cannot sail past a new raw-storage call.
    ...checkUiStorageOwnership(file, source),
    // POD-335 — the feature-ownership arm and the multi-user guardrail.
    ...checkFeatureSingleHome(file, source, ownedNames),
    ...checkAuthzSingleHome(file, source),
  ]
  const from = workspaceOf(file)
  for (const ref of extractImports(source)) {
    // Role tiers are same-workspace edges, which the cross-workspace matrix skips.
    const roleViolation = checkManifestRole(file, ref)
    if (roleViolation) {
      violations.push(roleViolation)
      continue
    }
    // The declared browser surface of every NEUTRAL workspace.
    const browserReach = checkBrowserReach(file, ref)
    if (browserReach) {
      violations.push(browserReach)
      continue
    }
    const to = targetWorkspace(file, ref.specifier)
    if (to === null || to === from) continue
    violations.push(...checkManifestEdge(file, from, to, ref))
  }
  return violations
}

/**
 * Every workspace carrying source must be tagged — otherwise a new package
 * silently sits outside the matrix, which is exactly the drift the manifest
 * exists to prevent.
 */
function checkManifestCoverage(workspaces: ReadonlySet<string>): Violation[] {
  return [...workspaces]
    .filter((w) => tagsFor(w) === null)
    .sort()
    .map((w) => ({
      file: w,
      specifier: w,
      rule: 'manifest-untagged',
      message: `${w}: workspace has source but no entry in MANIFEST — tag it (layer/platform/features) in scripts/architecture-manifest.ts`,
    }))
}

// ---------------------------------------------------------------------------
// Walker + main
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.expo', 'coverage', 'target'])

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      yield* walk(full)
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      yield full
    }
  }
}

export function runCheck(repoRoot: string): {
  violations: Violation[]
  manifest: Violation[]
} {
  const violations: Violation[] = []
  const manifest: Violation[] = []
  const workspaces = new Set<string>()
  const modelExportNames = loadModelExportNames(repoRoot)
  const harnessLiterals = loadHarnessLiterals(repoRoot)
  const vendorLiterals = harnessVendorLiterals(harnessLiterals)
  const ownAdapterCtx = loadHarnessOwnAdapterCtx(repoRoot)
  for (const rootDir of ['apps', 'packages', 'scripts']) {
    for (const abs of walk(join(repoRoot, rootDir))) {
      const file = relative(repoRoot, abs).split(sep).join('/')
      const source = readFileSync(abs, 'utf8')
      workspaces.add(workspaceOf(file))
      violations.push(...checkFile(file, source, ownAdapterCtx))
      violations.push(...checkPrincipalFree(file, source))
      violations.push(...checkHarnessVendorLiterals(file, source, vendorLiterals))
      violations.push(...checkHarnessAmbientAccess(file, source))
      manifest.push(...checkManifestFile(file, source, harnessLiterals, modelExportNames))
    }
  }
  violations.push(...checkDeclaredDeps(repoRoot))
  violations.push(...checkStoreBoundaryLedger(repoRoot))
  violations.push(...checkStageAExitOwnership())
  violations.push(...checkFlipUndeleted(repoRoot))
  violations.push(...checkHostEdgeSeparationAll(repoRoot))
  manifest.push(...checkManifestCoverage(workspaces))
  manifest.push(...checkBrowserGraphAll(repoRoot))
  manifest.push(...checkPlaneLeakAll(repoRoot))
  manifest.push(...checkOpenEntrypoints(repoRoot))
  return { violations, manifest }
}

function main(): void {
  // `--manifest-only` runs the ARCHITECTURE MANIFEST alone and takes its exit
  // code from the ratchet only (new/over-count manifest violations), ignoring
  // the legacy rules entirely. That is what makes the ratchet blockable in CI
  // today: `bun run lint` is `continue-on-error: true` because it is already red
  // — ~249 biome errors (podium #30) plus the agent-host-consumers failures
  // (POD-740) — so a ratchet wired only into `bun run lint` would report a NEW
  // violation and CI would sail straight past it. This mode is green as of the
  // committed allowlist, so `lint:architecture` blocks on its own while the
  // legacy rules stay non-blocking until their reds are burned down.
  const manifestOnly = process.argv.includes('--manifest-only')
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const start = performance.now()
  // `--harness-ambient-only` runs the harness ambient-access ratchet alone over
  // its two scopes (POD-6545). The lean gate (`bun run test`) runs this mode via
  // `lint:harness-ambient`: the full scan is ~50s and carries other families'
  // reds, while this rule must hold on every change during the migration.
  if (process.argv.includes('--harness-ambient-only')) {
    const failed = reportHarnessAmbient(runHarnessAmbientCheck(repoRoot))
    const ms = Math.round(performance.now() - start)
    if (failed) process.exit(1)
    console.log(`${HARNESS_AMBIENT_RULE} OK (${ms}ms) — 0 new, 0 slack`)
    return
  }
  // `--api-boundary-only` runs what a request may import (POD-8185, scripts/api-boundary.ts)
  // alone: the lean gate runs it as `lint:api-boundary`.
  const apiBoundary = manifestOnly ? undefined : runApiBoundary(repoRoot)
  const apiBoundaryFailed = apiBoundary !== undefined && reportApiBoundary(apiBoundary)
  if (process.argv.includes('--api-boundary-only')) {
    const ms = Math.round(performance.now() - start)
    if (apiBoundaryFailed) {
      console.error(
        '\nThe api boundary failed: see docs/agents/server-data.md, "What a request may import".',
      )
      process.exit(1)
    }
    console.log(
      `api boundary OK (${ms}ms) — ${apiBoundary?.reached ?? 0} files reached, ${apiBoundary?.allowlisted ?? 0} allowlisted, 0 new`,
    )
    return
  }
  const { violations, manifest } = runCheck(repoRoot)
  if (process.argv.includes('--probe')) {
    const probeSource = readFileSync(
      join(repoRoot, 'scripts/fixtures/harness-axiom-probe.ts.txt'),
      'utf8',
    )
    manifest.push(
      ...checkManifestFile(
        'packages/pty/src/__harness-axiom-probe.ts',
        probeSource,
        loadHarnessLiterals(repoRoot),
      ),
    )
    // POD-333 — the retired-path rule proves it can still say NO. Unlike the
    // harness probe (whose violations join the run and are allowlisted), this
    // one ASSERTS and throws: `manifest-retired-path` is error-level, so its
    // violations can never be allowlisted, and a probe that merely reported
    // would fail the build every time it worked. Asserting here also gives the
    // rule the property docs/rearch-deletion-audit.md demands of anything whose
    // correct count is zero — the detector watches itself, because nothing else
    // can distinguish "no retired paths remain" from "the resolver broke".
    const retiredProbe = checkManifestFile(
      'apps/web/src/features/__retired-path-probe.ts',
      readFileSync(join(repoRoot, 'scripts/fixtures/retired-path-probe.ts.txt'), 'utf8'),
      [],
    ).filter((v) => v.rule === 'manifest-retired-path')
    // EXIT CODE 3, not 1. `--probe` already exits 1 by design — the harness
    // probe's violation is reported as NEW and fails the run, which is how that
    // probe proves its rule fires. A broken retired-path rule would therefore
    // ALSO exit 1, via somebody else's violation, and read as "the probe ran".
    // A distinct code makes "the guard is dead" impossible to mistake for "the
    // guard fired".
    const fileProbe = findRetiredFile('apps/web/src/lib/home.ts')
    if (retiredProbe.length !== 3 || fileProbe.length !== 1) {
      console.error(
        `\nPROBE FAILED (manifest-retired-path): imports ${retiredProbe.length}/3 ` +
          `(aliased, relative, type-only), file ${fileProbe.length}/1. The rule can no longer ` +
          'refuse a retired path — fix findRetiredImports / resolveModulePath / RETIRED_MODULES ' +
          'in scripts/architecture-manifest.ts before trusting any green from this check.',
      )
      process.exit(3)
    }
    console.log('probe: manifest-retired-path refuses 3/3 import forms and 1/1 re-created file')

    // POD-3519 — `sequential-promise-combinator` proves it can still fire, and
    // proves it still stays quiet. The rule's whole job is to notice something
    // that typechecks clean and reads correctly, so nothing in the tree tells us
    // when it stops noticing: once the nine real sites are fixed, a broken rule
    // and a clean repo are the same green. The fixture is the only thing that
    // can tell them apart.
    //
    // BOTH HALVES are asserted. A check that fires on everything is as useless
    // as one that fires on nothing, and the quiet half carries the exact forms a
    // careless widening would start flagging — a deferred await inside a nested
    // function body, a `.map(async …)`, a non-literal argument. If the loud
    // count is right and the quiet count is not, the rule got broader, not
    // better.
    //
    // EXIT CODE 4, on the same reasoning as the retired-path probe above: 1 is
    // already spoken for by the harness probe's deliberate violation, so a
    // distinct code keeps 'the guard is dead' from reading as 'the guard fired'.
    const seqProbeSource = readFileSync(
      join(repoRoot, 'scripts/fixtures/sequential-promise-all-probe.ts.txt'),
      'utf8',
    )
    const seqProbe = checkSequentialPromiseCombinator(
      'apps/server/src/__sequential-promise-probe.ts',
      seqProbeSource,
    )
    const seqLines = seqProbe
      .map((v) => Number(/:(\d+):/.exec(v.message)?.[1] ?? 0))
      .sort((a, b) => a - b)
    // Derived from the fixture rather than written down: every line of the LOUD
    // function that carries a planted `await` inside a combinator literal. A
    // hand-copied line list is the thing this epic's rule 59 exists to distrust,
    // and it would go stale the first time someone edits a fixture comment.
    const loudBody = seqProbeSource.slice(
      seqProbeSource.indexOf('export async function loud'),
      seqProbeSource.indexOf('export async function quiet'),
    )
    const loudOffset = seqProbeSource
      .slice(0, seqProbeSource.indexOf('export async function loud'))
      .split('\n').length
    const expectedLines = loudBody
      .split('\n')
      .map((text, i) => ({ text, line: loudOffset + i }))
      .filter((l) => /Promise\s*\.\s*(?:all|allSettled|race|any)\s*\(\s*\[/.test(l.text))
      .flatMap((l) => {
        const inner = l.text.slice(l.text.indexOf('['))
        return Array.from(inner.matchAll(/\bawait\b/g)).map(() => l.line)
      })
      .sort((a, b) => a - b)
    const quiet = checkSequentialPromiseCombinator(
      'apps/server/src/__sequential-promise-quiet.ts',
      seqProbeSource.slice(seqProbeSource.indexOf('export async function quiet')),
    )
    if (
      seqLines.length !== expectedLines.length ||
      seqLines.some((l, i) => l !== expectedLines[i]) ||
      quiet.length !== 0
    ) {
      console.error(
        `\nPROBE FAILED (sequential-promise-combinator): loud [${seqLines.join(', ')}] ` +
          `but the fixture plants [${expectedLines.join(', ')}]; quiet ${quiet.length}/0` +
          (quiet.length > 0 ? ` — ${quiet.map((v) => v.message).join(' | ')}` : '') +
          '. The rule can no longer separate a sequentialised Promise combinator from a ' +
          'correct one — fix checkSequentialPromiseCombinator in scripts/check-boundaries.ts ' +
          'before trusting any green from this check (POD-3221 rule 59).',
      )
      process.exit(4)
    }
    console.log(
      `probe: sequential-promise-combinator flags ${seqLines.length}/${expectedLines.length} ` +
        `planted awaits (all/allSettled/race/any, conditional, nested, member) and ` +
        `stays quiet on ${quiet.length === 0 ? 'all' : 'not all'} 6 correct forms`,
    )
  }
  // ONE allowlist, but the two rule families must be applied to their OWN
  // violations: applyAllowlist calls any entry with no matching violation stale,
  // so a shared pass would have each family declaring the other's entries dead.
  const [manifestAllowed, legacyAllowed] = partitionAllowlist(BOUNDARY_ALLOWLIST)
  const { warnings, errors, stale } = applyManifestPolicy(manifest, manifestAllowed)
  // The harness vendor boundary (POD-4467) runs through its OWN seeded
  // allow-list, not the shared one: the shared manifest allow-list is EMPTY by
  // defence (POD-335) and would forbid every entry, while the legacy one owns
  // a different family. Splitting vendor violations out first keeps each
  // family declaring only its own entries dead.
  const vendorViolations = violations.filter((v) => v.rule === HARNESS_VENDOR_RULE)
  // The harness ambient-access ratchet (POD-6545) has its own allow-list too.
  const ambientViolations = violations.filter((v) => v.rule === HARNESS_AMBIENT_RULE)
  const nonVendorViolations = violations.filter(
    (v) => v.rule !== HARNESS_VENDOR_RULE && v.rule !== HARNESS_AMBIENT_RULE,
  )
  const harness = applyHarnessBoundaryAllowlist(vendorViolations, HARNESS_BOUNDARY_ALLOWLIST)
  const harnessTotals = checkHarnessAllowlistTotals(HARNESS_BOUNDARY_ALLOWLIST)
  // The legacy rules run through the SAME ratchet (POD-740): their two known
  // violations are grandfathered in the one phase-mapped allowlist, so
  // lint:boundaries is green while a NEW legacy violation still fails. Before
  // this, any legacy violation failed outright — which is why the check had been
  // red on every branch since accounts.ts/relay.ts grew those imports, and a
  // guardrail everyone has learned to ignore is not a guardrail.
  const legacy = applyAllowlist(nonVendorViolations, legacyAllowed)
  const ms = Math.round(performance.now() - start)

  // Architecture manifest — WARN mode (POD-296). Allowlisted violations are
  // known debt, each mapped to the phase that removes it; they report but do
  // not fail. Anything NEW (or over an entry's count) is an error: that is the
  // ratchet. POD-335 flips this to error level with an empty allowlist.
  // Stale entries FAIL: a count left above reality leaves slots that can be
  // silently refilled while CI stays green, which would make the ratchet hold
  // only at its loosest historical setting. See applyAllowlist.
  if (stale.length > 0) {
    console.error(`\nStale allowlist entries (${stale.length}) — the ratchet only goes down:\n`)
    for (const s of stale) console.error(`  ${s}`)
  }
  if (warnings.length > 0) {
    console.warn(
      `\narchitecture manifest — ${warnings.length} allowlisted violation(s) (warn, see scripts/boundary-allowlist.ts):`,
    )
    for (const v of warnings) console.warn(`  [${v.rule}] ${v.message}`)
  }
  if (errors.length > 0) {
    console.error(`\nNEW architecture-manifest violations (${errors.length}):\n`)
    for (const v of errors) console.error(`  [${v.rule}] ${v.message}`)
    console.error(
      '\nThese are not in scripts/boundary-allowlist.ts (or exceed the declared count).',
    )
    console.error('Fix the dependency — the allowlist is a ratchet, it only goes down.')
  }

  if (!manifestOnly) {
    if (legacy.warnings.length > 0) {
      console.warn(
        `\nlegacy dependency rules — ${legacy.warnings.length} allowlisted violation(s) (warn, see scripts/boundary-allowlist.ts):`,
      )
      for (const v of legacy.warnings) console.warn(`  [${v.rule}] ${v.message}`)
    }
    for (const s of legacy.stale) console.error(`  ${s}`)
    if (legacy.errors.length > 0) {
      console.error(`\nDependency-boundary violations (${legacy.errors.length}):\n`)
      for (const v of legacy.errors) console.error(`  [${v.rule}] ${v.message}`)
      console.error('\nSee ARCHITECTURE.md "Dependency direction" for the rules.')
    }
    // Harness vendor boundary (POD-4467, epic POD-4414 §5). Seeded violations
    // warn; anything new, over count, slack, or a grown leak/policy total
    // fails. Runs in the full `lint:boundaries` gate (the BLOCKING CI step),
    // not in `--manifest-only`.
    if (harness.warnings.length > 0) {
      console.warn(
        `\nharness vendor boundary — ${harness.warnings.length} allowlisted literal(s) (warn, see scripts/harness-boundary-allowlist.ts):`,
      )
      const byFile = new Map<string, number>()
      for (const v of harness.warnings) byFile.set(v.file, (byFile.get(v.file) ?? 0) + 1)
      for (const [file, n] of [...byFile.entries()].sort())
        console.warn(`  [${HARNESS_VENDOR_RULE}] ${file} (${n})`)
    }
    for (const s of harness.stale) console.error(`  ${s}`)
    for (const t of harnessTotals) console.error(`  ${t}`)
    if (harness.errors.length > 0) {
      console.error(`\nNEW harness-vendor-boundary violations (${harness.errors.length}):\n`)
      for (const v of harness.errors.slice(0, 30)) console.error(`  [${v.rule}] ${v.message}`)
      if (harness.errors.length > 30) {
        console.error(`  … and ${harness.errors.length - 30} more`)
      }
      console.error(
        '\nThese are not in scripts/harness-boundary-allowlist.ts (or exceed the declared count).',
      )
      console.error(
        'Vendor behaviour belongs in packages/harness/src/adapters/ or packages/harness/src/driver/families/ — the allow-list is a ratchet, it only goes down.',
      )
    }
  }

  const ambientFailed = !manifestOnly && reportHarnessAmbient(ambientViolations)
  const legacyFailed = !manifestOnly && (legacy.errors.length > 0 || legacy.stale.length > 0)
  const harnessFailed =
    !manifestOnly &&
    (harness.errors.length > 0 || harness.stale.length > 0 || harnessTotals.length > 0)
  if (
    errors.length > 0 ||
    stale.length > 0 ||
    legacyFailed ||
    harnessFailed ||
    ambientFailed ||
    apiBoundaryFailed
  ) {
    process.exit(1)
  }
  const allowlisted =
    warnings.length + (manifestOnly ? 0 : legacy.warnings.length + harness.warnings.length)
  console.log(
    manifestOnly
      ? `architecture manifest OK (${ms}ms) — ${warnings.length} allowlisted, 0 new`
      : `boundaries OK (${ms}ms) — ${allowlisted} allowlisted, 0 new`,
  )
}

if (import.meta.main) main()
