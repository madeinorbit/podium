/**
 * THE GROK SESSION LOCATION (POD-4520): where this harness's session dir
 * lives on disk (spec §4.5, state section).
 *
 * Beside the state provider rather than the transcript grammar because
 * binding and boot classification need the same locator before any
 * transcript reader exists; `./transcript.js` reads through here too.
 */
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { HarnessContext } from '../../harness-context-types.js'
import { type HarnessEnvironment, selectedRoot } from '../../manifest.js'

export interface GrokSessionPaths {
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  sessionId: string
  sessionDir: string
  summaryPath: string
  updatesPath: string
  chatHistoryPath: string
}

const SESSION_FILES = new Set(['chat_history.jsonl', 'updates.jsonl', 'summary.json'])

/**
 * Locate a Grok session directory (docs/spec/conversation-registry.md §3.3).
 *
 * Grok buckets sessions by the cwd the conversation was CREATED under
 * (`~/.grok/sessions/<encodeURIComponent(cwd)>/<sessionId>/`), while Podium's
 * `session.cwd` is the current worktree. Deriving the path from that cwd looks
 * in the wrong bucket when Grok stored the session under the git root (or any
 * earlier cwd) — parked chat then opens on an empty feed even though
 * `chat_history.jsonl` is intact. The session id IS unique across buckets, so
 * on an exact-path miss, sweep every bucket for it.
 *
 * Resolution order: recorded pathHint (the common parked-read case once the
 * segment exists — one stat) → exact derived path → bucket sweep. Newest
 * `chat_history.jsonl` mtime wins the freak case of the same id in two buckets.
 *
 * A Grok pathHint is often `summary.json` (discovery's source file), not
 * `chat_history.jsonl`. The hint is evidence for WHERE the session dir lives;
 * the parent directory must still be this session's id.
 */
export async function locateGrokSessionPaths(opts: {
  cwd: string
  sessionId: string
  pathHint?: string
  homeDir: string
  /** The account env (POD-6534): its `GROK_HOME` selects the root through
   *  the adapter's roots rule. Only read when `homeDir` is given. */
  env?: HarnessEnvironment
}): Promise<GrokSessionPaths | null> {
  const fromHint = opts.pathHint ? pathsFromHint(opts.pathHint, opts.sessionId) : null
  if (fromHint && (await sessionMtimeMs(fromHint)) !== null) return fromHint

  const exact = grokSessionPaths(opts)
  if ((await sessionMtimeMs(exact)) !== null) return exact

  const sessionsRoot = join(grokRoot(opts.homeDir, opts.env), 'sessions')
  let buckets: string[]
  try {
    buckets = (await readdir(sessionsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return null
  }

  const candidates: { paths: GrokSessionPaths; mtimeMs: number }[] = []
  for (const bucket of buckets) {
    const paths = pathsFromDir(join(sessionsRoot, bucket, opts.sessionId), opts.sessionId)
    const mtimeMs = await sessionMtimeMs(paths)
    if (mtimeMs !== null) candidates.push({ paths, mtimeMs })
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates[0]?.paths ?? null
}

/**
 * The file Podium reads as this session's conversation: `updates.jsonl`, the
 * one Grok only appends to (POD-4875; `chat_history.jsonl` is rewritten, see
 * `./transcript.ts`). The product transcript root's copy wins when present.
 */
export async function locateGrokTranscript(opts: {
  cwd: string
  sessionId: string
  pathHint?: string
  homeDir: string
  env?: HarnessEnvironment
  transcriptRoot?: string
}): Promise<string | null> {
  const authority = await locateCurrentTranscript(opts)
  if (authority) return authority
  const paths = await locateGrokSessionPaths(opts)
  if (!paths || !(await isFile(paths.updatesPath))) return null
  return paths.updatesPath
}

/** Grok 0.2.118+ writes the chat authority outside its account HOME. */
async function locateCurrentTranscript(opts: {
  sessionId: string
  pathHint?: string
  transcriptRoot?: string
}): Promise<string | null> {
  if (!opts.transcriptRoot) return null
  const lexicalRoot = resolve(opts.transcriptRoot)
  let root: string
  try {
    root = await realpath(lexicalRoot)
  } catch {
    return null
  }

  if (opts.pathHint) {
    const hinted = await confinedCurrentTranscript(root, lexicalRoot, opts.pathHint, opts.sessionId)
    if (hinted) return hinted.path
  }

  let projects: string[]
  try {
    projects = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return null
  }
  const candidates: { path: string; mtimeMs: number }[] = []
  for (const project of projects) {
    const candidate = await confinedCurrentTranscript(
      root,
      root,
      join(root, project, opts.sessionId + '.jsonl'),
      opts.sessionId,
    )
    if (candidate) candidates.push(candidate)
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
  return candidates[0]?.path ?? null
}

async function confinedCurrentTranscript(
  root: string,
  lexicalRoot: string,
  candidate: string,
  sessionId: string,
): Promise<{ path: string; mtimeMs: number } | null> {
  try {
    const lexicalWithinRoot = relative(lexicalRoot, resolve(candidate))
    const lexicalParts = lexicalWithinRoot.split(sep)
    if (
      candidate.split(sep).includes('..') ||
      !lexicalWithinRoot ||
      isAbsolute(lexicalWithinRoot) ||
      lexicalParts.length !== 2 ||
      lexicalParts[0] === '..' ||
      lexicalParts[1] !== sessionId + '.jsonl'
    ) {
      return null
    }
    const projectStats = await lstat(dirname(candidate))
    const candidateStats = await lstat(candidate)
    if (
      projectStats.isSymbolicLink() ||
      !projectStats.isDirectory() ||
      candidateStats.isSymbolicLink() ||
      !candidateStats.isFile()
    ) {
      return null
    }
    const path = await realpath(candidate)
    const withinRoot = relative(root, path)
    const parts = withinRoot.split(sep)
    if (
      !withinRoot ||
      isAbsolute(withinRoot) ||
      parts.length !== 2 ||
      parts[0] === '..' ||
      parts[1] !== sessionId + '.jsonl'
    ) {
      return null
    }
    return { path, mtimeMs: candidateStats.mtimeMs }
  } catch {
    return null
  }
}

function pathsFromHint(pathHint: string, sessionId: string): GrokSessionPaths | null {
  const base = basename(pathHint)
  const sessionDir = SESSION_FILES.has(base) ? dirname(pathHint) : pathHint
  if (basename(sessionDir) !== sessionId) return null
  return pathsFromDir(sessionDir, sessionId)
}

/**
 * The native transcript beside ACP's terminal logs. Pin it from the launch account
 * and bound session id. A resumed session may still be under its creation workdir.
 */
export async function grokAcpUpdatesPath(
  account: HarnessContext,
  cwd: string,
  sessionId: string,
  mode: 'new' | 'resume',
): Promise<string | undefined> {
  if (!sessionId || /[\\/]/.test(sessionId) || sessionId === '.' || sessionId === '..')
    return undefined
  if (mode === 'resume') {
    const paths = await locateGrokSessionPaths({
      cwd,
      sessionId,
      homeDir: account.home,
      env: account.env,
    })
    if (paths) return paths.updatesPath
  }
  return grokSessionPaths({ cwd, sessionId, homeDir: account.home, env: account.env }).updatesPath
}

export function grokSessionPaths(opts: {
  cwd: string
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  sessionId: string
  homeDir: string
  env?: HarnessEnvironment
}): GrokSessionPaths {
  const { cwd, sessionId, homeDir, env } = opts
  return pathsFromDir(
    join(grokRoot(homeDir, env), 'sessions', encodeURIComponent(cwd), sessionId),
    sessionId,
  )
}

function pathsFromDir(sessionDir: string, sessionId: string): GrokSessionPaths {
  return {
    sessionId,
    sessionDir,
    summaryPath: join(sessionDir, 'summary.json'),
    updatesPath: join(sessionDir, 'updates.jsonl'),
    chatHistoryPath: join(sessionDir, 'chat_history.jsonl'),
  }
}

export function grokRoot(homeDir: string, env?: HarnessEnvironment): string {
  return selectedRoot(env ?? {}, 'GROK_HOME', homeDir, '.grok')
}

async function sessionMtimeMs(paths: GrokSessionPaths): Promise<number | null> {
  let newest: number | null = null
  for (const path of [paths.chatHistoryPath, paths.updatesPath, paths.summaryPath]) {
    try {
      const st = await stat(path)
      if (st.isFile() && (newest === null || st.mtimeMs > newest)) newest = st.mtimeMs
    } catch {
      // this file is not present in the session dir
    }
  }
  return newest
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
