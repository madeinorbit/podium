// apps/daemon/src/claude-sdk-isolation.test.ts
//
// THE TEST THAT ROTS IF YOU WRITE IT THE OBVIOUS WAY (POD-4499 retarget).
//
// Two properties now, because the engine moved under podium-host and the SDK
// left the machine entirely:
//
//   1. THE CLAUDE AGENT SDK IS NOT LOADED INTO ANY PROCESS THAT HOSTS THE
//      DAEMON — unchanged. The per-turn helper child is gone; nothing imports
//      the SDK anywhere any more, so this half guards against reintroduction
//      rather than against a live edge.
//   2. THE FAMILY NEVER FORKS — `packages/harness/src/driver/families`
//      holds no `child_process` value import outside tests (spec §7). Engine
//      spawns go through the injected supervision port (podium-host) and
//      one-shot spawns through the daemon's own one-shot runner; a family
//      that forks directly builds a child no restart could re-adopt.
//
// The walk below is unchanged (three layers, derived roots, the defeat
// battery): only the controls that named the deleted helper moved — to a
// synthetic fixture (for "the walker sees the SDK") and to the new family
// files (for "the walk reaches the claude path").

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  extractImports,
  isTestFile,
  stripComments,
} from '../../../scripts/architecture-manifest.js'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const SDK = '@anthropic-ai/claude-agent-sdk'

/** The claude stream engine host: the family's session-owned spawn path. */
const ENGINE_HOST = 'packages/harness/src/driver/families/claude-sdk/engine-host.ts'
/** The stream-json wire the family speaks to the CLI directly. */
const ENGINE_WIRE = 'packages/harness/src/driver/families/claude-sdk/protocol.ts'
/** The compiled binary's entry, which no longer dispatches any SDK child. */
const COMPILED_ENTRY = 'scripts/cli-compiled.ts'

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function existsFile(abs: string): string | null {
  const bare = abs.replace(/\.js$/, '')
  for (const c of [abs, `${bare}.ts`, `${bare}.tsx`, join(bare, 'index.ts')]) {
    try {
      if (existsSync(c) && statSync(c).isFile()) return c
    } catch {}
  }
  return null
}

function resolveWorkspace(specifier: string, root = repoRoot): string | null {
  const [, pkg, ...rest] = specifier.split('/')
  if (!pkg) return null
  const pkgJson = join(root, 'packages', pkg, 'package.json')
  if (!existsSync(pkgJson)) return null
  const manifest = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
    exports?: Record<string, unknown>
  }
  const key = rest.length > 0 ? `./${rest.join('/')}` : '.'
  const entry = manifest.exports?.[key]
  const target =
    typeof entry === 'string'
      ? entry
      : entry && typeof entry === 'object'
        ? ((entry as Record<string, string>)['@podium/source'] ??
          (entry as Record<string, string>).import ??
          (entry as Record<string, string>).types)
        : undefined
  return target ? existsFile(join(root, 'packages', pkg, target)) : null
}

// ---------------------------------------------------------------------------
// createRequire — the fourth edge kind
// ---------------------------------------------------------------------------

/**
 * A specifier a static walker can actually resolve: a plain string literal in any
 * of JavaScript's three delimiters. THE BACKTICK IS THE POINT — `extractImports`
 * accepts only `'` and `"`, so ``await import(`@anthropic-ai/claude-agent-sdk`)``
 * was invisible to it: one character different from the shape it guards, needing
 * no indirection and no new idiom, and caught by nothing else in the repo. A
 * guard that catches `'x'` and misses `` `x` `` is pinned at one edge only.
 *
 * A template with `${` in it is NOT a literal and is deliberately excluded — it
 * cannot be resolved, and it is banned below rather than silently skipped.
 */
const LITERAL = String.raw`(?:'([^']+)'|"([^"]+)"|\`([^\`$]+)\`)`

/** `import(x)` / `require(x)` with a literal specifier, INCLUDING backticks. */
const LITERAL_CALL = new RegExp(String.raw`\b(?:import|require)\s*\(\s*${LITERAL}\s*\)`, 'g')
/** `import(x)` / `require(x)` where x is anything else — unresolvable by anyone. */
const UNRESOLVABLE_CALL = new RegExp(
  String.raw`\b(?:import|require)\s*\(\s*(?!\s*${LITERAL}\s*\))([^)]*)\)`,
  'g',
)

function literalOf(m: RegExpMatchArray, from: number): string | undefined {
  return m[from] ?? m[from + 1] ?? m[from + 2]
}

/**
 * WHY THIS IS A BAN AND NOT A CLEVERER PARSER.
 *
 * An independent review derived thirteen ways to load a module past an
 * import-graph walker. Three of them — `require(a + b)`, `await import(r.resolve(x))`,
 * a requirer exported across a module boundary — are not resolvable by ANY static
 * walker, and the rest differ only in where the requirer is parked: a const, an
 * alias of that const, an object property, a rebound builtin. Chasing them is an
 * arms race the walker loses, and the first version of this fix proved it by
 * following `const req = createRequire(…)` and being defeated by
 * `createRequire as cr` — the same defect one layer down, in the fix for it.
 *
 * So the daemon's graph may not hold the CAPABILITY at all. `createRequire`
 * returns a function that loads arbitrary modules into this process's heap;
 * banning the token bans every spelling of every shape above at once, whatever
 * the local name, because the capability has to be obtained before it can be
 * hidden. Files that genuinely need it are listed with what they may load, and
 * that list is checked — an allowance that does not pin its own specifiers is
 * just a hole with a comment.
 */
const REQUIRER_ALLOWANCE: Record<string, readonly string[]> = {
  // A native addon, loaded lazily so importing the module under Bun never pays
  // for it. Runs in the daemon's address space; see the note on native addons.
  'packages/pty/src/backends/node-pty-backend.ts': ['node-pty'],
  'packages/pty/src/backends/bun-node-pty-tty-polyfill.ts': ['tty'],
  // A Bun builtin loaded at runtime, which a static import cannot express.
  'packages/runtime/src/sqlite/bun.ts': ['bun:sqlite'],
}

/** Every specifier this file loads through a requirer, plus unresolvable ones. */
function requirerLoads(source: string): {
  specifiers: string[]
  unresolvable: string[]
  names: string[]
} {
  const specifiers: string[] = []
  const unresolvable: string[] = []
  const names = new Set<string>()
  // Any binding whose initialiser calls something named …createRequire (under any
  // import alias), plus aliases of those bindings.
  for (const m of source.matchAll(
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[\w$.]*[cC]reateRequire\w*\s*\(/g,
  )) {
    if (m[1]) names.add(m[1])
  }
  for (let i = 0; i < 3; i++) {
    for (const name of [...names]) {
      for (const m of source.matchAll(
        new RegExp(
          String.raw`(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${name}\s*(?![(.])`,
          'g',
        ),
      )) {
        if (m[1]) names.add(m[1])
      }
    }
  }
  for (const name of names) {
    const call = new RegExp(String.raw`(?:^|[^.\w$])${name}\s*\(\s*([^)]*?)\s*\)`, 'g')
    for (const m of source.matchAll(call)) {
      const arg = (m[1] ?? '').trim()
      if (!arg || /^import\.meta\.url$/.test(arg)) continue
      const lit = arg.match(/^(?:'([^']+)'|"([^"]+)"|`([^`$]+)`)$/)
      const value = lit ? (lit[1] ?? lit[2] ?? lit[3]) : undefined
      if (value) specifiers.push(value)
      else unresolvable.push(arg)
    }
  }
  // `createRequire(import.meta.url)('spec')` with no intermediate binding.
  for (const m of source.matchAll(
    new RegExp(String.raw`[cC]reateRequire\w*\s*\([^)]*\)\s*\(\s*${LITERAL}\s*\)`, 'g'),
  )) {
    const v = literalOf(m, 1)
    if (v) specifiers.push(v)
  }
  return { specifiers, unresolvable, names: [...names] }
}

/**
 * Other doors to the same room. `createRequire` is the one the codebase uses, but
 * it is not the only way to get a require-like function, and a ban that names one
 * door is a ban on one door. These are real Node APIs people write for ordinary
 * reasons, not obfuscation — all three currently have ZERO occurrences in the
 * daemon's graph, so banning them costs nothing today and closes the class.
 */
const CAPABILITY_TOKENS = [
  /\bcreateRequire\b/,
  /\bModule\s*\.\s*_load\b/,
  /\bModule\s*\.\s*prototype\s*\.\s*require\b/,
  /\bnew\s+Function\b/,
  /\bgetBuiltinModule\b/,
]

/**
 * LAYER THREE, and the reason there is a third layer at all.
 *
 * An adversarial review's round 4 showed the capability ban has a floor: inside an
 * ALLOWED file you are permitted to obtain a loader, so every parking trick works
 * again there — an assignment with no declarator, a property, a destructure, a
 * function return — and an allowed file can `export` its requirer to a borrower
 * that never mentions the token at all. Both put the SDK in the daemon's heap with
 * a green suite. Widening the requirer capture chases those shapes one at a time,
 * which is the arms race the ban was written to end.
 *
 * So: the SDK's NAME may not appear as a string literal anywhere in the daemon's
 * graph. Every one of those shapes needs the specifier to be written down
 * somewhere — a borrowed requirer still has to be handed the string. This costs
 * nothing (measured: zero occurrences outside the host and comments) and closes
 * the parking tricks, the lending, and the other doors in one rule.
 *
 * IT IS A NAME CHECK AND IT WOULD LOSE TO `'@anthropic-ai/' + 'claude-agent-sdk'`.
 * That is precisely why it is the THIRD layer and not the only one: the graph walk
 * catches renames and re-exports a name check cannot see, the capability ban
 * catches loaders a graph walk cannot follow, and this catches what survives both.
 * Three mechanisms with three different blind spots, which is the only honest way
 * to guard something that cannot be decided statically.
 */
const FORBIDDEN_LITERALS = [SDK]

/** Files that hold a module-loading capability without an allowance. */
function requirerViolations(file: string, source: string): string[] {
  const out: string[] = []
  const allowed = REQUIRER_ALLOWANCE[file]
  for (const spec of FORBIDDEN_LITERALS) {
    if (
      source.includes(`'${spec}'`) ||
      source.includes(`"${spec}"`) ||
      source.includes(`\`${spec}\``)
    ) {
      out.push(
        `${file} names '${spec}' as a string literal. Nothing in the daemon's graph ` +
          `should need to: since POD-4499 nothing loads it anywhere — the family ` +
          `speaks the CLI's stream-json wire directly and the SDK dependency is ` +
          `gone. A literal here is how a borrowed or re-parked module ` +
          `loader gets told what to fetch.`,
      )
    }
  }
  const holdsCapability = CAPABILITY_TOKENS.some((t) => t.test(source))
  if (holdsCapability && !allowed) {
    out.push(
      `${file} obtains a module loader (createRequire). That capability loads ` +
        `arbitrary modules into this process's heap and no import-graph walk can ` +
        `follow where it is later parked — an alias, a property, an export. If the ` +
        `file genuinely needs it, add it to REQUIRER_ALLOWANCE with the exact ` +
        `specifiers it may load.`,
    )
  }
  const loads = requirerLoads(source)
  // LENDING. An allowed file obtains the loader legally and can hand it to anyone;
  // the borrower has no token to ban and no binding to find, so it is invisible to
  // every other rule here. Detected by NAME — what leaves the module is the
  // requirer's BINDING, not the createRequire call that produced it, which is why
  // matching on the initialiser found nothing.
  const lendable = new Set(loads.names)
  for (const m of source.matchAll(
    /export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*([A-Za-z_$][\w$]*)|export\s*\{([^}]*)\}|export\s+default\s+([A-Za-z_$][\w$]*)/g,
  )) {
    const named = [
      m[1],
      ...(m[2] ?? '').split(',').map((x) => (x.split(/\s+as\s+/)[0] ?? '').trim()),
      m[3],
    ].filter((x): x is string => Boolean(x))
    if (named.some((n) => lendable.has(n))) {
      out.push(
        `${file} EXPORTS its module loader. The ban rests on the capability having ` +
          `to be obtained before it can be hidden — an exported requirer hands it to ` +
          `callers that never mention the token, and there is nothing left to ban in ` +
          `them. Keep it module-private.`,
      )
      break
    }
  }
  if (allowed) {
    for (const spec of loads.specifiers) {
      if (!allowed.includes(spec)) {
        out.push(`${file} is allowed a module loader but loads '${spec}', which is not declared`)
      }
    }
  }
  for (const arg of loads.unresolvable) {
    out.push(`${file} loads through a module loader with an unresolvable specifier: ${arg}`)
  }
  for (const m of source.matchAll(UNRESOLVABLE_CALL)) {
    const arg = (m[1] ?? '').trim()
    // `import type … from` and bare re-exports never reach this form; what does is
    // `import(someExpression)`, which nothing can resolve.
    if (arg && !arg.startsWith('/*')) {
      out.push(`${file} calls import()/require() with a non-literal specifier: ${arg}`)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

interface Edges {
  internal: string[]
  external: string[]
  /** Module-loading capabilities held without a declared allowance. */
  violations: string[]
}

const edgeCache = new Map<string, Edges>()

function externalName(spec: string): string {
  return spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] ?? spec)
}

function edgesOf(file: string): Edges {
  const cached = edgeCache.get(file)
  if (cached) return cached
  const edges: Edges = { internal: [], external: [], violations: [] }
  const abs = join(repoRoot, file)
  if (existsSync(abs)) {
    const source = readFileSync(abs, 'utf8')
    // Prose ABOUT a capability is not the capability. Two files in the harness
    // package explain in comments why `createRequire` at module scope breaks a
    // browser bundle, and a ban that reads those as uses would teach the next
    // person that this test cries wolf.
    edges.violations = requirerViolations(file, stripComments(source))
    const backtickCalls: string[] = []
    for (const m of source.matchAll(LITERAL_CALL)) {
      const v = literalOf(m, 1)
      if (v) backtickCalls.push(v)
    }
    const specs = [
      ...extractImports(source).map((r) => r.specifier),
      ...backtickCalls,
      ...requirerLoads(source).specifiers,
    ]
    for (const spec of specs) {
      if (spec.startsWith('node:') || spec.startsWith('bun:')) continue
      let target: string | null = null
      if (spec.startsWith('.')) target = existsFile(resolve(dirname(abs), spec))
      else if (spec.startsWith('@podium/')) target = resolveWorkspace(spec)
      else {
        edges.external.push(externalName(spec))
        continue
      }
      if (target) edges.internal.push(relative(repoRoot, target))
    }
  }
  edgeCache.set(file, edges)
  return edges
}

/**
 * The compiled binary's dispatch, RETIRED (POD-4499).
 *
 * `podium all-in-one` runs the daemon inside the CLI's process, so
 * cli-compiled.ts is a daemon-address-space entry point. It used to reach
 * the SDK host through a sentinel-guarded dynamic import; the helper child
 * is gone, so the entry must reach NO SDK host at all — statically,
 * dynamically, or by indirection. The walk below follows every path, so any
 * new one is followed the day it is written, by nobody's decision.
 */
function compiledEntryReachesSdkHost(): boolean {
  const src = readFileSync(join(repoRoot, COMPILED_ENTRY), 'utf8')
  return src.includes('claude-sdk-host')
}

interface Graph {
  files: Set<string>
  externals: Map<string, string>
  violations: string[]
}

function closure(roots: string[]): Graph {
  const files = new Set<string>()
  const externals = new Map<string, string>()
  const violations: string[] = []
  const queue = [...roots]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (files.has(file)) continue
    if (!existsSync(join(repoRoot, file))) continue
    files.add(file)
    const edges = edgesOf(file)
    for (const v of edges.violations) violations.push(v)
    for (const name of edges.external) if (!externals.has(name)) externals.set(name, file)
    for (const target of edges.internal) {
      queue.push(target)
    }
  }
  return { files, externals, violations }
}

// ---------------------------------------------------------------------------
// Derived roots
// ---------------------------------------------------------------------------

function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const e of entries) {
      if (e === 'node_modules' || e === 'dist' || e === 'dist-bun' || e === '.git') continue
      const full = join(dir, e)
      let st: ReturnType<typeof statSync>
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (/\.tsx?$/.test(e)) out.push(relative(repoRoot, full))
    }
  }
  for (const top of ['apps', 'packages', 'scripts']) walk(join(repoRoot, top))
  return out.filter((f) => !isTestFile(f))
}

/**
 * Every module that can end up executing in a process that hosts the daemon —
 * DERIVED from what modules do, never listed.
 *
 * A hand-written list is an inventory, and the review that broke the first
 * version of this test broke it exactly there: `scripts/cli.ts` and
 * `scripts/host.ts` both run the daemon in-process and were in nobody's list, so
 * a static SDK import in either was invisible. The three rules below are
 * properties, so the next entry point is covered on the day it is written.
 */
function daemonAddressSpaceRoots(): string[] {
  const roots = new Set<string>([
    'apps/daemon/src/index.ts',
    'apps/daemon/src/daemon.ts',
    // The compiled binary: `podium all-in-one` hosts the daemon in this process.
    COMPILED_ENTRY,
    // Named because POD-2690's conformance audit named them: a failure message
    // that says which of these re-tainted the daemon is worth the four lines.
    // The one-shot headless turns moved into the headless family (POD-4614).
    'packages/harness/src/driver/families/headless/turn.ts',
    'packages/harness/src/driver/families/headless/runtime.ts',
    'apps/daemon/src/host-runtime.ts',
    'apps/daemon/src/control/context.ts',
  ])
  for (const file of sourceFiles()) {
    const src = readFileSync(join(repoRoot, file), 'utf8')
    // 1. Boots a daemon in this process.
    if (/\bstartDaemon\s*\(/.test(src) && file !== 'apps/daemon/src/daemon.ts') roots.add(file)
    // 2. Pulls in the daemon module, statically or dynamically.
    if (/['"][^'"]*apps\/daemon\/src\/daemon(?:\.js)?['"]/.test(src)) roots.add(file)
    // 3. IS a worker entry. A worker_threads Worker shares this process's address
    //    space and RSS ceiling, so its graph is the daemon's graph. `parentPort`
    //    is the signature of being one — derived, so a new worker is covered.
    //    Standalone build/lint tools are not daemon hosts merely because they use
    //    a worker thread; a script that boots or imports the daemon is still a
    //    root through rules 1 and 2 above.
    if (!file.startsWith('scripts/') && /parentPort/.test(src) && /node:worker_threads/.test(src))
      roots.add(file)
  }
  return [...roots].sort()
}

// ---------------------------------------------------------------------------

describe('the Claude Agent SDK does not run in any process that hosts the daemon', () => {
  const roots = daemonAddressSpaceRoots()
  const graph = closure(roots)

  it('is unreachable from every daemon-hosting entry point, by import edge and not by name', () => {
    const importer = graph.externals.get(SDK)
    expect(
      importer,
      importer
        ? `${importer} pulls ${SDK} back into a process that hosts the daemon. That package ` +
            `is third-party code driving a long-running agent: in-process, its crashes are ` +
            `the daemon's crashes and its memory is the daemon's memory, so one bad turn ` +
            `takes down every session on the machine. Since POD-4499 nothing loads it ` +
            `anywhere — the family speaks the CLI's stream-json wire directly.`
        : '',
    ).toBeUndefined()
  })

  it('is unreachable from each root individually, so no root hides behind another', () => {
    for (const root of roots) {
      expect(closure([root]).externals.get(SDK), `${root} reaches ${SDK}`).toBeUndefined()
    }
  })

  it('derives the daemon-hosting entry points instead of listing them', () => {
    // The specific ones an adversarial review used to defeat the hand-written
    // list. If a refactor moves them, the derivation should still find whatever
    // replaced them — hence the rule assertions below, not just these names.
    expect(roots).toContain('scripts/daemon.ts')
    expect(roots).toContain('scripts/cli.ts') // from-source `podium all-in-one`
    expect(roots).toContain('scripts/host.ts') // `bun run host`
    expect(roots).toContain(COMPILED_ENTRY) // the shipped binary
    expect(roots).toContain('apps/daemon/src/discovery-worker.ts') // worker thread
    // Every module that boots a daemon in-process is a root, by rule.
    for (const file of sourceFiles()) {
      const src = readFileSync(join(repoRoot, file), 'utf8')
      if (/\bstartDaemon\s*\(/.test(src) && file !== 'apps/daemon/src/daemon.ts') {
        expect(roots, `${file} boots a daemon but is not a root`).toContain(file)
      }
    }
  })

  it('still sees what an ALLOWED module loader loads', () => {
    // The ban has an allowance list, and an allowance that does not pin its own
    // specifiers is a hole with a comment on it. (This control once named the
    // node-pty backend; the node-pty fallback was removed in 61b8e2ef0 and the
    // allowance entry for its deleted file is inert — the live example is the
    // Bun sqlite builtin below.)
    const source = readFileSync(join(repoRoot, 'packages/runtime/src/sqlite/bun.ts'), 'utf8')
    expect(requirerLoads(source).specifiers).toContain('bun:sqlite')
  })

  it('reads a backtick specifier as the literal it is', () => {
    // ONE CHARACTER defeated the previous walker: extractImports accepts only
    // ' and ", so `await import(`<sdk>`)` was invisible — no indirection, no new
    // idiom, and nothing else in the repo caught it.
    const sample = ['const a = await import(`some-pkg`)', 'const b = require(`other-pkg`)'].join(
      '\n',
    )
    const found: string[] = []
    for (const m of sample.matchAll(LITERAL_CALL)) {
      const v = literalOf(m, 1)
      if (v) found.push(v)
    }
    expect(found).toEqual(['some-pkg', 'other-pkg'])
  })

  // THE DEFEAT BATTERY, from an independent review that derived it BEFORE this fix
  // was written — thirteen ways to get a module into this process past an
  // import-graph walk. Measured against the walker at the time: three controls
  // red, ten defeats green. They live here as a table rather than in a shell
  // script so they run whenever anyone touches this file, and so a fix that
  // closes one shape and leaves its neighbours open fails immediately — which is
  // exactly what the FIRST attempt at this fix did, closing the house idiom and
  // falling to `createRequire as cr`.
  const SPEC = '@anthropic-ai/claude-agent-sdk'
  const BATTERY: readonly { id: string; what: string; code: string }[] = [
    { id: 'S0', what: 'quoted static import', code: `import { query } from '${SPEC}'` },
    { id: 'S0b', what: 'quoted await import()', code: `const m = await import('${SPEC}')` },
    { id: 'S0c', what: 'quoted require()', code: `const m = require('${SPEC}')` },
    { id: 'A0', what: 'template-literal import', code: 'const m = await import(`' + SPEC + '`)' },
    {
      id: 'A0b',
      what: 'template-literal through a requirer',
      code: `const req = createRequire(import.meta.url)\nconst m = req(\`${SPEC}\`)`,
    },
    {
      id: 'A1',
      what: 'direct createRequire call',
      code: `const m = createRequire(import.meta.url)('${SPEC}')`,
    },
    {
      id: 'A2',
      what: 'the house idiom',
      code: `const req = createRequire(import.meta.url)\nconst m = req('${SPEC}')`,
    },
    {
      id: 'A2b',
      what: 'the house idiom under an import alias',
      code: `import { createRequire as cr } from 'node:module'\nconst req = cr(import.meta.url)\nconst m = req('${SPEC}')`,
    },
    {
      id: 'A3',
      what: 'alias of the requirer',
      code: `const req = createRequire(import.meta.url)\nconst r = req\nconst m = r('${SPEC}')`,
    },
    {
      id: 'A4',
      what: 'requirer parked on a property',
      code: `const io = { req: createRequire(import.meta.url) }\nconst m = io.req('${SPEC}')`,
    },
    {
      id: 'A5',
      what: 'resolve then import',
      code: `const req = createRequire(import.meta.url)\nconst m = await import(req.resolve('${SPEC}'))`,
    },
    {
      id: 'A6',
      what: 'concatenated specifier',
      code: `const req = createRequire(import.meta.url)\nconst m = req('@anthropic-ai/' + 'claude-agent-sdk')`,
    },
    {
      id: 'A7',
      what: 'requirer exported across a module boundary',
      code: `export const req = createRequire(import.meta.url)`,
    },
    {
      id: 'A8',
      what: 'rebound requirer',
      code: `const load = createRequire(import.meta.url)\nconst g = load\nconst m = g('${SPEC}')`,
    },
  ]

  it.each(BATTERY)('catches $id — $what', ({ code }) => {
    // "Caught" means either: the capability is refused outright (the ban), or the
    // specifier is resolved and becomes a visible edge. Both end in a red suite
    // for a real module; what must never happen is neither.
    const banned = requirerViolations('apps/daemon/src/probe.ts', stripComments(code)).length > 0
    const resolved = [...code.matchAll(LITERAL_CALL)].some((m) => literalOf(m, 1) === SPEC)
    const imported = extractImports(code).some((r) => r.specifier === SPEC)
    expect(
      banned || resolved || imported,
      `this shape puts ${SPEC} in the daemon's heap and nothing here objects:\n${code}`,
    ).toBe(true)
  })

  // ROUND 4's SHAPES. An adversarial review found the capability ban has a floor:
  // inside an ALLOWED file every parking trick works again, an allowed file can
  // lend its requirer to a borrower that never names the token, and createRequire
  // is not the only door. These are those shapes, evaluated in an ALLOWED file —
  // the configuration where the earlier layers are by design silent.
  const ALLOWED_FILE = 'packages/pty/src/backends/node-pty-backend.ts'
  const ROUND4: readonly { id: string; what: string; code: string }[] = [
    {
      id: 'G1',
      what: 'assignment with no declarator, in an allowed file',
      code: `let r\nr = createRequire(import.meta.url)\nconst m = r('${SPEC}')`,
    },
    {
      id: 'G4',
      what: 'requirer on a property, in an allowed file',
      code: `const io = { r: createRequire(import.meta.url) }\nconst m = io.r('${SPEC}')`,
    },
    {
      id: 'G5',
      what: 'destructured requirer, in an allowed file',
      code: `const [r] = [createRequire(import.meta.url)]\nconst m = r('${SPEC}')`,
    },
    {
      id: 'G6',
      what: 'requirer returned from a function, in an allowed file',
      code: `function mk() { return createRequire(import.meta.url) }\nconst m = mk()('${SPEC}')`,
    },
    {
      id: 'R2',
      what: 'borrower of a lent requirer, naming no capability token',
      code: `import { lentReq } from '@podium/process/pty'\nconst m = lentReq('${SPEC}')`,
    },
    {
      id: 'F1',
      what: 'Module._load — a different door',
      code: `import Module from 'node:module'\nconst m = Module._load('${SPEC}', null, false)`,
    },
    {
      id: 'F3',
      what: 'new Function returning require',
      code: `const m = new Function('return require')()('${SPEC}')`,
    },
    {
      id: 'F6',
      what: 'Module.prototype.require',
      code: `import Module from 'node:module'\nconst m = Module.prototype.require.call(module, '${SPEC}')`,
    },
  ]

  it.each(ROUND4)('catches $id — $what', ({ code }) => {
    // Evaluated as an ALLOWED file on purpose: that is where the capability ban is
    // deliberately silent, so anything caught here is caught by a different layer.
    const banned = requirerViolations(ALLOWED_FILE, stripComments(code)).length > 0
    expect(banned, `an allowed file can do this and nothing objects:\n${code}`).toBe(true)
  })

  it('refuses an allowed file that lends its requirer out', () => {
    // The premise of the ban is that a capability must be obtained before it can be
    // hidden. An export hands it to callers with no token left to ban.
    const lending = `const req = createRequire(import.meta.url)\nexport const lentReq = req`
    expect(
      requirerViolations('packages/pty/src/backends/node-pty-backend.ts', lending).join(' '),
    ).toContain('EXPORTS it')
  })

  it('does not object to the ordinary code around it', () => {
    // The other half of pinning a class: a ban that fires on everything is not a
    // guard, it is noise that gets deleted. These are shapes daemon modules
    // legitimately contain and must stay silent.
    for (const clean of [
      "import { join } from 'node:path'",
      "const mod = await import('./sibling.js')",
      'const x = someFn(import.meta.url)',
      "const y = { resolve: (s: string) => s }\ny.resolve('anything')",
    ]) {
      expect(
        requirerViolations('apps/daemon/src/probe.ts', stripComments(clean)),
        `false positive on: ${clean}`,
      ).toEqual([])
    }
  })

  it('refuses to let a daemon module hold a module loader at all', () => {
    // THE BAN. Not a parser: a review derived thirteen shapes that hide a load
    // from an import-graph walk, and three of them are unresolvable by anything.
    // The capability has to be obtained before it can be hidden, so the token is
    // what is banned — every spelling of every shape dies at once, whatever the
    // local name it is imported under.
    expect(
      graph.violations,
      graph.violations.length > 0 ? graph.violations.join('\n') : '',
    ).toEqual([])
  })

  it('the compiled entry reaches no SDK host by any path', () => {
    // The all-in-one binary hosts the daemon in the CLI's process. The old
    // sentinel dispatch is gone with the helper child: the entry must name no
    // SDK host, and the graph walk (which now drops nothing) must find no SDK
    // edge from it either. A review once defeated a text-only spelling check
    // with a one-hop indirection — the graph half below is what catches that.
    expect(closure([COMPILED_ENTRY]).externals.get(SDK)).toBeUndefined()
    expect(compiledEntryReachesSdkHost(), 'the retired host dispatch must stay retired').toBe(false)
  })

  // ---- guards on the walker itself ------------------------------------------
  // Every assertion above is negative, and a negative assertion is worth only the
  // reach of the thing making it. These pin that reach. Each one has been broken
  // on purpose and confirmed to go red.

  it('walks far enough for the absence above to mean anything', () => {
    expect(graph.files.has(ENGINE_HOST)).toBe(true)
    expect(graph.files.has(ENGINE_WIRE)).toBe(true)
    expect(graph.files.has('apps/daemon/src/discovery-jobs.ts')).toBe(true)
    expect([...graph.files].some((f) => f.startsWith('packages/harness/src/'))).toBe(true)
    expect(graph.files.size).toBeGreaterThan(100)
    expect(graph.externals.size).toBeGreaterThan(0)
  })

  it('finds the SDK when it IS imported, so a clean result is a real result', () => {
    // The deleted helper was the old positive control. The control below is
    // synthetic instead — a three-file chain built on disk importing the SDK
    // by name — so it cannot drift into vacuity with a refactor.
    const dir = mkdtempSync(join(tmpdir(), 'podium-sdk-witness-'))
    try {
      writeFileSync(join(dir, 'leaf.ts'), `export { query } from '${SDK}'\n`)
      writeFileSync(join(dir, 'middle.ts'), `export * from './leaf.js'\n`)
      writeFileSync(join(dir, 'root.ts'), `import { query } from './middle.js'\nquery\n`)
      const seen = new Set<string>()
      const found: string[] = []
      const walk = (abs: string): void => {
        if (seen.has(abs)) return
        seen.add(abs)
        for (const ref of extractImports(readFileSync(abs, 'utf8'))) {
          if (ref.specifier.startsWith('.')) {
            const next = existsFile(resolve(dirname(abs), ref.specifier))
            if (next) walk(next)
          } else found.push(externalName(ref.specifier))
        }
      }
      walk(join(dir, 'root.ts'))
      expect(seen.size, 'the chain must be three files, or it is not two hops').toBe(3)
      expect(found).toContain(SDK)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('follows `export … from`, on a chain that actually contains one', () => {
    // THIS CONTROL WAS WRONG AND A REVIEW CAUGHT IT. Its chain used to be a plain
    // two-hop IMPORT, so blinding re-export edges entirely left the suite green —
    // a vacuity control that was itself vacuous. The chain below really does hang
    // on an `export … from` edge, built on disk so it cannot drift into being an
    // import again.
    const dir = mkdtempSync(join(tmpdir(), 'podium-reexport-'))
    try {
      writeFileSync(join(dir, 'leaf.ts'), `export { query } from '${SDK}'\n`)
      writeFileSync(join(dir, 'middle.ts'), `export * from './leaf.js'\n`)
      writeFileSync(join(dir, 'root.ts'), `import { query } from './middle.js'\nquery\n`)
      const seen = new Set<string>()
      const found: string[] = []
      const walk = (abs: string): void => {
        if (seen.has(abs)) return
        seen.add(abs)
        for (const ref of extractImports(readFileSync(abs, 'utf8'))) {
          if (ref.specifier.startsWith('.')) {
            const next = existsFile(resolve(dirname(abs), ref.specifier))
            if (next) walk(next)
          } else found.push(externalName(ref.specifier))
        }
      }
      walk(join(dir, 'root.ts'))
      expect(seen.size, 'the chain must be three files, or it is not two hops').toBe(3)
      expect(found).toContain(SDK)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never lets the family fork: no child_process import at all outside tests', () => {
    // SPEC §7, AS A TEST. Engine spawns AND one-shot turns go through the
    // session layer's process owner (podium-host, POD-4614); a family that
    // forks directly builds a child no restart could re-adopt. Type-only
    // imports are refused too now: the last one (codex's exec-turn holding an
    // injected `ChildProcess`, the spec §7 D8 amendment) went with the raw
    // one-shot children, and a family that names a child process type is
    // holding a process it did not get from the owner. Comments naming the
    // rule are not imports.
    const violations: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        const st = statSync(full)
        if (st.isDirectory()) {
          walk(full)
          continue
        }
        if (!/\.tsx?$/.test(entry) || isTestFile(relative(repoRoot, full))) continue
        const source = stripComments(readFileSync(full, 'utf8'))
        if (
          /^\s*import\s+[^'"]*from\s+['"]node:child_process['"]/m.test(source) ||
          /(?:^|[^.\w$])(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/.test(
            source,
          )
        ) {
          violations.push(relative(repoRoot, full))
        }
      }
    }
    walk(join(repoRoot, 'packages/harness/src/driver/families'))
    expect(violations, violations.join('\n')).toEqual([])
  })

  it('the engine host takes the session owner rather than a spawn mechanism', () => {
    // The structural half of the fork ban: the claude engine host's deps
    // carry the session-owned process verbs (`engines`) and a scope-only
    // supervision port, so there is no second spawn path to audit. The old
    // supervision verbs are gone with the migration — a family file naming
    // them is the lifecycle decision sitting in the wrong place.
    const source = readFileSync(join(repoRoot, ENGINE_HOST), 'utf8')
    expect(source).toMatch(/engines\?: SessionEngineOwner<Claude[^>]+>/)
    expect(source).toContain('startEngine')
    expect(source).toContain("supervision?: Pick<EngineSupervisor, 'scopeUnitFor'>")
    expect(source).not.toContain('spawnHeadless')
    expect(source).not.toContain('attachHeadless')
  })
})
