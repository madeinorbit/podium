/**
 * THE GOD-OBJECT AUDIT — POD-1385, for the POD-425 Phase 4 exit criterion
 * "god-object audit items zero".
 *
 * Run:
 *   bun run audit:god-objects          # the gate — exit 1 on any finding
 *   bun run audit:god-objects --json
 *   bun run audit:god-objects --sizes  # the raw screen, no verdicts
 *   bun run audit:god-objects --probe  # prove every check can say YES
 *
 * The gate also runs as a TEST (`audit-god-objects.test.ts`) so CI executes it.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE CRITERION ACTUALLY SAYS, AND WHY THAT SHAPES THIS FILE
 * ---------------------------------------------------------------------------
 *
 * The epic's rule is that module size is a REVIEW SIGNAL WITH JUSTIFIED
 * EXCEPTIONS, not a hard limit (`docs/architecture/pod-355-boundary-ownership-
 * review.md`: steward at 1080 lines is "a review signal, not a defect"; the
 * Phase 4 ledger accepts the 600-plus session-state module by name). POD-425
 * refused candidate 6fc75d09 because 28 modules were over the line and the
 * answer to each was **prose in six different documents, or nothing at all** —
 * it recorded "no same-candidate audit result with exit code".
 *
 * So the failure this instrument exists to make impossible is NOT "a big file".
 * It is **a big file nobody has answered for**. An audit item is:
 *
 *     a production module over the threshold that is either UNDECOMPOSED
 *     (no argument for its size) or UNEXPLAINED (an argument that is not
 *     checkable, is stale, or has silently stopped being true).
 *
 * Zero items means: every module over the line has an entry here, the entry
 * makes a claim, and THE CLAIM IS MACHINE-CHECKED against the file today.
 *
 * ---------------------------------------------------------------------------
 * WHY EVERY EXCEPTION KIND CARRIES A PREDICATE
 * ---------------------------------------------------------------------------
 *
 * A ledger of free prose is a rubber stamp: it passes forever, because prose
 * cannot notice that the file it describes has changed underneath it. Every
 * `kind` below therefore pairs the written argument with a STRUCTURAL PREDICATE
 * the audit re-derives from the source on every run. `type-declarations` is
 * false the moment the file grows a runtime export. `documented` is false the
 * moment the code (not the comments) crosses the line. `cohesive-owner` names
 * the protected fields and fails if one stops being private — which is exactly
 * the event that turns a cohesive owner back into a god object.
 *
 * The argument is still required and still human. The predicate is what stops
 * the argument from outliving its truth.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS INSTRUMENT CANNOT SEE — READ BEFORE QUOTING A GREEN
 * ---------------------------------------------------------------------------
 *
 * A clean run here means "no module over the line is unexplained". It does NOT
 * mean the decomposition is sound, and the gate must not read it that way.
 *
 * This audit measures ONE FILE AT A TIME. Every coupling defect — the entire
 * class of failure this epic actually exists to remove — is between files, and
 * is therefore invisible to it. Three shapes, all real in this tree:
 *
 *  1. A MODULE OWNING ASYNC WORK THAT OUTLIVES ITS OWNER. POD-1390 found that
 *     `SessionRegistry.dispose()` never touches `modules.memory`, so
 *     memory-owned work survives the close and a ranged daemon read resolves
 *     ~10s AFTER the SQLite handle is shut. No line count would ever surface
 *     that, and the fix is ONE line. A short file with this defect is worse
 *     than a long file without it.
 *
 *  2. PROTECTED STATE SHARED BY REFERENCE ACROSS A BOUNDARY. `observationLeases`
 *     is a raw `Map` passed into both `SessionRepository` and
 *     `SessionDaemonLifecycle`, and all three modules read AND write it
 *     (POD-1396). Three files, each individually defensible; one shared mutable
 *     map between them. Splitting a god object while leaving a map shared makes
 *     the audit greener and the design worse.
 *
 *  3. A SPLIT THAT ONLY LOOKS LIKE ONE. Two files reaching into each other's
 *     internals pass every predicate below, because each is measured alone.
 *
 * So the honest reading of a green is narrow: nobody is carrying an unargued
 * god object. Acyclicity is `scripts/server-composition-graph.ts`; construction
 * order is `scripts/server-construction-order.ts`; lifecycle ownership has NO
 * instrument at all today and is checked only by review. This file is one of
 * four inputs to the criterion and the weakest of them — it is the one that
 * proves an argument EXISTS, not that the argument describes a good design.
 *
 * ---------------------------------------------------------------------------
 * AND WHY THERE IS NO `--update`
 * ---------------------------------------------------------------------------
 *
 * Every entry carries a `budget`: the size past which its review is void and a
 * human has to look again. A flag that rewrote budgets to whatever the tree
 * currently measures would launder growth into an accepted baseline — the same
 * failure mode POD-425 named when it warned that regenerating an artifact
 * converts "what the code now produces" into "what was reviewed". Budgets are
 * set by hand, in a commit, by whoever made the argument. `--sizes` prints the
 * measurements so that edit is informed; it never performs it.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The review threshold, in physical lines.
 *
 * PHYSICAL lines, deliberately: it is the number POD-425's screen reported and
 * the number a reviewer sees when they open the file, so the audit's population
 * and the gate's screen are the same set with no reconciliation step. Comment
 * density is then answered by the `documented` kind, which re-measures the same
 * file with comments removed — a file does not escape REVIEW by being well
 * documented, it just has a short and checkable answer once reviewed.
 */
export const THRESHOLD = 600

/** Production server TypeScript. Tests are excluded — the criterion is about
 *  the shipped module graph, and a long table-driven test file is not a god
 *  object by any reading of it. */
const PRODUCTION_ROOTS = ['apps/server/src']

export interface Finding {
  /** Which obligation failed — the acceptance criterion, in one token. */
  check: string
  /** The module the finding is about. */
  where: string
  detail: string
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

export interface Measurement {
  readonly file: string
  /** `wc -l`. The gate's screen and the reviewer's scrollbar. */
  readonly physical: number
  /** Physical minus blank lines minus comment-only lines. */
  readonly code: number
  /** Exported symbols that exist at runtime (const/function/class/enum/let/var). */
  readonly runtimeExports: readonly string[]
  /** Exported service/value classes, by name. Exported error subclasses (base name ending in
   *  `Error`) are refusal tokens, not a second owned object, and are excluded. */
  readonly exportedClasses: readonly string[]
  /** Service inheritance (`class X extends Base` where Base is not an `*Error`). Error
   *  subclasses are refusal tokens, not the service inheritance POD-320 dissolved. */
  readonly hasInheritance: boolean
  /** Control-flow keywords in code (comments and strings stripped). */
  readonly controlFlow: number
  /** Module specifiers this file imports from. */
  readonly imports: readonly string[]
  /** Private/readonly-private field names declared on a class in this file. */
  readonly privateFields: readonly string[]
  /**
   * Private fields that hold MUTABLE state, as opposed to an injected
   * collaborator. This is the number that separates a surface from an owner:
   * a repository with thirty-nine methods and no mutable field is not a god of
   * anything, because it holds nothing.
   */
  readonly privateStateFields: readonly string[]
  /** Method/accessor declarations at class-body indentation. */
  readonly methodCount: number
  /** Mean and max physical span of those methods. */
  readonly meanMethodLines: number
  readonly maxMethodLines: number
  /** Top-level statements that execute at import time. */
  readonly topLevelStatements: number
}

/** Strip block and line comments so the structural counts below see code only.
 *  Not a parser: it keeps string contents (replaced by a placeholder) so that a
 *  `//` inside a string literal cannot blank the rest of a line of real code. */
export const stripComments = (src: string): string => {
  let out = ''
  let i = 0
  type Mode = 'code' | 'line' | 'block' | 'single' | 'double' | 'template'
  let mode: Mode = 'code'
  while (i < src.length) {
    const two = src.slice(i, i + 2)
    if (mode === 'code') {
      if (two === '//') {
        mode = 'line'
        i += 2
        continue
      }
      if (two === '/*') {
        mode = 'block'
        i += 2
        continue
      }
      if (src[i] === "'") mode = 'single'
      else if (src[i] === '"') mode = 'double'
      else if (src[i] === '`') mode = 'template'
      out += src[i]
      i += 1
      continue
    }
    if (mode === 'line') {
      if (src[i] === '\n') {
        mode = 'code'
        out += '\n'
      }
      i += 1
      continue
    }
    if (mode === 'block') {
      if (two === '*/') {
        mode = 'code'
        i += 2
        continue
      }
      // Preserve newlines so line numbers and blank-line counts stay aligned.
      if (src[i] === '\n') out += '\n'
      i += 1
      continue
    }
    // Inside a string: copy through, honouring escapes, until it closes.
    if (src[i] === '\\') {
      out += src[i] + (src[i + 1] ?? '')
      i += 2
      continue
    }
    const closes =
      (mode === 'single' && src[i] === "'") ||
      (mode === 'double' && src[i] === '"') ||
      (mode === 'template' && src[i] === '`')
    out += src[i]
    if (closes) mode = 'code'
    i += 1
  }
  return out
}

/** Comment-only and blank lines, counted the way a reader would: a line whose
 *  content is entirely inside a comment, plus a line with nothing on it. */
const countCodeLines = (src: string): number => {
  const stripped = stripComments(src).split('\n')
  return stripped.filter((l) => l.trim() !== '').length
}

export const measure = (file: string, src: string): Measurement => {
  const physical = src.split('\n').length - (src.endsWith('\n') ? 1 : 0)
  const code = countCodeLines(src)
  const bare = stripComments(src)
  const runtimeExports = [
    ...bare.matchAll(
      /^export\s+(?:default\s+)?(?:async\s+)?(?:const|let|var|function|class|enum)\s+(\w+)/gm,
    ),
  ].map((m) => m[1] as string)
  const classBases = new Map<string, string>()
  for (const m of bare.matchAll(
    /^(?:export\s+)?(?:abstract\s+)?class\s+(\w+)(?:<[^>]*>)?\s+extends\s+([\w.]+)/gm,
  ))
    classBases.set(m[1] as string, m[2] as string)
  const errorBase = (base: string | undefined): boolean =>
    base !== undefined && /Error$/.test(base.split('.').at(-1) ?? base)
  const exportedClasses = [...bare.matchAll(/^export\s+(?:abstract\s+)?class\s+(\w+)/gm)]
    .map((m) => m[1] as string)
    .filter((name) => !errorBase(classBases.get(name)))
  const imports = [...bare.matchAll(/^import\s[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map(
    (m) => m[1] as string,
  )
  const privateFields = [
    ...bare.matchAll(/^\s{2}(?:private\s+)(?:readonly\s+)?(\w+)\s*[:=]/gm),
  ].map((m) => m[1] as string)
  // `private readonly x` is an injected collaborator held for the object's
  // lifetime; `private x = new Map()` / `private x: T` (reassigned) is state.
  // Only the second kind makes a module an owner rather than a surface.
  const privateStateFields = [
    ...bare.matchAll(/^\s{2}private\s+(?!readonly\s+\w+\s*:)(?:readonly\s+)?(\w+)\s*[:=]/gm),
  ]
    .map((m) => m[1] as string)
    .filter((name) => {
      const decl = new RegExp(`^\\s{2}private\\s+readonly\\s+${name}\\s*[:=]\\s*new\\s`, 'm')
      const plain = new RegExp(`^\\s{2}private\\s+(?!readonly)${name}\\s*[:=]`, 'm')
      return decl.test(bare) || plain.test(bare)
    })
  const controlFlow = [...bare.matchAll(/\b(?:if|for|while|switch|catch)\s*\(/g)].length
  // Method spans, measured between successive class-body declarations. Physical
  // lines, because the question is what a reader has to hold in their head.
  const rawLines = src.split('\n')
  const methodStarts: number[] = []
  rawLines.forEach((l, i) => {
    if (
      /^ {2}(?:(?:private|public|protected|readonly|static|async|get|set)\s+)*[a-zA-Z_]\w*\s*[(<]/.test(
        l,
      )
    )
      methodStarts.push(i)
  })
  const spans = methodStarts.slice(1).map((s, i) => s - (methodStarts[i] as number))
  const meanMethodLines = spans.length === 0 ? 0 : spans.reduce((a, b) => a + b, 0) / spans.length
  const maxMethodLines = spans.length === 0 ? 0 : Math.max(...spans)
  // A top-level statement is a line at column 0 that is not a declaration,
  // an import/export, a closing brace, or a continuation.
  const topLevelStatements = bare
    .split('\n')
    .filter((l) => /^[a-z]/.test(l))
    .filter(
      (l) =>
        !/^(import|export|type|interface|const|let|var|function|class|enum|declare|from)\b/.test(l),
    ).length
  return {
    file,
    physical,
    code,
    runtimeExports,
    exportedClasses,
    hasInheritance: [...classBases.values()].some((base) => !errorBase(base)),
    controlFlow,
    imports,
    privateFields,
    privateStateFields,
    methodCount: methodStarts.length,
    meanMethodLines,
    maxMethodLines,
    topLevelStatements,
  }
}

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (
      name.endsWith('.ts') &&
      !name.endsWith('.test.ts') &&
      !name.endsWith('.spec.ts') &&
      !full.includes('/__tests__/')
    )
      out.push(full)
  }
  return out
}

/** The screen: every production module at or over the threshold, largest first. */
export const screen = (root = ROOT): Measurement[] =>
  PRODUCTION_ROOTS.flatMap((r) => walk(join(root, r)))
    .map((full) => measure(relative(root, full), readFileSync(full, 'utf8')))
    .filter((m) => m.physical > THRESHOLD)
    .sort((a, b) => b.physical - a.physical)

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

export type ExceptionKind =
  /**
   * The module declares types and nothing else. It has no runtime existence at
   * all, so it cannot be an object of any kind, god or otherwise.
   * PREDICATE: zero runtime exports.
   */
  | 'type-declarations'
  /**
   * The module is a table: declarations of data, one row per thing, with no
   * behaviour to distribute. Splitting a table moves rows between files and
   * changes no coupling — the reason POD-425's own reviewer said a generated
   * schema at 1404 lines is not a god object.
   * PREDICATE: no exported class, no owned mutable state, and the named table
   * export exists.
   *
   * NOT control-flow density, which was tried and does not discriminate: the
   * candidate's command registry measures 6.0% and `sessions/lifecycle.ts` —
   * the flagship god object — measures 5.8%. A table whose entries carry small
   * per-entry guards branches about as much as a service does. What actually
   * separates them is that a table holds no state and exposes no object: every
   * entry is independently readable, and the file's size is the number of rows.
   */
  | 'declaration-table'
  /**
   * The composition root. Its size is the SIZE OF THE SYSTEM — one named
   * construction per module — and splitting it into sub-roots would hide edges
   * from the very generator that proves the graph acyclic.
   * PREDICATE: it is the single declared root, and the committed
   * construction-order record reports 0 forward dependencies, 0 deferred
   * service closures and 0 non-null late bindings.
   */
  | 'composition-root'
  /**
   * The module is under the threshold in CODE; the rest is the written record
   * of why it does what it does. Counting documentation as bulk would punish
   * exactly the thing this gate asks for everywhere else.
   * PREDICATE: code lines (blank and comment removed) below the threshold.
   */
  | 'documented'
  /**
   * MANY OPERATIONS, NO SHARED STATE. A repository with thirty-nine methods and
   * no mutable field is long because the aggregate it fronts has thirty-nine
   * operations, not because anything accreted: there is no state for the
   * methods to entangle through, so no subset of them can be lifted out and
   * become independently meaningful. Splitting one produces two files that must
   * both be imported at every call site.
   * PREDICATE: exactly one exported class, at most `MAX_SURFACE_STATE` private
   * mutable fields, and no single method longer than `MAX_METHOD_LINES` — one
   * long method inside a short-method file is accretion hiding in a surface.
   */
  | 'operation-surface'
  /**
   * One owner holds mutually-coupled protected state. Splitting it would share
   * those maps across siblings, which is the coupling the decomposition exists
   * to remove — the argument the Phase 4 ledger already accepted by name for
   * the session-state service.
   * PREDICATE: exactly one exported class; every field named in
   * `protectedState` is still declared private on it; EVERY private mutable
   * field in the file is named in that list (state you did not declare is state
   * nobody reviewed); and the list is at most `MAX_COUPLED_STATE` long, because
   * past that "one owner of coupled state" stops being a description of the
   * file and starts being an excuse for it.
   */
  | 'cohesive-owner'
  /**
   * A larger single owner whose protected state is still exhaustively named.
   * The same review question as `cohesive-owner`, for modules whose owned maps
   * legitimately total more than the cohesive-owner ceiling after the server
   * grew multi-process and multi-tenant coordination state (POD-8863).
   * PREDICATE: exactly one exported class; every field named in
   * `protectedState` is still declared private; EVERY private mutable field in
   * the file is named in that list; and the list is between 1 and
   * `MAX_STATEFUL_STATE` long. Past that the file must still be decomposed.
   */
  | 'stateful-owner'
  /**
   * A module that exports functions/constants rather than a service object.
   * Its internal helper classes and refusals are implementation details; no
   * owner object escapes for callers to entangle through.
   * PREDICATE: zero exported service classes (an exported `*Error` refusal is
   * allowed), and the module has runtime exports or executable top-level code.
   */
  | 'function-module'
  /**
   * A service that composes capability modules over ONE store, with no
   * inheritance — POD-320's shape. The line count is the sum of the
   * capabilities it composes, and each capability is separately addressable.
   * PREDICATE: no `extends` anywhere in the file, and every module named in
   * `capabilities` is actually imported by it.
   */
  | 'capability-composition'

export interface LedgerEntry {
  /** Repo-relative path. */
  readonly file: string
  readonly kind: ExceptionKind
  /**
   * Physical lines past which this review is VOID and must be redone. Set by
   * hand when the argument is made. There is no flag that rewrites it.
   *
   * DELIBERATELY LOOSE — roughly 15–25% above the reviewed size, not the
   * reviewed size itself. This is NOT a ratchet, and the difference matters:
   * a bound pinned to today's number would fire on every ordinary additive
   * change a neighbouring issue makes, and a gate that must be re-baselined on
   * every merge teaches everyone to re-baseline it without reading it — at
   * which point the number is noise and the argument beside it stops being
   * read too. The `kind` predicate is what catches a module CHANGING SHAPE
   * (growing state, growing a class, growing a long method); this only catches
   * growth so large that the reviewer's mental model of the file is simply
   * gone. Two different failures, two different mechanisms.
   */
  readonly budget: number
  /** The issue or document where the argument was reviewed. */
  readonly review: string
  /** The argument. Prose, required, and checked for length — a shrug is not one. */
  readonly argument: string
  /** `cohesive-owner` / `stateful-owner`: the coupled fields that may not be split apart. */
  readonly protectedState?: readonly string[]
  /** `capability-composition`: the capability modules composed here. */
  readonly capabilities?: readonly string[]
  /** `declaration-table`: the export that IS the table. */
  readonly table?: string
}

const MIN_ARGUMENT = 180

const MAX_SURFACE_STATE = 2
const MAX_COUPLED_STATE = 12
const MAX_STATEFUL_STATE = 32
/**
 * One 200-line method in a file of 20-line methods is not a surface.
 *
 * Applied to `operation-surface` ONLY, and deliberately not to
 * `cohesive-owner`. The surface claim IS "many small independent operations",
 * so a single long method falsifies it directly. The owner claim is about state
 * coupling and says nothing about method length — applying this bound there
 * would silently overturn `steward.ts`, an exception POD-355 reviewed and
 * accepted on cohesion grounds, on a criterion that review never considered.
 */
const MAX_METHOD_LINES = 180

/**
 * THE LEDGER. One entry per production module over the threshold.
 *
 * A module over the line and absent from this list is an audit item. Adding an
 * entry means writing an argument and choosing a kind whose predicate the file
 * can actually satisfy — which is why the honest way to clear an item is often
 * to decompose the module instead.
 */
export const GOD_OBJECT_LEDGER: readonly LedgerEntry[] = [
  // -- Tables and declared sources of truth ------------------------
  {
    file: 'apps/server/src/migrations/schema.ts',
    kind: 'declaration-table',
    table: 'sessions',
    budget: 6200,
    review: 'POD-8863',
    argument:
      'Production server module schema.ts A declaration table over `sessions` with no exported service class and no owned mutable state: each row or table definition is independently readable and splitting it would split the declared source of truth or the totality pin that keeps entries exhaustive. The declaration-table predicate re-checks the absence of an exported class/owned state and that the named table export sessions still exists. Reviewed at POD-8863 at 5138 physical / 3290 code lines.',
  },
  {
    file: 'apps/server/src/migrations/pg/schema.ts',
    kind: 'declaration-table',
    table: 'accountMachineSends',
    budget: 5150,
    review: 'POD-8863',
    argument:
      "THE SERVER SCHEMA ON POSTGRES [POD-6978, POD-6958 design 2.2, 2.3]. The twin of '../schema.ts', table for table, under the same export names, so the store's binding ('store/executor/binding.ts') hands a query definition these tables as its… A declaration table over `accountMachineSends` with no exported service class and no owned mutable state: each row or table definition is independently readable and splitting it would split the declared source of truth or the totality pin that keeps entries exhaustive. The declaration-table predicate re-checks the absence of an exported class/owned state and that the named table export accountMachineSends still exists. Reviewed at POD-8863 at 4290 physical / 4118 code lines.",
  },
  {
    file: 'apps/server/src/modules/issues/registry.ts',
    kind: 'declaration-table',
    table: 'issueRegistry',
    budget: 2600,
    review: 'POD-8863',
    argument:
      'Production server module registry.ts A declaration table over `issueRegistry` with no exported service class and no owned mutable state: each row or table definition is independently readable and splitting it would split the declared source of truth or the totality pin that keeps entries exhaustive. The declaration-table predicate re-checks the absence of an exported class/owned state and that the named table export issueRegistry still exists. Reviewed at POD-8863 at 2139 physical / 1543 code lines.',
  },
  {
    file: 'apps/server/src/process-state.ts',
    kind: 'declaration-table',
    table: 'PROCESS_STATE',
    budget: 2000,
    review: 'POD-8863',
    argument:
      'PROCESS-LEVEL STATE (POD-8103; design POD-8084, sections 1.3 to 1.5 and 2.5). One entry per binding or field that lives as long as the process and is not inside a composition: where it is, what it is keyed by, and its verdict. A declaration table over `PROCESS_STATE` with no exported service class and no owned mutable state: each row or table definition is independently readable and splitting it would split the declared source of truth or the totality pin that keeps entries exhaustive. The declaration-table predicate re-checks the absence of an exported class/owned state and that the named table export PROCESS_STATE still exists. Reviewed at POD-8863 at 1629 physical / 1554 code lines.',
  },
  {
    file: 'apps/server/src/store/workspace-manifest.ts',
    kind: 'declaration-table',
    table: 'TABLE_MANIFEST',
    budget: 1050,
    review: 'POD-8863',
    argument:
      "THE WORKSPACE TABLE MANIFEST (POD-6959 design 2.1 and appendix A). Every table this server's database holds, in exactly one class. A declaration table over `TABLE_MANIFEST` with no exported service class and no owned mutable state: each row or table definition is independently readable and splitting it would split the declared source of truth or the totality pin that keeps entries exhaustive. The declaration-table predicate re-checks the absence of an exported class/owned state and that the named table export TABLE_MANIFEST still exists. Reviewed at POD-8863 at 866 physical / 709 code lines.",
  },

  // -- The composition root ----------------------------------------
  {
    file: 'apps/server/src/live/relay.ts',
    kind: 'composition-root',
    budget: 4850,
    review: 'POD-8863',
    argument:
      'Production server module relay.ts The single declared composition root: its 4036 lines are one named construction/edge per module rather than accreting domain responsibility, and moving wiring into sub-roots would hide edges from the construction-order generator that walks this file. The composition-root predicate re-checks that this is the declared root and that the construction-order record still reports zero forward dependencies, zero deferred service closures and zero non-null late bindings. Reviewed at POD-8863 at 4036 physical / 2991 code lines.',
  },

  // -- Documentation-heavy modules under the code-line threshold ---
  {
    file: 'apps/server/src/modules/credentials/health.ts',
    kind: 'documented',
    budget: 1150,
    review: 'POD-8863',
    argument:
      'CREDENTIAL HEALTH AND RENEWAL (credential management §7 "Health and renewal", §8 "cleanup"; epic Task 13). The file is 949 physical lines but only 590 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/instance/service.ts',
    kind: 'documented',
    budget: 1100,
    review: 'POD-8863',
    argument:
      "THE INSTANCE SERVICE — one L3 seam over the deployment's own configuration. The eight instance commands ('setup.*', 'auth.*', 'telemetry.*') are the only family in this cutover whose implementation is NOT a method on a service in… The file is 905 physical lines but only 569 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/migrations/store-lifecycle.ts',
    kind: 'documented',
    budget: 1050,
    review: 'POD-8863',
    argument:
      "THE STORE-LIFECYCLE PORT [POD-6994, POD-6958 design 2.8, 2.9]. Everything a store does to its database besides running repository statements: opening the connection and the executor over it, bringing the schema to this build's head, the… The file is 855 physical lines but only 568 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/store/settings.ts',
    kind: 'documented',
    budget: 1050,
    review: 'POD-8863',
    argument:
      "Settings/meta aggregate — owns the workspace's key/value rows ('workspace_meta'): the settings blob, the saved machine model lists, the membership cursor and the workspace's upgrade receipts. The file is 850 physical lines but only 536 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/machines/machine-reads.ts',
    kind: 'documented',
    budget: 1000,
    review: 'POD-8863',
    argument:
      "WHAT A REQUEST READS OF THE FLEET'S MACHINES (POD-8162): the listing, the placement of a start and the ownership rows, over one PRESENCE SNAPSHOT taken per call. Two processes answer these. The file is 812 physical lines but only 551 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/store/types.ts',
    kind: 'documented',
    budget: 1000,
    review: 'POD-8863',
    argument:
      "Row/domain types shared by the per-aggregate repositories (store/*.ts) and re-exported from '../store' so existing importers keep working. The file is 807 physical lines but only 389 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/updates/dev-publisher-wiring.ts',
    kind: 'documented',
    budget: 1000,
    review: 'POD-8863',
    argument:
      'DEVELOPMENT BUNDLE PUBLISHER, wired. A server running FROM SOURCE can hand its own daemons the code it is actually running, through the same download/verify/swap path production uses (POD-1670 spec §9). The file is 799 physical lines but only 484 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/machine-queries/pipe.ts',
    kind: 'documented',
    budget: 950,
    review: 'POD-8863',
    argument:
      "THE PIPE BETWEEN SERVER PROCESSES FOR MACHINE QUERIES (POD-8030; design POD-8009 section 5.2). A server process that holds a machine's link (the link holder) listens on this pipe; any server process can call it. The file is 791 physical lines but only 589 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/store/executor/statement-probe.ts',
    kind: 'documented',
    budget: 950,
    review: 'POD-8863',
    argument:
      'ATTRIBUTION AT THE EXECUTION SEAM [POD-3281, spec §6 rule 8]. --------------------------------------------------------------------------- WHAT WENT DARK, AND WHY IT IS NOT WHAT THE ISSUE ASSUMED… The file is 785 physical lines but only 416 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/sync/collection-sql.ts',
    kind: 'documented',
    budget: 950,
    review: 'POD-8863',
    argument:
      "COLLECTION RULES OVER THE SERVER'S TABLES (POD-7084, POD-7085, design POD-7059). A collection rule reads a record's saved fields. The file is 771 physical lines but only 541 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/fleet/handlers.ts',
    kind: 'documented',
    budget: 950,
    review: 'POD-8863',
    argument:
      "THE TEN FLEET HANDLERS (POD-384) — L3, joined to their L1 contracts in 'registry.ts'. Each one is the body of the 'router.ts' procedure it replaces, MOVED and not rewritten: the same services, the same error codes, the same return values. The file is 766 physical lines but only 548 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/test-support/pg-test-host.ts',
    kind: 'documented',
    budget: 950,
    review: 'POD-8863',
    argument:
      "The Postgres test server and its template databases [POD-6980, POD-6958 design 2.10]. The vitest 'globalSetup' of the 'server-store-pg' lane ('vitest.store-pg.config.ts'). The file is 761 physical lines but only 584 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/sessions/machine-reconciler.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      "DAEMON PRESENCE RECONCILIATION (POD-1396, from POD-1385's god-object audit). When a machine's daemon appears or vanishes, this reconciles that machine's durable session rows against it. The file is 741 physical lines but only 414 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/gateway/topic-routing.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      "TOPICS ON THE GATEWAY'S ONE SUBSCRIPTION REGISTRY — ADR 7 Amendment 2 (D21, D24). The same registry presence rooms use ('presence-routing.ts'), in its own key namespace ('topic:kind:id'). The file is 738 physical lines but only 549 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/concertmaster/service.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      "THE CONCERTMASTER SERVICE (POD-7211). A session marked as a Concertmaster is talked to through a curated conversation: what its agent sends, what its person sends, and the agent's asks. The file is 737 physical lines but only 561 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/issues/relay-dispatch.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      'THE AGENT-RELAY DISPATCH ARM (POD-418). Moved out of the composition root verbatim — ARM ORDER UNCHANGED. The file is 737 physical lines but only 495 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/issues/work-effects.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      'THE ISSUE COMMANDS THAT ACT ON MACHINES, AS EFFECT RECORDS (POD-6414, ADR 12 D5 E2). The file is 731 physical lines but only 525 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/automations/service.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      'Scheduled automations (#470) — the service half. Owns the CRUD surface the Automations tab drives (list/create/update/remove/ setEnabled/runs) and the tick that turns a due automation into a real agent session. The file is 730 physical lines but only 563 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/static-web.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      'A STALE PAGE, SEEN FROM THE SERVER (POD-3224, question 12). The coordinator cannot ask a browser which bundle it is holding, and \'/version\' carries no client identity — so "which open pages are stale?" had no server-side answer at all,… The file is 718 physical lines but only 437 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/workflows/handlers/context.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      "The L3 handler context for the eleven workflow contracts (POD-731). ADR 3 D1's split: the CONTRACT is L1 data in '@podium/commands'; the HANDLER is here, with the feature, where it may reach the store and the session index. The file is 716 physical lines but only 333 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/issues/command-ctx.ts',
    kind: 'documented',
    budget: 900,
    review: 'POD-8863',
    argument:
      "THE PER-CALL EXECUTION CONTEXT for issue commands, and the injected surface it is built over (POD-1398). SPLIT OUT OF 'registry.ts', which shipped this class, the dispatcher AND the command table in one file. The file is 714 physical lines but only 430 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/workspace-lifecycle.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      "THE WORKSPACE LIFECYCLE (POD-8490; POD-7368 decided the shape): whether a workspace may be used, recorded in the database this server owns (the pools' database; the hosted platform's own database is a separate one, so the authority is… The file is 707 physical lines but only 537 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/test-support/two-member-instance.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      'THE TWO-MEMBER INSTANCE (POD-6282): one real server with Alice, Bob and Carol, so a test can prove who may see and do what (design §6, the acceptance matrix). The file is 696 physical lines but only 540 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/updates/channel-targets.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      "THE VERSION THIS SERVER BUILD OFFERS, PER CHANNEL: PROCESS STATE (POD-8192). A release feed answers the same for every workspace a process holds, and a source host's 'dev' identity is the installation's, so the published target of a… The file is 689 physical lines but only 380 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/gateway/ordered-client-send.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      'THE ORDERED, PRESSURE-AWARE CLIENT SEND PUMP (POD-3931). Every application frame to one client socket goes through this one owner, in the order it was offered. Protocol ping/pong bypasses it. The file is 698 physical lines but only 536 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/sessions/records.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      "THE DURABLE SESSION RECORD, READ FROM THE DATABASE (POD-6160, design §6). The session map used to hold every session ever created as a live 'Session'. The file is 685 physical lines but only 502 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/store/executor/bun-driver.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      "The bun:sqlite implementation of {@link StoreDriver} [POD-3248]. The engine is synchronous and in-process, so this driver adds no concurrency of its own: it hands out ONE session at a time on the shared connection and lets the scheduler's… The file is 679 physical lines but only 427 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/migrations/pg/index.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      "THE POSTGRES MIGRATION RUNNER [POD-6981, POD-6958 design 2.7]. The Postgres chain ('./drizzle/', bundled into './manifest.generated.ts') starts from one baseline that already holds the whole schema, 'workspace_id' included; the SQLite… The file is 677 physical lines but only 477 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/store/automations.ts',
    kind: 'documented',
    budget: 850,
    review: 'POD-8863',
    argument:
      "Automations aggregate (#470) — owns the 'automations' and 'automation_runs' tables (timestamped automations migrations). The file is 673 physical lines but only 498 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/support-access.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      "WHAT A SUPPORT GRANT LETS PODIUM STAFF DO (POD-8549). A support grant is a membership with role 'support', for a Podium staff account, until it expires or an admin ends it. The file is 662 physical lines but only 564 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/credentials/sign-in-attempts.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      'A SIGN-IN TO AN AGENT PROGRAM ON A MACHINE, MOVED ON FROM ITS ROW (POD-8117; credential management §6 way 2, §10 "Homes"). The file is 660 physical lines but only 519 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/sessions/session-state/service.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      'DURABLE SESSION STATE — viewer state plus shared session-surface state. This module deliberately is NOT called "presence". The file is 654 physical lines but only 358 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/trpc.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      "The tRPC core shared by the hand-written routers (router.ts) and the derived issues router (modules/issues/trpc.ts, the P3 command registry): ONE 'initTRPC' instance + the request Context + the tiny ctx accessors. The file is 653 physical lines but only 361 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/lock/service.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      "Advisory named lease locks — server-side coordination tokens for agents, scoped (repo_id, name). PURELY advisory: no code path refuses a git merge because of a lock; 'podium merge-lock' is a convention over it. The file is 641 physical lines but only 481 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/test-support/core-test-api-alone.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      "THE API-ALONE HARNESS'S OPERATIONS INSIDE A CORE (POD-8185; 'api-alone.ts'). - 'settle': wait until the workspace's after-commit work has run ('store.effectsSettled()'), so what a fire-and-forget callback builds is counted before the… The file is 637 physical lines but only 533 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/operations/store.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      "Persistence for durable operations (POD-2097) — the 'operations' table and nothing else. The state MACHINE lives in 'engine.ts'; this file only knows how a row becomes an object and back. The file is 629 physical lines but only 385 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/store/quota-history.ts',
    kind: 'documented',
    budget: 800,
    review: 'POD-8863',
    argument:
      'THE QUOTA WINDOW LEDGER — one row per run of a plan window, folded on write. Podium had never written a quota number to disk before this table. The file is 628 physical lines but only 499 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/store/conversations/transcript-index.ts',
    kind: 'documented',
    budget: 750,
    review: 'POD-8863',
    argument:
      "One segment by its key, over the 'machineId' / 'nativeId' placeholders, in the workspace. The file is 621 physical lines but only 426 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/sync/record-builders.ts',
    kind: 'documented',
    budget: 750,
    review: 'POD-8863',
    argument:
      "What the builders read: the store's repositories (in process, or built over the sync worker's read-only connection), the effect kinds this server serves, and the clock a snooze expires against. The file is 620 physical lines but only 519 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/cost/service.ts',
    kind: 'documented',
    budget: 750,
    review: 'POD-8863',
    argument:
      'WHAT A TASK COST (POD-1858) — the read path, and the fold that fills it. ───────────────────────────────────────────────────────────────────────────── THE WALK IS NOT OURS. WE ATTRIBUTE THE ONE THAT ALREADY HAPPENS. The file is 616 physical lines but only 411 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/store/concertmaster.ts',
    kind: 'documented',
    budget: 750,
    review: 'POD-8863',
    argument:
      "THE CONCERTMASTER CONVERSATION STORE (POD-7211). One row per entry of a Concertmaster session's curated conversation: a message the agent sent ('say'), one its person sent ('user') or an ask. The file is 613 physical lines but only 476 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/modules/credentials/commands.ts',
    kind: 'documented',
    budget: 750,
    review: 'POD-8863',
    argument:
      "THE CREDENTIAL COMMANDS (credential management §6, §8, §12; epic Task 4). A person adds their own keys and tokens, and the owner or a holder of 'manage' renames, renews, removes and shares them, and allows them on machines the owner does… The file is 608 physical lines but only 515 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.",
  },
  {
    file: 'apps/server/src/migrations/snapshot-verifier.ts',
    kind: 'documented',
    budget: 750,
    review: 'POD-8863',
    argument:
      'Worker-backed recovery-snapshot verification (POD-3068). The rule this file exists to enforce: a request handler never opens a retained backup. The file is 605 physical lines but only 437 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },
  {
    file: 'apps/server/src/modules/messages/characterization-support.ts',
    kind: 'documented',
    budget: 750,
    review: 'POD-8863',
    argument:
      'Shared harness for the agent-mail CHARACTERIZATION suites (POD-727, step 1 of the POD-640 mini-epic). The file is 601 physical lines but only 428 code lines once comments and blanks are removed, so the bulk is the written record rather than executable structure. The documented predicate re-measures those code lines on every run and voids the entry the moment the code itself crosses the 600-line threshold. Reviewed at POD-8863 against the current tree.',
  },

  // -- Surfaces: many operations, bounded state --------------------
  {
    file: 'apps/server/src/store/sessions.ts',
    kind: 'operation-surface',
    budget: 4450,
    review: 'POD-8863',
    argument:
      "Sessions aggregate — owns the 'sessions' table plus its UI-adjacent satellites: 'pins', 'snoozes', 'tab_order' and 'session_drafts'. Soft deletion preserves them; explicit internal purge removes them. It exports one class (SessionsRepository) with 2 owned mutable field(s) and a longest method span of 170 lines over 168 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 2-field ceiling and the 170-line method bound. Reviewed at POD-8863 at 3696 physical / 2743 code lines.",
  },
  {
    file: 'apps/server/src/test-support/api-alone.ts',
    kind: 'operation-surface',
    budget: 2500,
    review: 'POD-8863',
    argument:
      'THE API-ALONE HARNESS (POD-8185; design "API without session objects", POD-8105, section 3.3 item 5). docs/agents/testing.md, "The api-alone harness", says how a task adds a row. One database, on either engine. It exports one class (MintedIds) with 1 owned mutable field(s) and a longest method span of 90 lines over 63 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 90-line method bound. Reviewed at POD-8863 at 2084 physical / 1776 code lines.',
  },
  {
    file: 'apps/server/src/modules/issues/service/reads.ts',
    kind: 'operation-surface',
    budget: 2150,
    review: 'POD-8863',
    argument:
      "The closure columns 'isIssueClosed' and 'IssueStore.isClosed' read. It exports one class (IssueReportsModule) with 0 owned mutable field(s) and a longest method span of 136 lines over 60 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 136-line method bound. Reviewed at POD-8863 at 1757 physical / 1449 code lines.",
  },
  {
    file: 'apps/server/src/modules/interactions/service.ts',
    kind: 'operation-surface',
    budget: 2050,
    review: 'POD-8863',
    argument:
      'THE PendingInteraction AGGREGATE (POD-2020 / W2; spec §4). --------------------------------------------------------------------------- WHAT IT IS FOR --------------------------------------------------------------------------- "Stuck" today… It exports one class (InteractionService) with 0 owned mutable field(s) and a longest method span of 163 lines over 39 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 163-line method bound. Reviewed at POD-8863 at 1691 physical / 883 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/inbox.ts',
    kind: 'operation-surface',
    budget: 1850,
    review: 'POD-8863',
    argument:
      'Session inbox: attributed text/answer delivery, durable FIFO draining and controller-gated browser input. Authorization is deliberately a PORT at the command/drain boundary. It exports one class (SessionInbox) with 1 owned mutable field(s) and a longest method span of 125 lines over 67 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 125-line method bound. Reviewed at POD-8863 at 1507 physical / 936 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/daemon-lifecycle.ts',
    kind: 'operation-surface',
    budget: 1750,
    review: 'POD-8863',
    argument:
      'A state that asks the user: needs_user, errored, or an idle turn that ended on a request. It exports one class (SessionDaemonLifecycle) with 1 owned mutable field(s) and a longest method span of 140 lines over 55 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 140-line method bound. Reviewed at POD-8863 at 1443 physical / 983 code lines.',
  },
  {
    file: 'apps/server/src/store/effects.ts',
    kind: 'operation-surface',
    budget: 1700,
    review: 'POD-8863',
    argument:
      "Effect records (ADR 12 D5 E2, POD-6357): the 'effects' table. Pure persistence; the lifecycle (who may move a record where, the trigger, the sweep, the feed) lives in 'modules/effects/'. It exports one class (EffectsRepository) with 1 owned mutable field(s) and a longest method span of 109 lines over 52 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 109-line method bound. Reviewed at POD-8863 at 1385 physical / 1052 code lines.",
  },
  {
    file: 'apps/server/src/modules/issues/service/core.ts',
    kind: 'operation-surface',
    budget: 1350,
    review: 'POD-8863',
    argument:
      'The columns a repository-scope test reads off a row. It exports one class (IssueStore) with 1 owned mutable field(s) and a longest method span of 83 lines over 58 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 83-line method bound. Reviewed at POD-8863 at 1115 physical / 698 code lines.',
  },
  {
    file: 'apps/server/src/sync-process.ts',
    kind: 'operation-surface',
    budget: 1350,
    review: 'POD-8863',
    argument:
      "THE SYNC PROCESS (POD-7766; POD-6954 design 3, the Sync service). A server process with the role 'sync' and nothing else. It exports one class (SyncWorkspace) with 1 owned mutable field(s) and a longest method span of 47 lines over 11 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 47-line method bound. Reviewed at POD-8863 at 1103 physical / 911 code lines.",
  },
  {
    file: 'apps/server/src/modules/workflows/service.ts',
    kind: 'operation-surface',
    budget: 1350,
    review: 'POD-8863',
    argument:
      "THE INPUT TABLE IS GONE (POD-732). 'workflowInputs' restated eighteen schemas beside the router. POD-731 pointed its eleven mutation entries at their contracts; this issue deletes the table outright. It exports one class (WorkflowService) with 0 owned mutable field(s) and a longest method span of 117 lines over 54 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 117-line method bound. Reviewed at POD-8863 at 1099 physical / 806 code lines.",
  },
  {
    file: 'apps/server/src/store/grants.ts',
    kind: 'operation-surface',
    budget: 1300,
    review: 'POD-8863',
    argument:
      'Durable grant edges, never cached authorization decisions. Every reader asks this repository; there is no in-memory copy (POD-6155), so a revocation is visible to the next read, inside or outside the writing transaction. It exports one class (GrantsRepository) with 1 owned mutable field(s) and a longest method span of 177 lines over 32 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 177-line method bound. Reviewed at POD-8863 at 1043 physical / 762 code lines.',
  },
  {
    file: 'apps/server/src/modules/issues/artifact-store.ts',
    kind: 'operation-surface',
    budget: 1150,
    review: 'POD-8863',
    argument:
      "Permanent artifact snapshot store (#441), on the workspace's blob store (POD-6963 design 2.4). It exports one class (IssueArtifactStore) with 0 owned mutable field(s) and a longest method span of 74 lines over 38 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 74-line method bound. Reviewed at POD-8863 at 954 physical / 838 code lines.",
  },
  {
    file: 'apps/server/src/store/person-memory.ts',
    kind: 'operation-surface',
    budget: 1150,
    review: 'POD-8863',
    argument:
      "PERSON MEMORY STORE (POD-7745, person memory design §9.1). 'memory_facts' holds one row per fact about a person, replaced ones included (history); 'memory_fact_evidence' one row per write that made or kept a fact. It exports one class (PersonMemoryRepository) with 2 owned mutable field(s) and a longest method span of 130 lines over 35 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 2-field ceiling and the 130-line method bound. Reviewed at POD-8863 at 918 physical / 710 code lines.",
  },
  {
    file: 'apps/server/src/modules/person-memory/service.ts',
    kind: 'operation-surface',
    budget: 1100,
    review: 'POD-8863',
    argument:
      "PERSON MEMORY (POD-7745, person memory design §5–§9, §11). Facts an agent learned about its person, kept in the workspace's database: the person's shared memory (scope 'user') and each lasting bot's own (scope 'agent', a Concertmaster… It exports one class (PersonMemoryService) with 0 owned mutable field(s) and a longest method span of 130 lines over 25 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 130-line method bound. Reviewed at POD-8863 at 915 physical / 737 code lines.",
  },
  {
    file: 'apps/server/src/modules/issues/service/attention.ts',
    kind: 'operation-surface',
    budget: 1100,
    review: 'POD-8863',
    argument:
      'The one git-workflow call the archive seam makes (POD-567). Declared here, and narrow, so attention depends on a guarantee — "free it only if it is safe" — rather than on the worktree module. It exports one class (IssueAttentionModule) with 0 owned mutable field(s) and a longest method span of 159 lines over 36 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 159-line method bound. Reviewed at POD-8863 at 901 physical / 606 code lines.',
  },
  {
    file: 'apps/server/src/store/conversations/index.ts',
    kind: 'operation-surface',
    budget: 1000,
    review: 'POD-8863',
    argument:
      "The segment of a conversation row, in the conversation's workspace. It exports one class (ConversationIndexRepository) with 1 owned mutable field(s) and a longest method span of 158 lines over 25 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 1-field ceiling and the 158-line method bound. Reviewed at POD-8863 at 834 physical / 624 code lines.",
  },
  {
    file: 'apps/server/src/store/conversations/registry.ts',
    kind: 'operation-surface',
    budget: 1000,
    review: 'POD-8863',
    argument:
      "One segment by its key, over the 'machineId' / 'nativeId' placeholders, in the workspace. It exports one class (ConversationRegistryRepository) with 0 owned mutable field(s) and a longest method span of 126 lines over 27 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 126-line method bound. Reviewed at POD-8863 at 818 physical / 650 code lines.",
  },
  {
    file: 'apps/server/src/store/observation-checkpoints.ts',
    kind: 'operation-surface',
    budget: 950,
    review: 'POD-8863',
    argument:
      'The columns every lease read projects — the same list, spelled once. It exports one class (ObservationCheckpointsRepository) with 0 owned mutable field(s) and a longest method span of 97 lines over 22 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 97-line method bound. Reviewed at POD-8863 at 783 physical / 623 code lines.',
  },
  {
    file: 'apps/server/src/store/issue-panel.ts',
    kind: 'operation-surface',
    budget: 800,
    review: 'POD-8863',
    argument:
      'workspace-scoped (POD-6959) It exports one class (IssuePanelRepository) with 0 owned mutable field(s) and a longest method span of 92 lines over 21 methods; the operations share no state to entangle through, and splitting them would only add import hops at every call site. The operation-surface predicate re-checks the one-class shape, the 0-field ceiling and the 92-line method bound. Reviewed at POD-8863 at 664 physical / 652 code lines.',
  },

  // -- Owners: coupled state named exhaustively --------------------
  {
    file: 'apps/server/src/modules/messages/service.ts',
    kind: 'cohesive-owner',
    protectedState: ['lists'],
    budget: 4850,
    review: 'POD-8863',
    argument:
      'Chain depth past which lifecycle clamps to wait (brake 3). One exported owner (MessageDeliveryService) holds 1 private mutable field(s) — lists — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 4032 physical / 2689 code lines.',
  },
  {
    file: 'apps/server/src/store/issues.ts',
    kind: 'cohesive-owner',
    protectedState: ['sessionRefWrite'],
    budget: 4350,
    review: 'POD-8863',
    argument:
      "Issues aggregate — owns the 'issues' table and its child tables: 'issue_labels', 'issue_deps', 'issue_comments' and 'issue_messages' (agent mail, issue #103). One exported owner (IssuesRepository) holds 1 private mutable field(s) — sessionRefWrite — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 3596 physical / 2739 code lines.",
  },
  {
    file: 'apps/server/src/store/messages.ts',
    kind: 'cohesive-owner',
    protectedState: ['feedCapture', 'expiryScheduled', 'deliveryJobs', 'moveWrites'],
    budget: 3600,
    review: 'POD-8863',
    argument:
      "Bodies past this many characters render as a pointer, not inline (issue-addressed only — they are readable via 'podium issue mail inbox'). One exported owner (MessagesRepository) holds 4 private mutable field(s) — feedCapture, expiryScheduled, deliveryJobs, moveWrites — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 2968 physical / 2097 code lines.",
  },
  {
    file: 'apps/server/src/test-support/many-workspaces/pools.ts',
    kind: 'cohesive-owner',
    protectedState: ['presented', 'rebase', 'waiters', 'redialing', 'pending'],
    budget: 2750,
    review: 'POD-8863',
    argument:
      'POOLS OF SYNC PROCESSES AND BACKGROUND WORKERS (POD-8487), ONE SCENARIO PER RUN. bun --conditions=@podium/source apps/server/src/test-support/many-workspaces/pools.ts \\ <a|b|c|d|e|f|g> [--workspaces=N] [--out=<folder>] Every earlier proof… One exported owner (LedgerFeed) holds 5 private mutable field(s) — presented, rebase, waiters, redialing, pending — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 2275 physical / 2063 code lines.',
  },
  {
    file: 'apps/server/src/modules/updates/service.ts',
    kind: 'cohesive-owner',
    protectedState: [
      'rollouts',
      'machineStates',
      'pendingGrants',
      'retiredGrants',
      'terminalStatusesBeforeTarget',
      'terminalStatusesBeforeMachine',
      'coordinatorUpdates',
      'waveHistory',
      'lastGrantAuthority',
      'persistenceFailure',
      'checkpointTargets',
    ],
    budget: 2550,
    review: 'POD-8863',
    argument:
      "The default cause, and deliberately the WEAKEST one: a wave continued from inside a 'fleet()' read because some machine's directory version proved the canary while an operator authorization still stood. One exported owner (UpdatesService) holds 11 private mutable field(s) — rollouts, machineStates, pendingGrants, retiredGrants, terminalStatusesBeforeTarget, terminalStatusesBeforeMachine, coordinatorUpdates, waveHistory, lastGrantAuthority, persistenceFailure, checkpointTargets — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 2115 physical / 1345 code lines.",
  },
  {
    file: 'apps/server/src/modules/operations/engine.ts',
    kind: 'cohesive-owner',
    protectedState: [
      'timers',
      'chains',
      'contexts',
      'budgetTimers',
      'handoffs',
      'activeRunners',
      'runnerScope',
      'cancelRuns',
      'deferredAdoptions',
      'stopped',
      'listeners',
    ],
    budget: 2500,
    review: 'POD-8863',
    argument:
      'THE ENGINE (POD-2097, spec §3.2–§3.4) — the generic half of every long-running lifecycle process Podium runs. It owns identity, single-flight, sequencing, liveness and adoption; it owns no knowledge whatsoever of what a step does. One exported owner (OperationEngine) holds 11 private mutable field(s) — timers, chains, contexts, budgetTimers, handoffs, activeRunners, runnerScope, cancelRuns, deferredAdoptions, stopped, listeners — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 2074 physical / 1356 code lines.',
  },
  {
    file: 'apps/server/src/store/events.ts',
    kind: 'cohesive-owner',
    protectedState: ['logCommit', 'eventAppended', 'appendDrain', 'unparsedWarnedThrough'],
    budget: 2100,
    review: 'POD-8863',
    argument:
      "Events/steward aggregate — owns the durable orchestrator event log ('podium_events'), the steward's KV state ('steward_state') and the event-subscription tables ('subscriptions', 'subscription_deliveries', event-subscriptions design Phase… One exported owner (EventsRepository) holds 4 private mutable field(s) — logCommit, eventAppended, appendDrain, unparsedWarnedThrough — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1727 physical / 1215 code lines.",
  },
  {
    file: 'apps/server/src/installation.ts',
    kind: 'cohesive-owner',
    protectedState: [
      'command',
      'readyPort',
      'childrenClosing',
      'backgroundWorkerChild',
      'startBackgroundChild',
      'backgroundFilesPaused',
      'jobsStarting',
      'jobsClosing',
    ],
    budget: 1950,
    review: 'POD-8863',
    argument:
      'THE INSTALLATION\'S TWO HALVES (POD-8101; design "Many workspaces per machine process", POD-8084, section 6.4). One exported owner (InstallationChildren) holds 8 private mutable field(s) — command, readyPort, childrenClosing, backgroundWorkerChild, startBackgroundChild, backgroundFilesPaused, jobsStarting, jobsClosing — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1612 physical / 1179 code lines.',
  },
  {
    file: 'apps/server/src/test-support/topic-conformance.ts',
    kind: 'cohesive-owner',
    protectedState: ['timers', 'legacyTimer', 'n'],
    budget: 1800,
    review: 'POD-8863',
    argument:
      'THE TOPIC CONFORMANCE HARNESS — ADR 7 Amendment 2 D25. One harness, every kind. It wires the REAL pieces end to end: client SocketHub ─ in-memory socket ─ server TopicRouting ─ fake daemon The client side is the production hub and its… One exported owner (FakeDaemon) holds 3 private mutable field(s) — timers, legacyTimer, n — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1478 physical / 1240 code lines.',
  },
  {
    file: 'apps/server/src/modules/issues/service/workflow.ts',
    kind: 'cohesive-owner',
    protectedState: ['gitCommitsBySession', 'gitTouchedBySession'],
    budget: 1700,
    review: 'POD-8863',
    argument:
      "What 'start' takes beyond the issue and an explicit harness. One exported owner (IssueGitWorkflowModule) holds 2 private mutable field(s) — gitCommitsBySession, gitTouchedBySession — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1414 physical / 966 code lines.",
  },
  {
    file: 'apps/server/src/modules/sessions/session.ts',
    kind: 'cohesive-owner',
    protectedState: [
      'resumeRef',
      'onUnreadRearm',
      'legacyContextUsagePercent',
      'contextAuthority',
      'durableRepair',
    ],
    budget: 1600,
    review: 'POD-8863',
    argument:
      "ONE CLIENT CONNECTION — DEFINED IN THE GATEWAY (POD-390). The record holds the socket ('send' closes over a 'ws'), so it moved to 'gateway/client-registry.ts' with the connection set itself. One exported owner (Session) holds 5 private mutable field(s) — resumeRef, onUnreadRearm, legacyContextUsagePercent, contextAuthority, durableRepair — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1329 physical / 825 code lines.",
  },
  {
    file: 'apps/server/src/store/repos.ts',
    kind: 'cohesive-owner',
    protectedState: ['transactionRegistries', 'registryWrittenUnits', 'registryVersion'],
    budget: 1550,
    review: 'POD-8863',
    argument:
      "Repos aggregate — owns the 'repos' table (registered repo roots per machine, origin URLs and the stable repo_id identity, #74). Cross-aggregate note: upgrading a repo's identity dual-writes the new repo_id onto issues bucketed under it. One exported owner (ReposRepository) holds 3 private mutable field(s) — transactionRegistries, registryWrittenUnits, registryVersion — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1266 physical / 870 code lines.",
  },
  {
    file: 'apps/server/src/modules/sessions/lifecycle.ts',
    kind: 'cohesive-owner',
    protectedState: ['factsReader', 'sessionStateRegistry'],
    budget: 1350,
    review: 'POD-8863',
    argument:
      "WHO a session wire projection is being built for — the explicit argument 'sessionWire()' takes so a future suppression rule has exactly one home (POD-366; policy is Phase 3 / POD-290). One exported owner (SessionLifecycle) holds 2 private mutable field(s) — factsReader, sessionStateRegistry — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1125 physical / 800 code lines.",
  },
  {
    file: 'apps/server/src/modules/machine-queries/service.ts',
    kind: 'cohesive-owner',
    protectedState: ['pending', 'controlSeq', 'recentControlCalls'],
    budget: 1350,
    review: 'POD-8863',
    argument:
      'Production server module service.ts One exported owner (MachineQueryService) holds 3 private mutable field(s) — pending, controlSeq, recentControlCalls — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1112 physical / 844 code lines.',
  },
  {
    file: 'apps/server/src/gateway/feed-serving.ts',
    kind: 'cohesive-owner',
    protectedState: [
      'peers',
      'connections',
      'admissions',
      'inFlight',
      'servedVersion',
      'feedKeyByPeer',
      'principalsByKey',
      'pendingByPrincipal',
      'cancelScheduledFlush',
      'pendingFlush',
      'publishTail',
      'owed',
    ],
    budget: 1300,
    review: 'POD-8863',
    argument:
      'Live WebSocket feed admission and publication. Snapshots and catch-up are HTTP reads. One exported owner (FeedServing) holds 12 private mutable field(s) — peers, connections, admissions, inFlight, servedVersion, feedKeyByPeer, principalsByKey, pendingByPrincipal, cancelScheduledFlush, pendingFlush, publishTail, owed — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1045 physical / 603 code lines.',
  },
  {
    file: 'apps/server/src/store/users.ts',
    kind: 'cohesive-owner',
    protectedState: ['accessListeners', 'memberCreated', 'memberRemoved'],
    budget: 1250,
    review: 'POD-8863',
    argument:
      'Member rows and authority. Identity changes arrive only through apply-membership. One exported owner (UsersRepository) holds 3 private mutable field(s) — accessListeners, memberCreated, memberRemoved — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 1024 physical / 690 code lines.',
  },
  {
    file: 'apps/server/src/sync/collection-fetch.ts',
    kind: 'cohesive-owner',
    protectedState: ['whole', 'stubbed', 'walked', 'marked'],
    budget: 1200,
    review: 'POD-8863',
    argument:
      'ONE LOADER\'S SERVER HALF: ANY DECLARED COLLECTION, ONE WAY (POD-7085, design POD-7059 "Collections", "One loader, one route", "Counts"). One exported owner (CollectionAnswer) holds 4 private mutable field(s) — whole, stubbed, walked, marked — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 986 physical / 784 code lines.',
  },
  {
    file: 'apps/server/src/store/interactions.ts',
    kind: 'cohesive-owner',
    protectedState: ['feedCapture'],
    budget: 1200,
    review: 'POD-8863',
    argument:
      'The PendingInteraction store (POD-2020, spec §4) — durable rows for every blocking ask, so a blocked session is an ENUMERABLE session. One exported owner (InteractionsRepository) holds 1 private mutable field(s) — feedCapture — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 963 physical / 682 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/runtime-event-gate.ts',
    kind: 'cohesive-owner',
    protectedState: [
      'readySessions',
      'projectionDrain',
      'projectionRequested',
      'projection',
      'rejections',
    ],
    budget: 1150,
    review: 'POD-8863',
    argument:
      'Records per list call, and the most the projection runs ahead of its durable cursor. One exported owner (RuntimeEventGate) holds 5 private mutable field(s) — readySessions, projectionDrain, projectionRequested, projection, rejections — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 936 physical / 624 code lines.',
  },
  {
    file: 'apps/server/src/modules/machine-reports/service.ts',
    kind: 'cohesive-owner',
    protectedState: ['chains', 'frames', 'kindCounters', 'waiting'],
    budget: 1150,
    review: 'POD-8863',
    argument:
      "THE ONE WAY A MACHINE'S REPORTS ARE SAVED (POD-7725; ADR 15 D4, D6, D7). One per workspace store, in every server process. One exported owner (MachineReportService) holds 4 private mutable field(s) — chains, frames, kindCounters, waiting — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 919 physical / 752 code lines.",
  },
  {
    file: 'apps/server/src/modules/sessions/session-run.ts',
    kind: 'cohesive-owner',
    protectedState: ['issues', 'reactions'],
    budget: 1100,
    review: 'POD-8863',
    argument:
      "MAKING A PARKED SESSION RUN AGAIN, THE SERVER'S HALF (POD-7680 part A; ADR 15 D2, D4, D5). One exported owner (SessionRun) holds 2 private mutable field(s) — issues, reactions — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 917 physical / 685 code lines.",
  },
  {
    file: 'apps/server/src/workspace-host.ts',
    kind: 'cohesive-owner',
    protectedState: [
      'entries',
      'failedUntil',
      'loadedListeners',
      'droppedListeners',
      'loads',
      'drops',
      'closing',
      'running',
      'refused',
    ],
    budget: 1050,
    review: 'POD-8863',
    argument:
      "THE WORKSPACE HOST (POD-8084 design 2.2, 3.5, 3.6; task 1a, POD-8089). One per kind of composition in a process: it loads a workspace's composition on first use, holds it while anything uses it, and drops it afterwards. One exported owner (WorkspaceHost) holds 9 private mutable field(s) — entries, failedUntil, loadedListeners, droppedListeners, loads, drops, closing, running, refused — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The cohesive-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 12-field ceiling. Reviewed at POD-8863 at 843 physical / 602 code lines.",
  },

  // -- Larger owners: coupled state still named exhaustively -------
  {
    file: 'apps/server/src/modules/machines/service.ts',
    kind: 'stateful-owner',
    protectedState: [
      'spaceRequests',
      'availabilityWrites',
      'daemons',
      'linkEndedListeners',
      'linkStartedListeners',
      'heldRequests',
      'daemonCaps',
      'supervisors',
      'updateParticipants',
      'daemonReadiness',
      'legacyBuilds',
      'presenceGraceUntil',
      'presenceGraceTimers',
      'pendingByMachine',
      'sendOrder',
      'revokedMachines',
      'credentialEpochs',
      'credentialConnections',
      'presence',
    ],
    budget: 2400,
    review: 'POD-8863',
    argument:
      "The credential lifecycle lives in './enrollment.ts'; re-exported for the fixtures and durability tests that hash a token the way the store does. One exported owner (MachinesService) holds 19 private mutable field(s) — spaceRequests, availabilityWrites, daemons, linkEndedListeners, linkStartedListeners, heldRequests, daemonCaps, supervisors, updateParticipants, daemonReadiness, legacyBuilds, presenceGraceUntil, presenceGraceTimers, pendingByMachine, sendOrder, revokedMachines, credentialEpochs, credentialConnections, presence — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The stateful-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 32-field ceiling. Reviewed at POD-8863 at 1990 physical / 1280 code lines.",
  },
  {
    file: 'apps/server/src/modules/sessions/repository.ts',
    kind: 'stateful-owner',
    protectedState: [
      'sessionsGeneration_',
      'sessionProjectionListeners',
      'volatileSessionMutationVersion',
      'pendingVolatileSessions',
      'sessionWriteTail',
      'sessionWriteScope',
      'draftOrigins',
      'capturedSessionStates',
      'unreplayedTranscripts',
      'transcriptBudget',
      'replayingTranscripts',
      'liveInstalls',
      'terminalWritten',
      'droppedLogged',
      'volatileSessionCaptureTimer',
      'ownChanges',
    ],
    budget: 2050,
    review: 'POD-8863',
    argument:
      "WHO a session wire projection is being built for — the explicit argument 'sessionWire()' takes so a future suppression rule has exactly one home (POD-366; policy is Phase 3 / POD-290). One exported owner (SessionRepository) holds 16 private mutable field(s) — sessionsGeneration_, sessionProjectionListeners, volatileSessionMutationVersion, pendingVolatileSessions, sessionWriteTail, sessionWriteScope, draftOrigins, capturedSessionStates, unreplayedTranscripts, transcriptBudget, replayingTranscripts, liveInstalls, terminalWritten, droppedLogged, volatileSessionCaptureTimer, ownChanges — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The stateful-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 32-field ceiling. Reviewed at POD-8863 at 1671 physical / 1057 code lines.",
  },
  {
    file: 'apps/server/src/store/workspace-wake-up.ts',
    kind: 'stateful-owner',
    protectedState: [
      'subscriptions',
      'pollTimer',
      'polling',
      'pollAgain',
      'listening',
      'connected',
      'closed',
      'nudgeListeners',
      'memberAccessListeners',
      'visibilityListeners',
      'jobListeners',
      'workspaceStateListeners',
      'effectListeners',
      'credentialListeners',
      'namedListeners',
      'pending',
      'pendingNudges',
      'pendingMemberAccess',
      'pendingVisibility',
      'pendingJobs',
      'pendingWorkspaceStates',
      'pendingEffects',
      'pendingCredentials',
      'pendingNamed',
      'flushImmediate',
      'sending',
      'receiveWindows',
    ],
    budget: 1650,
    review: 'POD-8863',
    argument:
      'Production server module workspace-wake-up.ts One exported owner (WakeUpHub) holds 27 private mutable field(s) — subscriptions, pollTimer, polling, pollAgain, listening, connected, closed, nudgeListeners, memberAccessListeners, visibilityListeners, jobListeners, workspaceStateListeners, effectListeners, credentialListeners, namedListeners, pending, pendingNudges, pendingMemberAccess, pendingVisibility, pendingJobs, pendingWorkspaceStates, pendingEffects, pendingCredentials, pendingNamed, flushImmediate, sending, receiveWindows — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The stateful-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 32-field ceiling. Reviewed at POD-8863 at 1347 physical / 960 code lines.',
  },
  {
    file: 'apps/server/src/modules/jobs/runner.ts',
    kind: 'stateful-owner',
    protectedState: [
      'active',
      'storeHolds',
      'identityHolds',
      'activeHeld',
      'heldWatches',
      'renewTimer',
      'renewEvery',
      'renewing',
      'renewals',
      'stats',
      'unknownKinds',
      'scans',
      'scanning',
      'rescan',
      'pollTimer',
      'sleeps',
      'summaryTimer',
      'unsubscribe',
      'started',
      'closing',
      'handedBack',
      'stopRelease',
      'atRelease',
      'ranSinceSummary',
      'lastLag',
    ],
    budget: 1600,
    review: 'POD-8863',
    argument:
      'THE JOB RUNNER (POD-7291; POD-6954 design 4.7): finds due jobs, takes them, runs them. TWO BOUNDED READS PER POLL. One exported owner (JobRunner) holds 25 private mutable field(s) — active, storeHolds, identityHolds, activeHeld, heldWatches, renewTimer, renewEvery, renewing, renewals, stats, unknownKinds, scans, scanning, rescan, pollTimer, sleeps, summaryTimer, unsubscribe, started, closing, handedBack, stopRelease, atRelease, ranSinceSummary, lastLag — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The stateful-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 32-field ceiling. Reviewed at POD-8863 at 1305 physical / 1021 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/terminal.ts',
    kind: 'stateful-owner',
    protectedState: [
      'lastForwarded',
      'resumedAtMs_',
      'liveListener',
      'nextSeq',
      'forwardedOutput',
      'watchLevelSent',
      'clients',
      'clientAttributions',
      'transcript',
      'transcriptAvailable',
      'transcriptSubscribers',
      'turnPreview',
      'pictures',
      'exited',
      'owed',
      'dropHandlers',
      'askOpen',
    ],
    budget: 1450,
    review: 'POD-8863',
    argument:
      'A picture from the daemon, as the output path carries it (POD-4912). One exported owner (SessionTerminal) holds 17 private mutable field(s) — lastForwarded, resumedAtMs_, liveListener, nextSeq, forwardedOutput, watchLevelSent, clients, clientAttributions, transcript, transcriptAvailable, transcriptSubscribers, turnPreview, pictures, exited, owed, dropHandlers, askOpen — and every one is named in protectedState because they are coupled around the same lifecycle; splitting this file would share those maps by reference across siblings. The stateful-owner predicate voids the entry if any field stops being private, any new mutable state appears unnamed, or the list passes its 32-field ceiling. Reviewed at POD-8863 at 1181 physical / 749 code lines.',
  },

  // -- Function modules: no exported owner object ------------------
  {
    file: 'apps/server/src/server.ts',
    kind: 'function-module',
    budget: 4200,
    review: 'POD-8863',
    argument:
      'Production server module server.ts It exports functions/constants (PortInUseError, servedEffectKinds, isAddressInUseError, shouldAdvertiseLocalSetupDefault, registerVersionRoute) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 3472 physical / 2598 code lines.',
  },
  {
    file: 'apps/server/src/modules/updates/operation.ts',
    kind: 'function-module',
    budget: 4000,
    review: 'POD-8863',
    argument:
      'Production server module operation.ts It exports functions/constants (UPDATE_OPERATION_KIND, UPDATE_STEP_PREPARE, UPDATE_STEP_MACHINES, UPDATE_STEP_SERVER, UPDATE_STEP_WEB) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 3308 physical / 1917 code lines.',
  },
  {
    file: 'apps/server/src/modules/updates/dev-bundle.ts',
    kind: 'function-module',
    budget: 3500,
    review: 'POD-8863',
    argument:
      'EVERY GIT CALL HERE IS ASYNCHRONOUS, and that is a load-bearing property. This module runs inside the SERVER, which is the one process every client of this instance talks to. It exports functions/constants (readDaemonWireAt, readReleaseNotesAt, decideDevBuild, DEV_BUNDLE_ALLOWED_DIRTY_PREFIXES, classifySourceIdentity) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 2913 physical / 1841 code lines.',
  },
  {
    file: 'apps/server/src/test-support/api-alone-inputs.ts',
    kind: 'function-module',
    budget: 3500,
    review: 'POD-8863',
    argument:
      "THE HAND-WRITTEN INPUTS OF THE API-ALONE HARNESS (POD-8185), by entry of 'API_SURFACE'. It exports functions/constants (API_ALONE_ISSUES, API_ALONE_ISSUE_SEEDS, API_ALONE_WORKFLOW_NAMES, ISSUES_WITH_A_SESSION, API_ALONE_OFFER_AT) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 2905 physical / 2605 code lines.",
  },
  {
    file: 'apps/server/src/api-services.ts',
    kind: 'function-module',
    budget: 2950,
    review: 'POD-8863',
    argument:
      'THE SERVICES A REQUEST MAY REACH (design "API without session objects", POD-8105, section 3.1). It exports functions/constants (API_SYNC_REGISTRATIONS, composeApiServices) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 2421 physical / 2053 code lines.',
  },
  {
    file: 'apps/server/src/test-support/many-workspaces/proof.ts',
    kind: 'function-module',
    budget: 2450,
    review: 'POD-8863',
    argument:
      'THE MANY-WORKSPACE PROOF, ONE SCENARIO PER RUN (POD-8096; design POD-8084, task 8b). It exports functions/constants (PIN_HEADER, startRig, visitAll, stopRig, waitServed) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 2004 physical / 1835 code lines.',
  },
  {
    file: 'apps/server/src/test-support/core-test-cluster.ts',
    kind: 'function-module',
    budget: 2250,
    review: 'POD-8863',
    argument:
      'Test-only setup and observation of real waiting-mail attempts (POD-7848). It exports functions/constants (fetchCoreDiagnostics, startCoreTestCluster, openFeedClient) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1858 physical / 1563 code lines.',
  },
  {
    file: 'apps/server/src/test-support/api-process-proof/scenarios.ts',
    kind: 'function-module',
    budget: 2100,
    review: 'POD-8863',
    argument:
      'THE SCENARIOS OF THE API PROCESS PROOF (POD-8169; design "API without session objects", POD-8105, task 18, C), on the many-workspace deployment of POD-8183 and POD-8096. It exports functions/constants (stopRig) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1722 physical / 1548 code lines.',
  },
  {
    file: 'apps/server/src/test-support/many-workspaces/load.ts',
    kind: 'function-module',
    budget: 2000,
    review: 'POD-8863',
    argument:
      'THE MULTI-PROCESS LOAD RUN (POD-8488; the runtime hardening plan POD-8431). Test support only. It exports functions/constants (top-level script entrypoints) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1655 physical / 1530 code lines.',
  },
  {
    file: 'apps/server/src/store/executor/executor.ts',
    kind: 'function-module',
    budget: 1750,
    review: 'POD-8863',
    argument:
      "The executor: what a repository is bound to [POD-3248, spec §3.1]. 'store.x' is the repository set bound to the ROOT executor and it routes ambiently — with no transaction context a call runs on the root through the scheduler, with a live… It exports functions/constants (afterCommit, followUpAfterCommit, spanOpen, openSpanFrame, applyAfterCommit) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1454 physical / 970 code lines.",
  },
  {
    file: 'apps/server/src/test-support/core-test-process.ts',
    kind: 'function-module',
    budget: 1750,
    review: 'POD-8863',
    argument:
      'Bun child of the Core test cluster. The listener and server workers use production wiring. It exports functions/constants (top-level script entrypoints) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1451 physical / 1343 code lines.',
  },
  {
    file: 'apps/server/src/test-support/workspace-scope-check.ts',
    kind: 'function-module',
    budget: 1750,
    review: 'POD-8863',
    argument:
      "THE WORKSPACE SCOPE CHECKER [POD-6959 design 2.5, part 3]. Reads one statement's SQL, with the placeholder name behind each bound value, and says whether every workspace table it touches is held to one workspace. It exports functions/constants (WORKSPACE_PLACEHOLDER, UnparseableSqlError, tableReferencesOf, checkWorkspaceScope) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1437 physical / 1298 code lines.",
  },
  {
    file: 'apps/server/src/live/gateway/ws-server.ts',
    kind: 'function-module',
    budget: 1700,
    review: 'POD-8863',
    argument:
      "Bun-native WebSocket upgrade boundary. Bun intercepts 'ws', but its compatibility WebSocketServer does not negotiate permessage-deflate. It exports functions/constants (OUTDATED_CLIENT_LINGER_MS, SOCKET_DEFLATE, attachWebSockets) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1384 physical / 1093 code lines.",
  },
  {
    file: 'apps/server/src/test-support/api-process-proof/surface-rows.ts',
    kind: 'function-module',
    budget: 1650,
    review: 'POD-8863',
    argument:
      'EVERY ENTRY POINT OF THE SERVER, AS A REQUEST THE SURFACE RUN SENDS (POD-8169; design "API without session objects", POD-8105, task 18, A). It exports functions/constants (SURFACE_EXCEPTIONS, LAST_ENTRIES, EDGE_REQUESTS, surfaceRows, refusedLive) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1355 physical / 1246 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/session-wiring.ts',
    kind: 'function-module',
    budget: 1650,
    review: 'POD-8863',
    argument:
      'SESSION LIFECYCLE WIRING (POD-1396). Constructor body, moved verbatim — ORDER UNCHANGED. This function is an ENROLLED composition site in scripts/server-construction-order.ts (POD-1411). It exports functions/constants (wireSessionLifecycle) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1347 physical / 1116 code lines.',
  },
  {
    file: 'apps/server/src/workspace-edge.ts',
    kind: 'function-module',
    budget: 1600,
    review: 'POD-8863',
    argument:
      'THE WORKSPACE EDGE (POD-7309; POD-6954 design 4.2, ADR 13). Every HTTP request and every socket upgrade is tied to one workspace here, before any handler runs, and a handler never reads a workspace from the request again: it asks {@link… It exports functions/constants (WORKSPACE_ENTRY_POINTS, isStaticPath, fallbackEntry, SOCKET_ENTRY_PATHS, entryPointOf) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1302 physical / 985 code lines.',
  },
  {
    file: 'apps/server/src/feed-visibility.ts',
    kind: 'function-module',
    budget: 1600,
    review: 'POD-8863',
    argument:
      "THE FEED'S VISIBILITY POLICY (POD-418). Moved out of the composition root verbatim — LOGIC UNCHANGED. This is the implementation of two ports the sync kernel already declares, {@link VisibilityStatePort} and {@link VisibilityAnchorPort}. It exports functions/constants (edgeMovesAccess, makeFeedVisibility) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1295 physical / 951 code lines.",
  },
  {
    file: 'apps/server/src/sync/record-sources.ts',
    kind: 'function-module',
    budget: 1550,
    review: 'POD-8863',
    argument:
      'WHERE EACH SYNCED RECORD COMES FROM (POD-6253 design §3, POD-6920). Writers name no records. It exports functions/constants (RECORD_SOURCES, touchedRecords, touchedRecordsWithDetail, capturedWorkspace, watchedColumns) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1287 physical / 903 code lines.',
  },
  {
    file: 'apps/server/src/store/executor/pg-driver.ts',
    kind: 'function-module',
    budget: 1550,
    review: 'POD-8863',
    argument:
      'Production server module pg-driver.ts It exports functions/constants (PG_BUSY_RETRY, DEFAULT_REPLAN_ROWS_WRITTEN, REPLAN_SQL, WORKSPACE_READ_LEASES, pgWorkspaceReadLeases) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1284 physical / 905 code lines.',
  },
  {
    file: 'apps/server/src/process-guards.ts',
    kind: 'function-module',
    budget: 1550,
    review: 'POD-8863',
    argument:
      'THE IN-MEMORY GUARDS THAT STAY (POD-8132; design "One-at-a-time guards on the server", POD-7832). It exports functions/constants (GUARD_HELPERS, PROCESS_GUARD_ALLOWLIST) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1263 physical / 1217 code lines.',
  },
  {
    file: 'apps/server/src/store/spike/turso-append/run-proofs.ts',
    kind: 'function-module',
    budget: 1400,
    review: 'POD-8863',
    argument:
      'The proof run that produces the results document [POD-3250], and — since [POD-3357] — a gate whose EXIT CODE carries the verdict. SEPARATE FROM THE TEST FILE ON PURPOSE. It exports functions/constants (top-level script entrypoints) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1152 physical / 717 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/handoff/move.ts',
    kind: 'function-module',
    budget: 1400,
    review: 'POD-8863',
    argument:
      "MOVING A SESSION TO ANOTHER MACHINE IS A SAVED RECORD (POD-8072): the row 'machine_moves' and five machine commands, each created by the end of the one before it, by code that reads and writes rows only. It exports functions/constants (HANDOFF_PREPARE_KIND, HANDOFF_EXPORT_KIND, HANDOFF_IMPORT_KIND, HANDOFF_COMMIT_KIND, HANDOFF_ABORT_KIND) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1138 physical / 949 code lines.",
  },
  {
    file: 'apps/server/src/test-support/many-workspaces/load-worker.ts',
    kind: 'function-module',
    budget: 1300,
    review: 'POD-8863',
    argument:
      "ONE THREAD OF THE LOAD RUN'S DRIVER (POD-8488). Test support only. The load run (load.ts) gives each of its worker threads a few ACTIVE workspaces and drives them through the test router, as their machines and client apps would, for as… It exports functions/constants (top-level script entrypoints) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1073 physical / 947 code lines.",
  },
  {
    file: 'apps/server/src/api-surface.ts',
    kind: 'function-module',
    budget: 1250,
    review: 'POD-8863',
    argument:
      'EVERY ENTRY POINT OF THE SERVER, WITH ITS VERDICT (POD-8185; design "API without session objects", POD-8105, section 1 and 3.3 item 4). It exports functions/constants (API_DRIVEN, PROCEDURE_VERDICTS, REGISTRATION_VERDICTS, SYNC_REGISTRATIONS, EDGE_ROWS) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1022 physical / 794 code lines.',
  },
  {
    file: 'apps/server/src/sync/capture-pg.ts',
    kind: 'function-module',
    budget: 1250,
    review: 'POD-8863',
    argument:
      'Production server module capture-pg.ts It exports functions/constants (captureTable, sourcesByTable, cascadesReachingSources, overRow, rowColumnsIn) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 1001 physical / 784 code lines.',
  },
  {
    file: 'apps/server/src/test-support/many-workspaces/lifecycle.ts',
    kind: 'function-module',
    budget: 1200,
    review: 'POD-8863',
    argument:
      'THE WHOLE LIFE OF A WORKSPACE BESIDE ANOTHER ON SHARED PROCESSES (POD-8501). PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \\ apps/server/src/test-support/many-workspaces/lifecycle.ts [--out=<folder>] Each lifecycle… It exports functions/constants (top-level script entrypoints) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 988 physical / 818 code lines.',
  },
  {
    file: 'apps/server/src/store/executor/scheduler.ts',
    kind: 'function-module',
    budget: 1150,
    review: 'POD-8863',
    argument:
      'The scheduler: three lanes over a driver, with the queue that makes serialisation deliberate instead of accidental [POD-3248, spec §3.2]. WHAT IT REPLACES. It exports functions/constants (DEFAULT_WATCHDOG_BUDGET_MS, createScheduler) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 937 physical / 628 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/deliver-command.ts',
    kind: 'function-module',
    budget: 1150,
    review: 'POD-8863',
    argument:
      "QUEUED MESSAGES REACH THE AGENT'S MACHINE AS MACHINE COMMANDS (POD-8062; design POD-8058). It exports functions/constants (SESSION_DELIVER_KIND, SESSION_RETRACT_KIND, SESSION_DELIVER_TEXT_MAX_BYTES, triesPrefix, registerSessionDeliverHandlers) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 927 physical / 698 code lines.",
  },
  {
    file: 'apps/server/src/modules/updates/handlers.ts',
    kind: 'function-module',
    budget: 1150,
    review: 'POD-8863',
    argument:
      "ASKED, NOT ASSUMED (POD-2100). This used to default an unpinned machine to 'dev' on its own, so a machine the grant path resolved to the fleet default could still be counted into the authority wave the dialog reports on. It exports functions/constants (serverPlacementOf, websiteDigestReader, fleetSnapshot, updateOperationContext, updateStartPortsOf) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 921 physical / 651 code lines.",
  },
  {
    file: 'apps/server/src/live/gateway/daemon-socket.ts',
    kind: 'function-module',
    budget: 1100,
    review: 'POD-8863',
    argument:
      "THE '/daemon' SOCKET — transport only (POD-389). This file holds the connection: the frames in, the handshake ordering, the backpressure, the close. It exports functions/constants (MAX_QUEUED_PREAUTH_FRAMES, MAX_OPEN_AGENT_RELAY_CALLS, MAX_OPEN_AGENT_RELAY_BYTES, wireDaemonSocket, wireMachineSocket) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 894 physical / 674 code lines.",
  },
  {
    file: 'apps/server/src/test-support/many-workspaces/run.ts',
    kind: 'function-module',
    budget: 1050,
    review: 'POD-8863',
    argument:
      'THE MANY-WORKSPACE HARNESS, ONE COMMAND (POD-8183; design POD-8084, task 8a). bun --conditions=@podium/source apps/server/src/test-support/many-workspaces/run.ts \\ [hosted|self-hosted] [--workspaces=50] [--machines=2] [--apis=2]… It exports functions/constants (top-level script entrypoints) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 865 physical / 782 code lines.',
  },
  {
    file: 'apps/server/src/modules/sessions/workspace-peek.ts',
    kind: 'function-module',
    budget: 1050,
    review: 'POD-8863',
    argument:
      "A LOOK AT ANOTHER SESSION'S WORK FOLDER FROM ANOTHER MACHINE IS MACHINE COMMANDS (POD-8073). An agent runs 'podium workspace fetch <session>'. It exports functions/constants (PEEK_BASES_KIND, PEEK_EXPORT_KIND, PEEK_IMPORT_KIND, PEEK_CLEAN_KIND, PEEK_START_BY_MS) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 864 physical / 694 code lines.",
  },
  {
    file: 'apps/server/src/test-support/definition-census.ts',
    kind: 'function-module',
    budget: 1050,
    review: 'POD-8863',
    argument:
      'THE QUERY DEFINITION CENSUS THE STORE AUDITS SHARE [POD-6148, POD-6227, POD-7014]. It exports functions/constants (REPO_ROOT, SIZES, FAMILY_SHAPES, RAW_SQL_PLANNED, RAW_SQL_EXEMPT) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 861 physical / 691 code lines.',
  },
  {
    file: 'apps/server/src/test-support/session-run.ts',
    kind: 'function-module',
    budget: 1000,
    review: 'POD-8863',
    argument:
      "A TEST DAEMON'S 'session.run' (POD-7680 part A): what the daemon does with a run command, from the server's side of the link. It exports functions/constants (receivedAccessFrame, processStarts, processStart, firstStartRunId, endFirstStart) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 796 physical / 625 code lines.",
  },
  {
    file: 'apps/server/src/modules/issues/branch-transfer.ts',
    kind: 'function-module',
    budget: 1000,
    review: 'POD-8863',
    argument:
      'Production server module branch-transfer.ts It exports functions/constants (BRANCH_TIPS_KIND, BRANCH_EXPORT_KIND, BRANCH_IMPORT_KIND, BRANCH_START_BY_MS, branchPartition) and no service class; any internal helper classes are enclosed implementation details rather than an object callers hold and entangle. The line count is the number of operations and declarations it publishes, and splitting them would add import hops without creating a smaller state owner. The function-module predicate re-checks that no exported service class appears. Reviewed at POD-8863 at 795 physical / 614 code lines.',
  },

  // -- Capability compositions over imported modules ---------------
  {
    file: 'apps/server/src/store.ts',
    kind: 'capability-composition',
    capabilities: ['./boot-timing', './features'],
    budget: 2700,
    review: 'POD-8863',
    argument:
      'Production server module store.ts It composes imported capabilities (./boot-timing, ./features) with no service inheritance and exposes them over its single module boundary; its 2233 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 2233 physical / 1446 code lines.',
  },
  {
    file: 'apps/server/src/modules/issues/service/crud.ts',
    kind: 'capability-composition',
    capabilities: ['../../../store', '../../../store/executor/executor'],
    budget: 2600,
    review: 'POD-8863',
    argument:
      "Board-organization fields only — pin / drag-reorder. These must not bump 'updatedAt' (and therefore must not re-flip derived 'unread' via 'computeUnread': lastActivity > readAt). It composes imported capabilities (../../../store, ../../../store/executor/executor) with no service inheritance and exposes them over its single module boundary; its 2130 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 2130 physical / 1533 code lines.",
  },
  {
    file: 'apps/server/src/store/machines.ts',
    kind: 'capability-composition',
    capabilities: ['../sync/capture-pg', './committed-rows'],
    budget: 2200,
    review: 'POD-8863',
    argument:
      "Machines aggregate — owns the 'machines' table (registered daemons and their token hashes). It composes imported capabilities (../sync/capture-pg, ./committed-rows) with no service inheritance and exposes them over its single module boundary; its 1796 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1796 physical / 1478 code lines.",
  },
  {
    file: 'apps/server/src/test-support/many-workspaces/driver.ts',
    kind: 'capability-composition',
    capabilities: [
      '../../../../../packages/client-core/src/socket-transport/terminal-input-queue',
      '../../router',
    ],
    budget: 1800,
    review: 'POD-8863',
    argument:
      'THE LOAD DRIVER OF THE MANY-WORKSPACE HARNESS (POD-8183; design POD-8084, task 8a, DESIGN 3). It composes imported capabilities (../../../../../packages/client-core/src/socket-transport/terminal-input-queue, ../../router) with no service inheritance and exposes them over its single module boundary; its 1476 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1476 physical / 1202 code lines.',
  },
  {
    file: 'apps/server/src/store/credentials.ts',
    kind: 'capability-composition',
    capabilities: ['../client-refusal', '../migrations/schema'],
    budget: 1800,
    review: 'POD-8863',
    argument:
      'CREDENTIALS — the records, their sealed secrets, where Podium placed them, and which machines their owners allowed (credential management design §4). Every credential query lives here (docs/agents/server-data.md rule 6). It composes imported capabilities (../client-refusal, ../migrations/schema) with no service inheritance and exposes them over its single module boundary; its 1469 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1469 physical / 1152 code lines.',
  },
  {
    file: 'apps/server/src/steward.ts',
    kind: 'capability-composition',
    capabilities: ['./command-principal', './issue-util'],
    budget: 1750,
    review: 'POD-8863',
    argument:
      'The id of the notice one event sends to one session for one fact (POD-4763, POD-4846). It composes imported capabilities (./command-principal, ./issue-util) with no service inheritance and exposes them over its single module boundary; its 1427 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1427 physical / 942 code lines.',
  },
  {
    file: 'apps/server/src/store/workflows.ts',
    kind: 'capability-composition',
    capabilities: ['../migrations/schema', '../sync/capture-pg'],
    budget: 1750,
    review: 'POD-8863',
    argument:
      "DISCRIMINATED (POD-362), was '{ kind: 'operator' | 'session'; id: string | null }'. It composes imported capabilities (../migrations/schema, ../sync/capture-pg) with no service inheritance and exposes them over its single module boundary; its 1425 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1425 physical / 1182 code lines.",
  },
  {
    file: 'apps/server/src/modules/server-transfer/service.ts',
    kind: 'capability-composition',
    capabilities: ['../../gateway/daemon-link-kind', '../../host-machine'],
    budget: 1750,
    review: 'POD-8863',
    argument:
      "The target durably runs a Podium daemon (POD-2700). A transfer drives the promotion THROUGH the target's daemon, so a row without one can never become the server — and reporting that as 'offline' would offer \"wait for it\" as the fix. It composes imported capabilities (../../gateway/daemon-link-kind, ../../host-machine) with no service inheritance and exposes them over its single module boundary; its 1424 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1424 physical / 1277 code lines.",
  },
  {
    file: 'apps/server/src/modules/sessions/command-plane.ts',
    kind: 'capability-composition',
    capabilities: ['../../command-principal', '../../machine-access'],
    budget: 1650,
    review: 'POD-8863',
    argument:
      "COMMAND-PLANE HANDLERS (POD-381) — the L3 half of '@podium/commands''s 'sessions/command-plane.ts' (moved there by POD-311). It composes imported capabilities (../../command-principal, ../../machine-access) with no service inheritance and exposes them over its single module boundary; its 1352 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1352 physical / 739 code lines.",
  },
  {
    file: 'apps/server/src/store/jobs.ts',
    kind: 'capability-composition',
    capabilities: ['../migrations/schema', '../runtime-health'],
    budget: 1450,
    review: 'POD-8863',
    argument:
      "THE BACKGROUND JOB QUEUE (POD-7291; POD-6954 design 4.7): the 'jobs' table's statements. Pure persistence; the kinds, the scheduling call and the runner live in 'modules/jobs/'. ONE ROW PER (workspace, kind, key). It composes imported capabilities (../migrations/schema, ../runtime-health) with no service inheritance and exposes them over its single module boundary; its 1186 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1186 physical / 903 code lines.",
  },
  {
    file: 'apps/server/src/modules/sessions/session-start.ts',
    kind: 'capability-composition',
    capabilities: ['../../harness-manifest', '../../model-validation'],
    budget: 1400,
    review: 'POD-8863',
    argument:
      "STARTING A SESSION (POD-1396, from POD-1385's god-object audit). Two entry points and one job: turn a request for a session into its row and the machine command that starts it. It composes imported capabilities (../../harness-manifest, ../../model-validation) with no service inheritance and exposes them over its single module boundary; its 1128 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1128 physical / 799 code lines.",
  },
  {
    file: 'apps/server/src/store/server-secrets.ts',
    kind: 'capability-composition',
    capabilities: ['../fingerprint-key-import', '../modules/credentials/vault'],
    budget: 1250,
    review: 'POD-8863',
    argument:
      "SERVER-OWNED SECRETS AT REST — the keyed store ADR 1 D6 asks for (POD-419). The material used to be three nested objects inside the 'meta['settings']' JSON blob, interleaved with preferences and served whole to every client that read them. It composes imported capabilities (../fingerprint-key-import, ../modules/credentials/vault) with no service inheritance and exposes them over its single module boundary; its 1040 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 1040 physical / 727 code lines.",
  },
  {
    file: 'apps/server/src/store/machine-commands.ts',
    kind: 'capability-composition',
    capabilities: ['../migrations/schema', './executor/sync-drizzle'],
    budget: 1100,
    review: 'POD-8863',
    argument:
      "Machine commands (POD-7688; ADR 15 D5): the 'machine_commands' table and each machine's numbers in 'machine_command_heads'. It composes imported capabilities (../migrations/schema, ./executor/sync-drizzle) with no service inheritance and exposes them over its single module boundary; its 906 lines are the sum of those independently addressable capabilities, and pulling one out would leave the same imports at every caller. The capability-composition predicate re-checks that the file contains no service `extends` and still imports every named capability. Reviewed at POD-8863 at 906 physical / 715 code lines.",
  },
]

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** §1 Every module over the threshold has an entry. This is the criterion. */
export const checkUnexplained = (
  measured: readonly Measurement[],
  ledger: readonly LedgerEntry[],
): Finding[] => {
  const known = new Set(ledger.map((e) => e.file))
  return measured
    .filter((m) => !known.has(m.file))
    .map((m) => ({
      check: 'unexplained-god-object',
      where: m.file,
      detail: `${m.physical} physical lines (${m.code} code) is over the ${THRESHOLD}-line review threshold and no ledger entry answers for it. Decompose it, or add an entry whose kind the file can satisfy.`,
    }))
}

/** §2 Every entry still describes a module that is over the threshold. A stale
 *  entry is how a ledger silently becomes fiction: the file was decomposed or
 *  deleted, and its argument now defends nothing. */
export const checkStale = (
  measured: readonly Measurement[],
  ledger: readonly LedgerEntry[],
): Finding[] => {
  const over = new Map(measured.map((m) => [m.file, m]))
  return ledger
    .filter((e) => !over.has(e.file))
    .map((e) => ({
      check: 'stale-ledger-entry',
      where: e.file,
      detail: `The ledger carries an exception for this module, but it is not over the ${THRESHOLD}-line threshold (it may have been decomposed, renamed or deleted). Remove the entry — an argument for a file that no longer needs one is not evidence, it is noise the next reviewer has to disprove.`,
    }))
}

/** §3 No entry has outgrown the review that justified it. */
export const checkBudget = (
  measured: readonly Measurement[],
  ledger: readonly LedgerEntry[],
): Finding[] => {
  const findings: Finding[] = []
  for (const entry of ledger) {
    const m = measured.find((x) => x.file === entry.file)
    if (!m) continue
    if (m.physical > entry.budget)
      findings.push({
        check: 'review-budget-exceeded',
        where: entry.file,
        detail: `${m.physical} physical lines is past the reviewed budget of ${entry.budget} (${entry.review}). Growth past the budget voids the argument: re-review the module, then either decompose it or raise the budget deliberately in a commit.`,
      })
  }
  return findings
}

/** §4 Every argument is an argument. */
export const checkArgument = (ledger: readonly LedgerEntry[]): Finding[] => {
  const findings: Finding[] = []
  for (const entry of ledger) {
    if (entry.argument.trim().length < MIN_ARGUMENT)
      findings.push({
        check: 'argument-too-thin',
        where: entry.file,
        detail: `The argument is ${entry.argument.trim().length} characters; ${MIN_ARGUMENT} is the floor. State what the module owns, why that is one job, and what splitting it would couple — not that the file is big.`,
      })
    if (entry.review.trim() === '')
      findings.push({
        check: 'argument-unreviewed',
        where: entry.file,
        detail:
          'No review reference. Name the issue or document where this exception was accepted.',
      })
  }
  return findings
}

/** §5 The structural claim each kind makes is still true of the file today.
 *  This is the check that stops the ledger from being a rubber stamp. */
export const checkPredicate = (
  measured: readonly Measurement[],
  ledger: readonly LedgerEntry[],
  constructionOrderClean: boolean,
  declaredRoot: string,
): Finding[] => {
  const findings: Finding[] = []
  const fail = (where: string, detail: string) =>
    findings.push({ check: 'exception-predicate-failed', where, detail })

  for (const entry of ledger) {
    const m = measured.find((x) => x.file === entry.file)
    if (!m) continue
    switch (entry.kind) {
      case 'type-declarations':
        if (m.runtimeExports.length > 0)
          fail(
            entry.file,
            `Claims 'type-declarations', but exports ${m.runtimeExports.length} runtime symbol(s): ${m.runtimeExports.slice(0, 5).join(', ')}. The module now has runtime existence and the exception no longer holds.`,
          )
        break
      case 'declaration-table': {
        if (m.exportedClasses.length > 0)
          fail(
            entry.file,
            `Claims 'declaration-table', but exports ${m.exportedClasses.length} class(es) (${m.exportedClasses.join(', ')}). A table that also ships an object is two things in one file, and the object is the half nobody reviewed.`,
          )
        if (m.privateStateFields.length > 0)
          fail(
            entry.file,
            `Claims 'declaration-table', but holds owned mutable state (${m.privateStateFields.join(', ')}). A table with state is a service.`,
          )
        if (entry.table && !m.runtimeExports.includes(entry.table))
          fail(
            entry.file,
            `Claims 'declaration-table' with table export '${entry.table}', which the module does not export.`,
          )
        break
      }
      case 'composition-root':
        if (entry.file !== declaredRoot)
          fail(
            entry.file,
            `Claims 'composition-root', but the declared root is ${declaredRoot}. There is exactly one; a second root is a second place edges can hide.`,
          )
        else if (!constructionOrderClean)
          fail(
            entry.file,
            'Claims `composition-root`, but the committed construction-order record does not report 0 forward dependencies, 0 deferred service closures and 0 non-null late bindings. An unordered root is not a root, it is a god object with a topological excuse.',
          )
        break
      case 'documented':
        if (m.code > THRESHOLD)
          fail(
            entry.file,
            `Claims 'documented', but ${m.code} code lines is itself over the ${THRESHOLD}-line threshold. The bulk is no longer documentation.`,
          )
        break
      case 'operation-surface': {
        if (m.exportedClasses.length !== 1)
          fail(
            entry.file,
            `Claims 'operation-surface', but exports ${m.exportedClasses.length} classes (${m.exportedClasses.join(', ') || 'none'}). A surface is one class's operations.`,
          )
        if (m.privateStateFields.length > MAX_SURFACE_STATE)
          fail(
            entry.file,
            `Claims 'operation-surface', but holds ${m.privateStateFields.length} private mutable fields (${m.privateStateFields.slice(0, 6).join(', ')}); ${MAX_SURFACE_STATE} is the ceiling. Once the methods share state they can entangle through it, and the module is an owner that has to argue its cohesion.`,
          )
        if (m.maxMethodLines > MAX_METHOD_LINES)
          fail(
            entry.file,
            `Claims 'operation-surface', but its longest method spans ${m.maxMethodLines} lines (mean ${m.meanMethodLines.toFixed(0)}); ${MAX_METHOD_LINES} is the ceiling. A surface is many small operations — one long method among them is the accretion this audit looks for, hiding inside a file whose average looks fine.`,
          )
        break
      }
      case 'cohesive-owner':
      case 'stateful-owner': {
        const ceiling = entry.kind === 'cohesive-owner' ? MAX_COUPLED_STATE : MAX_STATEFUL_STATE
        if (m.exportedClasses.length !== 1)
          fail(
            entry.file,
            `Claims '${entry.kind}', but exports ${m.exportedClasses.length} classes (${m.exportedClasses.join(', ') || 'none'}). One owner means one class.`,
          )
        const declared = entry.protectedState ?? []
        if (declared.length === 0)
          fail(
            entry.file,
            `Claims '${entry.kind}' without naming the coupled state. Name the fields whose sharing the split would cause; that list is what the next reviewer checks.`,
          )
        if (declared.length > ceiling)
          fail(
            entry.file,
            `Claims '${entry.kind}' over ${declared.length} coupled fields; ${ceiling} is the ceiling. Past that the claim is no longer that one owner holds coupled state — it is that everything in the file happens to live there. Decompose it.`,
          )
        for (const field of declared)
          if (!m.privateFields.includes(field))
            fail(
              entry.file,
              `Claims '${field}' is protected state held by one owner, but it is not declared private on the class. Either it escaped, or the argument is out of date.`,
            )
        // State that is not declared is state nobody reviewed. Without this the
        // kind degrades into "name two fields and keep the other fourteen".
        for (const field of m.privateStateFields)
          if (!declared.includes(field))
            fail(
              entry.file,
              `Holds private mutable state '${field}' that the ledger entry does not name. Every piece of coupled state has to be on the list the reviewer read, or the argument is about a smaller module than the one on disk.`,
            )
        break
      }
      case 'function-module': {
        if (m.exportedClasses.length > 0)
          fail(
            entry.file,
            `Claims 'function-module', but exports ${m.exportedClasses.length} service class(es) (${m.exportedClasses.join(', ')}). A module that exposes an owner object is not a stateless operation surface.`,
          )
        if (m.runtimeExports.length === 0 && m.topLevelStatements === 0)
          fail(
            entry.file,
            "Claims 'function-module', but exports no runtime symbol and has no executable top-level code. It is a declaration file, not a function module.",
          )
        break
      }
      case 'capability-composition': {
        if (m.hasInheritance)
          fail(
            entry.file,
            "Claims 'capability-composition', but the file contains `class X extends Y`. POD-320 dissolved that inheritance deliberately; composition over one store is the shape being defended.",
          )
        const caps = entry.capabilities ?? []
        if (caps.length < 2)
          fail(
            entry.file,
            "Claims 'capability-composition' but names fewer than two capabilities. One capability is not a composition.",
          )
        for (const cap of caps)
          if (!m.imports.some((i) => i.includes(cap)))
            fail(
              entry.file,
              `Names capability '${cap}', which this module does not import. The composition described is not the composition compiled.`,
            )
        break
      }
    }
  }
  return findings
}

// ---------------------------------------------------------------------------
// Construction-order evidence (read, never regenerated here)
// ---------------------------------------------------------------------------

const CONSTRUCTION_ORDER_DOC = 'docs/architecture/server-construction-order.md'
const DECLARED_ROOT = 'apps/server/src/live/relay.ts'

export const readConstructionOrderClean = (root = ROOT): boolean => {
  try {
    const doc = readFileSync(join(root, CONSTRUCTION_ORDER_DOC), 'utf8')
    return (
      /Forward dependencies:\s*0\b/.test(doc) &&
      /Deferred service closures:\s*0\b/.test(doc) &&
      /Non-null late bindings:\s*0\b/.test(doc)
    )
  } catch {
    return false
  }
}

export const auditRepo = (root = ROOT): Finding[] => {
  const measured = screen(root)
  return [
    ...checkUnexplained(measured, GOD_OBJECT_LEDGER),
    ...checkStale(measured, GOD_OBJECT_LEDGER),
    ...checkBudget(measured, GOD_OBJECT_LEDGER),
    ...checkArgument(GOD_OBJECT_LEDGER),
    ...checkPredicate(measured, GOD_OBJECT_LEDGER, readConstructionOrderClean(root), DECLARED_ROOT),
  ]
}

// ---------------------------------------------------------------------------
// The probe — prove every check can say YES before believing it said NO
// ---------------------------------------------------------------------------

const M = (over: Partial<Measurement> = {}): Measurement => ({
  file: 'probe/module.ts',
  physical: 900,
  code: 700,
  runtimeExports: [],
  exportedClasses: ['One'],
  hasInheritance: false,
  controlFlow: 0,
  imports: [],
  privateFields: [],
  privateStateFields: [],
  methodCount: 10,
  meanMethodLines: 20,
  maxMethodLines: 40,
  topLevelStatements: 0,
  ...over,
})

const ENTRY = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  file: 'probe/module.ts',
  kind: 'operation-surface',
  budget: 1000,
  review: 'POD-1385',
  argument:
    'A probe fixture whose argument is deliberately long enough to clear the length floor, so that the length check is not what any other probe case is accidentally measuring when it expects a clean result.',
  ...over,
})

/** Every check, pointed at a planted violation and at a clean fixture. A check
 *  that cannot say YES is not evidence when it says NO. */
export const probe = (): Finding[] => {
  const broken: Finding[] = []
  const expect = (check: string, dirty: Finding[], clean: Finding[]): void => {
    if (!dirty.some((f) => f.check === check))
      broken.push({ check, where: '<probe>', detail: 'missed its planted violation' })
    if (clean.length > 0)
      broken.push({
        check,
        where: '<probe>',
        detail: `fired on the clean fixture: ${clean.map((f) => f.check).join(', ')}`,
      })
  }

  expect('unexplained-god-object', checkUnexplained([M()], []), checkUnexplained([M()], [ENTRY()]))

  expect('stale-ledger-entry', checkStale([], [ENTRY()]), checkStale([M()], [ENTRY()]))

  expect(
    'review-budget-exceeded',
    checkBudget([M({ physical: 1001 })], [ENTRY({ budget: 1000 })]),
    checkBudget([M({ physical: 999 })], [ENTRY({ budget: 1000 })]),
  )

  expect(
    'argument-too-thin',
    checkArgument([ENTRY({ argument: 'it is big' })]),
    checkArgument([ENTRY()]),
  )

  expect('argument-unreviewed', checkArgument([ENTRY({ review: '  ' })]), checkArgument([ENTRY()]))

  const pred = (m: Measurement, e: LedgerEntry, clean = true, root = DECLARED_ROOT): Finding[] =>
    checkPredicate([m], [e], clean, root)

  expect(
    'exception-predicate-failed',
    pred(M({ runtimeExports: ['thing'] }), ENTRY({ kind: 'type-declarations' })),
    pred(M({ runtimeExports: [], exportedClasses: [] }), ENTRY({ kind: 'type-declarations' })),
  )

  // Each remaining kind gets its own dirty/clean pair; they all report through
  // the same `check` token, so they are asserted one at a time.
  const kindCases: { name: string; dirty: Finding[]; clean: Finding[] }[] = [
    {
      name: 'declaration-table that also ships a class',
      dirty: pred(
        M({ exportedClasses: ['Dispatcher'], runtimeExports: ['TABLE', 'Dispatcher'] }),
        ENTRY({ kind: 'declaration-table', table: 'TABLE' }),
      ),
      clean: pred(
        M({ exportedClasses: [], runtimeExports: ['TABLE'] }),
        ENTRY({ kind: 'declaration-table', table: 'TABLE' }),
      ),
    },
    {
      name: 'declaration-table that grew state',
      dirty: pred(
        M({ exportedClasses: [], runtimeExports: ['TABLE'], privateStateFields: ['cache'] }),
        ENTRY({ kind: 'declaration-table', table: 'TABLE' }),
      ),
      clean: pred(
        M({ exportedClasses: [], runtimeExports: ['TABLE'] }),
        ENTRY({ kind: 'declaration-table', table: 'TABLE' }),
      ),
    },
    {
      name: 'declaration-table lost its table',
      dirty: pred(
        M({ exportedClasses: [], runtimeExports: [] }),
        ENTRY({ kind: 'declaration-table', table: 'TABLE' }),
      ),
      clean: pred(
        M({ exportedClasses: [], runtimeExports: ['TABLE'] }),
        ENTRY({ kind: 'declaration-table', table: 'TABLE' }),
      ),
    },
    {
      name: 'composition-root with an unordered construction record',
      dirty: pred(
        M({ file: DECLARED_ROOT }),
        ENTRY({ file: DECLARED_ROOT, kind: 'composition-root' }),
        false,
      ),
      clean: pred(
        M({ file: DECLARED_ROOT }),
        ENTRY({ file: DECLARED_ROOT, kind: 'composition-root' }),
        true,
      ),
    },
    {
      name: 'a second composition root',
      dirty: pred(
        M({ file: 'apps/server/src/other-root.ts' }),
        ENTRY({ file: 'apps/server/src/other-root.ts', kind: 'composition-root' }),
      ),
      clean: pred(
        M({ file: DECLARED_ROOT }),
        ENTRY({ file: DECLARED_ROOT, kind: 'composition-root' }),
      ),
    },
    {
      name: 'documented, but the code itself is over the line',
      dirty: pred(M({ code: THRESHOLD + 1 }), ENTRY({ kind: 'documented' })),
      clean: pred(M({ code: THRESHOLD - 1 }), ENTRY({ kind: 'documented' })),
    },
    {
      name: 'surface that grew state',
      dirty: pred(M({ privateStateFields: ['a', 'b', 'c'] }), ENTRY({ kind: 'operation-surface' })),
      clean: pred(M({ privateStateFields: ['a'] }), ENTRY({ kind: 'operation-surface' })),
    },
    {
      name: 'surface hiding one long method',
      dirty: pred(
        M({ maxMethodLines: MAX_METHOD_LINES + 1 }),
        ENTRY({ kind: 'operation-surface' }),
      ),
      clean: pred(M({ maxMethodLines: MAX_METHOD_LINES }), ENTRY({ kind: 'operation-surface' })),
    },
    {
      name: 'cohesive owner with undeclared state',
      dirty: pred(
        M({ privateFields: ['a', 'b'], privateStateFields: ['a', 'b'] }),
        ENTRY({ kind: 'cohesive-owner', protectedState: ['a'] }),
      ),
      clean: pred(
        M({ privateFields: ['a', 'b'], privateStateFields: ['a', 'b'] }),
        ENTRY({ kind: 'cohesive-owner', protectedState: ['a', 'b'] }),
      ),
    },
    {
      name: 'cohesive owner naming a field that is not private',
      dirty: pred(
        M({ privateFields: [], privateStateFields: [] }),
        ENTRY({ kind: 'cohesive-owner', protectedState: ['escaped'] }),
      ),
      clean: pred(
        M({ privateFields: ['held'], privateStateFields: ['held'] }),
        ENTRY({ kind: 'cohesive-owner', protectedState: ['held'] }),
      ),
    },
    {
      name: 'cohesive owner over the coupling ceiling',
      dirty: (() => {
        const many = Array.from({ length: MAX_COUPLED_STATE + 1 }, (_, i) => `f${i}`)
        return pred(
          M({ privateFields: many, privateStateFields: many }),
          ENTRY({ kind: 'cohesive-owner', protectedState: many }),
        )
      })(),
      clean: (() => {
        const many = Array.from({ length: MAX_COUPLED_STATE }, (_, i) => `f${i}`)
        return pred(
          M({ privateFields: many, privateStateFields: many }),
          ENTRY({ kind: 'cohesive-owner', protectedState: many }),
        )
      })(),
    },
    {
      name: 'function module that grew an exported service class',
      dirty: pred(M({ exportedClasses: ['Owner'] }), ENTRY({ kind: 'function-module' })),
      clean: pred(
        M({ exportedClasses: [], runtimeExports: ['run'] }),
        ENTRY({ kind: 'function-module' }),
      ),
    },
    {
      name: 'stateful owner with undeclared state',
      dirty: pred(
        M({ privateFields: ['a', 'b'], privateStateFields: ['a', 'b'] }),
        ENTRY({ kind: 'stateful-owner', protectedState: ['a'] }),
      ),
      clean: pred(
        M({ privateFields: ['a', 'b'], privateStateFields: ['a', 'b'] }),
        ENTRY({ kind: 'stateful-owner', protectedState: ['a', 'b'] }),
      ),
    },
    {
      name: 'stateful owner over the ceiling',
      dirty: (() => {
        const many = Array.from({ length: MAX_STATEFUL_STATE + 1 }, (_, i) => `s${i}`)
        return pred(
          M({ privateFields: many, privateStateFields: many }),
          ENTRY({ kind: 'stateful-owner', protectedState: many }),
        )
      })(),
      clean: (() => {
        const many = Array.from({ length: MAX_STATEFUL_STATE }, (_, i) => `s${i}`)
        return pred(
          M({ privateFields: many, privateStateFields: many }),
          ENTRY({ kind: 'stateful-owner', protectedState: many }),
        )
      })(),
    },
    {
      name: 'capability composition that grew inheritance',
      dirty: pred(
        M({ hasInheritance: true, imports: ['./a', './b'] }),
        ENTRY({ kind: 'capability-composition', capabilities: ['./a', './b'] }),
      ),
      clean: pred(
        M({ hasInheritance: false, imports: ['./a', './b'] }),
        ENTRY({ kind: 'capability-composition', capabilities: ['./a', './b'] }),
      ),
    },
    {
      name: 'capability composition naming a capability it does not import',
      dirty: pred(
        M({ imports: ['./a'] }),
        ENTRY({ kind: 'capability-composition', capabilities: ['./a', './ghost'] }),
      ),
      clean: pred(
        M({ imports: ['./a', './ghost'] }),
        ENTRY({ kind: 'capability-composition', capabilities: ['./a', './ghost'] }),
      ),
    },
  ]
  for (const c of kindCases) {
    if (c.dirty.length === 0)
      broken.push({
        check: 'exception-predicate-failed',
        where: c.name,
        detail: 'missed its planted violation',
      })
    if (c.clean.length > 0)
      broken.push({
        check: 'exception-predicate-failed',
        where: c.name,
        detail: `fired on the clean fixture: ${c.clean.map((f) => f.detail).join(' | ')}`,
      })
  }

  // The measurement itself has to be able to say YES: a comment-only line must
  // not count as code, or `documented` would pass for any file at all.
  const measured = measure('probe.ts', '/* a\n b */\n// c\nconst x = 1\n\nconst y = 2\n')
  if (measured.code !== 2)
    broken.push({
      check: 'measure-code-lines',
      where: '<probe>',
      detail: `counted ${measured.code} code lines in a fixture with exactly 2`,
    })
  const stateProbe = measure(
    'probe.ts',
    'class A {\n  private readonly dep: Dep\n  private readonly cache = new Map()\n  private cursor = 0\n}\n',
  )
  if (stateProbe.privateStateFields.includes('dep'))
    broken.push({
      check: 'measure-private-state',
      where: '<probe>',
      detail: 'counted an injected collaborator as mutable state',
    })
  if (
    !stateProbe.privateStateFields.includes('cache') ||
    !stateProbe.privateStateFields.includes('cursor')
  )
    broken.push({
      check: 'measure-private-state',
      where: '<probe>',
      detail: `missed owned state: saw ${JSON.stringify(stateProbe.privateStateFields)}`,
    })
  const errorProbe = measure(
    'probe.ts',
    'export class RefusalError extends Error {}\nexport class Owner { private a = 1 }\n',
  )
  if (errorProbe.exportedClasses.includes('RefusalError') || errorProbe.hasInheritance)
    broken.push({
      check: 'measure-error-classes',
      where: '<probe>',
      detail: `counted an exported error subclass as a service owner: ${JSON.stringify(errorProbe)}`,
    })
  if (!errorProbe.exportedClasses.includes('Owner'))
    broken.push({
      check: 'measure-error-classes',
      where: '<probe>',
      detail: `missed the exported service class: ${JSON.stringify(errorProbe.exportedClasses)}`,
    })

  return broken
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const isMain = (): boolean => {
  const entry = process.argv[1]
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)
}

if (isMain()) {
  const wants = (flag: string): boolean => process.argv.includes(flag)

  // The probe runs FIRST, always, even without the flag.
  const probeFailures = probe()
  if (probeFailures.length > 0) {
    console.error('god-object audit: THE INSTRUMENT IS BROKEN — checks that cannot say YES:')
    for (const f of probeFailures) console.error(`  ${f.check}  ${f.where}\n      ${f.detail}`)
    process.exit(2)
  }
  if (wants('--probe'))
    console.log('god-object audit: every check found its planted fixture and spared the clean one')

  if (wants('--sizes')) {
    for (const m of screen())
      console.log(
        `${String(m.physical).padStart(5)} physical ${String(m.code).padStart(5)} code  ` +
          `state=${m.privateStateFields.length} methods=${m.methodCount} ` +
          `maxMethod=${m.maxMethodLines} classes=${m.exportedClasses.length} ` +
          `runtimeExports=${m.runtimeExports.length} cf=${m.controlFlow}  ${m.file}`,
      )
    process.exit(0)
  }

  const findings = auditRepo()
  if (wants('--json')) {
    console.log(JSON.stringify({ threshold: THRESHOLD, findings }, null, 2))
  } else if (findings.length === 0) {
    console.log(
      `god-object audit: clean — ${screen().length} production modules over ${THRESHOLD} lines, every one carrying a reviewed exception whose structural claim still holds`,
    )
  } else {
    console.error(`god-object audit: ${findings.length} item(s)`)
    for (const f of findings) console.error(`  ${f.check}  ${f.where}\n      ${f.detail}`)
  }
  process.exit(findings.length === 0 ? 0 : 1)
}
