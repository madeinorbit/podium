/**
 * THE REDEFINED SESSION/ISSUE VOCABULARY DETECTOR — POD-368, closing POD-302.
 *
 * ---------------------------------------------------------------------------
 * WHY THE OLD DETECTOR WAS REPLACED RATHER THAN EXTENDED
 * ---------------------------------------------------------------------------
 *
 * `session-shapes` and `issue-shapes` were `^export (interface|type|class) X`
 * over a HARDCODED LIST of nine and seven names. POD-367 measured what that could
 * see and the answer was **4 of 17 issue representations, with half of what it
 * counted not a counted representation at all** — `packages/model`'s own canonical
 * declarations counted as debt, while `RefIssueLike` went from a hand-written
 * 22-key interface to a `Pick` and the audit printed the identical number before
 * and after.
 *
 * The list was deliberately NOT extended to the full set, and that judgement is
 * carried forward here. A longer literal list reproduces the defect one
 * generation later and leaves the criterion **zeroable by renaming an
 * identifier**. So this detector keys on the thing that cannot be renamed away:
 * the ENTITY VOCABULARY ITSELF, read at runtime out of `packages/model`'s field
 * groups. Rename `RefIssueLike` to anything you like and it still declares
 * `worktreePath`, `closedReason` and `blockedBy`.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT COUNTS, AND THE LIMIT THAT DEFINES THE UNIT
 * ---------------------------------------------------------------------------
 *
 * It counts **a hand-restated session or issue field list that is not accounted
 * for in `packages/model`'s retained-representation registry.**
 *
 * In **two syntax forms** since POD-1525: a NAMED declaration
 * ({@link entityShapedDeclarations}) and an INLINE object type literal
 * ({@link inlineEntityShapedLiterals}). Until then only the first counted, so
 * consolidating two inline restatements into one named interface RAISED the
 * number — the tree got better and the count got worse — and the baseline
 * bounded the named half of the problem while reading as the whole of it. Read
 * that function's docblock before touching the criterion; it is where the line
 * between "restates the shape" and "reads three fields" is drawn.
 *
 * The limit is structural and must be stated, because it is the reason the
 * registry exists and is not derived from this detector: **a composed
 * representation is INVISIBLE here, by construction.** `Pick<IssueReport, …>` and
 * `IssueRefHead.extend(…)` leave no key list behind to count. So this detector
 * can enumerate RESTATEMENTS; it can never enumerate REPRESENTATIONS. Reading a
 * falling count as "more representations are composed" is valid; reading a zero
 * as "these are all the representations there are" is not.
 *
 * Both directions of the loop are therefore closed:
 *
 *   - **tree → registry**: an entity-shaped restatement nobody registered counts
 *     as debt ({@link unregisteredRestatements}).
 *   - **registry → tree**: a registry entry whose site or symbol no longer exists
 *     counts too ({@link danglingRegistryEntries}), so the registry cannot rot
 *     into a list of retired names while reporting green.
 *
 * ---------------------------------------------------------------------------
 * PROVING THE INSTRUMENT CAN SAY YES
 * ---------------------------------------------------------------------------
 *
 * `representation-audit.test.ts` asserts this detector FINDS a planted
 * hand-restated shape, STAYS SILENT on the composed form of the same shape,
 * survives reformatting, and — the check that matters most — that it still finds
 * the shape after the symbol is RENAMED. A detector whose zero could only mean
 * "the regex broke" is the audit's own worst failure mode
 * (`docs/rearch-deletion-audit.md`), so `entityShapedDeclarations` THROWS if the
 * vocabulary it loads is empty rather than reporting a serene zero.
 *
 * The inline pass carries the same obligations and one more, because a parser
 * fails where a regex shouts: it runs a CONTROL on every invocation
 * ({@link assertInlineDetectorMatchesControl}) proving it still matches a known
 * inline shape and still ignores a destructuring pattern, and the test file pins
 * both sides of the ≥3 threshold and asserts POD-408's refactor now scores as a
 * WIN rather than as +1.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { IssueAggregate } from '../packages/model/src/aggregates/issue'
import { PER_USER_STATE_KEYS } from '../packages/model/src/aggregates/registry'
import { SessionAggregate } from '../packages/model/src/aggregates/session'
import { SessionMeta } from '../packages/model/src/entities/session'
import { IssueProjection } from '../packages/model/src/projections/issue-projection'
import { RETAINED_REPRESENTATIONS } from '../packages/model/src/representations/registry'
import type { AuditContext, AuditSite } from './rearch-audit'

// ---------------------------------------------------------------------------
// The vocabulary — read from the model, never restated here
// ---------------------------------------------------------------------------

/** Every key the canonical session aggregate or its wire projection declares. */
export const SESSION_VOCABULARY: ReadonlySet<string> = new Set([
  ...Object.keys(SessionAggregate.shape),
  ...Object.keys(SessionMeta.shape),
])

/** Every key the canonical issue aggregate or its wire projection declares. */
export const ISSUE_VOCABULARY: ReadonlySet<string> = new Set([
  ...Object.keys(IssueAggregate.shape),
  ...Object.keys(IssueProjection.shape),
])

/**
 * Keys that ARE entity vocabulary but are not EVIDENCE of an entity shape.
 *
 * `id`, `title`, `status` and `createdAt` appear on half the declarations in the
 * repo. Counting them makes every result shape and every unrelated row look
 * session-shaped, and a detector with that many false positives gets an
 * allowlist so long that the allowlist becomes the real detector.
 *
 * This list is the one JUDGEMENT in the detector, so it is stated rather than
 * buried, and `representation-audit.test.ts` pins its membership.
 */
export const GENERIC_KEYS: ReadonlySet<string> = new Set([
  'id',
  'title',
  'name',
  'type',
  'kind',
  'value',
  'path',
  'status',
  'createdAt',
  'updatedAt',
  'color',
  'model',
  'effort',
  'priority',
  'labels',
  'archived',
  'deletedAt',
  'description',
  'notes',
  'brief',
  'closed',
  'blocked',
  'ready',
  'assignee',
  'prefix',
  'seq',
  'stage',
  // The ownership and attribution members: shared by every owned class, so their
  // presence says nothing about WHICH entity a shape represents. They have their
  // own audit item (one definition site) and their own exemption from the
  // capability audit.
  'owner',
  'visibility',
  'actor',
  'onBehalfOf',
])

/** How many distinct, non-generic vocabulary keys make a declaration
 *  entity-shaped. POD-364's inventory predicate says "≥2 top-level
 *  entity-concept keys"; this detector uses 3 because it has no human reading
 *  each candidate, and reports the count per site so the threshold is auditable
 *  rather than implicit. */
export const ENTITY_SHAPE_THRESHOLD = 3

// ---------------------------------------------------------------------------
// Declaration parsing
// ---------------------------------------------------------------------------

const DECL = /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(interface|type|class|const)\s+(\w+)/

/** A member that is a method or a function type. A representation's members are
 *  DATA; a declaration with behaviour is a port or a service. */
const FUNCTION_MEMBER = /^\s+(?:readonly\s+)?\w+\??\s*(?:\([^)]*\)\s*:|:\s*\([^)]*\)\s*=>)/m

export interface EntityShapedDecl {
  readonly file: string
  readonly line: number
  /** Last line of the text this site was read from. The inline pass subtracts
   *  these windows so a literal nested inside a counted declaration is not
   *  counted twice — the named pass reads a declaration's text FLAT, so it has
   *  already absorbed every key of every literal inside it. */
  readonly endLine: number
  readonly symbol: string
  /** Which syntax form this site is, so a count can be attributed to the form
   *  that produced it rather than read as one undifferentiated number. */
  readonly form: 'named' | 'inline'
  /**
   * Distinct non-generic vocabulary keys this declaration RESTATES — i.e. writes
   * out as a property with its own type. Composed keys are deliberately absent:
   * `Pick<IssueReport, 'readAt'>` names a key but restates no type, so it is not a
   * restatement. These are what the `session-shapes` / `issue-shapes` counts read.
   */
  readonly sessionKeys: readonly string[]
  readonly issueKeys: readonly string[]
  /**
   * Every key the declaration NAMES, restated or merely picked. The
   * forbidden-key-class checks read these, because a projection that *picks*
   * `readAt` still ships one person's read state, and one that picks a capability
   * still serializes authority.
   */
  readonly keys: readonly string[]
}

/**
 * Refuse to run on an empty vocabulary.
 *
 * A broken import would otherwise make every count fall to zero and the ratchet
 * would print "counts went DOWN — nice, lock the win in" (`docs/
 * rearch-deletion-audit.md`: "a detector that stops matching is not a
 * deletion"). Extracted and exported so a test can watch it REFUSE — an
 * unexercised guard is indistinguishable from an absent one.
 */
export function assertVocabularyLoaded(
  session: ReadonlySet<string>,
  issue: ReadonlySet<string>,
): void {
  if (session.size === 0 || issue.size === 0) {
    throw new Error(
      'representation-audit: the entity vocabulary loaded EMPTY from @podium/model. Every count ' +
        'would be zero and the ratchet would read it as a deletion. Fix the import; do not ' +
        'rebaseline.',
    )
  }
}

/**
 * Every top-level declaration under `apps/` + `packages/` that hand-declares at
 * least {@link ENTITY_SHAPE_THRESHOLD} distinct non-generic session or issue keys.
 *
 * Throws if the vocabulary is empty: a broken import would otherwise make every
 * count fall to zero and the ratchet would offer to bank the win
 * (`docs/rearch-deletion-audit.md`, "a detector that stops matching is not a
 * deletion").
 */
export function entityShapedDeclarations(ctx: AuditContext): EntityShapedDecl[] {
  assertVocabularyLoaded(SESSION_VOCABULARY, ISSUE_VOCABULARY)

  const out: EntityShapedDecl[] = []
  for (const f of ctx.files) {
    // Not tests; not immutable migration history or the generated files rebuilt
    // from it, neither of which may be edited to satisfy a vocabulary audit; not
    // wire fixtures, which are captured PAYLOADS rather than declarations of a
    // shape; and not `packages/model/src/fields/`, which IS the shared
    // vocabulary — a field group has no entity identity of its own and is
    // composed BY representations (inventory §2.2 / §3), so counting the
    // definition as a restatement of itself is circular.
    if (!isScannedForShapes(f)) continue

    const lines = f.stripped.split('\n')
    for (let n = 0; n < lines.length; n++) {
      const line = lines[n] as string
      const m = DECL.exec(line)
      if (!m) continue
      // A class's members are behaviour, and its field list is typed from the
      // interfaces beside it — which this detector already sees.
      if (m[1] === 'class') continue
      // `const X = [...] as const` is a list of key NAMES. The quoted literals it
      // holds are the very vocabulary this detector matches on, so counting it
      // would make the audit's own key lists into audit findings.
      if (/=\s*\[/.test(line)) continue

      const text = declarationText(lines, n)
      // A `const` only declares a TYPE when its initializer is a schema/table
      // builder (zod, a schema derivation, drizzle DDL) or a hand-declared zod
      // shape whose members are schemas. Plain value object literals, component
      // wrappers, lookup maps and field-name arrays are values, not
      // restatements — the inline pass separately sees any type literal in them.
      if (m[1] === 'const' && !isRepresentationConst(line, text)) continue
      // A declaration must have either an object body or a TYPE OPERATOR
      // (`Pick<…>`, `Omit<…>`, a mapped type) to be a shape at all. Without this
      // a string-literal union — `type SessionVolatileField = 'geometry' |
      // 'status' | 'machineId'` — reads as a three-key session shape, because its
      // quoted members are field NAMES rather than fields. The operator form is
      // admitted deliberately: a `Pick` restates no TYPES, so it is never counted
      // as a restatement, but it does NAME its members, and a projection that
      // picks `readAt` still ships one person's read state.
      if (!text.includes('{') && !/[A-Za-z]</.test(text)) continue
      if (FUNCTION_MEMBER.test(text)) continue

      const { properties, named } = declaredKeys(text)
      const restated = properties.filter((k) => !GENERIC_KEYS.has(k))
      const sessionKeys = restated.filter((k) => SESSION_VOCABULARY.has(k))
      const issueKeys = restated.filter((k) => ISSUE_VOCABULARY.has(k))
      // Admitted to the population if EITHER measure clears the threshold: the
      // restated set drives the restatement counts, the named set drives the
      // forbidden-key classes, and a composed projection clears only the second.
      const namedVocab = named
        .filter((k) => !GENERIC_KEYS.has(k))
        .filter((k) => SESSION_VOCABULARY.has(k) || ISSUE_VOCABULARY.has(k))
      if (
        sessionKeys.length < ENTITY_SHAPE_THRESHOLD &&
        issueKeys.length < ENTITY_SHAPE_THRESHOLD &&
        namedVocab.length < ENTITY_SHAPE_THRESHOLD
      ) {
        continue
      }
      out.push({
        file: f.file,
        line: n + 1,
        endLine: n + text.split('\n').length,
        symbol: m[2] as string,
        form: 'named',
        sessionKeys,
        issueKeys,
        keys: named,
      })
    }
  }
  return out
}

/** Anything that ends a declaration's text: the next top-level declaration, or a
 *  function — whose inline parameter object would otherwise be read as the
 *  PRECEDING declaration's members. That was a real defect in this detector's
 *  first revision: `type ExitedAction = 'restart' | 'resume' | 'remove'` opens no
 *  brace, so the window ran on and attributed the six-key `opts` parameter of the
 *  `exitedRecovery` function below it to the alias, reporting a string union as a
 *  four-key session restatement. */
const DECL_BREAK = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|^(?:export\s+)?enum\b/

/** The declaration's own text: to the close of its first brace group, or — if it
 *  opens none — no further than the statement it sits on. Bounded, so a file
 *  whose braces do not balance cannot swallow the rest of the module. */
function declarationText(lines: readonly string[], start: number): string {
  const body: string[] = []
  let depth = 0
  let opened = false
  for (let k = start; k < Math.min(lines.length, start + 220); k++) {
    const line = lines[k] as string
    if (k > start && !opened && (DECL.test(line) || DECL_BREAK.test(line))) break
    body.push(line)
    for (const ch of line) {
      if (ch === '{') {
        depth++
        opened = true
      } else if (ch === '}') depth--
    }
    if (opened && depth <= 0) break
    // A statement that opened no brace and is not obviously continuing ends
    // here. Without this, every brace-less alias absorbs its neighbours.
    if (!opened && !/[=&|,<([+]\s*$/.test(line)) break
  }
  return body.join('\n')
}

/**
 * Key names the declaration writes out by hand.
 *
 * Two forms, because both are hand-restatement: a property (`worktreePath?:
 * string`) and a quoted key inside a type operator (`Pick<X, 'a' | 'b'>`). The
 * second is included on purpose — a `Pick` still NAMES its members, so it is
 * visible to the forbidden-key-class checks below even though it is not a
 * restatement of their types.
 *
 * The property pattern is anchored on the SEPARATOR (`{`, `;`, `,` or a
 * newline), not on the start of a line. Anchoring on the line breaks the moment
 * biome reflows a short interface onto one line — `interface X { a: string; b:
 * string }` — and the count then silently DROPS, which is this audit's own worst
 * failure mode (`docs/rearch-deletion-audit.md`: "not on formatting"). Caught by
 * the reformatting case in the test file rather than reasoned about.
 */
/**
 * Whether a `const` declaration's initializer builds a representation schema or
 * drizzle table, rather than being a value object / function / name list.
 * The named pass was widened to `const` for zod object schemas; without this
 * distinction every fixture object literal, `observer(...)` component and
 * `Readonly<Record<...>>` copy table looked like a hand-restated shape.
 */
function isRepresentationConst(line: string, text: string): boolean {
  if (/=\s*\[/.test(line)) return false
  if (
    /=\s*(?:z\s*\.|[A-Za-z_$][\w$]*\s*\.\s*(?:omit|extend|pick|merge|partial|required|nullable)\s*\(|(?:[A-Za-z_$][\w$]*\s*\.\s*)?(?:sqliteTable|pgTable|mysqlTable)\s*\(|\)\s*\.\s*(?:extend|omit|pick|merge)\s*\()/.test(
      line,
    )
  ) {
    return true
  }
  // A raw zod shape object (e.g. `const TranscriptAddress = { sessionId: SessionIdField }`)
  // names schemas as its values. A value literal names data.
  if (/=\s*\{/.test(line)) {
    return /:\s*(?:z\.|[A-Za-z_$][\w$]*Field\b|[A-Za-z_$][\w$]*\??\.\s*(?:optional|nullable)\s*\()/.test(
      text,
    )
  }
  return false
}

function declaredKeys(text: string): { properties: string[]; named: string[] } {
  const properties = new Set<string>()
  for (const m of text.matchAll(/[{;,\n]\s*(?:readonly\s+)?(\w+)\??\s*[:(]/g)) {
    properties.add(m[1] as string)
  }
  const named = new Set(properties)
  for (const m of text.matchAll(/'(\w+)'/g)) named.add(m[1] as string)
  return { properties: [...properties], named: [...named] }
}

// ---------------------------------------------------------------------------
// The INLINE form — POD-1525
// ---------------------------------------------------------------------------

/**
 * THE SECOND SYNTAX FORM, and why it is here.
 *
 * Until POD-1525 this file counted `interface X { … }` and `type X = { … }` and
 * nothing else. The same field list written without a name — a component's
 * inline prop type, a procedure's inline input, a function's inline parameter
 * object — was INVISIBLE. A procedure input could move from an inline shape
 * in `apps/server/src/router.ts` to a named contract and appear as new debt
 * even though its fields had not changed.
 *
 * POD-408 hit the consequence. It consolidated two inline restatements of the
 * same four session keys — `ExitedPane` and `ExitedBanner`, each with its own
 * hand-written `{ sessionId; exitCode; spawnFailure; resumable; … }` — into one
 * named `ExitedProps`, and `session-shapes` went 1 → 2 and rejected it. The tree
 * got better; the number got worse. A ratchet that pays for inlining and
 * charges for naming pushes the next agent toward the worse code, and this epic
 * exists to DELETE restatements, not to rename them out of view.
 *
 * WHAT THIS COUNTS, AND THE LINE IT DRAWS
 *
 * An **object TYPE literal** — `{ sessionId: SessionId; cwd: string; agentKind:
 * AgentKind }` in a type position — restating ≥{@link ENTITY_SHAPE_THRESHOLD}
 * non-generic keys of one entity's vocabulary. Same threshold, same vocabulary,
 * same generic-key list as the named form: nothing about WHAT COUNTS AS A KEY
 * changed here, so the whole delta is attributable to the form.
 *
 * It deliberately does NOT count two things that also mention three keys:
 *
 *  - a **destructuring pattern** — `function Pane({ sessionId, exitCode,
 *    resumable })` — and
 *  - a **value object literal** — `{ sessionId: s.id, exitCode: s.code }`.
 *
 * Both NAME keys; neither RESTATES them, because neither writes the types out.
 * That is not a new judgement invented for this pass: it is the line the named
 * form already draws on `Pick<IssueReport, 'readAt'>`, which names its members and
 * is counted for the forbidden-key classes but is never counted as a
 * restatement. A component that reads three session fields is coupled to three
 * NAMES; one that hand-writes their types is a second declaration of the shape
 * and is the thing `packages/model` is meant to be the single source of. Drawing
 * the line anywhere looser floods the audit with every function that touches a
 * session, and a gate everyone learns to ignore is dead.
 *
 * A literal with a METHOD or a function-typed member is skipped, exactly as
 * {@link FUNCTION_MEMBER} skips the named form: those members are behaviour, so
 * the declaration is a port, not a shape.
 *
 * NESTING AND DOUBLE-COUNTING. The named pass reads a declaration's text FLAT,
 * so it has already absorbed the keys of every literal nested inside it. Any
 * literal inside a window the named pass emitted is therefore skipped here, as
 * is any literal nested inside a literal this pass has already emitted. One
 * site, one restatement.
 */
function typeLiteralKeys(node: ts.TypeLiteralNode): { keys: string[]; hasBehaviour: boolean } {
  const keys: string[] = []
  let hasBehaviour = false
  for (const member of node.members) {
    if (ts.isMethodSignature(member)) {
      hasBehaviour = true
      continue
    }
    if (!ts.isPropertySignature(member)) continue
    if (
      member.type &&
      (ts.isFunctionTypeNode(member.type) || ts.isConstructorTypeNode(member.type))
    ) {
      hasBehaviour = true
      continue
    }
    const name = member.name
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) keys.push(name.text)
  }
  return { keys, hasBehaviour }
}

/** The nearest named thing around an inline literal, so a site has a stable
 *  handle an exclusion could key on and a reader can find it without the line
 *  number. `<module>` when a literal sits at the top of a file under no name at
 *  all. */
function enclosingName(node: ts.Node): string {
  for (let p = node.parent; p; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) ||
        ts.isClassDeclaration(p) ||
        ts.isInterfaceDeclaration(p) ||
        ts.isTypeAliasDeclaration(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isPropertyDeclaration(p) ||
        ts.isVariableDeclaration(p) ||
        ts.isPropertyAssignment(p)) &&
      p.name &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
    ) {
      return p.name.text
    }
  }
  return '<module>'
}

function scriptKindOf(file: string): ts.ScriptKind {
  return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
}

/**
 * Every inline object type literal under `apps/` + `packages/` that restates at
 * least {@link ENTITY_SHAPE_THRESHOLD} distinct non-generic session or issue
 * keys and is not already inside a window the named pass read.
 *
 * Kept as its own function rather than folded into
 * {@link entityShapedDeclarations} on purpose: the forbidden-key-class checks
 * (`perUserSingletons`, `capabilitySnapshots`) read that one, and widening it
 * would move four counts at once with no way to attribute the delta. Those
 * checks therefore remain NAMED-FORM ONLY, which is a real limit and is stated
 * as one — see `docs/rearch-deletion-audit.md`.
 */
export function inlineEntityShapedLiterals(
  ctx: AuditContext,
  named: readonly EntityShapedDecl[] = entityShapedDeclarations(ctx),
): EntityShapedDecl[] {
  assertVocabularyLoaded(SESSION_VOCABULARY, ISSUE_VOCABULARY)
  assertInlineDetectorMatchesControl()

  const namedWindows = new Map<string, { from: number; to: number }[]>()
  for (const d of named) {
    const w = namedWindows.get(d.file) ?? []
    w.push({ from: d.line, to: d.endLine })
    namedWindows.set(d.file, w)
  }

  const out: EntityShapedDecl[] = []
  for (const f of ctx.files) {
    if (!isScannedForShapes(f)) continue
    const windows = namedWindows.get(f.file) ?? []
    const emitted: { from: number; to: number }[] = []
    const ordinals = new Map<string, number>()
    for (const hit of inlineLiteralsIn(f.file, f.stripped)) {
      if (windows.some((w) => hit.line >= w.from && hit.line <= w.to)) continue
      if (emitted.some((w) => hit.line >= w.from && hit.line <= w.to)) continue
      emitted.push({ from: hit.line, to: hit.endLine })
      const ordinal = (ordinals.get(hit.enclosing) ?? 0) + 1
      ordinals.set(hit.enclosing, ordinal)
      out.push({
        file: f.file,
        line: hit.line,
        endLine: hit.endLine,
        symbol: `${hit.enclosing}#${ordinal}`,
        form: 'inline',
        sessionKeys: hit.sessionKeys,
        issueKeys: hit.issueKeys,
        keys: hit.keys,
      })
    }
  }
  return out
}

interface InlineHit {
  readonly line: number
  readonly endLine: number
  readonly enclosing: string
  readonly sessionKeys: string[]
  readonly issueKeys: string[]
  readonly keys: string[]
}

/** The parse, in source order. Split out so the control below exercises exactly
 *  the code the tree scan runs. */
function inlineLiteralsIn(file: string, source: string): InlineHit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file))
  const hits: InlineHit[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isTypeLiteralNode(node)) {
      const { keys, hasBehaviour } = typeLiteralKeys(node)
      if (!hasBehaviour) {
        const restated = keys.filter((k) => !GENERIC_KEYS.has(k))
        const sessionKeys = restated.filter((k) => SESSION_VOCABULARY.has(k))
        const issueKeys = restated.filter((k) => ISSUE_VOCABULARY.has(k))
        if (
          sessionKeys.length >= ENTITY_SHAPE_THRESHOLD ||
          issueKeys.length >= ENTITY_SHAPE_THRESHOLD
        ) {
          hits.push({
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
            enclosing: enclosingName(node),
            sessionKeys,
            issueKeys,
            keys,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits.sort((a, b) => a.line - b.line)
}

/**
 * The CONTROL, run on every invocation.
 *
 * A parser-backed detector fails silently in a way a regex one does not: hand it
 * a script kind it cannot parse, or move to a TypeScript whose node predicates
 * are named differently, and `forEachChild` walks a tree with no type literals
 * in it and this pass reports a serene ZERO. A zero from here would then be
 * banked as "the inline debt is gone", which is this audit's own worst failure
 * mode (`docs/rearch-deletion-audit.md`) and is exactly why POD-1525 exists at
 * all — a detector that measures one form of a problem reads as an answer about
 * the problem.
 *
 * So the pass proves it can still say YES to a known shape before it is allowed
 * to say NO about the tree — the same contract `upstream-sync-forwarder` carries
 * for its zero. The control is a `.tsx` component, because that is the form
 * POD-408 hit and the one whose script kind is easiest to get wrong.
 */
const INLINE_CONTROL_FILE = 'apps/web/src/probe.control.tsx'
const INLINE_CONTROL_SOURCE = `
function ControlPane({ sessionId, cwd }: {
  sessionId: SessionId
  cwd: string
  agentKind: AgentKind
  machineId?: MachineId
}): JSX.Element {
  return <div>{sessionId}{cwd}</div>
}
`
/** A shape that must NOT match: same keys, but only NAMED — the destructuring
 *  form. If this one starts matching, the pass has stopped distinguishing
 *  "restates the shape" from "reads three fields" and will flood the audit. */
const INLINE_ANTICONTROL_SOURCE = `
function ControlPane({ sessionId, cwd, agentKind, machineId }: ControlProps): JSX.Element {
  return <div>{sessionId}{cwd}{agentKind}{machineId}</div>
}
`

export function assertInlineDetectorMatchesControl(
  control: string = INLINE_CONTROL_SOURCE,
  anticontrol: string = INLINE_ANTICONTROL_SOURCE,
): void {
  const found = inlineLiteralsIn(INLINE_CONTROL_FILE, control)
  if (found.length !== 1 || (found[0]?.sessionKeys.length ?? 0) < ENTITY_SHAPE_THRESHOLD) {
    throw new Error(
      'representation-audit: the inline-restatement pass no longer matches its own control ' +
        `shape (found ${found.length} literal(s)). Its zero would be a phantom, not a deletion. ` +
        'Fix the detector; do not rebaseline.',
    )
  }
  if (inlineLiteralsIn(INLINE_CONTROL_FILE, anticontrol).length !== 0) {
    throw new Error(
      'representation-audit: the inline-restatement pass matched a DESTRUCTURING pattern, which ' +
        'names keys without restating their types. It has lost the line between restating a shape ' +
        'and reading three fields, and will now count most of the repo.',
    )
  }
}

/** The files a shape detector reads: not tests, not immutable migration history,
 *  not generated output, not captured payloads, and not the shared vocabulary
 *  itself. Shared by both forms so they can never drift apart on scope. */
function isScannedForShapes(f: { file: string; isTest: boolean }): boolean {
  if (f.isTest) return false
  if (f.file.includes('/migrations/') || f.file.endsWith('.generated.ts')) return false
  if (f.file.endsWith('.fixtures.ts')) return false
  if (f.file.startsWith('packages/model/src/fields/')) return false
  return true
}

// ---------------------------------------------------------------------------
// Not a representation — the declared exclusions, each with its reason
// ---------------------------------------------------------------------------

/**
 * Declarations the detector finds that are NOT session or issue representations.
 *
 * Keyed on the exact `(file, symbol)` PAIR, never on a path prefix: a
 * path-scoped exclusion is as blind as a path-scoped detector, and this repo has
 * already shipped that bug twice (a `git mv` read as a deletion; a boundary rule
 * that scanned 4 names instead of 48). A new shape in an excluded file is
 * counted.
 *
 * Every reason cites the rule that excludes it, so the list can be audited
 * against `docs/rearch-field-schema-inventory.md` rather than trusted.
 */
export const NOT_A_REPRESENTATION: readonly {
  readonly file: string
  readonly symbol: string
  readonly reason: string
}[] = [
  // --- L1 transport frames (inventory §2.3): a frame is a transport envelope,
  // not a representation of an entity. ADR 4 D4 keeps them in packages/protocol.
  ...(
    [
      ['packages/protocol/src/messages/terminal.ts', 'SpawnMessage'],
      ['packages/protocol/src/messages/terminal.ts', 'ReattachMessage'],
      ['packages/protocol/src/messages/terminal.ts', 'BindMessage'],
      ['packages/protocol/src/messages/terminal.ts', 'AttachedMessage'],
      ['packages/protocol/src/messages/terminal.ts', 'ControllerChangedMessage'],
      ['packages/protocol/src/messages/transcript.ts', 'TranscriptReadRequestMessage'],
      ['packages/protocol/src/messages/headless.ts', 'HeadlessBindMessage'],
    ] as const
  ).map(([file, symbol]) => ({
    file,
    symbol,
    reason:
      'L1 transport frame (inventory §2.3, ADR 4 D4). Its entity-shaped subset owes §6.4 rule ' +
      '1 — a Pick from model plus transport keys only — which is POD-308 wire work, not a ' +
      'representation of an entity.',
  })),

  // --- The per-user PROJECTION OVERLAYS (POD-1076). Not representations, and
  // structurally the OPPOSITE of the defect `per-user-singletons` counts.
  ...(
    [
      ['packages/model/src/user-state/issue-state.ts', 'IssueUserOverlay'],
      ['packages/model/src/user-state/issue-state.ts', 'NO_ISSUE_USER_STATE'],
    ] as const
  ).map(([file, symbol]) => ({
    file,
    symbol,
    reason:
      'a per-VIEWER projection argument, not a field group on an entity (POD-1076, ADR 9 D3 rule ' +
      '4). The item this detector enforces is "a per-user member surviving as a SINGLETON field ' +
      'on a session or issue representation"; these two exist precisely so `readAt`, `tuckedAt` ' +
      'and `pinned` are NOT fields of `IssueRow` or `IssueReport` — they are assembled per reader ' +
      'from `issue_user_state` and passed to `toWire`. The detector reads key NAMES in a ' +
      'declaration and cannot tell a shared row from a viewer-scoped argument, which is the same ' +
      'blind spot recorded on `HANDOFF_BUNDLE_CORE` (reported to POD-368, which owns the ' +
      'detector). The exclusion is keyed on the exact (file, symbol) pair, so re-adding any of ' +
      'the three to `IssueRow`, `SessionRow`, `IssueReport` or the live `Session` is still counted.',
  })),

  // --- The two composition BASES the provenance split created (POD-304).
  {
    file: 'packages/model/src/entities/session.ts',
    symbol: 'SessionMetaEntity',
    reason:
      'the provenance-free half that `SessionMeta` composes with the flat provenance group so ' +
      'the wire did not move (POD-304 as-built). It is a composition base, not a second wire ' +
      'shape; the representation is `SessionMeta`, which IS registered.',
  },
  {
    file: 'packages/model/src/entities/handoff.ts',
    symbol: 'HANDOFF_BUNDLE_CORE',
    reason:
      'the shape BOTH format arms of `HandoffManifest` spread (POD-1153), so the manifest can be ' +
      'versioned as a file without v2 drifting from v1 on a shared member. Same class as ' +
      '`SessionMetaEntity` and `IssueRefHead`: a composition base, not a second representation — ' +
      'the representation is `HandoffManifest`, which IS registered, and it is the union over the ' +
      'two arms. Nothing here is hand-RESTATED: every member is the shared field instance reached ' +
      "through POD-365's groups, which `entities/handoff.test.ts` asserts by reference identity " +
      'for both arms. That is the distinction this detector structurally cannot draw — it reads ' +
      'key NAMES in a declaration and cannot see whether the values beside them are the shared ' +
      'schemas or fresh restatements (reported to POD-368, which owns the detector).',
  },

  // --- Adjacent entities and their rows: OTHER aggregates that happen to carry a
  // session or issue foreign key. Inventory §12 scopes them out by name, to
  // POD-304's matrix rows and later phases.
  ...(
    [
      ['apps/server/src/store/approvals.ts', 'ApprovalRow'],
      ['packages/protocol/src/messages/approvals.ts', 'ApprovalWire'],
      ['apps/server/src/store/types.ts', 'IssueMessageRow'],
      ['packages/client-core/src/values/types.ts', 'WorktreeView'],
      ['packages/client-core/src/values/dock-panel.ts', 'ActiveWorktree'],
      ['packages/model/src/entities/machine.ts', 'GitRepositoryWire'],
      ['packages/client-core/src/spawn-agent.ts', 'SpawnTarget'],
      ['packages/client-core/src/socket-transport/socket-hub.ts', 'ConnectionState'],
    ] as const
  ).map(([file, symbol]) => ({
    file,
    symbol,
    reason:
      'a representation of an ADJACENT entity (approvals, tracker mail, worktrees, repos, ' +
      'machines, session binding, live connection) that carries a session or issue foreign key. ' +
      'Inventory §12 scopes these out of 1.4 by name — they are POD-304 matrix rows and later ' +
      "phases' work, and their own vocabularies are not session/issue vocabulary.",
  })),

  {
    file: 'apps/server/src/modules/bus.ts',
    symbol: 'EventMap',
    reason:
      'the in-process EVENT PAYLOAD map: one declared payload per event name, deliberately not ' +
      'stringly-typed. Its entity-carrying events pass whole representations by reference ' +
      '(`{ sessions: SessionMeta[] }`, `{ issue: IssueReport }`) and its own members are event ' +
      'facts (`prev`/`next`/`code`), so it is the same class as an L1 frame. Its ATTRIBUTION ' +
      'obligations are tracked separately — inventory §9 enumerates the event-payload principal ' +
      'keys that a column-shaped search could not see.',
  },

  // --- Query, filter and external-payload shapes: they NAME entity fields
  // without representing an entity.
  {
    file: 'packages/model/src/entities/issue.ts',
    symbol: 'IssueSearchFilter',
    reason:
      'a QUERY, not a projection: its members are the fields to filter ON, and `open`/`deferred` ' +
      'are predicates rather than issue facts. A filter that composed the entity would have to ' +
      'accept every field as a criterion.',
  },
  {
    file: 'packages/model/src/predicates/issue-stage.ts',
    symbol: 'ClosedPatchFields',
    reason:
      'the patch fragment the closed/stage machine writes — a command-input FRAGMENT of ' +
      '`IssuePatch` (which is registered), used to keep the machine honest about which three ' +
      'fields a close may touch.',
  },
  {
    file: 'apps/server/src/issueAssistant.ts',
    symbol: 'AssistantResult',
    reason:
      "an EXTERNAL model's output, mapped into an `IssuePatch` at one site. Same treatment as " +
      '`LinearIssue`: a foreign shape must not become ours.',
  },

  // --- L1 COMMAND CONTRACT inputs (POD-728). Same class as a tRPC procedure
  // input, and this pair MOVED rather than appeared: `spawnAgentInput` was
  // excluded at `apps/server/src/modules/messages/gate.ts` until the L1/L3 split
  // relocated the schema to its contract. The exclusion is keyed on the
  // (file, symbol) PAIR on purpose, so a move shows up as one item GREW and has
  // to be re-declared here — which is the detector working, not a false
  // positive, and is why the baseline was not touched.
  {
    file: 'packages/commands/src/mail/contracts.ts',
    symbol: 'spawnAgentInput',
    reason:
      'a command CONTRACT input (ADR 3 D1): it declares the ARGUMENTS OF A CALL, not a ' +
      'representation of a session. Its two session-shaped keys (workflowRunId, workflowStepId) ' +
      'are spawn parameters the caller supplies, and its entity-shaped subset ' +
      'owes inventory §6.4 rule 1 — a Pick from model plus transport keys — which is POD-308 wire ' +
      'work. Same class as the tRPC procedure inputs below, and it carried that exclusion at its ' +
      'previous site in apps/server/src/modules/messages/gate.ts.',
  },

  // --- tRPC procedure inputs and the client API surface: the transport edge.
  ...(
    [
      ['apps/server/src/router.ts', 'appRouter'],
      // POD-381 moved sessions.create / sessions.resume's procedure inputs OUT of
      // `appRouter` and onto their command contracts, which the router then uses
      // as its `.input()` — the same declarations, in the same role, at a new
      // address. They are excluded for the reason `appRouter` already was, not
      // for a new one; excluding them by their old container only would have made
      // the audit's answer depend on which file the transport edge happens to
      // live in.
      // POD-311 moved the whole command-plane table again — out of
      // `@podium/protocol` and into `@podium/commands`, which is where the ONE
      // contract framework now lives. Same declarations, same role, third address.
      ['packages/commands/src/sessions/command-plane.ts', 'createInput'],
      ['packages/commands/src/sessions/command-plane.ts', 'resumeInput'],
      // POD-311's issue split, and the reason these appear on the list only now:
      // they are the SAME field lists `apps/server/src/modules/issues/registry.ts`
      // always declared, but they were ANONYMOUS there — written inline as
      // `def({ input: z.object({ … }) })`, which the detector reads as an
      // expression and not as a declaration. Extracting them onto the contracts
      // gave them names, and a named declaration is what this audit can see.
      //
      // NAMING A RESTATEMENT IS NOT CREATING ONE, and the distinction matters
      // because the ratchet is one-way: had these been counted as new debt, the
      // gate would have punished the migration for making an existing restatement
      // legible. They owe inventory §6.4 rule 1 — a Pick from model plus transport
      // keys — exactly as the session pair above does, and that is POD-308's wire
      // work, not this issue's.
      ['packages/commands/src/issues/contracts.ts', 'createInput'],
      ['packages/commands/src/issues/contracts.ts', 'updateInput'],
      ['apps/server/src/modules/workflows/service.ts', 'workflowInputs'],
      ['packages/client-core/src/api.ts', 'PodiumClientApi'],
      ['apps/mobile/src/client/trpc.ts', 'MobileTrpcExtras'],
    ] as const
  ).map(([file, symbol]) => ({
    file,
    symbol,
    reason:
      'a tRPC procedure input or client API surface — the transport edge, same class as an L1 ' +
      'frame (inventory §2.3). It declares the arguments of a CALL, and its entity-shaped ' +
      'subsets owe §6.4 rule 1 rather than a registry entry.',
  })),

  // --- Characterization and demo fixtures. Inventory §3 excludes 5 test
  // fixtures by rule; these live in files `isTestFile` does not match.
  ...(
    [
      ['apps/server/src/modules/messages/characterization-support.ts', 'SessionFixture'],
      ['apps/mobile/src/client/demoData.ts', 'DEMO_SESSIONS'],
      ['apps/web/harness/deck-store-stub.ts', 'issue'],
    ] as const
  ).map(([file, symbol]) => ({
    file,
    symbol,
    reason:
      'a test/demo fixture that legitimately constructs a double of the shape it exercises ' +
      '(inventory §3, and the audit\'s own "tests are excluded" counting rule). It lives in a ' +
      'file `isTestFile` does not match, so it is excluded by name instead of by path.',
  })),

  // --- Client view models and rows that already carry the viewer's overlay.
  // Same class as `IssueUserOverlay` above: these are per-principal client
  // projections/rows assembled for one viewer from per-user state, not
  // shared entity representations with singleton fields.
  ...(
    [
      ['packages/client-core/src/values/issue-type.ts', 'IssueViewModel'],
      ['packages/client-graph/src/shared/slice-types.ts', 'SliceIssue'],
    ] as const
  ).map(([file, symbol]) => ({
    file,
    symbol,
    reason:
      'a per-viewer client view model/row assembled for one principal (a view projection, not ' +
      'a shared entity representation): its readAt/tuckedAt/pinned/snoozedUntil members are ' +
      'the viewer overlay composed from the per-user state family, the disposition ' +
      'NOT_A_REPRESENTATION already records for IssueUserOverlay and SessionUserOverlay.',
  })),

  // --- L1 request/transfer inputs and adjacent runtime rows whose key names
  // describe launch policy or handle facts, not a serialized authority snapshot.
  ...(
    [
      ['apps/daemon/src/binding-store.ts', 'SessionBindingTransition'],
      ['apps/server/src/store/effects.ts', 'EffectRow'],
      ['apps/server/src/test-support/api-alone-inputs.ts', 'ApiAloneFixtures'],
      ['packages/harness/src/driver/families/headless/runtime.ts', 'HeadlessDriverSession'],
      ['packages/harness/src/driver/families/headless/types.ts', 'HeadlessTurnSpec'],
      ['packages/protocol/src/messages/handoff.ts', 'HandoffBindingTransfer'],
      ['packages/protocol/src/messages/runtime.ts', 'RuntimeTurnRequest'],
    ] as const
  ).map(([file, symbol]) => ({
    file,
    symbol,
    reason:
      'an L1 request/transfer input or adjacent runtime/test fixture whose permission/scope ' +
      'keys are launch policy or fixture references, not a serialized effective-capability ' +
      "snapshot of an entity's authority; the capability-snapshots guard is about authority " +
      'persisted on a session/issue representation (ADR 9 D5 A1), not request parameters.',
  })),
]

const excluded = new Set(NOT_A_REPRESENTATION.map((e) => `${e.file}::${e.symbol}`))
const registeredSymbols = new Set(RETAINED_REPRESENTATIONS.map((r) => r.symbol))

// ---------------------------------------------------------------------------
// The three checks
// ---------------------------------------------------------------------------

/**
 * ITEM: a hand-restated session/issue field list that `packages/model`'s registry
 * does not account for.
 *
 * TWO SYNTAX FORMS since POD-1525: a NAMED declaration (`interface X { … }`,
 * `type X = { … }`) and an INLINE object type literal (a component's prop type, a
 * procedure's inline input). Before POD-1525 only the first counted, so
 * CONSOLIDATING two inline restatements into one named interface raised the
 * number while improving the tree, and the baseline bounded the named half of a
 * problem while reading as the whole of it.
 *
 * Zero means every restatement of EITHER form is composed away, registered with
 * its justification, or excluded with a reason that cites the inventory rule. It
 * does NOT mean the registry is complete — see the module header — and it does
 * not mean there is no restatement left in a form neither pass reads: a
 * destructuring pattern and a value object literal NAME keys without restating
 * their types, and are deliberately outside the unit.
 */
export function unregisteredRestatements(
  ctx: AuditContext,
  entity: 'session' | 'issue',
): AuditSite[] {
  const sites: AuditSite[] = []
  const named = entityShapedDeclarations(ctx)
  for (const d of [...named, ...inlineEntityShapedLiterals(ctx, named)]) {
    if (excluded.has(`${d.file}::${d.symbol}`)) continue
    if (registeredSymbols.has(d.symbol)) continue
    const mine =
      entity === 'session'
        ? d.sessionKeys.length >= ENTITY_SHAPE_THRESHOLD &&
          d.sessionKeys.length >= d.issueKeys.length
        : d.issueKeys.length >= ENTITY_SHAPE_THRESHOLD && d.issueKeys.length > d.sessionKeys.length
    if (!mine) continue
    const keys = entity === 'session' ? d.sessionKeys : d.issueKeys
    const what = d.form === 'inline' ? `inline object type in ${d.symbol.split('#')[0]}` : d.symbol
    sites.push({
      file: d.file,
      line: d.line,
      text: `${what} hand-declares ${keys.length} ${entity} keys: ${keys.slice(0, 6).join(', ')}`,
    })
  }
  return sites.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
}

/**
 * ITEM: a registry entry whose declaration is gone.
 *
 * The other direction of the loop. Without it the registry can rot into a list of
 * retired names while every other check reports green — the same shape as a
 * detector that stops matching.
 */
export function danglingRegistryEntries(
  repoRoot: string,
  representations: readonly {
    readonly symbol: string
    readonly site: string
  }[] = RETAINED_REPRESENTATIONS,
): AuditSite[] {
  const sites: AuditSite[] = []
  for (const rep of representations) {
    const abs = join(repoRoot, rep.site)
    if (!existsSync(abs)) {
      sites.push({
        file: rep.site,
        line: 1,
        text: `${rep.symbol}: registered site does not exist`,
      })
      continue
    }
    const src = readFileSync(abs, 'utf8').replace(/\0/g, '')
    // The symbol must still be DECLARED there. A mention in a comment is not a
    // declaration, which is why this anchors on the declaration keyword — and why
    // NUL bytes are stripped first, since `grep` answers "no match" on a file
    // containing one and this check must not inherit that lie.
    const declared = new RegExp(
      `(?:^|\\n)\\s*(?:export\\s+)?(?:declare\\s+)?(?:abstract\\s+)?` +
        `(?:interface|type|class|const)\\s+${rep.symbol}\\b`,
    )
    if (!declared.test(src)) {
      sites.push({
        file: rep.site,
        line: 1,
        text: `${rep.symbol}: registered but no longer declared at this site`,
      })
    }
  }
  return sites
}

/**
 * ITEM: a per-user-state member surviving as a SINGLETON field on a session or
 * issue representation (ADR 4 Amendment 1 D10, inventory §7.1).
 *
 * A ratchet, not a regression guard: five ride the wire today. They are
 * inherited — 1.4 added none and blessed none — and POD-1076 owns re-keying them
 * to `(userId, entityId)`. Each one left behind is later a table migration PLUS a
 * wire change PLUS a replica migration.
 */
export function perUserSingletons(ctx: AuditContext): AuditSite[] {
  assertPerUserAnchor()
  return collectPerUserSingletons(ctx)
}

function collectPerUserSingletons(ctx: AuditContext): AuditSite[] {
  const sites: AuditSite[] = []
  for (const d of entityShapedDeclarations(ctx)) {
    if (excluded.has(`${d.file}::${d.symbol}`)) continue
    for (const key of PER_USER_STATE_KEYS) {
      if (d.keys.includes(key)) {
        sites.push({
          file: d.file,
          line: d.line,
          text: `${d.symbol}.${key}`,
        })
      }
    }
  }
  return sites
}

/**
 * The CONTROL this detector anchors on: an issue representation in the zod form
 * the auto-archive observations use, carrying `readAt` as a singleton.
 *
 * From zero, "no sites" and "the detector broke" are the same output
 * (`docs/rearch-deletion-audit.md`: a detector that stops matching is not a
 * deletion). This item is now at zero, so it owes its own anchor on the same
 * terms `send-turn-duplicate`, `upstream-sync-forwarder` and
 * `publish-computed-fanout` accepted, and no looser.
 *
 * It is deliberately a CONTROL rather than a check that the live tree is
 * non-empty: an emptied `PER_USER_STATE_KEYS`, a `GENERIC_KEYS` that swallowed
 * the control's keys, a threshold raised out from under it, or a declaration
 * parser that stopped seeing zod object bodies all report a serene zero, and only
 * running the matcher end-to-end on a known-positive catches every one of them.
 *
 * Until POD-7061 the control was the pre-POD-1229 `IssueAutoArchiveObservation`,
 * copied from the diff that deleted its `readAt`. The issue vocabulary later lost
 * `readAt` and `issueId`, so that shape counted one key (`closedReason`), fell
 * under ENTITY_SHAPE_THRESHOLD and left the population: the CONTROL went stale,
 * not the detector. This one is entity-shaped on keys of today's issue model,
 * EXACTLY at the threshold on every measure: three issue keys and no other
 * vocabulary key (no `issueId`, which counts through the session vocabulary),
 * so one key that stops counting, or a threshold raised by one, fails it.
 *
 * Its keys are LITERAL on purpose. Picking them from ISSUE_VOCABULARY minus
 * GENERIC_KEYS, ENTITY_SHAPE_THRESHOLD of them, would follow along with the
 * changes the control exists to catch (a raised threshold, a wider GENERIC_KEYS,
 * a shrunk vocabulary) and could never fail on them. Instead the refusal below
 * names any control key that stopped counting, so a later rename reads as "the
 * control went stale" and not as "the detector broke".
 */
const PER_USER_ANCHOR_FILE = 'packages/protocol/src/housekeeping.ts'
const PER_USER_ANCHOR_SYMBOL = 'PlantedIssueReadState'
/** The control's issue keys: the ones that make it entity-shaped. */
const PER_USER_ANCHOR_ISSUE_KEYS = ['closedReason', 'closedAt', 'parentId'] as const
const PER_USER_ANCHOR_SOURCE = [
  `export const ${PER_USER_ANCHOR_SYMBOL} = z.object({`,
  '  stage: z.string().min(1).max(64),',
  '  closedReason: z.string().nullable(),',
  '  closedAt: z.string().datetime().nullable(),',
  '  parentId: z.string().nullable(),',
  '  readAt: z.string().datetime(),',
  '  archived: z.literal(false),',
  '})',
].join('\n')

function assertPerUserAnchor(): void {
  // Read through a widened alias: `PER_USER_STATE_KEYS` is an `as const` tuple, so
  // the compiler folds its `.length` to a literal and would reject the emptiness
  // check as unreachable. The check still has to run — it guards the case where a
  // later edit empties the list and every per-user-singletons count silently zeroes.
  const perUserStateKeys: readonly string[] = PER_USER_STATE_KEYS
  if (perUserStateKeys.length === 0) {
    throw new Error(
      'representation-audit: PER_USER_STATE_KEYS loaded EMPTY from @podium/model. Every ' +
        'per-user-singletons count would be zero and the ratchet would read it as a deletion. ' +
        'Fix the import; do not rebaseline.',
    )
  }
  const found = collectPerUserSingletons({
    repoRoot: '/anchor',
    files: [
      {
        file: PER_USER_ANCHOR_FILE,
        stripped: PER_USER_ANCHOR_SOURCE,
        raw: PER_USER_ANCHOR_SOURCE,
        isTest: false,
      },
    ],
    listDir: () => [],
  })
  const expected = `${PER_USER_ANCHOR_SYMBOL}.readAt`
  if (found.length !== 1 || found[0]?.text !== expected) {
    // Name the control keys that no longer count, so a stale control and a broken
    // detector do not read alike.
    const uncounted = PER_USER_ANCHOR_ISSUE_KEYS.filter(
      (key) => !ISSUE_VOCABULARY.has(key) || GENERIC_KEYS.has(key),
    )
    const why =
      uncounted.length > 0
        ? ` Its issue keys ${JSON.stringify(uncounted)} no longer count (left ISSUE_VOCABULARY, ` +
          'or joined GENERIC_KEYS). If the model renamed them, the CONTROL went stale: put ' +
          'live keys in PER_USER_ANCHOR_ISSUE_KEYS and the source, and say why in the commit.'
        : ' Every control key still counts, so the detector broke: fix it; do not rebaseline.'
    throw new Error(
      'representation-audit: per-user-singletons no longer matches its CONTROL, an issue ' +
        'representation carrying `readAt` as a singleton. It ' +
        `reported ${JSON.stringify(found.map((s) => s.text))} instead of one \`${expected}\`. ` +
        'Its live zero therefore means "detector broken", not "nothing found".' +
        why,
    )
  }
}

/**
 * ITEM: a serialized effective-capability snapshot on a session or issue
 * representation (ADR 9 D5 A1).
 *
 * Expected zero, kept as a REGRESSION GUARD — the whole point is that it will
 * look like a harmless denormalization to whoever adds it. `owner`, `actor` and
 * `onBehalfOf` are deliberately absent from the pattern: attribution is a durable
 * fact that must survive export, and forbidding it would forbid what ADR 1's
 * matrix requires.
 */
const SERIALIZED_AUTHORITY_KEY =
  /^(?:.*capabilit(?:y|ies)|.*effectiverights?|rights?|.*permissions?|.*privileges?|.*entitlements?|grants?|scopes?|roles?|acl)$/i

/** Driver handle facts (configureFields/attachKinds) are reported by a daemon
 *  binding, not an effective authorization snapshot. */
const DRIVER_CAPABILITY_KEY = /^boundDriverCapabilities$/

export function capabilitySnapshots(ctx: AuditContext): AuditSite[] {
  const sites: AuditSite[] = []
  for (const d of entityShapedDeclarations(ctx)) {
    if (excluded.has(`${d.file}::${d.symbol}`)) continue
    for (const key of d.keys) {
      if (DRIVER_CAPABILITY_KEY.test(key)) continue
      if (SERIALIZED_AUTHORITY_KEY.test(key)) {
        sites.push({ file: d.file, line: d.line, text: `${d.symbol}.${key}` })
      }
    }
  }
  return sites
}

/**
 * ITEM: an instance or tenant partition on a session or issue representation.
 *
 * ADR 1 D5 stands and Amendment 2 fences it: multi-user lives INSIDE one instance
 * and the dimension it adds is OWNER, not tenant. Expected zero, kept as a
 * regression guard, because "multi-user" and "multi-tenant" are the two words
 * this programme most needs kept apart.
 *
 * REVERSED FOR THE WORKSPACE (POD-6959 design 2.5, task POD-7012). The partition
 * of the data is the WORKSPACE, and its one column is `workspace_id`, which this
 * pattern does not match. `instance_id` stays forbidden: a runtime instance is
 * not a tenant. `tenant_id` is forbidden everywhere, the sync tables included,
 * since their `tenant_id` was renamed `workspace_id`: one name for one thing.
 * The other half, every workspace table HAVING the column, is
 * {@link workspaceTablesWithoutWorkspaceId}.
 */
const INSTANCE_PARTITION_KEY = /^(instance_?id|tenant_?id)$/i

/**
 * A drizzle table declaration: `export const sessions = sqliteTable("sessions", {`.
 *
 * The dialect prefix is left open (`sqlite`/`pg`/`mysql`) because the concept —
 * a physical table declared as code — is what this reads, not today's engine.
 */
const PHYSICAL_TABLE =
  /^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:\w+\.)?(?:sqlite|pg|mysql)Table\(\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/

/**
 * One column inside such a table body: `machineId: text("machine_id").notNull()`.
 *
 * The SQL name argument is OPTIONAL — `id: text()` names its column after the
 * key — so both the key and the quoted name have to be read, and either one may
 * be the spelling that carries the partition.
 */
const PHYSICAL_COLUMN = /^\s*(\w+)\s*:\s*(?:\w+\.)?\w+\(\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)?/

/**
 * The workspace column helper spread into a table's columns:
 * `...workspaceColumn()` (`packages/sync/src/adapters/sqlite/schema.ts`). It
 * declares `workspaceId: text('workspace_id')`, so the parser reads it as that
 * column; a spread of anything else is not a column it can name.
 */
const WORKSPACE_COLUMN_SPREAD = /^\s*\.\.\.\s*workspaceColumn\(\s*\)/
const WORKSPACE_COLUMN = { key: 'workspaceId', column: 'workspace_id' } as const

/**
 * The body of the columns object as `(segment, offset)` pairs — one per
 * top-level member, split on commas at depth 1 so a nested call or object
 * cannot end a column early. Quoted spans are walked as text: a brace or paren
 * inside a string literal must not move the depth.
 *
 * Returns `null` if the object never closes, which is a truncated file rather
 * than a clean tree.
 */
function objectMembers(src: string, open: number): { text: string; at: number }[] | null {
  const members: { text: string; at: number }[] = []
  let depth = 0
  let start = open + 1
  let quote: string | null = null
  for (let i = open; i < src.length; i++) {
    const ch = src[i] as string
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth--
      if (depth === 0) {
        members.push({ text: src.slice(start, i), at: start })
        return members
      }
    } else if (ch === ',' && depth === 1) {
      members.push({ text: src.slice(start, i), at: start })
      start = i + 1
    }
  }
  return null
}

export interface PhysicalColumn {
  readonly file: string
  readonly line: number
  /** The SQL table name as declared in the call's first argument. */
  readonly table: string
  /** The TypeScript property key. */
  readonly key: string
  /** The SQL column name — the quoted argument, or the key when it is omitted. */
  readonly column: string
}

/**
 * Every column of every physical table declared as drizzle schema-as-code.
 *
 * `entityShapedDeclarations` cannot see these: a table is a CALL EXPRESSION with
 * an object literal argument, not a declaration whose own keys are the shape, so
 * its columns are never enumerated as keys. That is one concept — "a partition
 * column" — written in a second syntax, and a detector that covers only the
 * first is indistinguishable from a clean tree (POD-1162 P4 planted
 * `instance_id` on `sessions` and every gate stayed green).
 *
 * Brace depth is tracked from the table call so the columns object is
 * distinguished from a trailing `(t) => [...]` constraint callback.
 */
export function physicalTableColumns(ctx: AuditContext): PhysicalColumn[] {
  return physicalTables(ctx).flatMap((t) => t.columns)
}

/** One drizzle table declaration and the columns the parser could read in it. */
export interface PhysicalTable {
  readonly file: string
  readonly line: number
  /** The SQL table name as declared in the call's first argument. */
  readonly table: string
  readonly columns: readonly PhysicalColumn[]
}

/** Every physical table declared as drizzle schema-as-code, see {@link physicalTableColumns}. */
export function physicalTables(ctx: AuditContext): PhysicalTable[] {
  const out: PhysicalTable[] = []
  const table = new RegExp(PHYSICAL_TABLE.source, 'gm')
  for (const f of ctx.files) {
    if (f.isTest) continue
    // The timestamped SQL under `migrations/drizzle/` is immutable history and
    // generated files are rebuilt from it; neither is where a column is authored.
    if (f.file.includes('/migrations/drizzle/') || f.file.endsWith('.generated.ts')) continue

    const src = f.stripped
    table.lastIndex = 0
    for (let m = table.exec(src); m; m = table.exec(src)) {
      const name = (m[2] ?? m[3] ?? m[4]) as string
      const open = src.indexOf('{', m.index + m[0].length)
      if (open === -1) continue
      const members = objectMembers(src, open)
      if (!members) continue
      const lineAt = (offset: number) => src.slice(0, offset).split('\n').length
      const columns: PhysicalColumn[] = []
      for (const member of members) {
        const spread = WORKSPACE_COLUMN_SPREAD.exec(member.text)
        if (spread) {
          const offset = member.at + spread.index + spread[0].indexOf('workspaceColumn')
          columns.push({ file: f.file, line: lineAt(offset), table: name, ...WORKSPACE_COLUMN })
          continue
        }
        const col = PHYSICAL_COLUMN.exec(member.text)
        if (!col) continue
        const key = col[1] as string
        const offset = member.at + (col.index + col[0].indexOf(key))
        columns.push({
          file: f.file,
          line: lineAt(offset),
          table: name,
          key,
          column: col[2] ?? col[3] ?? col[4] ?? key,
        })
      }
      out.push({ file: f.file, line: lineAt(m.index), table: name, columns })
    }
  }
  return out
}

export function instancePartitions(ctx: AuditContext): AuditSite[] {
  const sites: AuditSite[] = []
  for (const d of entityShapedDeclarations(ctx)) {
    if (excluded.has(`${d.file}::${d.symbol}`)) continue
    for (const key of d.keys) {
      if (INSTANCE_PARTITION_KEY.test(key)) {
        sites.push({ file: d.file, line: d.line, text: `${d.symbol}.${key}` })
      }
    }
  }
  // The same concept, written as a column on a physical table. Both spellings
  // are read — a snake_case column under a camelCase key, or the reverse — and
  // the SAME pattern decides, so there is one rule here and not two.
  for (const c of physicalTableColumns(ctx)) {
    if (INSTANCE_PARTITION_KEY.test(c.key) || INSTANCE_PARTITION_KEY.test(c.column)) {
      sites.push({ file: c.file, line: c.line, text: `${c.table}.${c.column} (column)` })
    }
  }
  return sites
}

/**
 * ITEM: a workspace table without its `workspace_id` column (POD-6959 design
 * 2.5, task POD-7012). Expected ZERO.
 *
 * `workspaceTables` is the set the workspace manifest classes `workspace` and
 * declares in a schema (`apps/server/src/store/workspace-manifest.ts`); the
 * caller passes it, so a plant can drive this with its own. Two ways to miss:
 * a declaration of such a table with no `workspace_id` column, and a workspace
 * table no live declaration declares at all, which this parser then cannot
 * check. Test files are skipped, as everywhere in this audit: a test fixture is
 * not where a table is authored.
 */
const WORKSPACE_MANIFEST_FILE = 'apps/server/src/store/workspace-manifest.ts'

export function workspaceTablesWithoutWorkspaceId(
  ctx: AuditContext,
  workspaceTables: ReadonlySet<string>,
): AuditSite[] {
  const sites: AuditSite[] = []
  const declared = new Set<string>()
  for (const t of physicalTables(ctx)) {
    if (!workspaceTables.has(t.table)) continue
    // The daemon's machine-local database is a separate store: its
    // `machine_commands` mirror carries the machine's partition, not the
    // workspace database's `workspace_id`. Only the workspace schema files
    // (server, Postgres twin and sync mirrors) declare the manifest tables.
    if (t.file.startsWith('apps/daemon/src/db/')) continue
    declared.add(t.table)
    if (!t.columns.some((c) => c.column === 'workspace_id')) {
      sites.push({ file: t.file, line: t.line, text: `${t.table} (no workspace_id column)` })
    }
  }
  const manifest = ctx.files.find((f) => f.file === WORKSPACE_MANIFEST_FILE)?.stripped ?? ''
  for (const name of [...workspaceTables].sort()) {
    if (declared.has(name)) continue
    const at = manifest.search(new RegExp(`^[ \\t]*${name}:`, 'm'))
    sites.push({
      file: WORKSPACE_MANIFEST_FILE,
      line: at === -1 ? 1 : manifest.slice(0, at).split('\n').length,
      text: `${name} (classed workspace, declared nowhere this audit reads)`,
    })
  }
  return sites
}
