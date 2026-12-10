import type { ArtifactId, IssueId, IssuePanel, MachineId, SessionId } from '@podium/model'
import {
  machinePathBasename as basename,
  isMachinePathWithinRoot,
  normalizeMachinePath,
} from '@podium/model'
import { LOADING } from '../loading'
import { sessionById } from '../session-index'
import { type SessionView, sessionActivityAt } from '../session-values'
import type { IssueViewModel } from '../values/issue-type'
import type { FileScope } from './file-scope'

/** An open file-editor tab. `id` is `file:<scopeKey>:<path>`; `worktreePath` (the
 *  containment root) scopes it to a worktree's tab strip. `scope` carries how the
 *  daemon read/write is addressed (a session today, or a worktree directly). */
export interface FileTab {
  id: string
  scope: FileScope
  path: string
  worktreePath: string
  /** The issue that OWNS this tab. Stamped on every open made in an issue
   *  context (POD-149): the strip shows a tab only under its owning issue, so
   *  files opened under one issue no longer leak into every issue sharing the
   *  same checkout. Also keeps the dock's Issue panel on the artifact's issue
   *  instead of resolving by cwd (#441). Absent = opened outside
   *  any issue; the tab lives in the worktree-selected workspace only. */
  issueId?: IssueId
}

/** One entry in the "+"-menu Recent-files list (POD-149): enough to reopen a
 *  closed-over file tab after strict issue scoping hid it from other issues'
 *  strips. Artifact snapshots keep their ids so a reopen serves the immutable
 *  store, not the (possibly gone) live file. */
export interface RecentFileEntry {
  path: string
  worktreePath: string
  machineId?: MachineId
  artifact?: { issueId: IssueId; artifactId: ArtifactId }
  openedAt: number
}

/** The four right-dock tabs. Persisted under 'podium.dockTab'. */
export type DockTab = 'files' | 'git' | 'issue'

export function readStoredDockTab(raw: string | null): DockTab {
  return raw === 'files' || raw === 'git' || raw === 'issue' ? raw : 'issue'
}

export interface ActiveWorktree {
  cwd: string
  machineId?: MachineId
  /** The session the dock resolved its worktree FROM, when it came from a
   *  session (paneA or the recency fallback) — lets the Issue tab fall back to
   *  that session's explicit issue attachment. Absent for file-tab resolution. */
  sessionId?: SessionId
  /** Explicit issue carried from an artifact file tab (#441) —
   *  wins over cwd containment when the Issue tab resolves its issue. */
  issueId?: IssueId
}

/** True when `cwd` sits at or under the machine's worktree root. */
export function cwdInWorktree(cwd: string, root: string): boolean {
  return isMachinePathWithinRoot(root, cwd)
}

/** Resolve the worktree the dock's Files/Issue tabs should target: paneA's
 *  session cwd, or a file tab's containment root, else the most recently
 *  active session. Null = nothing to show. */
export function resolveActiveWorktree(args: {
  paneA: string | null
  fileTabs: readonly FileTab[]
  sessions: SessionView[]
}): ActiveWorktree | null {
  const { paneA, fileTabs, sessions } = args
  if (paneA != null) {
    const session = sessionById(sessions).get(paneA)
    if (session)
      return { cwd: session.cwd, machineId: session.machineId, sessionId: session.sessionId }
    const tab = fileTabs.find((t) => t.id === paneA)
    if (tab?.worktreePath) {
      const machineId = tab.scope.kind === 'worktree' ? tab.scope.machineId : undefined
      return { cwd: tab.worktreePath, machineId, ...(tab.issueId ? { issueId: tab.issueId } : {}) }
    }
  }
  // Fall back to the most recently active non-archived session.
  let best: SessionView | null = null
  for (const s of sessions) {
    if (s.archived) continue
    if (!best || sessionActivityAt(s) > sessionActivityAt(best)) best = s
  }
  return best ? { cwd: best.cwd, machineId: best.machineId, sessionId: best.sessionId } : null
}

/** The issue whose worktree contains `cwd` (same containment rule the sidebar
 *  uses to group sessions under issues). Deterministic: archived issues never
 *  match, the deepest containing worktreePath wins (a repo-root worktree must
 *  not swallow `.worktrees/*` checkouts), and equal depths tie-break on lowest
 *  seq — never on broadcast array order (#243). */
type IssuePanelLike = Pick<
  IssueViewModel,
  'id' | 'worktreePath' | 'archived' | 'deletedAt' | 'seq' | 'parentId'
> & {
  /** The issue's panel, its own records (POD-6778): `IssueModel.panel`
   *  answers it; a plain row carries none. */
  readonly panel?: IssuePanel | undefined | typeof LOADING
}

export function issueForCwd<T extends IssuePanelLike>(issues: T[], cwd: string): T | null {
  let best: T | null = null
  for (const i of issues) {
    if (i.archived || i.deletedAt || i.worktreePath == null || !cwdInWorktree(cwd, i.worktreePath))
      continue
    if (
      !best ||
      i.worktreePath.length > (best.worktreePath as string).length ||
      (i.worktreePath.length === (best.worktreePath as string).length && i.seq < best.seq)
    )
      best = i
  }
  return best
}

/** The issue the dock's Issue tab should show. The active session's explicit
 *  attachment (`SessionView.issueId`) wins — it names exactly the issue the
 *  session works on, so subissue sessions running in the parent's worktree and
 *  re-homed sessions resolve to THEIR issue, not the worktree owner's (#243).
 *  A known session WITHOUT an attached issue resolves to no issue at all —
 *  never guess by cwd containment (an issue whose worktreePath is a shared
 *  main checkout would swallow every unattached session, #582).
 *  Containment
 *  fallback applies only to file tabs / panes with no resolvable session. */
export function issueForPanel<T extends IssuePanelLike>(args: {
  issues: T[]
  sessions: SessionView[]
  cwd: string
  sessionId?: SessionId
  /** Explicit issue (artifact file tabs, #441; the dock's task
   *  panel) — beats both the session attachment and cwd containment
   *  whenever the id still names a task. */
  issueId?: IssueId
}): T | null {
  if (args.issueId !== undefined) {
    // ARCHIVED COUNTS. An explicit id is a request to look at THAT task, and
    // the dock panel shows archived ones deliberately — a ref chip can point
    // it at one, and its header labels them. Substituting the
    // session's issue for one the operator asked for by name showed a panel
    // about a different task, and where nothing else resolved it showed an
    // empty state belonging to another surface entirely (POD-1277). Deleted is
    // still a miss: there is nothing left to render.
    const explicit = args.issues.find((i) => i.id === args.issueId && !i.deletedAt)
    if (explicit) return explicit
  }
  const session = args.sessionId ? sessionById(args.sessions).get(args.sessionId) : undefined
  if (session) {
    const id = session.issueId
    if (id === undefined) return null
    return args.issues.find((i) => i.id === id && !i.archived && !i.deletedAt) ?? null
  }
  return issueForCwd(args.issues, args.cwd)
}

/** True when a panel has anything worth rendering. */
export function panelNonEmpty(issue: Pick<IssuePanelLike, 'panel'>): boolean | typeof LOADING {
  const p = issue.panel
  if (p === LOADING) return LOADING
  if (!p) return false
  return p.todos.length > 0 || p.artifacts.length > 0 || p.deferred.length > 0
}

/** Subissues of `parent` that have published a non-empty panel. */
export function subissuesWithPanels<T extends IssuePanelLike>(
  issues: T[],
  parentId: string,
): T[] | typeof LOADING {
  let pending = false
  const panels = issues.filter((issue) => {
    if (issue.parentId !== parentId) return false
    const answer = panelNonEmpty(issue)
    if (answer === LOADING) pending = true
    return answer === true
  })
  return pending ? LOADING : panels
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov'])

export type ArtifactKind = 'image' | 'video' | 'file'

export function artifactKind(path: string): ArtifactKind {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (VIDEO_EXTS.has(ext)) return 'video'
  return 'file'
}

export { machinePathBasename as basename } from '@podium/model'

/** URL for an issue-panel artifact's bytes (#441): snapshotted
 *  entries (artifactId present) serve from the permanent store via
 *  /files/artifact — immutable, machine-offline-safe; legacy path-only entries
 *  fall back to the live /files/asset worktree route (null without a root). */
export function artifactUrl(args: {
  httpOrigin: string
  issueId: IssueId
  artifact: { path: string; artifactId?: ArtifactId; entry?: string }
  root?: string
  machineId?: MachineId
  /** Hosted workspace slug or immutable id carried by browser-visible URLs. */
  workspace?: string
}): string | null {
  const origin = args.httpOrigin.replace(/\/+$/, '')
  const a = args.artifact
  if (a.artifactId) {
    const rel = a.entry || basename(a.path, args.root ?? a.path)
    const relEnc = rel.split('/').map(encodeURIComponent).join('/')
    const workspacePath = args.workspace ? `/workspace/${encodeURIComponent(args.workspace)}` : ''
    return `${origin}/files/artifact${workspacePath}/${encodeURIComponent(args.issueId)}/${encodeURIComponent(a.artifactId)}/${relEnc}`
  }
  if (!args.root) return null
  return worktreeAssetUrl({
    httpOrigin: args.httpOrigin,
    root: args.root,
    path: a.path,
    ...(args.machineId ? { machineId: args.machineId } : {}),
    ...(args.workspace ? { workspace: args.workspace } : {}),
  })
}

/** URL for serving an artifact's bytes out of a worktree checkout via the
 *  server's /files/asset route (root-scoped variant of asset-url.ts). */
export function worktreeAssetUrl(args: {
  httpOrigin: string
  root: string
  path: string
  machineId?: MachineId
  /** Hosted workspace slug or immutable id carried by browser-visible URLs. */
  workspace?: string
}): string {
  const qs = new URLSearchParams({
    root: args.root,
    path: normalizeMachinePath(args.path, args.root),
  })
  if (args.machineId) qs.set('machineId', args.machineId)
  if (args.workspace) qs.set('workspace', args.workspace)
  return `${args.httpOrigin.replace(/\/+$/, '')}/files/asset?${qs.toString()}`
}
