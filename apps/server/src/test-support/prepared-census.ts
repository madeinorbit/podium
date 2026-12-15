/**
 * THE PER-CALL BUILDER CENSUS [POD-6147, server data design §3 rule 1].
 *
 * Finds every drizzle query that a repository builds when a method runs rather
 * than once per store. A query is BUILT where a chain starts on a drizzle
 * instance: `db.select(...)`, `.selectDistinct`, `.insert`, `.update`,
 * `.delete`, `.$count`, `.$with`/`.with`, or a raw `db.all/get/run/values(sql)`.
 * A start that sits inside the callback of `prepared(...)` or
 * `preparedFamily(...)` is a definition: it runs once per store (or once per
 * shape). Every other start runs on every call, and is what this reports.
 *
 * "A drizzle instance" is recognised by name, which is how every repository in
 * the set spells it: `db`, `tx`, `rootDb`, or a member access ending in `.db`
 * or `.rootDb` (`this.db`, `this.queries.rootDb`). A census by name is a census
 * of the convention, and the convention is uniform; the runtime half of the
 * guard (`store/prepared-guard.test.ts`) counts real preparations and catches
 * what a renamed handle would hide from this one.
 */

import ts from 'typescript'

/** One place a query is built per call. */
export interface PerCallBuilder {
  readonly file: string
  /** `Class.member`, or the enclosing function or variable name. */
  readonly member: string
  readonly line: number
  /** `select`, `insert`, `all`, ... */
  readonly method: string
}

const BUILDER_STARTS = new Set([
  'select',
  'selectDistinct',
  'insert',
  'update',
  'delete',
  '$count',
  '$with',
  'with',
])
const RAW_TERMINALS = new Set(['all', 'get', 'run', 'values'])
/**
 * The calls that make a query definition: a workspace definition (`prepared`,
 * `preparedFamily`), a global one (`preparedGlobal`) and a cross-workspace one
 * (`preparedAcross(entry, build)`, whose build is its second argument) [POD-6959 design 2.4].
 */
const DEFINERS = new Set(['prepared', 'preparedFamily', 'preparedGlobal', 'preparedAcross'])

/**
 * A two-form definition, `dialectPrepared<Values, Row>()({ sqlite, pg })` [POD-6995]:
 * the definition is the second call, and its build callbacks are the properties of
 * the object it takes.
 */
const TWO_FORM_DEFINER = 'dialectPrepared'

/** The definer a call is, or undefined: `prepared(…)`, or the second call of `dialectPrepared<…>()(…)`. */
function definerOf(call: ts.CallExpression): string | undefined {
  const callee = call.expression
  if (ts.isIdentifier(callee)) return DEFINERS.has(callee.text) ? callee.text : undefined
  if (
    ts.isCallExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === TWO_FORM_DEFINER
  ) {
    return TWO_FORM_DEFINER
  }
  return undefined
}

function isDrizzleHandle(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression)) {
    return expression.text === 'db' || expression.text === 'tx' || expression.text === 'rootDb'
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text === 'db' || expression.name.text === 'rootDb'
  }
  return false
}

/** Inside the build callback of `prepared(...)` / `preparedFamily(...)`, or a form of `dialectPrepared`? */
function insideDefinition(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (!ts.isArrowFunction(current) && !ts.isFunctionExpression(current)) continue
    // A form of a two-form definition: `{ sqlite: (db, t) => …, pg: … }`, its one argument.
    const form = current.parent
    if (
      form &&
      ts.isPropertyAssignment(form) &&
      form.initializer === current &&
      ts.isObjectLiteralExpression(form.parent) &&
      ts.isCallExpression(form.parent.parent) &&
      form.parent.parent.arguments[0] === form.parent &&
      definerOf(form.parent.parent) === TWO_FORM_DEFINER
    ) {
      return true
    }
    const call = current.parent
    if (!call || !ts.isCallExpression(call)) continue
    // The build callback: the first argument, or the second of `preparedAcross(entry, build)`.
    if (call.arguments[call.arguments.length - 1] !== current) continue
    const callee = call.expression
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined
    if (name !== undefined && DEFINERS.has(name)) return true
  }
  return false
}

function memberName(node: ts.Node): string {
  let member: string | undefined
  let owner: string | undefined
  for (let current = node.parent; current; current = current.parent) {
    if (
      member === undefined &&
      (ts.isMethodDeclaration(current) ||
        ts.isGetAccessorDeclaration(current) ||
        ts.isSetAccessorDeclaration(current) ||
        ts.isPropertyDeclaration(current) ||
        ts.isFunctionDeclaration(current) ||
        ts.isVariableDeclaration(current)) &&
      current.name !== undefined
    ) {
      member = current.name.getText()
    }
    if (member === undefined && ts.isConstructorDeclaration(current)) member = 'constructor'
    if (ts.isClassDeclaration(current) && current.name) {
      owner = current.name.text
      break
    }
  }
  return [owner, member ?? '<module>'].filter(Boolean).join('.')
}

/**
 * Is this identifier a declared name or a member name rather than a value
 * reference? A method named `move` does not call a top-level `move` helper.
 */
function isNamePosition(node: ts.Identifier): boolean {
  const parent = node.parent
  if (!parent) return false
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isModuleDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isParameter(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isBindingElement(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isImportClause(parent)) &&
    parent.name === node
  ) {
    return true
  }
  if (ts.isLabeledStatement(parent) && parent.label === node) return true
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true
  if (ts.isQualifiedName(parent) && parent.right === node) return true
  return false
}

/**
 * Top-level functions that only definitions call: `function sessionsWhere(db, where)`
 * shared by several `prepared(...)` callbacks builds its query inside each of
 * them, once. A helper called from another helper is one too, at any depth. A
 * helper with any reference outside a definition and the helper chain is not.
 */
function definitionHelpers(sourceFile: ts.SourceFile): Set<ts.Node> {
  const candidates = new Map<string, ts.Node>()
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      candidates.set(statement.name.text, statement)
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer
        if (
          ts.isIdentifier(declaration.name) &&
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        ) {
          candidates.set(declaration.name.text, init)
        }
      }
    }
  }
  const nameOfNode = new Map<ts.Node, string>()
  for (const [name, node] of candidates) nameOfNode.set(node, name)
  /** Candidates referenced directly inside a definition callback. */
  const direct = new Set<string>()
  /** Candidate name -> candidates its body references (outside a definition). */
  const contained = new Map<string, Set<string>>()
  /** Candidates referenced anywhere outside a definition and a candidate body. */
  const outside = new Set<string>()
  const ownerOf = (node: ts.Node): string | undefined => {
    for (let current = node.parent; current; current = current.parent) {
      const owner = nameOfNode.get(current)
      if (owner !== undefined) return owner
    }
    return undefined
  }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && candidates.has(node.text) && !isNamePosition(node)) {
      const name = node.text
      if (insideDefinition(node)) direct.add(name)
      else {
        const owner = ownerOf(node)
        if (owner === undefined) outside.add(name)
        else {
          let targets = contained.get(owner)
          if (!targets) {
            targets = new Set()
            contained.set(owner, targets)
          }
          targets.add(name)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  // A helper is reachable when a definition calls it or a reachable helper does.
  const reachable = new Set(direct)
  let grew = true
  while (grew) {
    grew = false
    for (const [owner, targets] of contained) {
      if (!reachable.has(owner)) continue
      for (const target of targets) {
        if (!reachable.has(target)) {
          reachable.add(target)
          grew = true
        }
      }
    }
  }
  // A reference inside a candidate that is not itself a helper is an outside one.
  const disqualified = new Set(outside)
  let changed = true
  while (changed) {
    changed = false
    for (const [owner, targets] of contained) {
      if (reachable.has(owner) && !disqualified.has(owner)) continue
      for (const target of targets) {
        if (!disqualified.has(target)) {
          disqualified.add(target)
          changed = true
        }
      }
    }
  }
  const helpers = new Set<ts.Node>()
  for (const [name, node] of candidates) {
    if (reachable.has(name) && !disqualified.has(name)) helpers.add(node)
  }
  return helpers
}

function insideHelper(node: ts.Node, helpers: Set<ts.Node>): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (helpers.has(current)) return true
  }
  return false
}

/** Every per-call builder in one source file. */
export function perCallBuilders(file: string, source: string): PerCallBuilder[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const helpers = definitionHelpers(sourceFile)
  const found: PerCallBuilder[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      const receiver = node.expression.expression
      const starts =
        isDrizzleHandle(receiver) &&
        (BUILDER_STARTS.has(method) || (RAW_TERMINALS.has(method) && node.arguments.length > 0))
      if (starts && !insideDefinition(node) && !insideHelper(node, helpers)) {
        found.push({
          file,
          member: memberName(node),
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          method,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

/** The repository sources the census covers, from a list of tracked paths. */
export function censusScope(paths: readonly string[]): string[] {
  return paths.filter(
    (path) =>
      path.endsWith('.ts') &&
      (path.startsWith('apps/server/src/store/') ||
        path.startsWith('packages/sync/src/adapters/sqlite/')) &&
      !path.includes('.test.') &&
      !path.includes('.type-test.') &&
      !path.includes('/executor/') &&
      !path.includes('/spike/') &&
      !path.endsWith('/test-support.ts'),
  )
}

/**
 * One `prepared(...)`, `preparedFamily(...)`, `preparedGlobal(...)`,
 * `preparedAcross(...)` or `dialectPrepared<…>()(...)` call in the source [POD-6148].
 */
export interface QueryDefinitionSite {
  readonly file: string
  /**
   * The name the query-plan audit keys allowlists and family shapes by:
   * `const name = prepared(...)` gives `name`, `{ name: prepared(...) }` gives
   * `name`, `this.writes.name ??= prepared(...)` gives `name`, with the enclosing
   * class or function in front when there is one (`IssuesRepository.upsert`).
   */
  readonly name: string
  readonly kind: 'prepared' | 'family'
  /**
   * First and last line of the call, 1-based, inclusive. A definition whose stack
   * names a line in this range is this one.
   */
  readonly startLine: number
  readonly endLine: number
}

function definitionName(call: ts.CallExpression): string {
  let own: string | undefined
  for (let current: ts.Node = call.parent; current && own === undefined; current = current.parent) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) own = current.name.text
    else if (ts.isPropertyAssignment(current)) own = current.name.getText()
    else if (ts.isBinaryExpression(current)) {
      own = ts.isPropertyAccessExpression(current.left)
        ? current.left.name.text
        : current.left.getText()
    } else if (!ts.isParenthesizedExpression(current) && !ts.isAsExpression(current)) break
  }
  let owner: string | undefined
  for (let current: ts.Node = call.parent; current; current = current.parent) {
    if (ts.isClassDeclaration(current) && current.name) {
      owner = current.name.text
      break
    }
    if (ts.isFunctionDeclaration(current) && current.name) {
      owner = current.name.text
      break
    }
  }
  return [owner, own ?? '<anonymous>'].filter(Boolean).join('.')
}

function isDefinerCall(node: ts.CallExpression): boolean {
  return definerOf(node) !== undefined
}

/** Every query definition in one source file, in source order. */
export function queryDefinitionSites(file: string, source: string): QueryDefinitionSite[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const found: QueryDefinitionSite[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isDefinerCall(node)) {
      found.push({
        file,
        name: definitionName(node),
        kind: definerOf(node) === 'preparedFamily' ? 'family' : 'prepared',
        startLine: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        endLine: sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

/**
 * THE RAW SQL CENSUS [POD-6227]: every statement handed to a database handle
 * outside the repositories, where neither the definition census above nor the
 * query-plan audit can see it.
 *
 * A raw statement is the one argument of a `.prepare(...)` call, of a `.query(...)`
 * call whose argument is SQL text, or of the sync worker's streaming
 * `iterate(db, sql)`. A literal (a string, or a template with no `${}`) is the
 * statement's text, whitespace folded; anything else is recorded as the source
 * of the expression that builds it, so a dynamic statement is censused too and
 * has to be explained by name.
 */
export interface RawSqlSite {
  readonly file: string
  readonly line: number
  /** The statement's text, whitespace folded, or the source of the expression that builds it. */
  readonly sql: string
  /** False when `sql` is an expression's source rather than the statement's text. */
  readonly literal: boolean
}

const SQL_TEXT = /^\s*(select|insert|update|delete|replace|with|pragma|vacuum)\b/i

const foldSql = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** The production sources the raw SQL census reads: the server and the sync package, minus tests. */
export function rawSqlScope(paths: readonly string[]): string[] {
  return paths.filter(
    (path) =>
      path.endsWith('.ts') &&
      (path.startsWith('apps/server/src/') || path.startsWith('packages/sync/src/')) &&
      !path.includes('.test.') &&
      !path.includes('.type-test.') &&
      !path.includes('/test-support/') &&
      !path.endsWith('/test-support.ts') &&
      !path.endsWith('.d.ts'),
  )
}

/** Every raw SQL statement in one source file, in source order. */
export function rawSqlSites(file: string, source: string): RawSqlSite[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const found: RawSqlSite[] = []
  const record = (node: ts.Node, argument: ts.Expression) => {
    const literal = ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)
    found.push({
      file,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      sql: literal ? foldSql(argument.text) : foldSql(argument.getText(sourceFile)),
      literal,
    })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const [first, second] = node.arguments
      if (ts.isPropertyAccessExpression(callee) && first) {
        const method = callee.name.text
        const text =
          ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)
            ? first.text
            : undefined
        // A statement prepare takes the SQL alone; other `prepare` methods take more.
        if (method === 'prepare' && node.arguments.length === 1) record(node, first)
        else if (method === 'query' && text !== undefined && SQL_TEXT.test(text))
          record(node, first)
      } else if (ts.isIdentifier(callee) && callee.text === 'iterate' && second) {
        record(node, second)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

/**
 * THE TABLE BINDING CENSUS [POD-6977, POD-6958 design §2.1 and contract C2 (1)].
 *
 * A query definition takes its tables from the store's binding,
 * `prepared((db, t) => … t.issues …)`, so the same source can be built on
 * another engine's tables. This finds every place a census file names a table
 * of a table module as a VALUE instead: a value import of a table (used in a
 * definition body, in a helper a definition calls, or anywhere else, since a
 * column read outside a definition can still be closed into one), or a
 * namespace import of a table module. A type-only import (`import type`, or a
 * `type` specifier, for `typeof issues.$inferSelect`) names no value and is
 * allowed.
 *
 * `tableModules` maps each table module, as a repository path, to the names of
 * the tables it exports. A relative specifier and a `@podium/<package>/<sub>`
 * specifier are resolved to repository paths by `resolve`.
 */
export interface DirectTableReference {
  readonly file: string
  readonly line: number
  /** The imported table, or `* as name` for a namespace import. */
  readonly table: string
  /** The table module it was imported from, as a repository path. */
  readonly module: string
}

export function directTableReferences(
  file: string,
  source: string,
  tableModules: ReadonlyMap<string, ReadonlySet<string>>,
  resolve: (from: string, specifier: string) => string | undefined,
): DirectTableReference[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const found: DirectTableReference[] = []
  const lineOf = (node: ts.Node) =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1
  for (const statement of sourceFile.statements) {
    const isImport = ts.isImportDeclaration(statement)
    const isReexport = ts.isExportDeclaration(statement)
    if (!isImport && !isReexport) continue
    const specifier = statement.moduleSpecifier
    if (!specifier || !ts.isStringLiteral(specifier)) continue
    const module = resolve(file, specifier.text)
    const tables = module === undefined ? undefined : tableModules.get(module)
    if (module === undefined || tables === undefined) continue
    if (isImport) {
      const clause = statement.importClause
      if (!clause || clause.isTypeOnly) continue
      const bindings = clause.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) {
        found.push({ file, line: lineOf(bindings), table: `* as ${bindings.name.text}`, module })
        continue
      }
      if (!bindings) continue
      for (const element of bindings.elements) {
        const name = (element.propertyName ?? element.name).text
        if (!element.isTypeOnly && tables.has(name)) {
          found.push({ file, line: lineOf(element), table: name, module })
        }
      }
    } else if (!statement.isTypeOnly) {
      const clause = statement.exportClause
      if (!clause) {
        found.push({ file, line: lineOf(statement), table: '*', module })
        continue
      }
      if (!ts.isNamedExports(clause)) continue
      for (const element of clause.elements) {
        const name = (element.propertyName ?? element.name).text
        if (!element.isTypeOnly && tables.has(name)) {
          found.push({ file, line: lineOf(element), table: name, module })
        }
      }
    }
  }
  return found
}
