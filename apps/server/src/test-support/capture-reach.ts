/**
 * WHO COMMITS A CAPTURED WRITE (POD-9189). A write of a row a synced record reads captures a
 * change, and a transaction that does not drain it into the change log is refused at commit. So
 * whoever runs such a write must run it in a change-log commit. A repository shows that in one of
 * two ways:
 *
 *   - THE HOOK: the write runs through the repository's `ChangeLogCommit`
 *     (`store/change-log-commit.ts`), which joins an open commit or opens one. Any caller is safe.
 *   - THE SCOPE: the method takes a `WriteScope`, which only a commit mints. A caller without a
 *     commit does not compile.
 *
 * A method with neither looks like any other write, and works in every test whose store has no
 * change log attached, then is refused in production: the copy of older chat items stopped that
 * way. {@link openCapturedWrites} finds those methods in one file's source.
 *
 * It reads syntax, one file at a time: a captured definition used in a function's body, or a call
 * of a function already found open, outside a hook's argument. A write reached some other way
 * (an exported definition) is reported under the definition's own name.
 */

import ts from 'typescript'

export interface OpenCapturedWrite {
  /** The method or function a caller outside the file can call. */
  readonly name: string
  /** What it reaches: captured definitions, or open functions of the same file. */
  readonly through: readonly string[]
}

/** The calls whose arguments run inside a change-log commit. */
const HOOK_CALL =
  /(^|\.)(throughChangeLog|inChangeLogTransaction|sessionRecordWrite|messageWindowWrite|compare)$/
/** A hook tested for being installed: `hook ? hook(write) : write()`. */
const HOOK_TEST = /(^|\.)sessionRecordWrite$/

interface Unit {
  readonly name: string
  readonly parameters: readonly ts.ParameterDeclaration[]
  readonly body: ts.Node
  readonly outside: boolean
}

const has = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)

/** The functions of the file a write can be in: class methods, arrow members and functions. */
function unitsOf(source: ts.SourceFile): Unit[] {
  const units: Unit[] = []
  const add = (
    name: string,
    fn: ts.FunctionLikeDeclaration | ts.ConstructorDeclaration,
    outside: boolean,
  ) => {
    if (fn.body) units.push({ name, parameters: [...fn.parameters], body: fn.body, outside })
  }
  const isFunction = (
    node: ts.Node | undefined,
  ): node is ts.ArrowFunction | ts.FunctionExpression =>
    node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
  for (const statement of source.statements) {
    const exported = has(statement, ts.SyntaxKind.ExportKeyword)
    if (ts.isFunctionDeclaration(statement) && statement.name)
      add(statement.name.text, statement, exported)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (isFunction(declaration.initializer))
          add(declaration.name.getText(source), declaration.initializer, exported)
    if (!ts.isClassDeclaration(statement)) continue
    for (const member of statement.members) {
      const outside =
        !has(member, ts.SyntaxKind.PrivateKeyword) && !has(member, ts.SyntaxKind.ProtectedKeyword)
      if (ts.isMethodDeclaration(member)) add(member.name.getText(source), member, outside)
      if (ts.isConstructorDeclaration(member)) add('constructor', member, outside)
      if (ts.isPropertyDeclaration(member) && isFunction(member.initializer))
        add(member.name.getText(source), member.initializer, outside)
    }
  }
  return units
}

/**
 * The functions of `source` a caller can reach a captured write through without a commit.
 * `captured`: the names of the file's definitions that capture.
 */
export function openCapturedWrites(
  file: string,
  text: string,
  captured: ReadonlySet<string>,
): OpenCapturedWrite[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const units = unitsOf(source)
  const each = (node: ts.Node, visit: (node: ts.Node) => void): void => {
    visit(node)
    ts.forEachChild(node, (child) => each(child, visit))
  }

  // A function that runs its own function parameter inside a hook is a hook to its callers.
  const wrappers = new Set<string>()
  const isHook = (call: ts.CallExpression): boolean => {
    const callee = call.expression.getText(source).replace(/\?$/, '')
    return HOOK_CALL.test(callee) || wrappers.has(callee.replace(/^this\./, ''))
  }
  const names = (node: ts.Node, wanted: ReadonlySet<string>): boolean => {
    let found = false
    each(node, (child) => {
      if (ts.isIdentifier(child) && wanted.has(child.text)) found = true
    })
    return found
  }
  for (let before = -1; before !== wrappers.size; ) {
    before = wrappers.size
    for (const unit of units) {
      const work = new Set(
        unit.parameters
          .filter((parameter) => /=>/.test(parameter.type?.getText(source) ?? ''))
          .map((parameter) => parameter.name.getText(source)),
      )
      if (work.size === 0) continue
      each(unit.body, (node) => {
        if (
          ts.isCallExpression(node) &&
          isHook(node) &&
          node.arguments.some((argument) => names(argument, work))
        )
          wrappers.add(unit.name)
      })
    }
  }

  const committed = (node: ts.Node, within: ts.Node): boolean => {
    for (let at = node; at !== within && at.parent; at = at.parent) {
      const { parent } = at
      if (ts.isCallExpression(parent) && parent.expression !== at && isHook(parent)) return true
      if (
        ts.isConditionalExpression(parent) &&
        parent.whenFalse === at &&
        HOOK_TEST.test(parent.condition.getText(source))
      )
        return true
    }
    return false
  }

  const open = new Map<string, Set<string>>()
  const scoped = (unit: Unit): boolean =>
    unit.parameters.some((parameter) =>
      /\bWriteScope\b/.test(parameter.type?.getText(source) ?? ''),
    )
  for (let changed = true; changed; ) {
    changed = false
    for (const unit of units) {
      if (scoped(unit)) continue
      each(unit.body, (node) => {
        if (!ts.isIdentifier(node)) return
        const { parent } = node
        const member = ts.isPropertyAccessExpression(parent) && parent.name === node
        const through =
          !member && captured.has(node.text)
            ? node.text
            : member && parent.expression.kind === ts.SyntaxKind.ThisKeyword && open.has(node.text)
              ? `this.${node.text}`
              : !member && ts.isCallExpression(parent) && open.has(node.text)
                ? node.text
                : undefined
        if (through === undefined || committed(node, unit.body)) return
        const reached = open.get(unit.name) ?? new Set()
        if (reached.has(through)) return
        open.set(unit.name, reached.add(through))
        changed = true
      })
    }
  }

  const exportedDefinitions = source.statements
    .filter(ts.isVariableStatement)
    .filter((statement) => has(statement, ts.SyntaxKind.ExportKeyword))
    .flatMap((statement) => statement.declarationList.declarations)
    .map((declaration) => declaration.name.getText(source))
    .filter((name) => captured.has(name))
  return [
    ...units
      .filter((unit) => unit.outside && open.has(unit.name))
      .map((unit) => ({ name: unit.name, through: [...(open.get(unit.name) ?? [])] })),
    ...exportedDefinitions.map((name) => ({ name, through: [name] })),
  ]
}
