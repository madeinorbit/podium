/**
 * SHADOWING SWEEP — the merge defect neither git nor the typechecker reports.
 *
 * Three ways a merge can go wrong, and only two of them tell you [POD-1246]:
 *
 *   CONFLICT   both sides edited the same lines        → git reports it
 *   BREAKAGE   one side edited lines the other depends on → git silent,
 *                                                          typechecker reports it
 *   SHADOWING  both sides ADDED the same declaration   → git silent,
 *                                                        TYPECHECKER SILENT,
 *                                                        and it runs
 *
 * Shadowing is the only one where a GREEN TREE IS ACTIVELY WRONG. It is also the
 * most likely outcome whenever two branches independently implement the same
 * function against different storage — which is the definition of a catch-up
 * merge between branches that both rebuilt the same subsystem.
 *
 * The case that produced this script: `SyncRepository` ended up with
 * `readFeedIdentity()` declared TWICE — main's reading `sync_feed WHERE id = 1`,
 * integration's reading `feed_identity WHERE singleton = 1`. Neither side edited
 * the other's lines, so git auto-merged them as adjacent additions; tsgo reported
 * nothing; the second definition silently won. A per-package typecheck came back
 * clean on a class that queried the wrong table.
 *
 * WHAT THIS CHECKS, deliberately narrow so it can be believed:
 *   1. duplicate class MEMBER names within one class body
 *   2. duplicate top-level exported declaration names within one module
 *
 * Both are textual and both are cheap. TypeScript legitimately permits neither
 * in the shapes matched here (overload signatures are excluded — see below), so a
 * hit is a defect rather than a style opinion.
 *
 * NOT a general linter: it will not catch a shadow spread across two files, or a
 * duplicate re-export through a barrel. It catches the one shape that actually
 * happened, which is worth more than a broader check nobody runs.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOTS = ['apps', 'packages', 'scripts'] as const
const SKIP = new Set([
  'node_modules',
  'dist',
  'build',
  '.expo',
  'coverage',
  'target',
  '__fixtures__',
])

export interface ShadowFinding {
  file: string
  kind: 'class-member' | 'module-export'
  name: string
  lines: number[]
}

/** Strip line comments, block comments and string bodies so a name inside prose
 *  or SQL never counts as a declaration. Newlines are preserved so line numbers
 *  stay true — the POD-1246 lesson that a detector must report WHERE. */
export function blankNoise(src: string): string {
  let out = ''
  let i = 0
  const keepNewlines = (s: string) => s.replace(/[^\n]/g, ' ')
  while (i < src.length) {
    const two = src.slice(i, i + 2)
    if (two === '//') {
      const end = src.indexOf('\n', i)
      const stop = end === -1 ? src.length : end
      out += keepNewlines(src.slice(i, stop))
      i = stop
    } else if (two === '/*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end === -1 ? src.length : end + 2
      out += keepNewlines(src.slice(i, stop))
      i = stop
    } else if (src[i] === "'" || src[i] === '"' || src[i] === '`') {
      const quote = src[i]
      let j = i + 1
      while (j < src.length && src[j] !== quote) j += src[j] === '\\' ? 2 : 1
      out += quote + keepNewlines(src.slice(i + 1, j)) + (src[j] ?? '')
      i = j + 1
    } else {
      out += src[i]
      i += 1
    }
  }
  return out
}

/** What a same-named class member is, for the purpose of deciding whether a
 *  second one shadows the first. TypeScript lets a name repeat inside a class
 *  for two legal reasons, and both were being reported as defects [POD-2817]:
 *
 *    OVERLOAD SET  n signatures + 1 implementation — only the implementation
 *                  has a body, so bodies, not declarations, are what to count.
 *    ACCESSOR PAIR `get x()` and `set x()` — both have bodies, and sharing the
 *                  name is the entire point. One getter and one setter is one
 *                  accessor pair, not two declarations.
 *
 *  So a member is keyed by ACCESSOR KIND, and a kind is shadowed only when more
 *  than one of its declarations carries an implementation body. Two getters is
 *  still a defect; a getter beside a setter is not. */
type MemberKind = 'get' | 'set' | 'method'

interface MemberDecl {
  line: number
  kind: MemberKind
  hasBody: boolean
  static: boolean
}

/** `get`/`set` out of a member's modifier run. Matched with a trailing `\s` so a
 *  member NAMED `get` (`  get(key: string): V {`) stays a plain method — there
 *  the keyword is the name and no modifier follows it. */
function accessorKind(mods: string): MemberKind {
  if (/(?:^|\s)get\s/.test(mods)) return 'get'
  if (/(?:^|\s)set\s/.test(mods)) return 'set'
  return 'method'
}

/** Duplicate members inside a single class body, tracked by brace depth. */
function classMemberDupes(file: string, clean: string): ShadowFinding[] {
  const lines = clean.split('\n')
  const findings: ShadowFinding[] = []
  let depth = 0
  let classDepth: number | null = null
  let seen = new Map<string, MemberDecl[]>()

  const flush = () => {
    for (const [name, decls] of seen) {
      // Only implementations can shadow: a signature without a body contributes
      // no runtime behaviour for a later definition to silently win over.
      const bodies = decls.filter((d) => d.hasBody)
      const shadowed = bodies.filter(
        (d) => bodies.filter((o) => o.kind === d.kind && o.static === d.static).length > 1,
      )
      if (shadowed.length > 0) {
        findings.push({ file, kind: 'class-member', name, lines: shadowed.map((d) => d.line) })
      }
    }
    seen = new Map()
  }

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n] ?? ''
    if (classDepth === null && /^\s*(export\s+)?(abstract\s+)?class\s+\w+/.test(line)) {
      classDepth = depth
    }
    if (classDepth !== null && depth === classDepth + 1) {
      // A member declaration: `name(` or `name<` at one indent inside the class.
      // `readonly`/`private`/`static`/`async`/`get`/`set` may prefix it.
      const m =
        /^ {2}((?:(?:public|private|protected|readonly|static|abstract|async|override|get|set)\s+)*)([A-Za-z_$][\w$]*)\s*[(<]/.exec(
          line,
        )
      if (m) {
        const mods = m[1] as string
        const name = m[2] as string
        if (!['constructor', 'if', 'for', 'while', 'switch', 'return', 'catch'].includes(name)) {
          const kind = accessorKind(mods)
          const at = seen.get(name) ?? []
          at.push({
            line: n + 1,
            kind,
            hasBody: !declarationLacksBody(lines, n),
            static: /\bstatic\s/.test(mods),
          })
          seen.set(name, at)
        }
      }
    }
    for (const ch of line) {
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (classDepth !== null && depth === classDepth) {
          flush()
          classDepth = null
        }
      }
    }
  }
  flush()
  return findings
}

/** True when the declaration starting at `n` has NO implementation body — an
 *  overload signature, or an `abstract`/`declare` member. A TypeScript overload
 *  set is two or more signatures plus one implementation, all sharing a name —
 *  legal, and the false positive that taught people to wave this gate through
 *  [POD-1355]. Only the implementation can shadow, so only bodies are counted.
 *
 *  A signature may wrap across lines; walk forward until the parameter list
 *  closes, then decide on whether a body brace opens on that line.
 *
 *  BOTH callers use this. The class-member path used to test for a trailing `;`
 *  instead, which silently never fired: a class overload signature carries no
 *  semicolon (`  on(e: 'close', l: () => void): this`), so every overload set in
 *  the tree was reported as a merge defect [POD-2817]. */
function declarationLacksBody(lines: readonly string[], n: number): boolean {
  let depth = 0
  let opened = false
  for (let i = n; i < lines.length; i++) {
    const line = lines[i] ?? ''
    for (const ch of line) {
      if (ch === '(') {
        depth++
        opened = true
      } else if (ch === ')') {
        depth--
      }
    }
    // Parameter list closed: whatever else is on this line (a return type, then
    // either `{` or nothing) decides signature vs implementation.
    if (opened && depth === 0) return !/\{\s*$/.test(line)
  }
  return false
}

/** Duplicate top-level exported declarations in one module. */
function moduleExportDupes(file: string, clean: string): ShadowFinding[] {
  const lines = clean.split('\n')
  const seen = new Map<string, number[]>()
  for (let n = 0; n < lines.length; n++) {
    const m =
      /^export\s+(?:declare\s+)?(?:const|let|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(
        lines[n] ?? '',
      )
    if (!m) continue
    if (
      /^export\s+(?:declare\s+)?function\b/.test(lines[n] ?? '') &&
      declarationLacksBody(lines, n)
    )
      continue
    const name = m[1] as string
    const at = seen.get(name) ?? []
    at.push(n + 1)
    seen.set(name, at)
  }
  const findings: ShadowFinding[] = []
  for (const [name, at] of seen) {
    // `export const X` + `export type X` is the idiomatic zod schema+type pair.
    if (at.length > 1) {
      const kinds = new Set(
        at.map((l) => /export\s+(?:declare\s+)?(\w+)/.exec(lines[l - 1] ?? '')?.[1]),
      )
      const zodPair = kinds.size === at.length && kinds.has('type')
      // The pool installs schema fields at runtime and declares their types by
      // merging one interface into its model class. The interface emits no
      // value that could replace the class; a second class still shadows it.
      const classInterfacePair = at.length === 2 && kinds.has('class') && kinds.has('interface')
      if (!zodPair && !classInterfacePair)
        findings.push({ file, kind: 'module-export', name, lines: at })
    }
  }
  return findings
}

export function scanSource(file: string, src: string): ShadowFinding[] {
  // A file still carrying conflict markers is not merged yet: both sides' text is
  // present by construction, so every duplicate is expected and reporting them
  // would bury the real hits. Resolve first, then sweep.
  if (/^<<<<<<< |^>>>>>>> /m.test(src)) return []
  const clean = blankNoise(src)
  return [...classMemberDupes(file, clean), ...moduleExportDupes(file, clean)]
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.tsx?$/.test(entry)) out.push(full)
  }
}

export function main(argv: readonly string[] = []): number {
  const only = argv.filter((a) => !a.startsWith('-'))
  const files: string[] = []
  if (only.length > 0) files.push(...only)
  else for (const root of ROOTS) walk(root, files)

  const findings = files.flatMap((f) => scanSource(f, readFileSync(f, 'utf8')))
  if (findings.length === 0) {
    console.log(`ok: no shadowed declarations in ${files.length} file(s)`)
    return 0
  }
  console.error(
    `ERROR: ${findings.length} shadowed declaration(s) — a merge kept BOTH definitions.`,
  )
  console.error('The later one wins at runtime. git did not flag it and neither did tsc.\n')
  for (const f of findings) {
    console.error(`  ${f.file}: ${f.kind} '${f.name}' declared at lines ${f.lines.join(', ')}`)
  }
  return 1
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
