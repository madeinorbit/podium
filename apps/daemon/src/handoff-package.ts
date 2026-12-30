import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { declaredValue, manifestFor } from '@podium/harness'

export { codexTranscriptPlacement } from '@podium/harness'

import type { SessionArchive, TerminalHostPorts } from '@podium/harness/driver/host'
import type { AgentKind, Attribution, IssueId, MachineId, RepoId, SessionId } from '@podium/model'
import { HandoffManifest, type HandoffManifest as HandoffManifestType } from '@podium/model'
import type { HandoffBaseExport } from '@podium/protocol/daemon'
import {
  type BaseWork,
  bundleBaseWork,
  landBaseWork,
  needsBundle,
  placeWork,
  readBaseWork,
  writtenFilesIn,
} from './base-checkout-move'
import { archivePathParts, validateConversationArchive } from './handoff-driver-bridge'
import { gitWorktree } from './worktree-resolve'

const runFile = promisify(execFile)
const HANDOFF_REF_ROOT = 'refs/podium/handoff'

/** Bundle file formats this reader can interpret, newest last. Widening this
 *  list is the same act as adding an arm to `HandoffManifest` — it is here only
 *  so the refusal below can NAME what it supports. */
const READABLE_BUNDLE_FORMATS = [1, 2] as const

/**
 * What a bundle header says, read uniformly across file formats — **the one
 * place in the daemon that knows a manifest has versions** (POD-1153).
 *
 * The v1 -> v2 lift lives HERE, in the read path, and the shape of this type is
 * the whole reason it is not just `HandoffManifest`:
 *
 *   - `exportedAt` normalises v1's flat key and v2's `exported.at` to one
 *     reading, so a caller never spells the export time two ways.
 *   - `attribution` is `null` FOR A V1 BUNDLE, and that null is load-bearing. A
 *     v1 file never recorded a principal, so there is nothing to lift; the
 *     tempting move — synthesizing an actor so every bundle looks uniform —
 *     would write invented provenance into the one record whose entire job is to
 *     say who really did this (ADR 9 D5 A3, and ADR 9 D8 S5 forbids defaulting
 *     the on-behalf-of half to an operator or an owner). "Not recorded" and
 *     "recorded as nobody" are different facts and this keeps them apart.
 *   - `claimedOwner` is named for what it is. **It is PROVENANCE and it is NEVER
 *     an authorization input.** A bundle is payload from a machine outside this
 *     trust domain, so ADR 3 D7 is absolute: the import path decides ownership
 *     and visibility from its OWN authenticated transport principal, and a file
 *     claiming an owner confers nothing — not ownership, not visibility, not a
 *     right. A field called `owner` in scope at an import site invites exactly
 *     the wrong reading, so the name carries the warning that a comment alone
 *     would not.
 */
export interface HandoffBundleHeader {
  manifest: HandoffManifestType
  /** The export timestamp, wherever this format keeps it. */
  exportedAt: string
  /** WHO exported it, inseparably from WHEN — or `null` for a v1 bundle, which
   *  never carried a principal. Never synthesized. */
  attribution: { at: string; by: Attribution } | null
  /** PROVENANCE ONLY — see the type's docs. Never an authorization input. */
  claimedOwner: string | null
}

/**
 * Parse a bundle manifest of any readable format into one reading.
 *
 * Fails CLOSED on anything it cannot interpret, including a format newer than
 * this reader: guessing at an unknown version is how a reader silently drops a
 * key it did not know was load-bearing. The refusal names the format so an
 * operator can tell "your Podium is older than this bundle" from "this bundle is
 * corrupt", which are the same empty failure otherwise.
 */
export function readHandoffManifest(raw: unknown): HandoffBundleHeader {
  const parsed = HandoffManifest.safeParse(raw)
  if (!parsed.success) {
    const format = (raw as { format?: unknown } | null)?.format
    if (typeof format === 'number' && !READABLE_BUNDLE_FORMATS.includes(format as 1 | 2))
      throw new Error(
        `handoff bundle format ${format} is not readable by this Podium (supports ${READABLE_BUNDLE_FORMATS.join(', ')})`,
      )
    throw new Error(`unreadable handoff manifest: ${parsed.error.issues[0]?.message ?? 'invalid'}`)
  }
  const manifest = parsed.data
  if (manifest.format === 2)
    return {
      manifest,
      exportedAt: manifest.exported.at,
      attribution: manifest.exported,
      claimedOwner: manifest.owner,
    }
  return {
    manifest,
    exportedAt: manifest.exportedAt,
    // v1 recorded neither, and this reader does not invent either.
    attribution: null,
    claimedOwner: null,
  }
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  // The C locale: a failure's words are matched (a full disk).
  const { stdout } = await runFile('git', args, {
    cwd,
    env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...env },
  })
  return stdout.trim()
}

/** The root of the LINKED worktree containing `cwd`, or null (main checkout, or
 *  not a repo). POD-657 and POD-665 each built this classification independently
 *  and hit the same trap — `git rev-parse` echoes an unknown flag and exits 0, so
 *  a shifted parse reads every main checkout as a worktree, failing OPEN on the
 *  one rule forbids. Collapsed here onto `gitWorktree`, the single
 *  hardened primitive, as both branches' commit bodies agreed. */
async function linkedWorktreeRoot(cwd: string): Promise<string | null> {
  const info = await gitWorktree(cwd)
  return info?.kind === 'worktree' ? info.root : null
}

/** What an export moves: a worktree, or (`base`) a session in the repository's project folder. */
export interface ExportSource {
  worktreeRoot: string
  /** Where the agent sits inside it. */
  subpath: string
  base?: true
}

/**
 * The checkout this export is about, and where the agent sits inside it.
 *
 * Three layers, mirroring the client's `handoffSource` gate but
 * decided here against git truth: the worktree CONTAINING the session's cwd; else,
 * when that cwd has drifted off any worktree, the attached issue's worktree,
 * which is still the session's home; else the project folder it sits in (POD-9482),
 * which is never packed whole (`base-checkout-move.ts`).
 */
export async function resolveExportSource(
  cwd: string,
  fallbackCwd?: string,
): Promise<ExportSource> {
  const info = await gitWorktree(cwd)
  const inside = (root: string): string => {
    const subpath = relative(root, cwd)
    return subpath.startsWith('..') ? '' : subpath
  }
  if (info?.kind === 'worktree') return { worktreeRoot: info.root, subpath: inside(info.root) }
  const anchored = fallbackCwd ? await linkedWorktreeRoot(fallbackCwd) : null
  if (anchored) return { worktreeRoot: anchored, subpath: '' }
  if (info?.kind === 'main')
    return { worktreeRoot: info.root, subpath: inside(info.root), base: true }
  throw new Error('the folder of this session is not in a git repository')
}

/** The subdir to resume in on the target: the same place inside the worktree the
 *  agent was working, when the imported tree actually has it. A branch that never
 *  created that directory must not fail the whole handoff — land at the root. */
async function landingCwd(worktreeRoot: string, subpath?: string): Promise<string> {
  const parts = (subpath ?? '')
    .split(/[\\/]+/u)
    .filter((part) => part && part !== '.' && part !== '..')
  if (parts.length === 0) return worktreeRoot
  const target = join(worktreeRoot, ...parts)
  const exists = await stat(target).then(
    (info) => info.isDirectory(),
    () => false,
  )
  return exists ? target : worktreeRoot
}

export async function buildSnapshotCommit(
  cwd: string,
  /**
   * NOT AN ID — a git snapshot REF NAME, and renamed to say so (POD-362).
   *
   * It was `sessionId: string`, but its two callers pass different things: the
   * handoff path passes a session id, a workspace peek's export passes
   * `peek-<hash>` (POD-8073). Both are only ever interpolated into a ref, so neither
   * is wrong — what was wrong was the NAME claiming an id space. Branding it
   * would have laundered the peek tag; widening it to a union would have implied
   * the ref cares which one it got. It does not.
   */
  snapshotTag: string,
): Promise<{
  headSha: string
  snapshotSha: string | null
  treeSha: string
  handoffRef: string
}> {
  const scratch = await mkdtemp(join(tmpdir(), 'podium-handoff-index-'))
  const env = { GIT_INDEX_FILE: join(scratch, 'index') }
  const handoffRef = `${HANDOFF_REF_ROOT}/${snapshotTag}`
  try {
    const headSha = await git(cwd, ['rev-parse', 'HEAD'])
    await git(cwd, ['read-tree', 'HEAD'], env)
    await git(cwd, ['add', '-A'], env)
    const tree = await git(cwd, ['write-tree'], env)
    const headTree = await git(cwd, ['rev-parse', 'HEAD^{tree}'])
    if (tree === headTree) return { headSha, snapshotSha: null, treeSha: tree, handoffRef }
    const snapshotSha = await git(
      cwd,
      ['commit-tree', tree, '-p', headSha, '-m', `Podium handoff snapshot ${snapshotTag}`],
      env,
    )
    await git(cwd, ['update-ref', handoffRef, snapshotSha])
    return { headSha, snapshotSha, treeSha: tree, handoffRef }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** Preserve an in-repository worktree's location across machines. Worktrees
 * outside the primary checkout cannot be mapped safely, so old-package placement
 * under `.worktrees/` remains their fallback. */
function repositoryRelativeWorktreePath(
  repoRoot: string,
  worktreeRoot: string,
): string | undefined {
  const path = relative(repoRoot, worktreeRoot)
  if (!path || path === '..' || path.startsWith(`..${sep}`)) return undefined
  return path.split(sep).join('/')
}

function importedWorktreeRoot(
  repoPath: string,
  manifest: HandoffManifestType,
  fallbackName: string,
): string {
  const parts = manifest.worktreeRelativePath?.split('/')
  return parts?.length
    ? join(repoPath, ...parts)
    : join(repoPath, '.worktrees', basename(fallbackName))
}

interface RegisteredWorktree {
  path: string
  branch?: string
}

function registeredWorktrees(porcelain: string): RegisteredWorktree[] {
  return porcelain
    .split('\n\n')
    .map((block) => {
      const lines = block.split('\n')
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length)
      const branch = lines
        .find((line) => line.startsWith('branch refs/heads/'))
        ?.slice('branch refs/heads/'.length)
      return path ? { path, ...(branch ? { branch } : {}) } : null
    })
    .filter((entry): entry is RegisteredWorktree => entry !== null)
}

function worktreeContains(root: string, cwd: string): boolean {
  const resolvedRoot = resolve(root)
  const resolvedCwd = resolve(cwd)
  return resolvedCwd === resolvedRoot || resolvedCwd.startsWith(`${resolvedRoot}${sep}`)
}

interface HandoffResidue {
  format: 1
  sessionId: SessionId
  repoId: RepoId
  branch: string
  worktreeRoot: string
  treeSha: string
}

function residuePathFor(home: string, sessionId: SessionId): string {
  return join(home, '.podium', 'handoff-residue', `${basename(sessionId)}.json`)
}

async function readResidue(home: string, sessionId: SessionId): Promise<HandoffResidue | null> {
  try {
    const value = JSON.parse(
      await readFile(residuePathFor(home, sessionId), 'utf8'),
    ) as Partial<HandoffResidue>
    if (
      value.format !== 1 ||
      value.sessionId !== sessionId ||
      typeof value.repoId !== 'string' ||
      typeof value.branch !== 'string' ||
      typeof value.worktreeRoot !== 'string' ||
      typeof value.treeSha !== 'string'
    )
      return null
    return value as HandoffResidue
  } catch {
    return null
  }
}

async function writeResidue(home: string, residue: HandoffResidue): Promise<void> {
  const path = residuePathFor(home, residue.sessionId)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, JSON.stringify(residue, null, 2), { mode: 0o600 })
}

/** Hash tracked + untracked worktree contents without touching the real index. */
async function currentWorktreeTree(cwd: string): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'podium-handoff-check-'))
  const env = { GIT_INDEX_FILE: join(scratch, 'index') }
  try {
    await git(cwd, ['read-tree', 'HEAD'], env)
    await git(cwd, ['add', '-A'], env)
    return await git(cwd, ['write-tree'], env)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

function handoffTranscriptFor(agentKind: string) {
  const manifest = manifestFor(agentKind)
  const handoff = manifest ? declaredValue(manifest.handoffTranscript) : undefined
  if (!manifest) throw new Error(`agent kind ${agentKind} has no harness manifest`)
  if (!handoff)
    throw new Error(
      `harness ${manifest.kind} declares handoff unsupported: ${
        manifest.handoffTranscript.supported ? '' : manifest.handoffTranscript.reason
      }`,
    )
  return handoff
}

export function transcriptPlacement(
  manifest: HandoffManifestType,
  newCwd: string,
  home: string,
): string {
  return handoffTranscriptFor(manifest.agentKind).transcriptPlacement({
    cwd: newCwd,
    homeDir: home,
    resumeValue: manifest.resume.value,
    filename: manifest.transcriptFilename,
    ...(manifest.transcriptRelativeDir ? { relativeDir: manifest.transcriptRelativeDir } : {}),
  })
}

/**
 * Where this session's harness-native transcript lives, for an export.
 *
 * EXPORTED for the Agent Runtime contract's `export()` (POD-1761 W3), which
 * needs exactly this and nothing else the handoff package does: an archive is
 * "what another machine needs to resume the CONVERSATION", while a handoff
 * package is that plus a git bundle, a snapshot commit and an ownership
 * manifest. `agentKind` is a plain string because `handoffTranscriptFor` already
 * refuses an unsupported harness with a message naming it — a narrower type here
 * would only move that refusal to the call site's cast.
 */
export async function transcriptForExport(input: {
  agentKind: string
  cwd: string
  resumeValue: string
  home: string
  located?: { stateDir: string; path: string }
}): Promise<{ path: string; relativeDir?: string }> {
  return handoffTranscriptFor(input.agentKind).transcriptForExport({
    ...(input.located ? { located: input.located } : {}),
    cwd: input.cwd,
    homeDir: input.home,
    resumeValue: input.resumeValue,
  })
}

/** Where the harness puts this session's transcript by its folder, whether it is there or not. */
export function transcriptExpectedAt(input: {
  agentKind: string
  cwd: string
  resumeValue: string
  home: string
}): string {
  return handoffTranscriptFor(input.agentKind).transcriptPlacement({
    cwd: input.cwd,
    homeDir: input.home,
    resumeValue: input.resumeValue,
    filename: `${input.resumeValue}.jsonl`,
  })
}

/** Bundle bases are verified on the TARGET (bundle verify needs its prerequisites
 *  present there), but `git bundle create ^<sha>` also needs each base to exist on
 *  the SOURCE — e.g. the target's freshly-fetched origin/main may be unknown here.
 *  Keep only the intersection; an unknown ^sha aborts the whole bundle. */
async function sourceKnownShas(cwd: string, shas: string[]): Promise<string[]> {
  const known: string[] = []
  for (const sha of shas) {
    const ok = await git(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]).then(
      () => true,
      () => false,
    )
    if (ok) known.push(sha)
  }
  return known
}

/** Where both handoff packages (`<sessionId>.tgz`) and workspace-fetch packages
 *  (`<fetchId>.tgz`, POD-658) are staged for transfer. */
export function stageDirFor(home: string): string {
  return join(home, '.podium', 'handoff')
}

/** How long a staged package may sit untouched before a sweep reclaims it.
 *  Deliberately ~120x the worst in-flight window: a transfer pulls the file in
 *  8MB chunks whose per-chunk leg times out at 30s (the server move transport), and a
 *  timed-out chunk aborts the whole transfer — so a package still legitimately
 *  being read is at most 30s-per-remaining-chunk from its last write, never an
 *  hour. Anything past this has no reader left. */
export const STAGE_TTL_MS = 3600_000 // 1 hour

/**
 * Delete abandoned staged packages ([POD-742]).
 *
 * Only the happy path frees a stage file — the source's is deleted when the
 * chunk reader hits EOF, the target's when the import succeeds. A handoff that
 * dies AFTER export (transfer, import, or bundle verify) leaves the source's
 * behind forever: the source never learns the transfer failed, so nothing there
 * can delete it deterministically and only a TTL sweep can reclaim it.
 *
 * Files only, and only `.tgz`: an in-flight export's `packageDir` is an
 * mkdtemp DIRECTORY in this same dir, removed by its own `finally`. Skipping
 * directories keeps this sweep off it regardless of how long an export runs.
 */
export async function sweepHandoffStage(input?: {
  homeDir?: string
  ttlMs?: number
  nowMs?: number
}): Promise<string[]> {
  const stageDir = stageDirFor(input?.homeDir ?? homedir())
  const ttlMs = input?.ttlMs ?? STAGE_TTL_MS
  const now = input?.nowMs ?? Date.now()
  const entries = await readdir(stageDir).catch(() => [] as string[])
  const removed: string[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.tgz')) continue
    const path = join(stageDir, entry)
    const info = await stat(path).catch(() => null)
    // Writes bump mtime, reads do not: age is time since the last chunk landed
    // (target, mid-import) or since tar finished (source, awaiting transfer).
    if (!info?.isFile() || now - info.mtimeMs <= ttlMs) continue
    await rm(path, { force: true }).catch(() => undefined)
    removed.push(path)
  }
  return removed
}

export async function exportHandoffPackage(input: {
  sessionId: SessionId
  cwd: string
  fallbackCwd?: string
  // Any harness: handoffTranscriptFor refuses unknown kinds and unsupported
  // harnesses with a message naming them (same shape as transcriptForExport
  // above), and HandoffManifest.parse narrows to the handoff-capable slice —
  // so this type must not restate the two harnesses that happen to qualify
  // today (POD-4737).
  agentKind: AgentKind
  resume: HandoffManifestType['resume']
  branch: string
  baseShas: string[]
  repoId: RepoId
  title?: string
  issueId?: IssueId
  /** For a session in the project folder: its work's branch on the target, and whether the
   *  folder is this session's alone. */
  base?: { readonly branch: string; readonly alone: boolean }
  sourceMachineId: MachineId
  /** Stamped by the authenticated server transport, never read from a manifest. */
  exportedBy: Attribution
  owner: Extract<HandoffManifestType, { format: 2 }>['owner']
  visibility: Extract<HandoffManifestType, { format: 2 }>['visibility']
  homeDir?: string
  /**
   * THE LIVE CONVERSATION (POD-4306). When a driver handle exists, the caller
   * passes its `export()` archive and the package carries THOSE bytes —
   * the driver boundary owns the conversation. When absent (parked), the
   * file locator below owns it. Never both, never neither without a throw.
   */
  conversation?: SessionArchive
  /** After the process stops, use the same daemon home lookup as a live driver. */
  archiveTranscript?: TerminalHostPorts['archiveTranscript']
}): Promise<{
  manifest: HandoffManifestType
  stagePath: string
  sizeBytes: number
  /** What was packed of a project folder, and what stayed there. */
  base?: HandoffBaseExport
}> {
  const home = input.homeDir ?? homedir()
  const stageDir = stageDirFor(home)
  await mkdir(stageDir, { recursive: true, mode: 0o700 })
  // Reclaim packages abandoned by earlier failed handoffs. Here (and at daemon
  // start) rather than on a timer of its own: staging is the only thing that
  // fills this dir, so an export is exactly when a stale neighbour matters.
  await sweepHandoffStage({ homeDir: home })
  const packageDir = await mkdtemp(join(stageDir, `${input.sessionId}-`))
  const stagePath = join(stageDir, `${input.sessionId}.tgz`)
  // Every git operation below belongs to the WORKTREE, not the session's cwd:
  // the cwd may be a subdir of it, or (after drift) somewhere else entirely.
  const source = await resolveExportSource(input.cwd, input.fallbackCwd)
  const cwd = source.worktreeRoot
  if (source.base && !input.base) throw new Error('only worktree sessions can be handed off')
  const snapshot = source.base ? undefined : await buildSnapshotCommit(cwd, input.sessionId)
  try {
    const baseShas = await sourceKnownShas(cwd, input.baseShas)
    const noBase = () => new Error('no bundle base shared between source and target repositories')
    const branch = snapshot && (await git(cwd, ['branch', '--show-current']))
    if (snapshot && !branch) throw new Error('detached HEAD cannot be handed off')
    if (snapshot && baseShas.length === 0) throw noBase()
    // THE DRIVER OWNS THE BYTES WHEN IT HAS THEM (POD-4306). A live handle's
    // archive carries the conversation the driver vouches for; a parked
    // session has no handle, so the file locator below owns it. The workspace
    // snapshot above runs either way — this branch never replaces full handoff.
    let transcriptFilename: string
    let transcriptRelativeDir: string | undefined
    let transcriptBytes: Uint8Array | undefined
    let transcriptPath: string | undefined
    if (input.conversation) {
      validateConversationArchive(input.conversation, {
        sessionId: input.sessionId,
        agentKind: input.agentKind,
        resume: input.resume,
      })
      const first = input.conversation.files[0]
      if (!first) throw new Error('handoff refused: conversation archive is empty')
      const parts = archivePathParts(first.path)
      transcriptFilename = parts.filename
      transcriptRelativeDir = parts.relativeDir
      transcriptBytes = first.bytes
    } else {
      const locate =
        input.archiveTranscript ?? ((request) => transcriptForExport({ ...request, home }))
      const transcript = await locate({
        agentKind: input.agentKind,
        // Claude buckets transcripts by cwd, so look in the bucket the agent ran
        // in — the drifted cwd reconstructed from the worktree root + subpath.
        cwd: join(cwd, source.subpath),
        resumeValue: input.resume.value,
      })
      transcriptFilename = basename(transcript.path)
      transcriptRelativeDir = transcript.relativeDir
      transcriptPath = transcript.path
    }
    let base: BaseWork | undefined
    if (!snapshot && input.base) {
      base = await readBaseWork({
        root: cwd,
        cwd: input.cwd,
        want: input.base,
        basis: baseShas,
        written: async () =>
          writtenFilesIn(
            input.agentKind,
            transcriptBytes
              ? Buffer.from(transcriptBytes).toString('utf8')
              : await readFile(transcriptPath as string, 'utf8'),
          ),
      })
      if (needsBundle(base) && baseShas.length === 0) throw noBase()
    }
    const actualBranch = base?.branch ?? (branch as string)
    const headSha = base?.headSha ?? (snapshot?.headSha as string)
    const snapshotSha = base ? base.wip : (snapshot?.snapshotSha ?? null)
    const sourceInfo = await gitWorktree(cwd)
    const worktreeRelativePath = sourceInfo?.repoRoot
      ? repositoryRelativeWorktreePath(sourceInfo.repoRoot, cwd)
      : undefined
    const manifest = HandoffManifest.parse({
      // Format 2 is possible only because the export request now carries the
      // pair stamped by the authenticated server transport. The bundle records
      // provenance; it is still inert as an authorization input on import.
      format: 2,
      sessionId: input.sessionId,
      agentKind: input.agentKind,
      resume: input.resume,
      transcriptFilename,
      ...(transcriptRelativeDir ? { transcriptRelativeDir } : {}),
      repoId: input.repoId,
      branch: actualBranch,
      headSha,
      snapshotSha,
      snapshotFlattened: true,
      // Of a project folder, the worktree its work gets: never the name of the folder itself,
      // which every other session of the repository has in its path.
      worktreeName: base ? actualBranch.replaceAll('/', '-') : basename(cwd),
      ...(worktreeRelativePath ? { worktreeRelativePath } : {}),
      ...(source.subpath ? { cwdSubpath: source.subpath } : {}),
      bundleBase: baseShas,
      ...(input.title ? { title: input.title } : {}),
      ...(input.issueId ? { issueId: input.issueId } : {}),
      sourceMachineId: input.sourceMachineId,
      exported: { at: new Date().toISOString(), by: input.exportedBy },
      owner: input.owner,
      visibility: input.visibility,
      ...(base ? { projectFolder: { work: base.facts.work, branches: base.branches } } : {}),
    })
    await writeFile(join(packageDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    if (transcriptBytes) {
      if (transcriptBytes.byteLength === 0)
        throw new Error('handoff refused: conversation archive is empty')
      await writeFile(join(packageDir, 'transcript.jsonl'), transcriptBytes)
    } else {
      // Parked fallback: no live handle, so the file locator above owns the
      // bytes. The driver bridge never reaches this arm.
      if (!transcriptPath) throw new Error('handoff refused: conversation archive is empty')
      await copyFile(transcriptPath, join(packageDir, 'transcript.jsonl'))
    }
    const bundle = join(packageDir, 'repo.bundle')
    if (base) {
      if (needsBundle(base)) await bundleBaseWork(cwd, input.sessionId, base, baseShas, bundle)
    } else if (snapshot && (snapshotSha || !baseShas.includes(headSha))) {
      const revs = [
        actualBranch,
        ...(snapshotSha ? [snapshot.handoffRef] : []),
        ...baseShas.map((sha) => `^${sha}`),
      ]
      await git(cwd, ['bundle', 'create', bundle, ...revs])
    }
    await rm(stagePath, { force: true })
    await runFile('tar', ['-czf', stagePath, '-C', packageDir, '.'])
    // A project folder is never a move's to take back: it leaves no residue.
    if (snapshot)
      await writeResidue(home, {
        format: 1,
        sessionId: input.sessionId,
        repoId: input.repoId,
        branch: actualBranch,
        worktreeRoot: cwd,
        treeSha: snapshot.treeSha,
      })
    const sizeBytes = (await stat(stagePath)).size
    return { manifest, stagePath, sizeBytes, ...(base ? { base: base.facts } : {}) }
  } finally {
    if (snapshot) await git(cwd, ['update-ref', '-d', snapshot.handoffRef]).catch(() => '')
    await rm(packageDir, { recursive: true, force: true })
  }
}

/**
 * THE ONE FUNCTION THAT DECIDES WHERE A TRANSFER LANDS (POD-1405).
 *
 * Both ends of a package transfer must agree on a path: the chunk-write side
 * creates it on the target, and the handoff import reads it there. Deriving it twice —
 * once per side — would make them agree by CONVENTION, which holds until someone
 * edits one. They now agree by construction.
 *
 * `basename` is the containment: a token is a name, never a path, so `../` in one
 * cannot walk out of the stage directory.
 */
export function bundleStagePath(home: string, token: string): string {
  return join(stageDirFor(home), `${basename(token)}.tgz`)
}

export async function importHandoffPackage(input: {
  homeDir?: string
  sessionId: SessionId
  repoPath: string
  worktreeName: string
  occupiedWorktreePaths?: string[]
}): Promise<{
  manifest: HandoffManifestType
  newCwd: string
  worktreeRoot: string
  nativeArtifactPath: string
  /** The import made the worktree (a reused round-trip worktree predates it). */
  createdWorktree: boolean
  /** The branch of a worktree it made under a name of its own choice. */
  branch?: string
}> {
  const home = input.homeDir ?? homedir()
  const archive = bundleStagePath(home, input.sessionId)
  const unpacked = await mkdtemp(join(tmpdir(), 'podium-handoff-import-'))
  let worktreeRoot = join(input.repoPath, '.worktrees', basename(input.worktreeName))
  let createdWorktree = false
  let ownBranch: string | undefined
  try {
    await runFile('tar', ['-xzf', archive, '-C', unpacked])
    // Every format arrives through the one reader (POD-1153): a v2 bundle from a
    // newer peer opens here, and a v1 bundle on disk keeps opening. The header's
    // `claimedOwner` is deliberately NOT consulted below — ADR 3 D7: the
    // importing side owns what it imports, whatever the file claims.
    const { manifest } = readHandoffManifest(
      JSON.parse(await readFile(join(unpacked, 'manifest.json'), 'utf8')),
    )
    if (manifest.sessionId !== input.sessionId) throw new Error('package session id mismatch')
    const bundle = join(unpacked, 'repo.bundle')
    let hasBundle = true
    try {
      await stat(bundle)
    } catch {
      hasBundle = false
    }
    // Land where the agent was working; the transcript must follow the cwd it
    // resumes in, since Claude buckets transcripts by cwd.
    const landConversation = async () => {
      const newCwd = await landingCwd(worktreeRoot, manifest.cwdSubpath)
      const transcriptTarget = transcriptPlacement(manifest, newCwd, home)
      await mkdir(dirname(transcriptTarget), { recursive: true, mode: 0o700 })
      await copyFile(join(unpacked, 'transcript.jsonl'), transcriptTarget)
      // THE TARGET MUST BE RESUMABLE (POD-4306). An empty transcript cannot
      // continue a conversation anywhere — refuse before the binding claim so
      // the source keeps ownership and the retry starts clean.
      if ((await stat(transcriptTarget)).size === 0)
        throw new Error('handoff refused: landed transcript is empty')
      return {
        manifest,
        newCwd,
        worktreeRoot,
        nativeArtifactPath: transcriptTarget,
        createdWorktree,
        ...(ownBranch ? { branch: ownBranch } : {}),
      }
    }
    if (manifest.format === 2 && manifest.projectFolder) {
      const landed = await landBaseWork({
        repoPath: input.repoPath,
        sessionId: input.sessionId,
        bundle: hasBundle ? bundle : undefined,
        manifest,
        folder: manifest.projectFolder,
      })
      worktreeRoot = landed.worktreeRoot
      createdWorktree = manifest.projectFolder.work
      ownBranch = landed.branch
      return await landConversation()
    }
    // The bundle records refs/heads/<branch> only when the tip is NOT already
    // excluded as a base (a dirty-only handoff whose branch sits exactly on a
    // shared base ships just the snapshot ref). And on a round trip the branch
    // is typically still checked out in the abandoned source worktree, where
    // `git fetch` refuses to update it — so fetch through a temp incoming ref
    // and move the branch explicitly below.
    const incomingRef = `refs/podium/handoff-incoming/${manifest.sessionId}`
    let incomingTip = manifest.headSha
    if (hasBundle) {
      await git(input.repoPath, ['bundle', 'verify', bundle])
      const heads = await git(input.repoPath, ['bundle', 'list-heads', bundle])
      const refs: string[] = []
      if (heads.includes(`refs/heads/${manifest.branch}`))
        refs.push(`+refs/heads/${manifest.branch}:${incomingRef}`)
      if (manifest.snapshotSha)
        refs.push(
          `${HANDOFF_REF_ROOT}/${manifest.sessionId}:${HANDOFF_REF_ROOT}/${manifest.sessionId}`,
        )
      if (refs.length > 0) await git(input.repoPath, ['fetch', bundle, ...refs])
      if (heads.includes(`refs/heads/${manifest.branch}`))
        incomingTip = await git(input.repoPath, ['rev-parse', '--verify', incomingRef])
    }
    const tipKnown = await git(input.repoPath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `${incomingTip}^{commit}`,
    ]).then(
      () => true,
      () => false,
    )
    if (!tipKnown) throw new Error('package omitted required git bundle')

    const desiredRoot = importedWorktreeRoot(input.repoPath, manifest, input.worktreeName)
    const worktrees = registeredWorktrees(
      await git(input.repoPath, ['worktree', 'list', '--porcelain']),
    )
    const exact = worktrees.find((entry) => resolve(entry.path) === resolve(desiredRoot))
    const byBranch = worktrees.find((entry) => entry.branch === manifest.branch)
    const existingWorktree = exact ?? byBranch
    worktreeRoot = existingWorktree?.path ?? desiredRoot
    if (existingWorktree && existingWorktree === worktrees[0]) {
      // The project folder has the branch checked out: it is a person's, never reset.
      const placed = await placeWork(input.repoPath, {
        branch: manifest.branch,
        tip: incomingTip,
        folder: desiredRoot,
      })
      worktreeRoot = placed.worktreeRoot
      createdWorktree = true
      ownBranch = placed.branch
    } else if (existingWorktree) {
      // A return handoff reclaims the checkout the source deliberately retained,
      // even when an older hop converted `.claude/worktrees/...` to `.worktrees/...`.
      // Identity + state guards make the destructive sync specific to this residue.
      const checkedOut = await git(worktreeRoot, ['branch', '--show-current'])
      if (checkedOut !== manifest.branch)
        throw new Error(
          `existing worktree has branch ${checkedOut || '(detached)'}, package expects ${manifest.branch}`,
        )
      const occupied = (input.occupiedWorktreePaths ?? []).find((cwd) =>
        worktreeContains(worktreeRoot, cwd),
      )
      if (occupied)
        throw new Error(`target worktree is still used by another session: ${worktreeRoot}`)
      const residue = await readResidue(home, input.sessionId)
      if (residue) {
        if (
          residue.repoId !== manifest.repoId ||
          residue.branch !== manifest.branch ||
          resolve(residue.worktreeRoot) !== resolve(worktreeRoot)
        )
          throw new Error(
            `target worktree is not the retained residue for this session: ${worktreeRoot}`,
          )
        if ((await currentWorktreeTree(worktreeRoot)) !== residue.treeSha)
          throw new Error(`target worktree changed after handoff: ${worktreeRoot}`)
      } else {
        // Compatibility for residues exported before fingerprints existed (including
        // POD-1012): only an unchanged checkout is safe to adopt automatically.
        const dirty = await git(worktreeRoot, ['status', '--porcelain'])
        if (dirty) throw new Error(`target worktree has unrecorded changes: ${worktreeRoot}`)
      }
      await git(worktreeRoot, ['reset', '--hard', incomingTip])
      await git(worktreeRoot, ['clean', '-fd'])
    } else {
      const branchTip = await git(input.repoPath, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${manifest.branch}`,
      ]).catch(() => '')
      if (branchTip && branchTip !== incomingTip) {
        const fastForward = await git(input.repoPath, [
          'merge-base',
          '--is-ancestor',
          branchTip,
          incomingTip,
        ]).then(
          () => true,
          () => false,
        )
        if (!fastForward)
          throw new Error(`target branch ${manifest.branch} has diverged from the package`)
      }
      await git(input.repoPath, ['update-ref', `refs/heads/${manifest.branch}`, incomingTip])
      await mkdir(dirname(worktreeRoot), { recursive: true })
      await git(input.repoPath, ['worktree', 'add', worktreeRoot, manifest.branch])
      createdWorktree = true
    }
    await git(input.repoPath, ['update-ref', '-d', incomingRef]).catch(() => '')
    if (manifest.snapshotSha)
      await git(worktreeRoot, [
        'restore',
        `--source=${HANDOFF_REF_ROOT}/${manifest.sessionId}`,
        '--worktree',
        '--',
        '.',
      ])
    const landed = await landConversation()
    await git(input.repoPath, [
      'update-ref',
      '-d',
      `${HANDOFF_REF_ROOT}/${manifest.sessionId}`,
    ]).catch(() => '')
    await rm(residuePathFor(home, input.sessionId), { force: true })
    return landed
  } catch (error) {
    // Only unwind a worktree WE created — a reused round-trip worktree predates
    // this import and must survive a failed attempt.
    if (createdWorktree) {
      await git(input.repoPath, ['worktree', 'remove', '--force', worktreeRoot]).catch(() => '')
      await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined)
    }
    throw error
  } finally {
    // The archive dies with the attempt, won or lost ([POD-742]) — deleting it
    // only on success left every failed import (bundle verify, diverged branch,
    // id mismatch) staged forever. Nothing resumes a half-done import: the
    // server re-exports and re-transfers from offset 0 on the next try.
    // Mirrors importWorkspaceSnapshot, which already frees it in its finally.
    await rm(archive, { force: true })
    await rm(unpacked, { recursive: true, force: true })
  }
}
