/**
 * THE PROCESS GUARD CHECK (POD-8132; design "One-at-a-time guards on the server", POD-7832).
 *
 * WHAT IT DOES. It finds in-memory GUARDS in the server and in every package the server loads:
 * a class field or a factory's closure variable that makes work for a key wait, or drops a second
 * caller, because of what one process holds in memory. With several server processes (api,
 * machine, the Sync process, the background worker) such a field guards nothing: each process has
 * its own. Every site the scan finds must be listed in `apps/server/src/process-guards.ts` with
 * one of its reasons, and every listed entry must still be found.
 *
 * THE RULE, syntactic on purpose (it may over-report; the list answers an over-report with a
 * reason). A field `this.x`, or a variable declared in a function and both written and read by a
 * function inside it, is a guard when it is written in a method or an inner function (a write in
 * the constructor, a field initializer or a static block does not count) and one of three shapes
 * holds:
 *  - AWAITED: a value taken from it (directly, through `.get`, `??`, a local, `Promise.all` or a
 *    `.map` callback) is awaited, or chained with `.then(` or `.finally(`;
 *  - KEYED EXIT: an `if` that returns, throws, breaks or continues while `.has(k)` or `.get(k)`
 *    finds the key, and the key is set before a wait and released after it (an `await` in the
 *    same function, or a release in a later callback: `then`, `finally`, `queueMicrotask`, …);
 *  - EXIT WHILE SET: the same with the field itself (`if (this.running) return`, `??=`), held across
 *    a wait the same way.
 * A field whose every write is a timer handle is the timer allowlist's. PLUS every `new` of a class
 * named in `GUARD_HELPERS` (in the list file), wherever it is made. There is no rule by field
 * name: a guard called `gate` is found like one called `busy`.
 *
 * WHERE. `apps/server/src` and the `src` of every workspace package the server depends on
 * (apps/server/package.json, followed through their own dependencies), without client-only
 * packages and the NOT_SERVER_PATHS folders, which the import graph proves the server never uses.
 *
 * WHAT IT DOES NOT DO. Top-level bindings are the workspace scope check's (POD-8103,
 * check-workspace-scope.ts); timers are the timer allowlist's (server-timers.test.ts). It does not
 * prove an entry's `why`: the reviewer of the entry does.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import ts from 'typescript'
import { MUTATING_METHODS, SKIPPED } from './check-workspace-scope'

/** The list file, repository-relative. */
export const LIST_FILE = 'apps/server/src/process-guards.ts'

/** The package file whose workspace dependencies are scanned with the server. */
export const SERVER_PACKAGE = 'apps/server/package.json'

/**
 * Workspace packages the server depends on that run only in a client app. They are not scanned,
 * and neither is what only they pull in.
 */
export const CLIENT_ONLY_PACKAGES: readonly { name: string; reason: string }[] = [
  {
    name: '@podium/terminal-client',
    reason:
      'the browser terminal (xterm, DOM); the server imports it only in tests that mount a session',
  },
]

/** The text of a refusal for a site that is not listed (acceptance 1 of POD-8132). */
export const unlistedMessage = (file: string, name: string) =>
  `New in-memory guard ${file} ${name}. With several server processes it guards nothing. ` +
  'Use a job key, a command id, a decision inside the write transaction or a unique row ' +
  "(docs/agents/server-data.md, 'One at a time across server processes'), or list it in " +
  `${LIST_FILE} with its reason.`

/** The eight reasons an in-memory guard may stay. `process-guards.ts` explains each. */
export const GUARD_REASONS = [
  'link-order',
  'own-transactions',
  'coalescing',
  'cache-fill',
  'awaits-machine',
  'own-links',
  'projection',
  'owned',
] as const
export type GuardReason = (typeof GUARD_REASONS)[number]

/** The shape of an entry the check reads. */
export interface GuardEntry {
  readonly file: string
  readonly name: string
  readonly reason: GuardReason
  readonly why: string
  readonly until?: `POD-${number}`
}

/** A class whose instance holds a per-key wait (a promise chain or a lock). */
export interface GuardHelper {
  readonly name: string
  readonly why: string
}

/** What the scan found. */
export interface GuardSite {
  /** Repository-relative path. */
  readonly file: string
  /** `Class.field`, or `function:variable` for a closure variable or a helper's binding. */
  readonly name: string
  readonly line: number
  /** What made it a guard: the conditions seen, or `new <Helper>`. */
  readonly shape: string
}

/** Methods that take out of their receiver. */
const RELEASING_METHODS = new Set(['delete', 'clear', 'shift', 'pop', 'splice'])
/** Methods that put into their receiver. */
const TAKING = new Set(MUTATING_METHODS.filter((m) => !RELEASING_METHODS.has(m)))
/** Methods that read the receiver's value: `const p = this.x.get(k)` holds `x`'s value. */
const READING_METHODS = new Set([
  'get',
  'has',
  'at',
  'then',
  'catch',
  'finally',
  'peek',
  'keys',
  'values',
])
/** Array methods whose result is made of what their callback returns. */
const DERIVING = new Set(['map', 'flatMap', 'filter'])
/** Keyed reads: `this.x.has(k)` and `this.x.get(k)`. */
const KEYED = new Set(['has', 'get'])
const scriptKind = (file: string) => (file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

/** What the scan saw of one field or closure variable. */
interface Target {
  line: number
  /** Written in a method or an inner function: something put in. */
  taken: boolean
  /** Something other than a timer handle put in (a timer is the timer allowlist's). */
  takenOther: boolean
  /** Written in a method or an inner function: emptied, deleted, set back to nothing. */
  released: boolean
  /** Its value awaited, or chained with `.then(` or `.finally(`. */
  waited: boolean
  /** An `if` leaves when it is set (or `??=` skips when it is set). */
  presentExit: boolean
  /** An `if` leaves when `.has(key)` or `.get(key)` finds the key. */
  keyedExit: boolean
  /** Where it was taken: the function and the position, to find an await after it. */
  takes: { fn: FnScope; pos: number }[]
  /** Released in a `.then(`, `.finally(` or `.catch(` callback: held while that work runs. */
  releasedLater: boolean
}

interface ClassInfo {
  readonly name: string
  readonly fields: Map<string, Target>
}

interface VarInfo {
  readonly name: string
  readonly scope: FnScope
  readonly target: Target
  /** What a local initialized from a field or variable holds. */
  alias?: Ref[]
}

interface FnScope {
  readonly name: string
  readonly parent: FnScope | undefined
  readonly module: boolean
  readonly vars: Map<string, VarInfo>
  /** Positions of the awaits in this function's own body. */
  readonly awaits: number[]
  /** A callback of `.then(`, `.finally(` or `.catch(`. */
  readonly later: boolean
}

type Ref = ({ kind: 'field'; cls: ClassInfo; name: string } | { kind: 'var'; info: VarInfo }) & {
  keyed?: boolean
}

interface Ctx {
  /** The class `this` means here, if any. */
  readonly cls: ClassInfo | undefined
  /** True inside a method, an accessor or an inner function: a write to a field here counts. */
  readonly inMethod: boolean
  readonly fn: FnScope
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current)
    )
      current = current.expression
    else return current
  }
}

const isThisField = (node: ts.Node): node is ts.PropertyAccessExpression =>
  ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword

const isAssignment = (kind: ts.SyntaxKind) =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment

const LOGICAL_ASSIGNMENTS = new Set([
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
])

/** `undefined`, `null`, `false`, `0`, `void 0`, or a new empty Map, Set or array. */
function isEmptyValue(node: ts.Expression): boolean {
  const value = unwrap(node)
  if (ts.isIdentifier(value)) return value.text === 'undefined'
  if (
    value.kind === ts.SyntaxKind.NullKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    ts.isVoidExpression(value)
  )
    return true
  if (ts.isNumericLiteral(value)) return value.text === '0'
  if (ts.isArrayLiteralExpression(value)) return value.elements.length === 0
  if (ts.isNewExpression(value))
    return (
      ts.isIdentifier(value.expression) &&
      /^(Map|Set|WeakMap|WeakSet)$/.test(value.expression.text) &&
      (value.arguments?.length ?? 0) === 0
    )
  return false
}

/** A branch that leaves: return, throw, break or continue, alone or at the top of a block. */
function exits(statement: ts.Statement | undefined): boolean {
  if (!statement) return false
  const leaves = (s: ts.Statement) =>
    ts.isReturnStatement(s) ||
    ts.isThrowStatement(s) ||
    ts.isBreakStatement(s) ||
    ts.isContinueStatement(s)
  if (leaves(statement)) return true
  return ts.isBlock(statement) && statement.statements.some(leaves)
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  )
}

/**
 * A callback that runs later: of `.then(`, `.finally(` or `.catch(`, or of `queueMicrotask`,
 * `setTimeout`, `setImmediate` or `process.nextTick`. A value released there is held until then.
 */
function isLaterCallback(node: ts.Node): boolean {
  const parent = node.parent
  if (!ts.isCallExpression(parent) || !parent.arguments.includes(node as ts.Expression))
    return false
  const callee = unwrap(parent.expression)
  if (ts.isPropertyAccessExpression(callee))
    return /^(then|finally|catch|nextTick)$/.test(callee.name.text)
  return ts.isIdentifier(callee) && /^(queueMicrotask|setTimeout|setImmediate)$/.test(callee.text)
}

/**
 * The number of arguments a Map, Set or array method of this name takes: `get(key)` but not a
 * repository's `get(userId, path)`. A method not named here takes any number.
 */
const ARITY: Readonly<Record<string, number>> = { get: 1, has: 1, delete: 1, add: 1, set: 2 }
const collectionCall = (call: ts.CallExpression): boolean => {
  const callee = unwrap(call.expression)
  const arity = ts.isPropertyAccessExpression(callee) ? ARITY[callee.name.text] : undefined
  return arity === undefined || call.arguments.length === arity
}

/**
 * A receiver that is the value itself, not an object reached through it: `this.tails`, `tails`,
 * `entry.promise`, `this.tails.get(k)`, `queue[0]`; not `this.deps.store`.
 */
function isDirect(node: ts.Expression): boolean {
  const value = unwrap(node)
  if (isThisField(value) || ts.isIdentifier(value)) return true
  if (ts.isPropertyAccessExpression(value)) return ts.isIdentifier(unwrap(value.expression))
  if (ts.isElementAccessExpression(value)) return isDirect(value.expression)
  // `(this.tails.get(k) ?? Promise.resolve()).catch(…)`
  if (
    ts.isBinaryExpression(value) &&
    (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      value.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  )
    return isDirect(value.left)
  if (ts.isCallExpression(value)) {
    const callee = unwrap(value.expression)
    return (
      ts.isPropertyAccessExpression(callee) &&
      READING_METHODS.has(callee.name.text) &&
      isDirect(callee.expression)
    )
  }
  return false
}

/** `setTimeout(…)`, `setInterval(…)` or `setImmediate(…)`: a timer handle. */
function isTimerHandle(node: ts.Expression): boolean {
  const value = unwrap(node)
  if (!ts.isCallExpression(value)) return false
  const callee = unwrap(value.expression)
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText()
  return /^(setTimeout|setInterval|setImmediate)$/.test(name)
}

function propertyName(name: ts.PropertyName | ts.BindingName, sf: ts.SourceFile): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return name.getText(sf)
}

function bindingNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name]
  const names: ts.Identifier[] = []
  for (const element of name.elements)
    if (!ts.isOmittedExpression(element)) names.push(...bindingNames(element.name))
  return names
}

/** The root name of a constructor: `KeyedMutex` in `new internal.KeyedMutex()`. */
function constructorName(node: ts.NewExpression): string {
  let current: ts.Expression = node.expression
  for (;;) {
    if (ts.isPropertyAccessExpression(current)) return current.name.text
    if (ts.isIdentifier(current)) return current.text
    if (ts.isParenthesizedExpression(current)) current = current.expression
    else return current.getText()
  }
}

const newTarget = (line: number): Target => ({
  line,
  taken: false,
  takenOther: false,
  released: false,
  waited: false,
  presentExit: false,
  keyedExit: false,
  takes: [],
  releasedLater: false,
})

/** Why a target is a guard, or undefined: see the header of this file. */
function guardShape(target: Target): string | undefined {
  if (!target.takenOther && !target.released) return undefined
  if (target.taken && !target.takenOther) return undefined
  // A promise someone waits on was put there: a store behind a field (`await this.files.get(k)`)
  // is only read.
  if (target.waited && target.takenOther) return 'awaited'
  const held =
    target.released &&
    (target.releasedLater || target.takes.some(({ fn, pos }) => fn.awaits.some((at) => at > pos)))
  if (!held) return undefined
  if (target.keyedExit) return 'keyed exit, held across an await'
  if (target.presentExit) return 'exit while set, held across an await'
  return undefined
}

/** Every guard site of `source`. `helpers` are the class names of `GUARD_HELPERS`. */
export function scanGuards(
  file: string,
  source: string,
  helpers: ReadonlySet<string> = new Set(),
): GuardSite[] {
  // Every shape of the rule needs a wait (`await`, `.then(`, `.finally(`, `.catch(`) or a helper:
  // a file with none of them holds no guard, and is not parsed.
  if (
    !/\bawait\b|\.(then|finally|catch)\(/.test(source) &&
    ![...helpers].some((h) => source.includes(h))
  )
    return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file))
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const classes: ClassInfo[] = []
  const vars: VarInfo[] = []
  const helperSites: GuardSite[] = []

  const field = (cls: ClassInfo, name: string, line: number): Target => {
    let target = cls.fields.get(name)
    if (!target) {
      target = newTarget(line)
      cls.fields.set(name, target)
    }
    return target
  }

  const lookup = (scope: FnScope | undefined, name: string): VarInfo | undefined => {
    for (let s = scope; s; s = s.parent) {
      const found = s.vars.get(name)
      if (found) return found
    }
    return undefined
  }

  const identRefs = (ctx: Ctx, name: string, keyed = false): Ref[] => {
    const info = lookup(ctx.fn, name)
    if (!info) return []
    return [{ kind: 'var', info, keyed }, ...(info.alias ?? [])]
  }

  const fieldRef = (ctx: Ctx, node: ts.PropertyAccessExpression, keyed = false): Ref[] =>
    ctx.cls ? [{ kind: 'field', cls: ctx.cls, name: node.name.text, keyed }] : []

  /**
   * The field or variable whose value `node` is: `this.x`, `this.x.get(k)`, `entry.promise`,
   * `a ?? b`, `!this.x`, `this.n > 0`. Calls are passed through only for {@link READING_METHODS}.
   */
  const valueRefs = (ctx: Ctx, node: ts.Expression, keyed = false): Ref[] => {
    const current = unwrap(node)
    if (isThisField(current)) return fieldRef(ctx, current, keyed)
    if (ts.isIdentifier(current)) return identRefs(ctx, current.text, keyed)
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      return valueRefs(ctx, current.expression, keyed)
    if (ts.isCallExpression(current)) {
      const callee = unwrap(current.expression)
      if (
        ts.isPropertyAccessExpression(callee) &&
        READING_METHODS.has(callee.name.text) &&
        collectionCall(current) &&
        isDirect(callee.expression)
      )
        return valueRefs(ctx, callee.expression, keyed || KEYED.has(callee.name.text))
      if (/^Promise\.(all|allSettled|race|any)$/.test(callee.getText(sf))) {
        const [first] = current.arguments
        if (!first) return []
        if (!ts.isArrayLiteralExpression(first)) return valueRefs(ctx, first, keyed)
        return first.elements.flatMap((e) =>
          valueRefs(ctx, ts.isSpreadElement(e) ? e.expression : e, keyed),
        )
      }
      // `ids.map((id) => this.tails.get(id))`: the values an arrow of one expression returns.
      if (ts.isPropertyAccessExpression(callee) && DERIVING.has(callee.name.text))
        return current.arguments.flatMap((arg) =>
          ts.isArrowFunction(arg) && !ts.isBlock(arg.body) ? valueRefs(ctx, arg.body, keyed) : [],
        )
      return []
    }
    if (ts.isPrefixUnaryExpression(current)) return valueRefs(ctx, current.operand, keyed)
    if (ts.isAwaitExpression(current) || ts.isTypeOfExpression(current))
      return valueRefs(ctx, current.expression, keyed)
    if (ts.isBinaryExpression(current) && !isAssignment(current.operatorToken.kind))
      return [...valueRefs(ctx, current.left, keyed), ...valueRefs(ctx, current.right, keyed)]
    if (ts.isArrayLiteralExpression(current))
      return current.elements.flatMap((e) =>
        valueRefs(ctx, ts.isSpreadElement(e) ? e.expression : e, keyed),
      )
    if (ts.isConditionalExpression(current))
      return [
        ...valueRefs(ctx, current.condition, keyed),
        ...valueRefs(ctx, current.whenTrue, keyed),
        ...valueRefs(ctx, current.whenFalse, keyed),
      ]
    return []
  }

  /**
   * The fields and variables a condition is true for WHEN THEY ARE SET: `this.busy`,
   * `this.running.has(key)`, `this.count > 0`, `!this.idle`... but not `!this.socket` or
   * `entry === undefined`, which are true when nothing is there.
   */
  const presentRefs = (ctx: Ctx, node: ts.Expression, positive: boolean): Ref[] => {
    const current = unwrap(node)
    if (ts.isPrefixUnaryExpression(current) && current.operator === ts.SyntaxKind.ExclamationToken)
      return presentRefs(ctx, current.operand, !positive)
    if (ts.isBinaryExpression(current)) {
      const op = current.operatorToken.kind
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      )
        return [
          ...presentRefs(ctx, current.left, positive),
          ...presentRefs(ctx, current.right, positive),
        ]
      const equal =
        op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken
      const unequal =
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken
      if (equal || unequal) {
        const [side, other] = isEmptyValue(current.right)
          ? [current.left, current.right]
          : [current.right, current.left]
        if (isEmptyValue(other)) return presentRefs(ctx, side, equal ? !positive : positive)
      }
      if (!positive) return []
      return [...valueRefs(ctx, current.left), ...valueRefs(ctx, current.right)]
    }
    return positive ? valueRefs(ctx, current) : []
  }

  /** The field or variable a write lands in: `this.x` in `this.x.get(k)!.rerun = true`. */
  const writeTarget = (ctx: Ctx, node: ts.Expression): Ref | undefined => {
    let current = unwrap(node)
    for (;;) {
      if (isThisField(current)) return fieldRef(ctx, current)[0]
      if (ts.isIdentifier(current)) {
        const info = lookup(ctx.fn, current.text)
        return info && { kind: 'var', info }
      }
      if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
        current = unwrap(current.expression)
      else if (ts.isCallExpression(current)) current = unwrap(current.expression)
      else return undefined
    }
  }

  /** The target a write or read in `ctx` counts for, or undefined. */
  const counted = (ctx: Ctx, ref: Ref, write: boolean, at: ts.Node): Target | undefined => {
    if (ref.kind === 'field')
      return write && !ctx.inMethod ? undefined : field(ref.cls, ref.name, lineOf(at))
    // A closure variable counts only in a function inside the one that declares it.
    return ref.info.scope === ctx.fn || ref.info.scope.module ? undefined : ref.info.target
  }

  const wrote = (
    ctx: Ctx,
    ref: Ref | undefined,
    release: boolean,
    at: ts.Node,
    value?: ts.Expression,
  ) => {
    const target = ref && counted(ctx, ref, true, at)
    if (!target) return
    if (release) {
      target.released = true
      if (ctx.fn.later) target.releasedLater = true
    } else {
      target.taken = true
      if (!value || !isTimerHandle(value)) target.takenOther = true
      target.takes.push({ fn: ctx.fn, pos: at.getStart(sf) })
    }
  }

  const read = (ctx: Ctx, refs: readonly Ref[], at: ts.Node, mark: (t: Target, r: Ref) => void) => {
    for (const ref of refs) {
      const target = counted(ctx, ref, false, at)
      if (target) mark(target, ref)
    }
  }

  /** The variables a function declares in its own body, with what a local alias holds. */
  const declare = (scope: FnScope, body: ts.Node, ctx: Ctx) => {
    const declarations: ts.VariableDeclaration[] = []
    const collect = (n: ts.Node): void => {
      if (n !== body && (isFunctionLike(n) || ts.isClassLike(n))) return
      if (ts.isVariableDeclaration(n)) declarations.push(n)
      ts.forEachChild(n, collect)
    }
    collect(body)
    for (const declaration of declarations)
      for (const id of bindingNames(declaration.name)) {
        const info: VarInfo = { name: id.text, scope, target: newTarget(lineOf(id)) }
        scope.vars.set(id.text, info)
        vars.push(info)
      }
    const inner: Ctx = { ...ctx, fn: scope }
    for (const declaration of declarations)
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        const info = scope.vars.get(declaration.name.text)
        const refs = valueRefs(inner, declaration.initializer).filter(
          (ref) => !(ref.kind === 'var' && ref.info === info),
        )
        if (info && refs.length > 0) info.alias = refs
      }
  }

  const classNames = new Map<ts.ClassLikeDeclaration, string>()
  const className = (node: ts.ClassLikeDeclaration): string => {
    const known = classNames.get(node)
    if (known) return known
    let name = node.name?.text
    if (!name && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name))
      name = node.parent.name.text
    name ??= '(anonymous class)'
    classNames.set(node, name)
    return name
  }

  const functionName = (node: ts.Node, ctx: Ctx): string => {
    const outer = ctx.fn.module ? '' : `${ctx.fn.name}.`
    if (ts.isFunctionDeclaration(node) && node.name) return node.name.text
    if (ts.isConstructorDeclaration(node)) return `${ctx.cls?.name ?? '(class)'}.constructor`
    if (
      (ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)) &&
      ts.isClassLike(node.parent)
    )
      return `${className(node.parent)}.${propertyName(node.name, sf)}`
    if (ts.isMethodDeclaration(node)) return `${outer}${propertyName(node.name, sf)}`
    const parent = node.parent
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
    if (ts.isPropertyAssignment(parent)) return `${outer}${propertyName(parent.name, sf)}`
    if (ts.isPropertyDeclaration(parent) && ts.isClassLike(parent.parent))
      return `${className(parent.parent)}.${propertyName(parent.name, sf)}`
    if (ts.isFunctionExpression(node) && node.name) return node.name.text
    return `${outer}(callback)`
  }

  /** Where a `new Helper()` is kept: a field, a variable, or only the call. */
  const helperBinding = (node: ts.NewExpression, ctx: Ctx): string => {
    let parent: ts.Node = node.parent
    while (
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent)
    )
      parent = parent.parent
    if (ts.isPropertyDeclaration(parent) && ts.isClassLike(parent.parent))
      return `${className(parent.parent)}.${propertyName(parent.name, sf)}`
    if (ts.isBinaryExpression(parent) && isThisField(parent.left) && ctx.cls)
      return `${ctx.cls.name}.${parent.left.name.text}`
    const scope = ctx.fn.module ? 'module' : ctx.fn.name
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
      return `${scope}:${parent.name.text}`
    return `${scope}:new ${constructorName(node)}`
  }

  const visit = (node: ts.Node, ctx: Ctx): void => {
    if (ts.isClassLike(node)) {
      const cls: ClassInfo = { name: className(node), fields: new Map() }
      classes.push(cls)
      for (const member of node.members) {
        // A field initializer, a static block or the constructor runs once: its writes do not
        // count (a callback made there does).
        const once =
          ts.isPropertyDeclaration(member) ||
          ts.isClassStaticBlockDeclaration(member) ||
          ts.isConstructorDeclaration(member)
        if (ts.isPropertyDeclaration(member))
          field(cls, propertyName(member.name, sf), lineOf(member))
        visit(member, { cls, inMethod: !once, fn: ctx.fn })
      }
      return
    }
    if (isFunctionLike(node)) {
      // `this` keeps its meaning only in an arrow function and in a class's own members.
      const keepsThis = ts.isArrowFunction(node) || ts.isClassLike(node.parent)
      const scope: FnScope = {
        name: functionName(node, ctx),
        parent: ctx.fn,
        module: false,
        vars: new Map(),
        awaits: [],
        later: isLaterCallback(node),
      }
      const inner: Ctx = {
        cls: keepsThis ? ctx.cls : undefined,
        inMethod: !ts.isConstructorDeclaration(node),
        fn: scope,
      }
      if (node.body) declare(scope, node.body, inner)
      ts.forEachChild(node, (child) => visit(child, inner))
      return
    }
    if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
      const op = node.operatorToken.kind
      const target = writeTarget(ctx, node.left)
      const release =
        op === ts.SyntaxKind.MinusEqualsToken ||
        (op === ts.SyntaxKind.EqualsToken && isEmptyValue(node.right))
      wrote(ctx, target, release, node, node.right)
      // `this.pending ??= start()`: skips the start while one is set.
      if (target && LOGICAL_ASSIGNMENTS.has(op))
        read(ctx, [target], node, (t) => {
          t.presentExit = true
        })
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      wrote(
        ctx,
        writeTarget(ctx, node.operand),
        node.operator === ts.SyntaxKind.MinusMinusToken,
        node,
      )
    } else if (ts.isDeleteExpression(node)) {
      wrote(ctx, writeTarget(ctx, node.expression), true, node)
    } else if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text
        if (
          (TAKING.has(method) || RELEASING_METHODS.has(method)) &&
          collectionCall(node) &&
          isDirect(callee.expression)
        )
          wrote(ctx, writeTarget(ctx, callee.expression), RELEASING_METHODS.has(method), node)
        if (method === 'then' || method === 'finally')
          read(ctx, valueRefs(ctx, callee.expression), node, (t) => {
            t.waited = true
          })
      }
    } else if (ts.isIfStatement(node)) {
      const refs = [
        ...(exits(node.thenStatement) ? presentRefs(ctx, node.expression, true) : []),
        ...(exits(node.elseStatement) ? presentRefs(ctx, node.expression, false) : []),
      ]
      read(ctx, refs, node, (t, ref) => {
        if (ref.keyed) t.keyedExit = true
        else t.presentExit = true
      })
    } else if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) {
      ctx.fn.awaits.push(node.getStart(sf))
      if (ts.isAwaitExpression(node))
        read(ctx, valueRefs(ctx, node.expression), node, (t) => {
          t.waited = true
        })
    } else if (ts.isNewExpression(node) && helpers.has(constructorName(node))) {
      helperSites.push({
        file,
        name: helperBinding(node, ctx),
        line: lineOf(node),
        shape: `new ${constructorName(node)}`,
      })
    }
    ts.forEachChild(node, (child) => visit(child, ctx))
  }

  const moduleScope: FnScope = {
    name: 'module',
    parent: undefined,
    module: true,
    vars: new Map(),
    awaits: [],
    later: false,
  }
  const top: Ctx = { cls: undefined, inMethod: false, fn: moduleScope }
  declare(moduleScope, sf, top)
  visit(sf, top)

  const sites: GuardSite[] = [...helperSites]
  for (const cls of classes)
    for (const [name, target] of cls.fields) {
      const shape = guardShape(target)
      if (shape) sites.push({ file, name: `${cls.name}.${name}`, line: target.line, shape })
    }
  for (const info of vars) {
    const shape = guardShape(info.target)
    if (shape)
      sites.push({ file, name: `${info.scope.name}:${info.name}`, line: info.target.line, shape })
  }
  // One site per name: two classes or functions of one name in a file are one entry.
  const unique = new Map<string, GuardSite>()
  for (const site of sites) if (!unique.has(site.name)) unique.set(site.name, site)
  return [...unique.values()].sort((a, b) => a.line - b.line)
}

/** A workspace package the server depends on: its name, folder and `exports`. */
export interface ServerPackage {
  readonly name: string
  readonly dir: string
  readonly exports: Record<string, unknown> | undefined
}

/**
 * The workspace packages the server runs, read from {@link SERVER_PACKAGE} and their own
 * dependencies, without {@link CLIENT_ONLY_PACKAGES}.
 */
export function serverPackages(root: string): ServerPackage[] {
  const byName = new Map<string, ServerPackage>()
  for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    const manifest = join(root, 'packages', entry.name, 'package.json')
    if (!entry.isDirectory() || !existsSync(manifest)) continue
    const json = JSON.parse(readFileSync(manifest, 'utf8'))
    byName.set(json.name, { name: json.name, dir: `packages/${entry.name}`, exports: json.exports })
  }
  const clientOnly = new Set(CLIENT_ONLY_PACKAGES.map((p) => p.name))
  const found: ServerPackage[] = []
  const queue = [SERVER_PACKAGE]
  while (queue.length > 0) {
    const manifest = JSON.parse(readFileSync(join(root, queue.shift() as string), 'utf8'))
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      const pkg = byName.get(name)
      if (!pkg || clientOnly.has(name) || found.includes(pkg)) continue
      found.push(pkg)
      queue.push(`${pkg.dir}/package.json`)
    }
  }
  return found
}

/**
 * Folders and files of a server package that run only in a client app or in the daemon, each with
 * its reason. They are not scanned. {@link notServerReached} proves each one: no server file
 * uses a name defined there, followed through the import graph, so code that starts running in
 * the server fails the check instead of staying here unnoticed.
 */
export const NOT_SERVER_PATHS: readonly { path: string; reason: string }[] = [
  {
    path: 'packages/sync/src/replica/',
    reason: 'the Replica of a client app: the server builds no Replica',
  },
  {
    path: 'packages/sync/src/outbox/',
    reason: 'the Outbox of a client app: the server builds no Outbox',
  },
  { path: 'packages/sync/src/adapters/browser/', reason: 'the page signals of a client app' },
  { path: 'packages/sync/src/adapters/indexeddb/', reason: 'the web storage of a client app' },
  {
    path: 'packages/sync/src/adapters/mobile-sqlite/',
    reason: 'the phone storage of a client app',
  },
  {
    path: 'packages/harness/src/driver/families/',
    reason: 'harness runtimes: they run agents in the daemon',
  },
]

/** Files this check skips besides the workspace scope check's {@link SKIPPED}. */
export const GUARD_SKIPPED: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /(^|\/)test-doubles\.tsx?$/, reason: 'test doubles, exported to tests only' },
]

const skipped = (file: string) =>
  SKIPPED.some((rule) => rule.pattern.test(file)) ||
  GUARD_SKIPPED.some((rule) => rule.pattern.test(file))

const notServer = (file: string) => NOT_SERVER_PATHS.some((rule) => file.startsWith(rule.path))

/**
 * Every source file of the server and its packages, repository-relative, tests left out; the
 * {@link NOT_SERVER_PATHS} files included, for {@link serverReach}.
 */
export function serverFiles(root: string, packages = serverPackages(root)): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !skipped(`${file}/`)) walk(file)
      } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !skipped(file))
        files.set(file, readFileSync(join(root, file), 'utf8'))
    }
  }
  const roots = ['apps/server/src', ...packages.map((pkg) => `${pkg.dir}/src`)]
  for (const scanned of roots) if (existsSync(join(root, scanned))) walk(scanned)
  return files
}

/** The scanned files: {@link serverFiles} without {@link NOT_SERVER_PATHS}. */
export function scannedSources(
  files: ReadonlyMap<string, string>,
): { file: string; source: string }[] {
  return [...files].filter(([file]) => !notServer(file)).map(([file, source]) => ({ file, source }))
}

/** One file's imports and exports, read from its text (type-only ones left out). */
interface ModuleShape {
  /** Names the file declares and exports itself (`default` for a default export). */
  readonly local: Set<string>
  /** `export { a as b } from 'm'` and `export { b }` of an imported name: b → [m, a]. */
  readonly named: Map<string, readonly [string, string]>
  /** `export * from 'm'`. */
  readonly star: string[]
  /** What the file uses when it runs: [specifier, imported name, or `*` for all of it]. */
  readonly uses: (readonly [string, string])[]
}

const COMMENTS = /\/\*[\s\S]*?\*\/|(^|[^:'"`\\])\/\/[^\n]*/g
const IMPORT_FROM =
  /\bimport\s+(type\s+)?(?:([\w$]+)\s*,?\s*)?(\*\s*as\s+[\w$]+|\{[^}]*\})?\s*from\s*['"]([^'"]+)['"]/g
const IMPORT_BARE = /\bimport\s*['"]([^'"]+)['"]/g
const IMPORT_CALL = /(?<!typeof\s)\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const EXPORT_FROM =
  /\bexport\s+(type\s+)?(\*(?:\s*as\s+([\w$]+))?|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g
const EXPORT_LIST = /\bexport\s+(type\s+)?\{([^}]*)\}(?!\s*from\b)/g
const EXPORT_DECL =
  /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|enum)\s+([\w$]+)/g

/** `a, type B, c as d` → [[a, a], [c, d]] (original, local or exported name). */
function specifiers(list: string): [string, string][] {
  return list
    .replace(/[{}]/g, '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith('type '))
    .map((part) => {
      const [original, alias] = part.split(/\s+as\s+/)
      return [original as string, (alias ?? original) as string]
    })
}

function moduleShape(source: string): ModuleShape {
  const text = source.replace(COMMENTS, '$1')
  const shape: ModuleShape = { local: new Set(), named: new Map(), star: [], uses: [] }
  const importedAs = new Map<string, readonly [string, string]>()
  for (const [, typeOnly, defaultName, list, from] of text.matchAll(IMPORT_FROM)) {
    if (typeOnly) continue
    const spec = from as string
    if (defaultName) {
      shape.uses.push([spec, 'default'])
      importedAs.set(defaultName, [spec, 'default'])
    }
    if (list?.startsWith('*')) shape.uses.push([spec, '*'])
    else if (list)
      for (const [original, local] of specifiers(list)) {
        shape.uses.push([spec, original])
        importedAs.set(local, [spec, original])
      }
  }
  for (const [, from] of text.matchAll(IMPORT_BARE)) shape.uses.push([from as string, '*'])
  for (const [, from] of text.matchAll(IMPORT_CALL)) shape.uses.push([from as string, '*'])
  for (const [, typeOnly, what, starAs, from] of text.matchAll(EXPORT_FROM)) {
    if (typeOnly) continue
    const spec = from as string
    if (what === '*') shape.star.push(spec)
    else if (starAs) shape.named.set(starAs, [spec, '*'])
    else
      for (const [original, exported] of specifiers(what as string))
        shape.named.set(exported, [spec, original])
  }
  for (const [, typeOnly, list] of text.matchAll(EXPORT_LIST)) {
    if (typeOnly) continue
    for (const [original, exported] of specifiers(list as string)) {
      const imported = importedAs.get(original)
      if (imported) shape.named.set(exported, imported)
      else shape.local.add(exported)
    }
  }
  for (const [, name] of text.matchAll(EXPORT_DECL)) shape.local.add(name as string)
  if (/\bexport\s+default\b/.test(text)) shape.local.add('default')
  return shape
}

/** A package's `exports` target for one subpath, preferring the source condition. */
function exportTarget(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry
  if (!entry || typeof entry !== 'object') return undefined
  const conditions = entry as Record<string, unknown>
  for (const condition of ['@podium/source', 'import', 'default', 'types']) {
    const found = exportTarget(conditions[condition])
    if (found) return found
  }
  return undefined
}

/**
 * Every server-run file the server reaches through what it USES: starting from every file of
 * `apps/server/src`, a used file uses all it imports; an imported name is followed through index
 * files (`export *`, `export { x } from`) to the file that declares it, so an index file that
 * re-exports a client-only folder does not count, but a name taken from that folder does. Each
 * reached file maps to the file that reached it.
 */
export function serverReach(
  files: ReadonlyMap<string, string>,
  packages: readonly ServerPackage[],
): Map<string, string | null> {
  const shapes = new Map<string, ModuleShape>()
  const shapeOf = (file: string) => {
    const known = shapes.get(file)
    if (known) return known
    const shape = moduleShape(files.get(file) ?? '')
    shapes.set(file, shape)
    return shape
  }
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]))
  const resolved = new Map<string, string | undefined>()
  const resolve = (from: string, spec: string): string | undefined => {
    const key = spec.startsWith('.') ? `${dirname(from)}\0${spec}` : spec
    if (resolved.has(key)) return resolved.get(key)
    const found = resolveUncached(from, spec)
    resolved.set(key, found)
    return found
  }
  const resolveUncached = (from: string, spec: string): string | undefined => {
    let base: string
    if (spec.startsWith('.')) base = normalize(join(dirname(from), spec))
    else if (spec.startsWith('@podium/')) {
      const [scope, name, ...rest] = spec.split('/')
      const pkg = byName.get(`${scope}/${name}`)
      if (!pkg) return undefined
      const subpath = rest.length ? `./${rest.join('/')}` : '.'
      const target = pkg.exports ? exportTarget(pkg.exports[subpath]) : 'src/index.ts'
      if (!target) return undefined
      base = normalize(join(pkg.dir, target))
    } else return undefined
    const stem = base.replace(/\.js$/, '')
    return [base, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`].find((f) =>
      files.has(f),
    )
  }
  const reached = new Map<string, string | null>()
  const seen = new Set<string>()
  // [file, name or `*`, the file that uses it, whether the name is searched through `export *`]
  const queue: [string, string, string | null, boolean][] = []
  for (const file of files.keys())
    if (file.startsWith('apps/server/src/')) queue.push([file, '*', null, false])
  while (queue.length > 0) {
    const [file, name, by, searched] = queue.pop() as [string, string, string | null, boolean]
    if (seen.has(`${file}\0${name}`)) continue
    seen.add(`${file}\0${name}`)
    const shape = shapeOf(file)
    const use = (spec: string, imported: string, via: string | null, search = false) => {
      const target = resolve(file, spec)
      if (target) queue.push([target, imported, via, search])
    }
    let runs = name === '*' || shape.local.has(name)
    if (name === '*') {
      for (const [spec, original] of shape.named.values()) use(spec, original, by)
      for (const spec of shape.star) use(spec, '*', by)
    } else {
      const named = shape.named.get(name)
      if (named) use(named[0], named[1], by)
      else if (!runs) for (const spec of shape.star) use(spec, name, by, true)
      // A name imported directly that the file's text does not show exported: count the file
      // as used rather than miss it. A name searched through `export *` may live elsewhere.
      if (!named && !runs && shape.star.length === 0 && !searched) runs = true
    }
    if (runs && !reached.has(file)) {
      reached.set(file, by)
      for (const [spec, imported] of shape.uses) use(spec, imported, file)
    }
  }
  return reached
}

/** The chain of files by which the server reaches `file`, server file first. */
function reachChain(reached: ReadonlyMap<string, string | null>, file: string): string[] {
  const chain = [file]
  for (let by = reached.get(file); by && chain.length < 12; by = reached.get(by)) chain.unshift(by)
  return chain
}

/** A refusal for every {@link NOT_SERVER_PATHS} entry the server reaches. */
export function notServerReached(
  files: ReadonlyMap<string, string>,
  packages: readonly ServerPackage[],
  excluded: readonly { path: string }[] = NOT_SERVER_PATHS,
): string[] {
  const reached = serverReach(files, packages)
  const errors: string[] = []
  for (const rule of excluded) {
    const hit = [...reached.keys()].find((file) => file.startsWith(rule.path))
    if (hit)
      errors.push(
        `[not server] ${rule.path} is left out of the scan, but the server uses ${hit}: ` +
          `${reachChain(reached, hit).join(' -> ')}. Remove it from NOT_SERVER_PATHS in ` +
          'scripts/check-process-guards.ts and list its guards',
      )
  }
  return errors
}

export interface GuardCheckInput {
  readonly sources: readonly { file: string; source: string }[]
  readonly entries: readonly GuardEntry[]
  readonly helpers: readonly GuardHelper[]
  /** The sites of `sources`, when already scanned ({@link scanInWorkers}). */
  readonly sites?: readonly GuardSite[]
}

const POD = /POD-\d+/
/** A file named in a `why`: `modules/machines/service.ts`, `pg-driver.ts`. */
const FILE_NAMED = /[\w./-]+\.tsx?\b/

/** Why an entry is malformed, or undefined. */
export function entryProblem(entry: GuardEntry): string | undefined {
  if (!(GUARD_REASONS as readonly string[]).includes(entry.reason))
    return `reason "${entry.reason}" is not one of ${GUARD_REASONS.join(', ')}`
  if (
    !/^[\w$#().<> ]+(\.[\w$#()<> ]+)*(:[\w$#() ]+)?$/.test(entry.name) ||
    entry.name.includes('*')
  )
    return 'name must be Class.field or function:variable, never a whole file'
  if (entry.why.trim().length < 40) return 'why must be a sentence (40 characters or more)'
  if (entry.reason === 'owned' || entry.reason === 'awaits-machine') {
    if (!entry.until || !/^POD-\d+$/.test(entry.until))
      return `a "${entry.reason}" entry carries until: 'POD-<n>', the task that deletes it`
    if (!POD.test(entry.why)) return `a "${entry.reason}" entry names its owner POD-<n> in why`
  }
  if (
    (entry.reason === 'link-order' ||
      entry.reason === 'coalescing' ||
      entry.reason === 'projection') &&
    !FILE_NAMED.test(entry.why)
  )
    return `a "${entry.reason}" entry names the stored value or fenced write, with its file, in why`
  return undefined
}

/** Every refusal of the check, one line each. */
export function checkProcessGuardsInput(input: GuardCheckInput): string[] {
  const errors: string[] = []
  const helperNames = new Set(input.helpers.map((h) => h.name))
  const sites =
    input.sites ??
    input.sources.flatMap(({ file, source }) => scanGuards(file, source, helperNames))
  const key = (e: { file: string; name: string }) => `${e.file} ${e.name}`
  const listed = new Set<string>()
  for (const entry of input.entries) {
    if (listed.has(key(entry))) errors.push(`[duplicate] ${key(entry)} is listed twice`)
    listed.add(key(entry))
    const problem = entryProblem(entry)
    if (problem) errors.push(`[entry] ${key(entry)}: ${problem}`)
  }
  const found = new Set<string>()
  for (const site of sites) {
    found.add(key(site))
    if (!listed.has(key(site)))
      errors.push(
        `${site.file}:${site.line}: [${site.shape}] ${unlistedMessage(site.file, site.name)}`,
      )
  }
  for (const entry of input.entries)
    if (!found.has(key(entry)))
      errors.push(
        `[stale entry] ${key(entry)} is listed in ${LIST_FILE} but the scan no longer finds it; ` +
          'remove the entry (whoever moves or renames the code updates its entry)',
      )
  for (const helper of input.helpers) {
    const declared = new RegExp(`\\bclass\\s+${helper.name}\\b`)
    if (!input.sources.some(({ source }) => declared.test(source)))
      errors.push(
        `[stale helper] GUARD_HELPERS names ${helper.name}, which no scanned file declares`,
      )
    if (helper.why.trim().length < 20)
      errors.push(`[entry] GUARD_HELPERS ${helper.name}: why is missing`)
  }
  return errors
}

/** The message a scan worker receives. */
interface ScanJob {
  readonly processGuardScan: true
  readonly sources: readonly { file: string; source: string }[]
  readonly helpers: readonly string[]
}

/**
 * {@link scanGuards} over every source, split by size across worker threads: parsing is most
 * of the check's time, and the files are independent. Up to four threads, fewer on a small host.
 */
export async function scanInWorkers(
  sources: readonly { file: string; source: string }[],
  helpers: readonly string[],
): Promise<GuardSite[]> {
  const threads = Math.min(4, availableParallelism() - 1)
  if (threads < 2) return sources.flatMap((f) => scanGuards(f.file, f.source, new Set(helpers)))
  const chunks: { file: string; source: string }[][] = Array.from({ length: threads }, () => [])
  const sizes = new Array<number>(threads).fill(0)
  for (const f of [...sources].sort((a, b) => b.source.length - a.source.length)) {
    const lightest = sizes.indexOf(Math.min(...sizes))
    chunks[lightest]?.push(f)
    sizes[lightest] = (sizes[lightest] ?? 0) + f.source.length
  }
  const scanned = await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise<GuardSite[]>((resolve, reject) => {
          const job: ScanJob = { processGuardScan: true, sources: chunk, helpers }
          const worker = new Worker(fileURLToPath(import.meta.url), { workerData: job })
          worker.once('message', (sites: GuardSite[]) => {
            resolve(sites)
            void worker.terminate()
          })
          worker.once('error', reject)
        }),
    ),
  )
  return scanned.flat()
}

if (!isMainThread && (workerData as ScanJob | undefined)?.processGuardScan) {
  const job = workerData as ScanJob
  const helpers = new Set(job.helpers)
  parentPort?.postMessage(job.sources.flatMap((f) => scanGuards(f.file, f.source, helpers)))
}

/** The check over the repository at `root`. */
export async function checkProcessGuards(root: string): Promise<string[]> {
  const list = (await import(join(root, LIST_FILE))) as {
    PROCESS_GUARD_ALLOWLIST: readonly GuardEntry[]
    GUARD_HELPERS: readonly GuardHelper[]
  }
  const packages = serverPackages(root)
  const files = serverFiles(root, packages)
  const sources = scannedSources(files)
  const sites = await scanInWorkers(
    sources,
    list.GUARD_HELPERS.map((h) => h.name),
  )
  return [
    ...checkProcessGuardsInput({
      sources,
      entries: list.PROCESS_GUARD_ALLOWLIST,
      helpers: list.GUARD_HELPERS,
      sites,
    }),
    ...notServerReached(files, packages),
  ]
}

if (import.meta.main && isMainThread) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  if (process.argv.includes('--candidates')) {
    const list = (await import(join(root, LIST_FILE)).catch(() => ({ GUARD_HELPERS: [] }))) as {
      GUARD_HELPERS: readonly GuardHelper[]
    }
    const helpers = new Set(list.GUARD_HELPERS.map((h) => h.name))
    for (const { file, source } of scannedSources(serverFiles(root)))
      for (const site of scanGuards(file, source, helpers))
        console.log(`${site.file}:${site.line}\t${site.name}\t${site.shape}`)
  } else {
    const errors = await checkProcessGuards(root)
    for (const error of errors) console.error(error)
    // Since the process started, loading the compiler included.
    const ms = Math.round(performance.now())
    console.log(`Process guard check: ${errors.length} errors (${ms} ms)`)
    // Exit now: waiting for the scan workers to wind down adds a second and decides nothing.
    process.exit(errors.length ? 1 : 0)
  }
}
