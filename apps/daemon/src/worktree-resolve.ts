import { execFile } from 'node:child_process'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import {
  machinePathBasename,
  machinePathDirname,
  machinePathKey,
  machinePathsEqual,
  resolveMachinePath,
} from '@podium/model'
import type { SessionCwdReport } from '@podium/protocol/daemon'
import type { ReportValue } from './db'

const log = createLogger('daemon:session')

/** Where a directory sits in git's worktree layout:
 *  - `main`     — the repo's PRIMARY checkout. Never a workspace: agents step into
 *                 it to run one command (a merge, a fetch) and step back out.
 *  - `worktree` — a linked worktree (`git worktree add`). THE unit of workspace.
 *  - `none`     — not inside a git worktree at all. */
export type WorktreeKind = 'main' | 'worktree' | 'none'

export interface WorktreeInfo {
  /** Root of the worktree containing the cwd — the raw cwd when kind is 'none'. */
  root: string
  kind: WorktreeKind
  /** Root of the repo's primary checkout — the path issues carry as `repoPath`, so
   *  a caller can tell which repo `root` belongs to. Absent when kind is 'none', and
   *  for layouts whose common git dir isn't `<root>/.git` (a bare repo serving
   *  worktrees), where no primary checkout exists to name. */
  repoRoot?: string
}

function run(args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: 5_000 }, (err, stdout) => {
      const out = stdout?.trim()
      resolve(!err && out ? out : null)
    })
  })
}

/** Classify `cwd` with one `git rev-parse`: its worktree root, and whether that root
 *  is the repo's main checkout or a linked worktree. Null when `cwd` isn't inside a
 *  git worktree (or git is missing).
 *
 *  Main vs linked is git's OWN distinction, not a podium heuristic: a linked worktree
 *  keeps a private git dir (`<repo>/.git/worktrees/<name>`) while sharing the repo's
 *  common dir, whereas in the primary checkout the two are one directory. Reading it
 *  from git means no repo-registry lookup, no daemon/server round trip, and a correct
 *  answer for repos podium has never scanned.
 *
 *  Both paths are resolved against `cwd` before comparing: git prints them relative
 *  to the directory it ran in (`.git` from a root, `../.git` from a subdirectory) and
 *  absolute only sometimes, so the raw strings differ even when the directory is the
 *  same. (`--path-format=absolute` would do this in git, but it needs git ≥ 2.31 and
 *  a silent misclassification on an older git is worse than resolving them here.) */
export function gitWorktree(cwd: string): Promise<WorktreeInfo | null> {
  return run(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], cwd).then(
    (out) => parseWorktreeInfo(cwd, out),
    () => null,
  )
}

/** Parse the three paths `gitWorktree` asks for. Exported only so the guard below can
 *  be tested against fixtures no installed git will produce.
 *
 *  `git rev-parse` does NOT reject an option it doesn't understand — it ECHOES it to
 *  stdout and exits 0 (`git rev-parse --nope` prints `--nope`, exit 0). So on a git
 *  older than `--git-common-dir` (2.5, 2015) this call answers `<root>`, `<gitdir>`,
 *  `--git-common-dir`: still three lines, still exit 0, and the parse silently shifts —
 *  the compare then finds two different strings and reports EVERY MAIN CHECKOUT as a
 *  linked worktree. Main would be pinned AND adopted as an issue's workspace, which is
 *  the swallow-everything failure this whole change exists to prevent.
 *  A line count cannot catch that (the echo lands in place); no path git prints here can
 *  begin with '-', so an echoed flag is unambiguous. Refuse the whole answer rather than
 *  believe a shifted one: null degrades to 'not a worktree', which pins and adopts
 *  nothing. (POD-657 hit this same trap from its own copy of the classification.) */
export function parseWorktreeInfo(cwd: string, out: string | null): WorktreeInfo | null {
  const lines = (out ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
  if (lines.length !== 3 || lines.some((l) => l.startsWith('-'))) return null
  const [root, gitDir, commonDir] = lines as [string, string, string]
  const common = resolveMachinePath(cwd, commonDir)
  const kind: WorktreeKind = machinePathsEqual(resolveMachinePath(cwd, gitDir), common)
    ? 'main'
    : 'worktree'
  const repoRoot = machinePathBasename(common) === '.git' ? machinePathDirname(common) : undefined
  return { root, kind, ...(repoRoot ? { repoRoot } : {}) }
}

/** The branch checked out at `cwd` — null when detached, bare, or not a worktree.
 *  Deliberately UNCACHED, unlike a worktree's root and kind: a branch is mutable
 *  (the agent checks out another one), and a stale branch would be stamped onto an
 *  issue as fact. Only ever called when a session actually moves, so it's cold. */
export function gitBranch(cwd: string): Promise<string | null> {
  return run(['symbolic-ref', '--short', '-q', 'HEAD'], cwd)
}

/** Bound the cwd→root cache: a long-lived daemon sees a finite set of directories,
 *  but a pathological agent that cds through thousands of dirs must not grow the
 *  map forever. FIFO eviction is fine — this is a dedup cache, not a hot path. */
const CACHE_MAX = 512

export interface CwdResolver {
  /** Classify `cwd`; falls back to `{ root: cwd, kind: 'none' }` outside git. */
  resolve(cwd: string): Promise<WorktreeInfo>
}

/** Memoized cwd → worktree classification. Lookup failures (non-git dir, git error)
 *  resolve to the raw cwd so grouping degrades to prior behavior. Safe to cache
 *  indefinitely: a directory's worktree root, kind and repo are fixed for its
 *  lifetime — a linked worktree never becomes the main checkout. */
export function createCwdResolver(opts?: {
  lookup?: (cwd: string) => Promise<WorktreeInfo | null>
}): CwdResolver {
  const lookup = opts?.lookup ?? gitWorktree
  const cache = new Map<string, Promise<WorktreeInfo>>()
  return {
    resolve(cwd) {
      let hit = cache.get(machinePathKey(cwd))
      if (!hit) {
        const raw: WorktreeInfo = { root: cwd, kind: 'none' }
        hit = lookup(cwd).then(
          (info) => info ?? raw,
          () => raw,
        )
        if (cache.size >= CACHE_MAX) {
          const oldest = cache.keys().next().value
          if (oldest !== undefined) cache.delete(oldest)
        }
        cache.set(machinePathKey(cwd), hit)
      }
      return hit
    },
  }
}

/** The `sessionCwd` report kind (POD-8004), as the tracker uses it. */
export type SessionCwdValues = Pick<
  ReportValue<SessionCwdReport>,
  'set' | 'remove' | 'retain' | 'values'
>

export interface SessionCwdTracker {
  /** Feed one hook payload's cwd; resolves it to a worktree root and reports it
   *  only when the session's resolved root actually changes. */
  onHookCwd(sessionId: SessionId, cwd: string): Promise<void>
  /** Agent-declared worktree (`podium worktree` via the loopback relay). Resolves
   *  `path` to its worktree root, reports it with the time of the declaration
   *  (even the root the session already has), supersedes any in-flight hook
   *  resolution, and returns the resolved root.
   *  The pin is STICKY: hook-observed cwds can no longer re-home the session
   *  (a `cd` into another checkout for one command doesn't bounce it); only a
   *  new `podium worktree` (or session exit) moves it again. */
  setExplicit(sessionId: SessionId, path: string): Promise<string>
  /** The cwd the SERVER launched this session in (spawn / reattach) — podium's own
   *  decision, known before the agent has run a single hook. A session launched in a
   *  real worktree is BORN pinned to it (POD-665): it never waits for a hook to learn
   *  its workspace, and no amount of later `cd` wandering can re-home it.
   *
   *  A launch in a MAIN checkout deliberately does NOT pin. Main is never a workspace
   * , so there is nothing to pin to — and leaving such a session free
   *  to follow its hooks is exactly what lets podium adopt a worktree the harness
   *  later creates for itself (POD-664).
   *
   *  Silent when the launch cwd IS the worktree root, since the server picked it and
   *  already has it — but a launch into a SUBDIRECTORY of one sends the root, because
   *  the pin taken here means no later hook can correct the server's view. */
  setLaunchCwd(sessionId: SessionId, cwd: string): Promise<void>
  /** Where the agent's shell actually IS — the last raw cwd reported, as opposed to
   *  the worktree ROOT the session is grouped under.
   *
   *  The two diverge for every pinned session, because POD-665 deliberately normalises
   *  the grouping key to the root. Handoff needs the difference back: an agent working
   *  in `<worktree>/apps/web` should resume THERE on the target, not at the root
   *  (POD-741). Kept daemon-local on purpose — the server's view of a session's cwd is
   *  its grouping key and must not start following `cd`s again.
   *
   *  Undefined until a hook reports; callers fall back to the root. */
  rawCwd(sessionId: SessionId): string | undefined
  /** Forget a session (on exit, or when the daemon no longer holds it), and remove its
   *  reported value, so a respawn re-reports from scratch. A report that already waits
   *  is still sent. */
  clear(sessionId: SessionId): void
  /** {@link clear} every session not in `sessionIds` (the held sessions at start). */
  retain(sessionIds: ReadonlySet<string>): void
}

/**
 * Per-session cwd → worktree-root change tracker setting the `sessionCwd` report value
 * (POD-8004): the folder's one path to the server. A move while the link is down waits on the
 * machine; only the newest folder of a session is sent after the reconnect.
 *
 * Why resolve at all: hook payloads carry the agent's LIVE shell directory, which
 * follows every `cd` — including into subdirectories of the same worktree. The
 * server groups sessions by this value, so restamping raw cwds makes a session
 * vanish from its worktree's tab strip the moment the agent cds into `packages/x`.
 * Resolving to the containing worktree root means only genuine worktree moves
 * (EnterWorktree, cd into another checkout) regroup the session.
 *
 * Two dedup layers: raw cwd (skip re-resolving the dir we're already in) and
 * resolved root (a subdir cd resolves to the same root → no report). A per-session
 * sequence number drops stale async resolutions so a slow git call for an old cwd
 * can't overwrite a newer one. The resolved roots are seeded from the kind's stored
 * values at start, so a daemon restart reports nothing for a session that did not move.
 */
export function createSessionCwdTracker(opts: {
  resolver: CwdResolver
  /** Branch lookup for a resolved worktree root. Injectable for tests; defaults to
   *  the real (uncached) git call. */
  branch?: (root: string) => Promise<string | null>
  /** The `sessionCwd` report kind. Absent (tests without a database): nothing is reported. */
  values?: SessionCwdValues
  /** The session now works in `root`: the terminal driver keeps it for its snapshot. */
  moved?: (sessionId: SessionId, root: string) => void
  now?: () => number
}): SessionCwdTracker {
  const lastRawCwd = new Map<string, string>()
  const lastSentRoot = new Map<string, string>()
  const now = opts.now ?? Date.now
  try {
    for (const body of opts.values?.values() ?? []) lastSentRoot.set(body.sessionId, body.cwd)
  } catch (err) {
    log.warn('stored session folders not read', { err })
  }
  /** Set the session's value and tell the driver. A failed write loses this move only. */
  const report = (body: SessionCwdReport): void => {
    try {
      opts.values?.set(body)
    } catch (err) {
      log.warn('session folder not stored', { err, sessionId: body.sessionId })
    }
    opts.moved?.(body.sessionId, body.cwd)
  }
  const forget = (sessionId: string): void => {
    lastRawCwd.delete(sessionId)
    lastSentRoot.delete(sessionId)
    seq.delete(sessionId)
    pinned.delete(sessionId)
  }
  const seq = new Map<string, number>()
  // Sessions pinned to their worktree: by birth (setLaunchCwd) or by declaration
  // (`podium worktree`). A pin means hook-observed wandering can no longer re-home
  // the session — see setLaunchCwd / setExplicit docs.
  const pinned = new Set<string>()
  const lookupBranch = opts.branch ?? gitBranch

  /** Build the value for a resolved root. Only a real worktree gets a branch: main is
   *  never adopted as a workspace, and a non-git directory has no branch to read. A
   *  declaration carries its time, so each one is a new value. */
  const update = async (
    sessionId: SessionId,
    info: WorktreeInfo,
    declared?: boolean,
  ): Promise<SessionCwdReport> => {
    const branch = info.kind === 'worktree' ? await lookupBranch(info.root).catch(() => null) : null
    return {
      sessionId,
      cwd: info.root,
      kind: info.kind,
      ...(branch ? { branch } : {}),
      ...(info.repoRoot ? { repoRoot: info.repoRoot } : {}),
      ...(declared ? { declaredAt: new Date(now()).toISOString() } : {}),
    }
  }

  return {
    async onHookCwd(sessionId, cwd) {
      // Record where the agent IS before the pin check, not after: a pinned session
      // must not be RE-HOMED by wandering (POD-665), but handoff still needs to know
      // the subdirectory it was working in (POD-741). Observing is not re-homing.
      const known = lastRawCwd.get(sessionId) === cwd
      lastRawCwd.set(sessionId, cwd)
      if (pinned.has(sessionId)) return
      if (known) return
      const mySeq = (seq.get(sessionId) ?? 0) + 1
      seq.set(sessionId, mySeq)
      const info = await opts.resolver.resolve(cwd)
      if (seq.get(sessionId) !== mySeq) return // a newer cwd superseded this one
      // A repo's MAIN checkout NEVER captures a session: a cd into it
      // is transient command-running by definition (`cd <main> && git merge …`), so
      // re-homing there would move the session out of the workspace it is actually
      // working in — and hand every unattached session to whatever issue happens to
      // own main. The raw-cwd dedup above still holds, so a session
      // parked in main doesn't re-resolve on every hook.
      if (info.kind === 'main') return
      if (lastSentRoot.get(sessionId) === info.root) return
      const next = await update(sessionId, info)
      if (seq.get(sessionId) !== mySeq) return // the branch lookup is another await
      lastSentRoot.set(sessionId, info.root)
      report(next)
    },
    async setExplicit(sessionId, path) {
      // Bump the sequence so an in-flight hook resolution can't overwrite this,
      // and reset the raw-cwd dedup so the NEXT hook cwd is re-evaluated (a hook
      // resolving to the same root then stays quiet via the root dedup below).
      const mySeq = (seq.get(sessionId) ?? 0) + 1
      seq.set(sessionId, mySeq)
      lastRawCwd.delete(sessionId)
      pinned.add(sessionId)
      const info = await opts.resolver.resolve(path)
      // Explicit declarations ALWAYS report (no root dedup; `declaredAt` makes each
      // one a new value): beyond regrouping, the server stamps the worktree onto the
      // session's attached issue — which must happen even when the session is
      // already grouped under this root.
      const next = await update(sessionId, info, true)
      // …unless a NEWER declaration already superseded this one while we resolved:
      // sending now would land the two out of order and leave the server on the
      // stale one. The newer declaration does the stamping. Still return the root —
      // the caller asked what `path` resolves to, and that answer is unchanged.
      if (seq.get(sessionId) !== mySeq) return info.root
      lastSentRoot.set(sessionId, info.root)
      report(next)
      return info.root
    },
    async setLaunchCwd(sessionId, cwd) {
      const mySeq = (seq.get(sessionId) ?? 0) + 1
      seq.set(sessionId, mySeq)
      // Where the agent starts IS where it is, before any hook says so: a session
      // launched into `<worktree>/apps/web` and handed off before its first hook must
      // still resume in apps/web (POD-741). Never overwrites a hook that raced ahead —
      // that reports a LATER position than this launch.
      if (!lastRawCwd.has(sessionId)) lastRawCwd.set(sessionId, cwd)
      const info = await opts.resolver.resolve(cwd)
      // Exited while we resolved: clear() dropped this session's state, so adding a
      // pin now would resurrect it — an entry no clear() will ever come back for.
      // A racing hook only BUMPS the sequence, so this tells the two apart.
      if (!seq.has(sessionId)) return
      // ONLY a real worktree pins — and the `main` case is load-bearing, not an
      // oversight. Pinning a session launched in a main checkout would read as
      // correct (it IS where podium started it) and would quietly break adoption:
      // main is never a workspace, so such a session has no worktree
      // yet, and staying unpinned is the only thing that lets it follow the harness
      // into the worktree the harness makes for itself and hand that to its issue
      // (POD-664). Pin it to main and the session can never move again. The two
      // rules compose exactly BECAUSE this one abstains here.
      //
      // Pin even if a hook raced ahead of this resolution: where podium launched the
      // session outranks whatever directory its first hook happened to observe.
      if (info.kind === 'worktree') pinned.add(sessionId)
      if (seq.get(sessionId) !== mySeq) return // a newer cwd superseded this one
      // Launched AT the root (the usual case): silent, because the server picked this
      // cwd and already has it. Just record it so a hook from here stays quiet.
      if (info.root === cwd) {
        lastSentRoot.set(sessionId, info.root)
        return
      }
      // Launched INSIDE a checkout instead: handoff import resumes a session at the
      // subpath it was working in (POD-657), and a caller may pass any cwd. Now the
      // server holds a subdirectory while we hold the root, and nothing will correct
      // it — the pin blocks hooks in a worktree, the main-guard drops them in main —
      // so the session would sit under the subdirectory forever. Tell it the root once.
      // Sending a MAIN root here is not the capture SP-4ef9 forbids: the session is
      // already there, this only spells its cwd canonically, and adoption refuses main.
      const next = await update(sessionId, info)
      if (seq.get(sessionId) !== mySeq) return
      lastSentRoot.set(sessionId, info.root)
      report(next)
    },
    rawCwd(sessionId) {
      return lastRawCwd.get(sessionId)
    },
    clear(sessionId) {
      forget(sessionId)
      try {
        opts.values?.remove(sessionId)
      } catch (err) {
        log.warn('could not remove a session folder', { err, sessionId })
      }
    },
    retain(sessionIds) {
      for (const sessionId of [...lastSentRoot.keys(), ...pinned, ...lastRawCwd.keys()])
        if (!sessionIds.has(sessionId)) forget(sessionId)
      try {
        opts.values?.retain(sessionIds)
      } catch (err) {
        log.warn('could not forget the folders of sessions no longer held', { err })
      }
    },
  }
}
