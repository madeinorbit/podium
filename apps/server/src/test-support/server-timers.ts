/** Source census, never imported by the server. Names survive line moves. */
import ts from 'typescript'

export interface ServerTimer {
  file: string
  name: string
  repeating: boolean
  line: number
}
const functionLike = (node: ts.Node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node)
function functionName(node: ts.Node): string | undefined {
  if (ts.isConstructorDeclaration(node)) return 'constructor'
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node)) &&
    node.name
  )
    return node.name.getText()
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const p = node.parent
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      return p.left.getText()
    if (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p))
      return p.name.getText()
  }
  return undefined
}
function owner(node: ts.Node): string {
  const names: string[] = []
  for (let p = node.parent; p; p = p.parent) {
    const name = functionName(p)
    if (name) names.unshift(name)
    if (ts.isClassDeclaration(p) && p.name) names.unshift(p.name.text)
  }
  return names.join('.') || 'module'
}
const called = (node: ts.CallExpression) =>
  ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.getText()
      : undefined
/** `runOutsideLogContext(() => setInterval(…))` (POD-8104): the timer is still its handle's. */
const outsideLogContext = (node: ts.Node) =>
  ts.isArrowFunction(node) &&
  ts.isCallExpression(node.parent) &&
  called(node.parent) === 'runOutsideLogContext'
const visit = (node: ts.Node, fn: (node: ts.Node) => void) => {
  fn(node)
  ts.forEachChild(node, (child) => visit(child, fn))
}

export function serverTimers(file: string, text: string): ServerTimer[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const edges = new Map<string, Set<string>>()
  const functions = new Map<string, string[]>()
  visit(source, (node) => {
    const name = functionName(node)
    if (name) {
      const full = `${owner(node)}.${name}`.replace(/^module\./, '')
      functions.set(name, [...(functions.get(name) ?? []), full])
    }
    if (ts.isCallExpression(node)) {
      const name = called(node)
      if (name) {
        const from = owner(node)
        const next = edges.get(from) ?? new Set()
        next.add(name)
        edges.set(from, next)
      }
    }
  })
  function reaches(calls: Iterable<string>, target: string, seen = new Set<string>()): boolean {
    for (const call of calls)
      for (const candidate of functions.get(call) ?? []) {
        if (candidate === target) return true
        if (seen.has(candidate)) continue
        seen.add(candidate)
        if (reaches(edges.get(candidate) ?? [], target, seen)) return true
      }
    return false
  }
  const timers: ServerTimer[] = []
  visit(source, (node) => {
    if (!ts.isCallExpression(node)) return
    const name = called(node)
    if (name !== 'setInterval' && name !== 'setTimeout') return
    const scope = owner(node)
    let target = ''
    for (let p: ts.Node = node; p && (!functionLike(p) || outsideLogContext(p)); p = p.parent) {
      if (ts.isVariableDeclaration(p)) {
        target = p.name.getText()
        break
      }
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        target = p.left.getText()
        break
      }
    }
    const callback = node.arguments[0]
    const calls: string[] = []
    if (callback)
      visit(callback, (child) => {
        if (ts.isCallExpression(child) && called(child)) calls.push(called(child)!)
      })
    if (callback && ts.isIdentifier(callback)) calls.push(callback.text)
    // Callback-forwarding adapters are censused too: injected clocks must not hide a loop.
    const forwarded =
      callback && ts.isIdentifier(callback) && /^(fn|run|callback)$/.test(callback.text)
    timers.push({
      file,
      name: `${scope}:${target || name}`,
      repeating: name === 'setInterval' || !!forwarded || reaches(calls, scope),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    })
  })
  return timers
}
