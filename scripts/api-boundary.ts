/**
 * WHAT A REQUEST MAY IMPORT (POD-8185; design "API without session objects", POD-8105, section
 * 3.3 items 1 to 3). Run by `scripts/check-boundaries.ts` (`bun run lint:boundaries`) and on
 * its own by `bun run lint:api-boundary`, which the lean gate runs.
 *
 * A process with only the `api` role never holds a workspace's session objects. Four rules make
 * the code that serves its requests unable to reach them, each against its own allowlist in
 * `scripts/api-boundary-allowlist.ts` (a ratchet: an entry no violation matches fails too):
 *
 * 1. `api-live-reach`. The import graph is walked TRANSITIVELY from the ROOTS: the services a
 *    request reaches (`api-services.ts`), the data composition (`workspace-composition.ts`),
 *    the tRPC router (`router.ts`), and every file under `gateway/` (what stays there must not
 *    reach `live/` either; its live parts moved to `live/gateway/`). An edge from a reached file
 *    into `live/` fails, TYPE IMPORTS INCLUDED: a type names a live object a request could be
 *    handed. The walk does not go into `live/`. A per-file rule would let a re-export through
 *    an allowed directory pass in one hop; this one follows it.
 * 2. `api-computed-import`. A reached file may not `import(x)` or `require(x)` with anything but
 *    a string: the walk cannot follow it, so it could load `live/` unseen. No allowlist.
 * 3. `api-module-state`. A top-level `let`, `new Map(` or `new Set(` in a reached file is shared
 *    by every request of the process, whatever its workspace, and no import check sees it.
 *    Each one is an allowlist entry with its reason. A CONSTANT lookup table is not state and
 *    is not listed: a `Map`/`Set` declared `ReadonlyMap`/`ReadonlySet`, or one built from a
 *    non-empty argument that is not exported and that its file never calls `add`, `set`,
 *    `delete` or `clear` on.
 * 4. `api-event-bus`. No constructor of a member of `ApiServices` (its members' interface,
 *    `ApiServiceMembers`) takes an `EventBus`, as a
 *    parameter or as a property of its parameter's declared type: a listener that must hear an
 *    api process's change hears it from the change log in the machine process.
 *
 * The parse is the TypeScript AST, not the regex of `architecture-manifest.ts`: it sees every
 * `import`, `export … from`, `import('…')`, `require('…')` and `import('…').T` type. Rule 4 is
 * syntactic (no type checker): a member's type is resolved through the imports of
 * `api-services.ts` to its class; a member that resolves to nothing it can read fails, so the
 * rule cannot go blind.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import {
  API_EVENT_BUS_ALLOWLIST,
  API_LIVE_REACH_ALLOWLIST,
  API_MODULE_STATE_ALLOWLIST,
} from './api-boundary-allowlist'

export const SERVER_SRC = 'apps/server/src/'
export const LIVE_DIR = `${SERVER_SRC}live/`
export const GATEWAY_DIR = `${SERVER_SRC}gateway/`
export const API_SERVICES_FILE = `${SERVER_SRC}api-services.ts`

/** The fixed roots; every non-test file under `gateway/` is a root too. */
export const API_ROOTS: readonly string[] = [
  API_SERVICES_FILE,
  `${SERVER_SRC}workspace-composition.ts`,
  `${SERVER_SRC}router.ts`,
]

export const API_LIVE_REACH_RULE = 'api-live-reach'
export const API_COMPUTED_IMPORT_RULE = 'api-computed-import'
export const API_MODULE_STATE_RULE = 'api-module-state'
export const API_EVENT_BUS_RULE = 'api-event-bus'

export interface ApiBoundaryViolation {
  readonly rule: string
  /** Repository-relative. */
  readonly file: string
  /** The allowlist key: the live file for rule 1, the name for rules 3 and 4. */
  readonly key: string
  readonly message: string
}

/**
 * How the check reads the tree. Tests overlay files (a planted fixture) on the real tree:
 * a path in `overlay` reads as its text, whether or not the file exists.
 */
export interface SourceTree {
  read(file: string): string | null
}

export function repositoryTree(
  repoRoot: string,
  overlay: ReadonlyMap<string, string> = new Map(),
): SourceTree {
  return {
    read(file) {
      const planted = overlay.get(file)
      if (planted !== undefined) return planted
      try {
        return readFileSync(join(repoRoot, file), 'utf8')
      } catch {
        return null
      }
    },
  }
}

/** Test code: a test, a bench, test support, fixtures, or a `…-test-…` helper beside them. */
const isTestFile = (file: string): boolean =>
  /\.(test|spec|bench)\.tsx?$/.test(file) ||
  /(^|\/)(test-support|fixtures)\//.test(file) ||
  /-test-[^/]*\.tsx?$/.test(file)

/** Every non-test source file under `gateway/` (real files; an overlay adds none here). */
export function gatewayRoots(repoRoot: string): string[] {
  const dir = join(repoRoot, GATEWAY_DIR)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => /\.tsx?$/.test(name) && !name.endsWith('.d.ts'))
    .map((name) => `${GATEWAY_DIR}${name}`)
    .filter((file) => !isTestFile(file))
    .sort()
}

interface ModuleRef {
  /** Null: a computed specifier. */
  readonly specifier: string | null
  readonly line: number
}

function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
}

const lineOf = (sf: ts.SourceFile, node: ts.Node): number =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

/** Every module a file names, type-only ones included, and every computed one. */
export function moduleRefs(sf: ts.SourceFile): ModuleRef[] {
  const refs: ModuleRef[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      refs.push({ specifier: node.moduleSpecifier.text, line: lineOf(sf, node) })
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      refs.push({ specifier: node.moduleReference.expression.text, line: lineOf(sf, node) })
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const argument = node.arguments[0]
      const literal =
        argument !== undefined &&
        (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
      refs.push({ specifier: literal ? argument.text : null, line: lineOf(sf, node) })
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      refs.push({ specifier: node.argument.literal.text, line: lineOf(sf, node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return refs
}

/** A relative specifier resolved to a repository-relative `.ts`/`.tsx` file, or null. */
export function resolveRelative(tree: SourceTree, from: string, specifier: string): string | null {
  const base = relative('/', resolve('/', dirname(from), specifier))
    .split(sep)
    .join('/')
  const stem = base.endsWith('.js') ? base.slice(0, -3) : base
  for (const candidate of [stem, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`]) {
    if (!candidate.endsWith('.ts') && !candidate.endsWith('.tsx')) continue
    if (tree.read(candidate) !== null) return candidate
  }
  return null
}

/** What the walk from the roots found. */
export interface ApiReach {
  /** Every reached file outside `live/`, with the file that first reached it (null: a root). */
  readonly reached: ReadonlyMap<string, string | null>
  /** Edges from a reached file into `live/`. */
  readonly liveEdges: readonly { from: string; to: string; line: number }[]
  readonly computed: readonly { file: string; line: number }[]
  readonly unresolved: readonly { file: string; specifier: string; line: number }[]
  readonly missingRoots: readonly string[]
  /** The parsed reached files. */
  readonly parsed: ReadonlyMap<string, ts.SourceFile>
}

export function walkApiReach(tree: SourceTree, roots: readonly string[]): ApiReach {
  const reached = new Map<string, string | null>()
  const parsed = new Map<string, ts.SourceFile>()
  const liveEdges: { from: string; to: string; line: number }[] = []
  const computed: { file: string; line: number }[] = []
  const unresolved: { file: string; specifier: string; line: number }[] = []
  const missingRoots: string[] = []
  const queue: string[] = []
  for (const root of roots) {
    if (tree.read(root) === null) {
      missingRoots.push(root)
      continue
    }
    if (!reached.has(root)) {
      reached.set(root, null)
      queue.push(root)
    }
  }
  while (queue.length > 0) {
    const file = queue.shift() as string
    const source = tree.read(file)
    if (source === null) continue
    const sf = parse(file, source)
    parsed.set(file, sf)
    for (const ref of moduleRefs(sf)) {
      if (ref.specifier === null) {
        computed.push({ file, line: ref.line })
        continue
      }
      if (!ref.specifier.startsWith('.')) continue
      const target = resolveRelative(tree, file, ref.specifier)
      if (target === null) {
        unresolved.push({ file, specifier: ref.specifier, line: ref.line })
        continue
      }
      if (target.startsWith(LIVE_DIR)) {
        liveEdges.push({ from: file, to: target, line: ref.line })
        continue
      }
      if (!reached.has(target)) {
        reached.set(target, file)
        queue.push(target)
      }
    }
  }
  return { reached, liveEdges, computed, unresolved, missingRoots, parsed }
}

const rel = (file: string): string =>
  file.startsWith(SERVER_SRC) ? file.slice(SERVER_SRC.length) : file

/** The chain of first reaches from a root to `file`. */
export function chainTo(reach: ApiReach, file: string): string[] {
  const chain: string[] = []
  for (let at: string | null | undefined = file; at; at = reach.reached.get(at)) {
    chain.unshift(rel(at))
    if (chain.length > 64) break
  }
  return chain
}

/** Rules 1 and 2. */
export function checkApiImports(reach: ApiReach): ApiBoundaryViolation[] {
  const violations: ApiBoundaryViolation[] = []
  for (const root of reach.missingRoots) {
    violations.push({
      rule: API_LIVE_REACH_RULE,
      file: root,
      key: '(missing root)',
      message: `${root}: a root of the api import walk does not exist, so the walk is vacuously green. Create it or change API_ROOTS (scripts/api-boundary.ts).`,
    })
  }
  for (const edge of reach.liveEdges) {
    violations.push({
      rule: API_LIVE_REACH_RULE,
      file: edge.from,
      key: rel(edge.to),
      message: `${edge.from}:${edge.line} reaches ${rel(edge.to)} under live/: ${[...chainTo(reach, edge.from), rel(edge.to)].join(' -> ')}. A process with only the api role must not load the live part (type imports included). Read the row, create a machine command or ask a machine query instead (docs/agents/server-data.md, "What a request may import").`,
    })
  }
  for (const site of reach.computed) {
    violations.push({
      rule: API_COMPUTED_IMPORT_RULE,
      file: site.file,
      key: `line ${site.line}`,
      message: `${site.file}:${site.line}: a computed import(x) or require(x) in a file reached from the api roots (${chainTo(reach, site.file).join(' -> ')}). The walk cannot follow it, so it could load live/ unseen. Import a literal path.`,
    })
  }
  for (const site of reach.unresolved) {
    violations.push({
      rule: API_LIVE_REACH_RULE,
      file: site.file,
      key: `unresolved ${site.specifier}`,
      message: `${site.file}:${site.line}: '${site.specifier}' resolves to no file, which truncates the api import walk. Fix the import.`,
    })
  }
  return violations
}

/** One top-level `let`, `new Map(` or `new Set(` of a reached file. */
export interface ModuleStateSite {
  readonly file: string
  readonly name: string
  readonly kind: 'let' | 'Map' | 'Set'
  readonly line: number
}

function stateKindOf(initializer: ts.Expression | undefined): 'Map' | 'Set' | null {
  let expression = initializer
  while (
    expression !== undefined &&
    (ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression) ||
      ts.isParenthesizedExpression(expression) ||
      ts.isNonNullExpression(expression))
  ) {
    expression = expression.expression
  }
  if (expression === undefined || !ts.isNewExpression(expression)) return null
  const callee = expression.expression
  if (ts.isIdentifier(callee) && (callee.text === 'Map' || callee.text === 'Set')) {
    return callee.text
  }
  return null
}

/**
 * Whether a top-level `Map`/`Set` is a constant lookup table rather than state: declared
 * read-only, or built from a non-empty argument, not exported, and never changed in its file.
 */
function isConstantTable(
  sf: ts.SourceFile,
  statement: ts.VariableStatement,
  declaration: ts.VariableDeclaration,
  name: string,
): boolean {
  const annotation = declaration.type
  if (
    annotation !== undefined &&
    ts.isTypeReferenceNode(annotation) &&
    ts.isIdentifier(annotation.typeName) &&
    (annotation.typeName.text === 'ReadonlySet' || annotation.typeName.text === 'ReadonlyMap')
  ) {
    return true
  }
  const exported = statement.modifiers?.some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  )
  if (exported) return false
  let initializer = declaration.initializer
  while (
    initializer !== undefined &&
    (ts.isAsExpression(initializer) || ts.isSatisfiesExpression(initializer))
  ) {
    initializer = initializer.expression
  }
  if (
    initializer === undefined ||
    !ts.isNewExpression(initializer) ||
    (initializer.arguments?.length ?? 0) === 0
  ) {
    return false
  }
  const changed = new RegExp(`\\b${name}\\s*\\.\\s*(?:add|set|delete|clear)\\s*\\(`)
  return !changed.test(sf.text)
}

export function moduleStateSites(file: string, sf: ts.SourceFile): ModuleStateSite[] {
  const sites: ModuleStateSite[] = []
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue
    const isLet = (statement.declarationList.flags & ts.NodeFlags.Let) !== 0
    for (const declaration of statement.declarationList.declarations) {
      const names = ts.isIdentifier(declaration.name)
        ? [declaration.name.text]
        : declaration.name.elements.flatMap((element) =>
            ts.isBindingElement(element) && ts.isIdentifier(element.name)
              ? [element.name.text]
              : [],
          )
      const line = lineOf(sf, declaration)
      if (isLet) {
        for (const name of names) sites.push({ file, name, kind: 'let', line })
        continue
      }
      const kind = stateKindOf(declaration.initializer)
      if (kind === null) continue
      for (const name of names) {
        if (!isConstantTable(sf, statement, declaration, name))
          sites.push({ file, name, kind, line })
      }
    }
  }
  return sites
}

/** Rule 3. */
export function checkApiModuleState(reach: ApiReach): ApiBoundaryViolation[] {
  const violations: ApiBoundaryViolation[] = []
  for (const [file, sf] of reach.parsed) {
    for (const site of moduleStateSites(file, sf)) {
      violations.push({
        rule: API_MODULE_STATE_RULE,
        file,
        key: site.name,
        message: `${file}:${site.line}: top-level ${site.kind === 'let' ? '`let`' : `\`new ${site.kind}(\``} '${site.name}' in a file reached from the api roots (${chainTo(reach, file).join(' -> ')}). It is shared by every request of the process, whatever its workspace, and holds what the database should. Keep it in the database or in a composition; if it is per process by nature, add an entry with its reason to API_MODULE_STATE_ALLOWLIST (scripts/api-boundary-allowlist.ts).`,
      })
    }
  }
  return violations
}

// ---------------------------------------------------------------------------
// Rule 4: no EventBus in a constructor of an ApiServices member.
// ---------------------------------------------------------------------------

const EVENT_BUS_HOME = `${SERVER_SRC}modules/bus.ts`

/** Where a name used in `file` is declared: its own file, or the file an import names. */
interface Declared {
  readonly file: string
  readonly name: string
}

function importedNames(tree: SourceTree, file: string, sf: ts.SourceFile): Map<string, Declared> {
  const names = new Map<string, Declared>()
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue
    }
    const specifier = statement.moduleSpecifier.text
    if (!specifier.startsWith('.')) continue
    const target = resolveRelative(tree, file, specifier)
    const bindings = statement.importClause?.namedBindings
    if (target === null || bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      names.set(element.name.text, {
        file: target,
        name: (element.propertyName ?? element.name).text,
      })
    }
  }
  return names
}

/**
 * The names `file` imports from a workspace package (`@podium/…`). A package never imports the
 * server, so a type it declares cannot take the server's `EventBus`.
 */
function packageImportedNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue
    }
    if (!statement.moduleSpecifier.text.startsWith('@podium/')) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) names.add(element.name.text)
  }
  return names
}

type TypeDeclaration = ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration

/** The class, interface or type alias `name` of `file`, following `export … from`. */
function findDeclaration(
  tree: SourceTree,
  file: string,
  name: string,
  depth = 0,
): { file: string; sf: ts.SourceFile; node: TypeDeclaration } | null {
  if (depth > 8) return null
  const source = tree.read(file)
  if (source === null) return null
  const sf = parse(file, source)
  for (const statement of sf.statements) {
    if (
      (ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name?.text === name
    ) {
      return { file, sf, node: statement }
    }
  }
  for (const statement of sf.statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.moduleSpecifier === undefined ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue
    }
    const target = resolveRelative(tree, file, statement.moduleSpecifier.text)
    if (target === null) continue
    const clause = statement.exportClause
    if (clause === undefined) {
      const found = findDeclaration(tree, target, name, depth + 1)
      if (found) return found
      continue
    }
    if (!ts.isNamedExports(clause)) continue
    for (const element of clause.elements) {
      if (element.name.text === name) {
        return findDeclaration(tree, target, (element.propertyName ?? element.name).text, depth + 1)
      }
    }
  }
  // Imported into this file and used here under the same name.
  const imported = importedNames(tree, file, sf).get(name)
  if (imported) return findDeclaration(tree, imported.file, imported.name, depth + 1)
  return null
}

/** The type names a type node refers to, as written (`A`, `B` of `Pick<A, 'x'> & B`). */
function referencedNames(node: ts.Node | undefined): string[] {
  const names: string[] = []
  const visit = (child: ts.Node): void => {
    if (ts.isTypeReferenceNode(child)) {
      const name = child.typeName
      names.push(ts.isIdentifier(name) ? name.text : name.right.text)
    }
    ts.forEachChild(child, visit)
  }
  if (node) visit(node)
  return names
}

/** Whether `name`, as used in `file`, is the server's `EventBus`. */
function isEventBus(tree: SourceTree, file: string, sf: ts.SourceFile, name: string): boolean {
  const imported = importedNames(tree, file, sf).get(name)
  if (imported) return imported.file === EVENT_BUS_HOME && imported.name === 'EventBus'
  return file === EVENT_BUS_HOME && name === 'EventBus'
}

/**
 * Whether a constructor parameter's type names `EventBus`: directly, or as the type of a
 * property of the declared type it names (one level: `deps: SettingsDeps` with `bus: EventBus`).
 */
function parameterTakesBus(
  tree: SourceTree,
  file: string,
  sf: ts.SourceFile,
  type: ts.TypeNode | undefined,
): boolean {
  if (type === undefined) return false
  const direct = referencedNames(type)
  if (direct.some((name) => isEventBus(tree, file, sf, name))) return true
  // An inline object type: its members' types.
  if (ts.isTypeLiteralNode(type)) return false
  for (const name of direct) {
    const imported = importedNames(tree, file, sf).get(name)
    const found = findDeclaration(tree, imported?.file ?? file, imported?.name ?? name)
    if (found === null || ts.isClassDeclaration(found.node)) continue
    const members = ts.isInterfaceDeclaration(found.node)
      ? found.node.members
      : ts.isTypeLiteralNode(found.node.type)
        ? found.node.type.members
        : []
    for (const member of members) {
      if (!ts.isPropertySignature(member)) continue
      const names = referencedNames(member.type)
      if (names.some((inner) => isEventBus(tree, found.file, found.sf, inner))) return true
    }
  }
  return false
}

/** Rule 4. A member whose type resolves to no class or interface it can read fails too. */
export function checkApiEventBus(tree: SourceTree): ApiBoundaryViolation[] {
  const source = tree.read(API_SERVICES_FILE)
  if (source === null) return []
  const sf = parse(API_SERVICES_FILE, source)
  const services = sf.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === 'ApiServiceMembers',
  )
  if (services === undefined) {
    return [
      {
        rule: API_EVENT_BUS_RULE,
        file: API_SERVICES_FILE,
        key: '(no ApiServiceMembers)',
        message: `${API_SERVICES_FILE} declares no interface ApiServiceMembers (the members of ApiServices), so the EventBus rule checks nothing.`,
      },
    ]
  }
  const imports = importedNames(tree, API_SERVICES_FILE, sf)
  const fromPackages = packageImportedNames(sf)
  const violations: ApiBoundaryViolation[] = []
  for (const member of services.members) {
    if (!ts.isPropertySignature(member) || member.name === undefined) continue
    const memberName = member.name.getText(sf)
    for (const typeName of referencedNames(member.type)) {
      if (['Pick', 'Omit', 'Readonly', 'Partial'].includes(typeName)) continue
      // A workspace package's type: packages never import the server (no EventBus there).
      if (fromPackages.has(typeName)) continue
      const at = imports.get(typeName)
      const found = findDeclaration(tree, at?.file ?? API_SERVICES_FILE, at?.name ?? typeName)
      if (found === null) {
        violations.push({
          rule: API_EVENT_BUS_RULE,
          file: API_SERVICES_FILE,
          key: memberName,
          message: `${API_SERVICES_FILE}: the type '${typeName}' of ApiServices.${memberName} resolves to no class or interface the EventBus rule can read. Import it by a relative path from the file that declares it.`,
        })
        continue
      }
      if (!ts.isClassDeclaration(found.node)) continue
      for (const element of found.node.members) {
        if (!ts.isConstructorDeclaration(element)) continue
        for (const parameter of element.parameters) {
          if (!parameterTakesBus(tree, found.file, found.sf, parameter.type)) continue
          violations.push({
            rule: API_EVENT_BUS_RULE,
            file: found.file,
            key: memberName,
            message: `${found.file}: the constructor of ${typeName} (ApiServices.${memberName}) takes an EventBus in '${parameter.name.getText(found.sf)}'. An api process has no listener on its bus; a listener that must hear this change hears it from the change log in the machine process (design POD-8105, 3.1).`,
          })
        }
      }
    }
  }
  return violations
}

// ---------------------------------------------------------------------------
// The allowlists, as a ratchet.
// ---------------------------------------------------------------------------

export interface ApiBoundaryResult {
  readonly errors: readonly ApiBoundaryViolation[]
  /** Allowlist entries that match no violation: they fail too. */
  readonly stale: readonly string[]
  readonly allowlisted: number
  readonly reached: number
}

/** `from|to` for rule 1, `file|name` for rule 3, `member` for rule 4. */
function allowKey(violation: ApiBoundaryViolation): string | null {
  switch (violation.rule) {
    case API_LIVE_REACH_RULE:
      return `${rel(violation.file)}|${violation.key}`
    case API_MODULE_STATE_RULE:
      return `${rel(violation.file)}|${violation.key}`
    case API_EVENT_BUS_RULE:
      return violation.key
    default:
      return null
  }
}

export interface ApiBoundaryAllowlists {
  readonly liveReach: readonly { from: string; to: string }[]
  readonly moduleState: readonly { file: string; name: string }[]
  readonly eventBus: readonly { member: string }[]
}

export const API_BOUNDARY_ALLOWLISTS: ApiBoundaryAllowlists = {
  liveReach: API_LIVE_REACH_ALLOWLIST,
  moduleState: API_MODULE_STATE_ALLOWLIST,
  eventBus: API_EVENT_BUS_ALLOWLIST,
}

export function runApiBoundary(
  repoRoot: string,
  options: {
    overlay?: ReadonlyMap<string, string>
    allowlists?: ApiBoundaryAllowlists
    /** Extra roots, for a test's planted fixture. */
    extraRoots?: readonly string[]
  } = {},
): ApiBoundaryResult {
  const tree = repositoryTree(repoRoot, options.overlay)
  const reach = walkApiReach(tree, [
    ...API_ROOTS,
    ...gatewayRoots(repoRoot),
    ...(options.extraRoots ?? []),
  ])
  const violations = [
    ...checkApiImports(reach),
    ...checkApiModuleState(reach),
    ...checkApiEventBus(tree),
  ]
  const lists = options.allowlists ?? API_BOUNDARY_ALLOWLISTS
  const allowed = new Map<string, number>()
  const note = (rule: string, key: string): void => {
    allowed.set(`${rule}#${key}`, 0)
  }
  for (const entry of lists.liveReach) note(API_LIVE_REACH_RULE, `${entry.from}|${entry.to}`)
  for (const entry of lists.moduleState) note(API_MODULE_STATE_RULE, `${entry.file}|${entry.name}`)
  for (const entry of lists.eventBus) note(API_EVENT_BUS_RULE, entry.member)
  const errors: ApiBoundaryViolation[] = []
  let allowlisted = 0
  for (const violation of violations) {
    const key = allowKey(violation)
    const slot = key === null ? undefined : `${violation.rule}#${key}`
    if (slot !== undefined && allowed.has(slot)) {
      allowed.set(slot, (allowed.get(slot) ?? 0) + 1)
      allowlisted += 1
      continue
    }
    errors.push(violation)
  }
  const stale = [...allowed]
    .filter(([, hits]) => hits === 0)
    .map(
      ([slot]) =>
        `${slot.replace('#', ': ')} — matches nothing; remove it from scripts/api-boundary-allowlist.ts`,
    )
  return { errors, stale, allowlisted, reached: reach.reached.size }
}

/** Print the result; true when it fails. */
export function reportApiBoundary(result: ApiBoundaryResult): boolean {
  for (const violation of result.errors) {
    console.error(`  [${violation.rule}] ${violation.message}`)
  }
  for (const entry of result.stale) console.error(`  [stale allowlist entry] ${entry}`)
  return result.errors.length > 0 || result.stale.length > 0
}
