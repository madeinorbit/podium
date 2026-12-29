/**
 * THE WORKSPACE SCOPE CHECK (POD-8103; design POD-8084, section 2.5).
 *
 * WHAT IT DOES. It finds NEW process-level state: a binding at the top of a module, or a `static`
 * class field, in the server or in a package the server loads, that could hold something for the
 * whole process and is not listed in `apps/server/src/process-state.ts`. A process with many
 * workspaces shares every such binding between them, so each one must be listed there with its
 * key and its verdict before it lands.
 *
 * WHAT IT DOES NOT DO. It does not prove how a listed entry is keyed, and it cannot see state it
 * has no rule for: a local of a function that runs once per process, or a field of an object the
 * process builds once. Those are the hand list (`PROCESS_STATE_BY_HAND`), checked only for the
 * existence of their file and symbol. The proof that a shared entry is keyed by workspace is the
 * two-workspace test file named below, one case per entry that holds a workspace's data.
 *
 * THE RULES.
 *  (a) In the scanned roots, a top-level binding or a `static` field must be listed when its
 *      initializer is (i) a `new` expression; (ii) an array or object literal without `as const`
 *      or `Object.freeze`; (iii) any `let` or `var`, and any `static` field that is not
 *      `readonly`; or (iv) a call whose callee is not in {@link PURE_FACTORIES}. A listed entry
 *      that the scan no longer finds is refused too, so the list cannot rot.
 *  (b) Every hand-list entry names a file that exists and a symbol that occurs in it.
 *  (c) {@link COMPOSITION_CALLS} are made only in {@link COMPOSITION_FILES} (and tests).
 *  (d) Every entry that names a two-workspace case names one that exists, by its test name.
 *  (e) None of {@link REMOVED_NAMES} occurs in the server's sources (tests excluded): the names
 *      of the one-workspace process (POD-8095), which serves many workspaces now.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

/** The roots scanned, relative to the repository. */
export const SCANNED_ROOTS: readonly string[] = [
  'apps/server/src',
  'packages/runtime/src',
  'packages/logger/src',
  'packages/model/src',
  'packages/sync/src',
  'packages/harness/src',
]

/** Files the scan skips, each with its reason. Matched against the repository-relative path. */
export const SKIPPED: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /\.test\.tsx?$/, reason: 'a test file' },
  { pattern: /\.d\.ts$/, reason: 'declarations hold no state' },
  { pattern: /\.bench\.tsx?$/, reason: 'a benchmark, never loaded by a server' },
  { pattern: /(^|\/)(test-support|testing|__fixtures__|__tests__|test)\//, reason: 'test support' },
  { pattern: /[./-]test-support\.tsx?$/, reason: 'test support' },
  { pattern: /\.test\.fixture\.tsx?$|\.type-test\.tsx?$/, reason: 'a test fixture or type test' },
  {
    pattern: /^packages\/sync\/src\/conformance\//,
    reason: 'the conformance suite, exported to tests only',
  },
  {
    pattern: /^apps\/server\/src\/migrations\//,
    reason: 'migrations run once, before a process serves',
  },
  {
    pattern: /^apps\/server\/src\/store\/spike\//,
    reason: 'a measurement spike, never loaded by a server',
  },
  { pattern: /(^|\/)fixtures\//, reason: 'test fixtures' },
  {
    pattern: /^apps\/server\/src\/store\/executor\/harness\.ts$/,
    reason: 'the executor test harness',
  },
  { pattern: /^apps\/server\/src\/modules\/sessions\/oracle-support\.ts$/, reason: 'test support' },
]

/**
 * CALLS THAT MAKE NOTHING A PROCESS KEEPS, by the root name of the callee (`z` in
 * `z.object({}).strict()`). Each holds its result for the life of the module, but the result is
 * a definition (a statement, a schema, a procedure, a logger by name), never a container that
 * fills while the process serves.
 */
export const PURE_FACTORIES: readonly { name: string; reason: string }[] = [
  { name: 'prepared', reason: 'a prepared store statement: SQL text and its parameters' },
  {
    name: 'preparedFamily',
    reason: 'a family of prepared statements by size, made on demand from code',
  },
  { name: 'z', reason: 'a zod schema' },
  { name: 'boundedArray', reason: 'a zod array schema with a declared wire limit' },
  { name: 'boundedRecord', reason: 'a zod record schema with a declared wire limit' },
  {
    name: 'createLogger',
    reason: 'a logger by namespace; its records name the workspace from the call context',
  },
  { name: 'query', reason: 'a tRPC query definition' },
  { name: 'mergeTool', reason: 'an assistant tool definition with its wait bound' },
  { name: 'mutation', reason: 'a tRPC mutation definition' },
  {
    name: 'keysOnlyCopy',
    reason: 'a harness declaration: pure functions over the login text they are given',
  },
  { name: 'RegExp', reason: 'a regular expression' },
  { name: 'Symbol', reason: 'a unique symbol' },
  { name: 'Object', reason: 'Object.freeze, Object.keys and the like over constants' },
  { name: 'Array', reason: 'Array.from over constants' },
  { name: 'String', reason: 'a string conversion' },
  { name: 'Number', reason: 'a number conversion' },
  { name: 'BigInt', reason: 'a bigint conversion' },
  { name: 'Math', reason: 'arithmetic' },
  { name: 'JSON', reason: 'a parsed or printed constant' },
  { name: 'Date', reason: 'a time conversion' },
  { name: 'require', reason: 'a module, held by the module system' },
  { name: 'fileURLToPath', reason: 'a path' },
  { name: 'dirname', reason: 'a path' },
  { name: 'join', reason: 'a path' },
  { name: 'resolve', reason: 'a path' },
  { name: 'sql', reason: 'an SQL fragment' },
  { name: 'Buffer', reason: 'Buffer.from over a constant' },
  { name: 'promisify', reason: 'a promise form of a function' },
  { name: 'createRequire', reason: "a require function; the modules are the module system's" },
  // The store's definitions. Each registers its builder in the `definitions` registry of
  // packages/sync prepared.ts at module load (listed); the statement of each store handle is kept
  // per handle (hand list).
  { name: 'preparedGlobal', reason: 'a prepared statement over install tables' },
  {
    name: 'preparedAcross',
    reason: 'a prepared read across workspaces, named by its allowlist entry',
  },
  { name: 'dialectPrepared', reason: 'a prepared statement with one form per engine' },
  { name: 'bindingFor', reason: 'the table set of an engine, frozen' },
  { name: 'sqliteTable', reason: 'a drizzle table definition' },
  { name: 'pgTable', reason: 'a drizzle table definition' },
  { name: 'customType', reason: 'a drizzle column type' },
  { name: 'namesOf', reason: 'the table names of a manifest class, from code' },
  // Record, schema and id definitions.
  { name: 'defineRecord', reason: 'a record declaration, validated at load' },
  { name: 'issueBody', reason: 'a record declaration (defineRecord) of an issue body' },
  { name: 'livePartsOf', reason: 'the live parts of the record declarations, from code' },
  { name: 'param', reason: 'a named record-query parameter' },
  { name: 'idField', reason: 'a branded zod id' },
  { name: 'brandedIdSchema', reason: 'a branded zod id' },
  { name: 'deviceIdSchema', reason: 'a zod id schema with its prefix' },
  { name: 'perUserKey', reason: 'a zod key schema' },
  { name: 'perUserKeyOfString', reason: 'a zod key schema' },
  { name: 'withoutRetiredSettingsFields', reason: 'a zod schema without the retired fields' },
  { name: 'wireShape', reason: 'a zod shape' },
  { name: 'pathsInSettingsTier', reason: 'the settings paths of a tier, from the settings schema' },
  { name: 'granteeColumnOf', reason: 'a constant column value of a grant subject' },
  { name: 'defineMachine', reason: 'a state machine: its states and edges' },
  { name: 'asIssueId', reason: 'a branded constant id' },
  { name: 'asWorkspaceId', reason: 'a branded constant id' },
  // Command, query and procedure definitions.
  { name: 'defineCommands', reason: 'a command namespace: its definitions' },
  { name: 'definePlainFamily', reason: 'a plain command family: its commands' },
  {
    name: 'defineSavedReadingKind',
    reason: 'a saved reading report kind, built from the code declarations',
  },
  { name: 'defineQuery', reason: 'a query table row: input, exposure and handler' },
  { name: 'defineReachQuery', reason: 'a query table row whose handler requires caller reach' },
  {
    name: 'machineQueryKind',
    reason: "a machine query's schemas and transport limits; holds no requests or answers",
  },
  {
    name: 'defineEffectKind',
    reason:
      "an effect kind's schema and callbacks; workspace rows and services are supplied per call",
  },
  { name: 'refuseTarget', reason: 'a constant refusal' },
  {
    name: 'define',
    reason: 'a machine report kind (machine-reports/definitions.ts): kind, subject, handler',
  },
  { name: 'definePlaneLiveness', reason: 'a socket plane policy: its intervals and budgets' },
  {
    name: 'readScopeSlot',
    reason: 'a read-scope slot key; the slot itself lives in each read scope',
  },
  { name: 'initTRPC', reason: 'the tRPC builder; it holds definitions, not requests' },
  {
    name: 't',
    reason: 'the tRPC builder (trpc.ts, modules/fleet/trpc.ts): a router, procedure or middleware',
  },
  { name: 'core', reason: 'the tRPC builder (trpc.ts): a router, procedure or middleware' },
  { name: 'writeProcedureBuilder', reason: 'the base tRPC procedure' },
  { name: 'settingsFamilyProcedures', reason: 'tRPC procedures of a command family' },
  { name: 'sessionFamilyProcedures', reason: 'tRPC procedures of a command family' },
  { name: 'fleetProcedures', reason: 'tRPC procedures of a command family' },
  // Definitions registered at module load in a listed registry (the registry is the state).
  {
    name: 'defineReaction',
    reason: 'a reaction, registered at module load in `reactions` (listed)',
  },
  {
    name: 'defineMachineSetting',
    reason: 'a machine setting, registered in `machineSettingsRegistry` (listed)',
  },
  { name: 'defineAssistantAlertJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineAttentionPushJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineBlobDeletionJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'jobKinds', reason: 'a job kind definition registered in `jobKinds` (listed)' },
  {
    name: 'defineChatgptAttemptExpiryJob',
    reason: 'a job kind, registered in `jobKinds` (listed)',
  },
  { name: 'defineChatgptRenewJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineChatCopyJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineChatPackJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineCloudMachineJobs', reason: 'job kinds, registered in `jobKinds` (listed)' },
  { name: 'defineCredentialExpiry', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineCountedLimitExpiry', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineFileCleanupJobs', reason: 'job kinds, registered in `jobKinds` (listed)' },
  { name: 'defineFromCopyJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineFinishLandingJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineAgentBranchToldJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineSandboxEndJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineReturnToldJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineHousekeepingJobs', reason: 'job kinds, registered in `jobKinds` (listed)' },
  { name: 'defineIdentityChangeJobs', reason: 'job kinds, registered in `jobKinds` (listed)' },
  { name: 'defineIdentityExpiryJobs', reason: 'job kinds, registered in `jobKinds` (listed)' },
  { name: 'defineLiftHomeTasksJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineLoginCopyJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineMachineCommandSweepJobs', reason: 'job kinds, registered in `jobKinds` (listed)' },
  { name: 'defineMachineDiagnosticJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineMemberAccessFollowUp', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineMessageDeliveryJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineOperationCleanupJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'definePairingCodeExpiryJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineSandboxSetupJobs', reason: 'job kinds registered in jobKinds' },
  { name: 'defineSandboxLoginJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineQueuedInputJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineQuotaHistoryPruneJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineSecretsSealJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineSignInExpireJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  {
    name: 'defineRevokeAfterUninstallJob',
    reason: 'a job kind, registered in `jobKinds` (listed)',
  },
  { name: 'defineConnectionEndedJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineReplyRecheckJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineUploadMoveJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  { name: 'defineVaultRewrapJob', reason: 'a job kind, registered in `jobKinds` (listed)' },
  // Facts of the process, read once from its code, environment or config.
  { name: 'serverCapabilities', reason: 'the capabilities of a server mode' },
  { name: 'clientErrorDiagnostics', reason: 'a boolean from the build and NODE_ENV' },
  {
    name: 'resolveLoopProfileLevel',
    reason: 'the loop profile level, from the environment and config',
  },
  { name: 'atLeast', reason: 'a boolean: the query profile level, from the environment' },
  // Harness declarations (packages/harness): constant descriptions of an agent's support.
  { name: 'supported', reason: 'a harness capability declaration' },
  { name: 'unsupported', reason: 'a harness capability declaration' },
  { name: 'promptEchoCorrelation', reason: 'a set of matching functions' },
]

/** Constructors whose instance holds nothing that fills, by the root name of the class. */
export const PURE_CONSTRUCTORS: readonly { name: string; reason: string }[] = [
  { name: 'RegExp', reason: 'a regular expression' },
  { name: 'TextEncoder', reason: 'a stateless encoder' },
  { name: 'TextDecoder', reason: 'a decoder used without streaming' },
  { name: 'Intl', reason: 'a formatter' },
  { name: 'URL', reason: 'a parsed constant address' },
]

/**
 * Methods that change their receiver. A filled `new Set([...])`, `new Map([...])` or a non-empty
 * literal is a constant table unless the code writes into it: one of these called on it, an
 * assignment to one of its members, or a `delete` of one. The writes are found by the binding's
 * name: in its own file when the module does not export it, across every scanned file when it
 * does. A local of the same name that is written makes the binding count as written (the check
 * errs towards listing). A static field counts as written when its class name is written
 * through anywhere, or when its file writes through `this` at all.
 */
export const MUTATING_METHODS: readonly string[] = [
  'set',
  'add',
  'delete',
  'clear',
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
]

/** Calls that make a workspace's store, registry or identity (rule c). */
export const COMPOSITION_CALLS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /^SessionRegistry\.create$/, label: 'SessionRegistry.create(' },
  { pattern: /(^|\.)database\.workspace$/, label: 'database.workspace(' },
  { pattern: /^openServerIdentity$/, label: 'openServerIdentity(' },
]

/** The only files that may make those calls (rule c), each with its reason. */
export const COMPOSITION_FILES: readonly { file: string; reason: string }[] = [
  { file: 'apps/server/src/workspace-composition.ts', reason: 'composeData: the data composition' },
  { file: 'apps/server/src/live/live-composition.ts', reason: 'composeLive: the live composition' },
  {
    file: 'apps/server/src/sync-process.ts',
    reason: 'the Sync process composes its own workspaces',
  },
  {
    file: 'apps/server/src/ledger-composition.ts',
    reason: "the job runner's store opener (recordWritingStores)",
  },
  {
    file: 'apps/server/src/modules/jobs/runner.ts',
    reason: "the job runner's default store opener",
  },
  {
    file: 'apps/server/src/identity/identity-changes.ts',
    reason: "the identity job runner's workspace and suspended membership-catch-up store opener",
  },
  {
    file: 'apps/server/src/modules/files/cleanup-refs.ts',
    reason: 'the file cleanup of a workspace, run by a job',
  },
  {
    file: 'apps/server/src/store.ts',
    reason: 'StoreDatabase and SessionStore.open define and open the store',
  },
]

/**
 * The names of a process that served one workspace (rule e, POD-8095): its start options, the
 * readers of that one workspace and the list of routes that read it. A process serves many
 * workspaces, and reaches each through the composition of its request, socket or job.
 */
export const REMOVED_NAMES: readonly string[] = [
  'loadedWorkspaceId',
  'hostedWorkspaceId',
  'storeWorkspace:',
  'opts.workspaceSlug',
  'opts.workspaceId',
  'reached the registry of',
  'ROUTES_NOT_CONVERTED',
]

/** The two-workspace test file whose test names the entries cite (rule d). */
export const CASES_FILE = 'apps/server/src/store/workspace-scope.test.ts'

/** How a binding was judged by the scan. */
export type CandidateKind = 'new' | 'literal' | 'let' | 'call' | 'static-mutable'

export interface Candidate {
  /** Repository-relative path. */
  readonly file: string
  /** The binding name, or `Class.field` for a static field. */
  readonly symbol: string
  readonly line: number
  readonly kind: CandidateKind
  /** The callee's root name, for a call. */
  readonly callee?: string
}

/** The shape of an entry the check reads; `apps/server/src/process-state.ts` has the rest. */
export interface ListedEntry {
  readonly file: string
  readonly symbol: string
  readonly testCase?: string
}

const scriptKind = (file: string) => (file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

/**
 * Methods that compute a new value from their receiver and change nothing (`LIST.filter(f)`,
 * `Buffer.from('…')`, `Schema.parse({})`): the result is kept like a literal, so it counts only
 * when the code writes into it.
 */
export const DERIVING_METHODS: readonly string[] = [
  'map',
  'filter',
  'flatMap',
  'flat',
  'slice',
  'concat',
  'find',
  'join',
  'split',
  'from',
  'of',
  'unwrap',
  'parse',
  'toString',
  'toLowerCase',
  'toUpperCase',
  'trim',
  'replace',
  'resolve',
]
const deriving = new Set(DERIVING_METHODS)

const pure = new Set(PURE_FACTORIES.map((factory) => factory.name))
const pureConstructors = new Set(PURE_CONSTRUCTORS.map((made) => made.name))
const mutating = new Set(MUTATING_METHODS)

/** The root identifier of an expression that is written through: `a` for `a.b[c].d`. */
function rootIdentifier(node: ts.Expression): string | undefined {
  let current: ts.Expression = node
  for (;;) {
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      current = current.expression
    else if (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current))
      current = current.expression
    else if (ts.isAsExpression(current) || ts.isSatisfiesExpression(current))
      current = current.expression
    else return ts.isIdentifier(current) ? current.text : undefined
  }
}

/** The names `source` writes into (see {@link MUTATING_METHODS}). */
export function writtenNames(file: string, source: string): Set<string> {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file))
  const names = new Set<string>()
  const member = (node: ts.Expression) =>
    ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      member(node.left)
    ) {
      const root = rootIdentifier(node.left)
      if (root) names.add(root)
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      member(node.operand)
    ) {
      const root = rootIdentifier(node.operand)
      if (root) names.add(root)
    } else if (ts.isDeleteExpression(node)) {
      const root = rootIdentifier(node.expression)
      if (root) names.add(root)
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isPropertyAccessExpression(callee) && mutating.has(callee.name.text)) {
        const root = rootIdentifier(callee.expression)
        if (root) names.add(root)
      }
      // Object.assign(target, …) writes its target.
      const first = node.arguments[0]
      if (callee.getText(sf) === 'Object.assign' && first) {
        const root = rootIdentifier(first)
        if (root) names.add(root)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression
    else if (ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current))
      current = current.expression
    else if (ts.isAwaitExpression(current)) current = current.expression
    else if (ts.isAsExpression(current) || ts.isTypeAssertionExpression(current)) {
      // `as const` freezes a literal; any other assertion is looked through.
      if (ts.isTypeReferenceNode(current.type) && current.type.typeName.getText() === 'const')
        return current
      current = current.expression
    } else return current
  }
}

function isAsConst(node: ts.Expression): boolean {
  return (
    (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
    ts.isTypeReferenceNode(node.type) &&
    node.type.typeName.getText() === 'const'
  )
}

/** The root identifier of a callee: `z` for `z.object({}).strict`, `foo` for `foo<T>()()`. */
export function calleeRoot(node: ts.Expression): string {
  let current: ts.Expression = node
  for (;;) {
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      current = current.expression
    else if (ts.isCallExpression(current) || ts.isTaggedTemplateExpression(current))
      current = ts.isCallExpression(current) ? current.expression : current.tag
    else if (ts.isNewExpression(current)) current = current.expression
    else if (
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current)
    )
      current = current.expression
    else if (ts.isIdentifier(current)) return current.text
    else if (current.kind === ts.SyntaxKind.ThisKeyword) return 'this'
    else if (
      ts.isArrayLiteralExpression(current) ||
      ts.isObjectLiteralExpression(current) ||
      ts.isStringLiteralLike(current) ||
      ts.isTemplateExpression(current) ||
      // An immediately invoked builder: `(() => { …; return table })()`.
      ts.isArrowFunction(current) ||
      ts.isFunctionExpression(current)
    )
      return LITERAL_ROOT
    else return current.getText()
  }
}

/**
 * The root of `[a, b].map(f)`, `'x'.repeat(2)` or `(() => …)()`: a value computed once from
 * constants, kept like a literal: it counts when the code writes into the binding.
 */
export const LITERAL_ROOT = '(literal)'

/**
 * Methods that derive a new schema from an existing one (`Base.extend({…})`): the result is a
 * definition, whatever the base is called. Zod's builders, and the record kit's.
 */
export const SCHEMA_DERIVATIONS: readonly string[] = [
  'extend',
  'pick',
  'omit',
  'merge',
  'partial',
  'required',
  'strict',
  'strip',
  'passthrough',
  'array',
  'optional',
  'nullable',
  'nullish',
  'refine',
  'superRefine',
  'transform',
  'describe',
  'default',
  'brand',
  'catch',
  'pipe',
  'keyof',
  'readonly',
  'or',
  'and',
]
const derivations = new Set(SCHEMA_DERIVATIONS)

/** Why an initializer must be listed, or undefined when it holds nothing a process keeps. */
function judge(
  initializer: ts.Expression,
  written: boolean,
): { kind: Exclude<CandidateKind, 'let' | 'static-mutable'>; callee?: string } | undefined {
  if (isAsConst(initializer)) return undefined
  const node = unwrap(initializer)
  if (isAsConst(node)) return undefined
  if (ts.isNewExpression(node)) {
    const callee = calleeRoot(node.expression)
    if (pureConstructors.has(callee)) return undefined
    // A filled Set or Map that nothing writes into is a constant lookup table.
    const filled = (node.arguments?.length ?? 0) > 0
    if ((callee === 'Set' || callee === 'Map') && filled && !written) return undefined
    return { kind: 'new', callee }
  }
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) {
    const empty = ts.isArrayLiteralExpression(node)
      ? node.elements.length === 0
      : node.properties.length === 0
    return empty || written ? { kind: 'literal' } : undefined
  }
  if (ts.isConditionalExpression(node))
    return judge(node.whenTrue, written) ?? judge(node.whenFalse, written)
  if (
    ts.isBinaryExpression(node) &&
    [
      ts.SyntaxKind.QuestionQuestionToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
    ].includes(node.operatorToken.kind)
  )
    return judge(node.left, written) ?? judge(node.right, written)
  if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
    const target = ts.isCallExpression(node) ? node.expression : node.tag
    const callee = calleeRoot(target)
    if (
      callee === LITERAL_ROOT ||
      (ts.isPropertyAccessExpression(target) && deriving.has(target.name.text))
    )
      return written ? { kind: 'literal' } : undefined
    if (pure.has(callee)) return undefined
    if (ts.isPropertyAccessExpression(target) && derivations.has(target.name.text)) return undefined
    return { kind: 'call', callee }
  }
  return undefined
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text]
  const names: string[] = []
  for (const element of name.elements)
    if (!ts.isOmittedExpression(element)) names.push(...bindingNames(element.name))
  return names
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === kind)) === true
}

/** Every binding of `source` that rule (a) says must be listed. */
export function scanSource(
  file: string,
  source: string,
  everywhere: ReadonlySet<string> = writtenNames(file, source),
): Candidate[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file))
  const found: Candidate[] = []
  // A binding the module does not export can be written only in its own file.
  const here = writtenNames(file, source)
  const exported = new Set<string>()
  for (const statement of sf.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements)
        exported.add((element.propertyName ?? element.name).text)
    if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression))
      exported.add(statement.expression.text)
  }
  const isExported = (statement: ts.Statement, symbol: string) =>
    hasModifier(statement, ts.SyntaxKind.ExportKeyword) || exported.has(symbol)
  const writtenFor = (statement: ts.Statement, symbol: string) =>
    (isExported(statement, symbol) ? everywhere : here).has(symbol)
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      if (hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) continue
      const constant = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
      for (const declaration of statement.declarationList.declarations) {
        for (const symbol of bindingNames(declaration.name)) {
          const verdict = constant
            ? declaration.initializer &&
              judge(declaration.initializer, writtenFor(statement, symbol))
            : { kind: 'let' as const }
          if (verdict) found.push({ file, symbol, line: lineOf(declaration), ...verdict })
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      const verdict = judge(statement.expression, false)
      if (verdict) found.push({ file, symbol: 'default', line: lineOf(statement), ...verdict })
    }
  }
  const visit = (node: ts.Node, owner: string | undefined): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const name = node.name?.text ?? owner ?? '(anonymous class)'
      for (const member of node.members) {
        if (!ts.isPropertyDeclaration(member) || !hasModifier(member, ts.SyntaxKind.StaticKeyword))
          continue
        if (hasModifier(member, ts.SyntaxKind.DeclareKeyword)) continue
        const field = `${name}.${member.name.getText(sf)}`
        const readonly = hasModifier(member, ts.SyntaxKind.ReadonlyKeyword)
        // `Class.field.add(…)` anywhere, or `this.field.add(…)` in a static method.
        const fieldWritten = everywhere.has(name) || here.has('this')
        const verdict = !readonly
          ? { kind: 'static-mutable' as const }
          : member.initializer && judge(member.initializer, fieldWritten)
        if (verdict) found.push({ file, symbol: field, line: lineOf(member), ...verdict })
      }
    }
    const nextOwner =
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) ? node.name.text : owner
    ts.forEachChild(node, (child) => visit(child, nextOwner))
  }
  visit(sf, undefined)
  return found
}

export interface CompositionCall {
  readonly file: string
  readonly line: number
  readonly label: string
}

/** Every call of rule (c) in `source`. */
export function scanCompositionCalls(file: string, source: string): CompositionCall[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file))
  const found: CompositionCall[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf).replace(/\s+/g, '').replace(/\?\./g, '.')
      for (const call of COMPOSITION_CALLS)
        if (call.pattern.test(callee))
          found.push({
            file,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            label: call.label,
          })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** The test names a test file declares (`it('…')`, `test('…')`, with `.each`/`.skip` and the like). */
export function testNamesOf(source: string): Set<string> {
  const sf = ts.createSourceFile('cases.ts', source, ts.ScriptTarget.Latest, true)
  const names = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const root = calleeRoot(node.expression)
      const first = node.arguments[0]
      if (
        (root === 'it' || root === 'test') &&
        first &&
        (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
      )
        names.add(first.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

function skipped(file: string): boolean {
  return SKIPPED.some((rule) => rule.pattern.test(file))
}

/** Every scanned source file, repository-relative, with its text. */
export function scannedSources(root: string): { file: string; source: string }[] {
  const sources: { file: string; source: string }[] = []
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !skipped(`${file}/`)) walk(file)
      } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !skipped(file))
        sources.push({ file, source: readFileSync(join(root, file), 'utf8') })
    }
  }
  for (const scanned of SCANNED_ROOTS) if (existsSync(join(root, scanned))) walk(scanned)
  return sources
}

export interface CheckInput {
  /** Every scanned source. */
  readonly sources: readonly { file: string; source: string }[]
  /** Server sources for rule (c), with tests excluded; defaults to the scanned server sources. */
  readonly compositionSources?: readonly { file: string; source: string }[]
  /** The scanned list (rule a). */
  readonly listed: readonly ListedEntry[]
  /** The hand list (rule b). */
  readonly byHand: readonly ListedEntry[]
  /** Reads a repository file for rule (b); undefined when it does not exist. */
  readonly readFile: (file: string) => string | undefined
  /** The test names of a test file (rule d); the two-workspace file when none is named. */
  readonly caseNames: (file: string) => ReadonlySet<string>
}

/** A case reference: `name` in {@link CASES_FILE}, or `path/to/file.test.ts#name`. */
export function caseRef(ref: string): { file: string; name: string } {
  const at = ref.indexOf('#')
  return at < 0
    ? { file: CASES_FILE, name: ref }
    : { file: ref.slice(0, at), name: ref.slice(at + 1) }
}

const key = (entry: { file: string; symbol: string }) => `${entry.file} ${entry.symbol}`

/** Rule (a) over many sources: a write in one file counts for a binding of any other. */
export function scanAll(sources: readonly { file: string; source: string }[]): Candidate[] {
  const written = new Set<string>()
  for (const { file, source } of sources)
    for (const name of writtenNames(file, source)) written.add(name)
  return sources.flatMap(({ file, source }) => scanSource(file, source, written))
}

/** Every refusal of the five rules, one line each. */
export function checkWorkspaceScopeInput(input: CheckInput): string[] {
  const errors: string[] = []
  const candidates = scanAll(input.sources)
  const listed = new Map(input.listed.map((entry) => [key(entry), entry]))
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const id = key(candidate)
    seen.add(id)
    if (!listed.has(id))
      errors.push(
        `${candidate.file}:${candidate.line}: [unlisted] ${candidate.symbol} (${candidate.kind}` +
          `${candidate.callee ? `: ${candidate.callee}` : ''}) is process-level state; list it in ` +
          'apps/server/src/process-state.ts with its key and verdict' +
          (candidate.kind === 'call' ? ', or add its callee to PURE_FACTORIES with a reason' : ''),
      )
  }
  for (const entry of input.listed)
    if (!seen.has(key(entry)))
      errors.push(
        `[stale] ${key(entry)} is listed but the scan no longer finds it; remove the entry`,
      )
  for (const entry of input.byHand) {
    const source = input.readFile(entry.file)
    if (source === undefined) errors.push(`[hand list] ${key(entry)}: the file does not exist`)
    else {
      // The last segment of `Class.field` or `function local`: it must occur as a word.
      const word = entry.symbol.split(/[.\s]/).filter(Boolean)
      const missing = word.filter(
        (part) => !new RegExp(`\\b${part.replace(/[$]/g, '\\$')}\\b`).test(source),
      )
      if (missing.length > 0)
        errors.push(`[hand list] ${key(entry)}: ${missing.join(', ')} not found in the file`)
    }
  }
  for (const entry of [...input.listed, ...input.byHand])
    if (entry.testCase !== undefined) {
      const { file, name } = caseRef(entry.testCase)
      if (!input.caseNames(file).has(name))
        errors.push(
          `[case] ${key(entry)} names the two-workspace case "${name}", which ${file} does not have`,
        )
    }
  const allowed = new Set(COMPOSITION_FILES.map((entry) => entry.file))
  const serverSources =
    input.compositionSources ??
    input.sources.filter(({ file }) => file.startsWith('apps/server/src/'))
  for (const { file, source } of serverSources) {
    if (skipped(file)) continue
    source.split('\n').forEach((text, index) => {
      for (const name of REMOVED_NAMES)
        if (text.includes(name))
          errors.push(
            `${file}:${index + 1}: [removed] ${name} names the one-workspace process; a process ` +
              'serves many workspaces (REMOVED_NAMES in scripts/check-workspace-scope.ts)',
          )
    })
    if (allowed.has(file)) continue
    for (const call of scanCompositionCalls(file, source))
      errors.push(
        `${call.file}:${call.line}: [composition] ${call.label} is made only by the compositions ` +
          '(COMPOSITION_FILES in scripts/check-workspace-scope.ts)',
      )
  }
  return errors
}

/** The check over the repository at `root`. */
export async function checkWorkspaceScope(root: string): Promise<string[]> {
  const state = (await import(join(root, 'apps/server/src/process-state.ts'))) as {
    PROCESS_STATE: readonly ListedEntry[]
    PROCESS_STATE_BY_HAND: readonly ListedEntry[]
  }
  const read = (file: string) =>
    existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : undefined
  return checkWorkspaceScopeInput({
    sources: scannedSources(root),
    listed: state.PROCESS_STATE,
    byHand: state.PROCESS_STATE_BY_HAND,
    readFile: read,
    caseNames: (file) => testNamesOf(read(file) ?? ''),
  })
}

if (import.meta.main) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  if (process.argv.includes('--candidates')) {
    // A report for writing the list: every candidate, one per line.
    for (const c of scanAll(scannedSources(root)))
      console.log(
        `${c.file}:${c.line}\t${c.symbol}\t${c.kind}\t${(c.callee ?? '').replace(/\s+/g, ' ').slice(0, 60)}`,
      )
  } else {
    const errors = await checkWorkspaceScope(root)
    for (const error of errors) console.error(error)
    console.log(`Workspace scope check: ${errors.length} errors`)
    process.exitCode = errors.length ? 1 : 0
  }
}
