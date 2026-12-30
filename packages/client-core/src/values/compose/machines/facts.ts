/**
 * MACHINES SLICE — the FACTS about a machine (POD-330).
 *
 * Per `docs/multi-user-readiness.md` §3.1.1 a machine is **owned compute**, not
 * tenant-visible infrastructure, and repos/prefixes, worktrees, harness + model
 * inventory and host metrics are per-machine FACTS that inherit that machine's
 * scoping rather than carrying visibility of their own. They have no separate
 * visibility: if you can SEE the machine you can see its facts, and if you
 * cannot, they never arrive.
 *
 * That is why the repo/worktree structure lives here and not in the worklist —
 * the worklist DECORATES this structure with sessions and issues, which is the
 * one-way `worklist -> machines` edge.
 *
 * WHY THIS IS A SEPARATE FILE FROM `authority.ts`. The machines slice answers
 * two different questions, and the ~400-line criterion was the prompt to notice
 * rather than the reason to cut: "what is on this machine" is a FACT the
 * authority sends, while "what may this principal do with it" is a DECISION the
 * authority made. Splitting there keeps the code-execution boundary in a file of
 * its own; splitting by line count would have put half the verbs in each.
 *
 * Depends on nothing in `viewmodels/` except the shared view types.
 * Platform-neutral: no DOM, no storage.
 */
import {
  asIssueId,
  type GitRepositoryWire,
  type HostDiskWire,
  type HostMetricsWire,
  type IssueId,
  isIssueClosed,
  isMachinePathWithinRoot,
  type MachineId,
  machinePathBasename,
  machinePathKey,
  machinePathsEqual,
  normalizeOriginUrl,
  repoNameFromOrigin,
  type SessionStatus,
  type SessionWord,
  worksNow,
} from '@podium/model'
import { type StandingSource, viewStanding } from '../../../focus'
import { type SessionView, sessionActivityAt } from '../../../session-values'
import type { RepoView, WorktreeView } from '../../types'

/** A session as repository usage reads it: its place and its activity time. */
type UsageSession = Pick<SessionView, 'cwd' | 'activityAt'>

// ---------------------------------------------------------------------------
// Repo / worktree structure. A machine fact.
// ---------------------------------------------------------------------------

export function reposToViews(repos: readonly GitRepositoryWire[]): RepoView[] {
  // Scanning a path that contains worktrees returns both the parent repo (with its
  // worktrees[]) and each worktree as its own top-level entry. Drop the standalone
  // duplicates so each worktree shows once, nested under its parent.
  const linkedWorktreePaths = new Set(
    repos.flatMap((r) => r.worktrees.map((w) => machinePathKey(w.path))),
  )
  const candidates = repos.filter((r) => !linkedWorktreePaths.has(machinePathKey(r.path)))

  // Group by the server-stamped repoId when present. That lets the server's
  // stable cross-machine identity win even when an older/remote scan lacks an
  // originUrl on the wire. Fall back to normalized origin, then (machineId,path)
  // for local repos without a remote so unrelated originless repos never merge.
  const groups = new Map<string, GitRepositoryWire[]>()
  for (const r of candidates) {
    const origin = normalizeOriginUrl(r.originUrl)
    const key =
      r.repoId ??
      (origin !== '' ? origin : `__no_remote__:${r.machineId ?? ''}:${machinePathKey(r.path)}`)
    const existing = groups.get(key)
    if (existing) {
      existing.push(r)
    } else {
      groups.set(key, [r])
    }
  }

  const views: RepoView[] = []
  for (const [, group] of groups) {
    // Use the first repo's path/name as the canonical identity for the RepoView.
    // The group is always non-empty (we only insert when we have a repo to key).
    if (group.length === 0) continue
    const first: GitRepositoryWire = group[0] as GitRepositoryWire
    const originUrl = group.map((r) => normalizeOriginUrl(r.originUrl)).find((u) => u !== '')
    const repoId = group.find((r) => r.repoId !== undefined)?.repoId

    const worktrees: WorktreeView[] = []
    const machines: { machineId: MachineId; path: string }[] = []

    for (const r of group) {
      const machineId = r.machineId
      if (machineId !== undefined) {
        machines.push({ machineId, path: r.path })
      }
      const main: WorktreeView = {
        path: r.path,
        ...(r.branch !== undefined ? { branch: r.branch } : {}),
        repoPath: r.path,
        isMain: true,
        ...(machineId !== undefined ? { machineId } : {}),
        ...(r.repoId !== undefined ? { repoId: r.repoId } : {}),
      }
      worktrees.push(main)
      for (const w of r.worktrees) {
        worktrees.push({
          path: w.path,
          ...(w.branch !== undefined ? { branch: w.branch } : {}),
          repoPath: r.path,
          isMain: false,
          ...(machineId !== undefined ? { machineId } : {}),
          ...(r.repoId !== undefined ? { repoId: r.repoId } : {}),
        })
      }
    }

    views.push({
      path: first.path,
      // Name the repo by its ORIGIN, not the folder it happens to sit in: a backup
      // clone at ~/bak_podium of .../podium.git is still "podium", and this name is
      // what the sidebar's "New <agent> in <repo>" and the rail/palette show. Only
      // an originless repo is named after its folder — that is all we know about it.
      // `originUrl` here is already normalized (host/owner/repo); the helper is
      // idempotent over that.
      name: repoNameFromOrigin(originUrl) ?? (machinePathBasename(first.path) || first.path),
      worktrees,
      machines,
      ...(originUrl !== undefined ? { originUrl } : {}),
      ...(repoId !== undefined ? { repoId } : {}),
    })
  }

  return views
}

/** Resolve a session's cwd to its repo name + branch, for the pinned-panel
 *  badge — pinned panels span repos/worktrees, so "which repo/branch" is what
 *  tells them apart. Null when the cwd isn't a known worktree (e.g. a session
 *  spawned in a path discovery hasn't indexed). */
export function repoBranchForCwd(
  repos: GitRepositoryWire[],
  cwd: string,
): { repo: string; branch?: string } | null {
  for (const repo of reposToViews(repos)) {
    for (const worktree of repo.worktrees) {
      if (machinePathsEqual(worktree.path, cwd)) {
        return {
          repo: repo.name,
          ...(worktree.branch !== undefined ? { branch: worktree.branch } : {}),
        }
      }
    }
  }
  return null
}

/*
 * `isKnownWorktreePath` USED TO LIVE HERE, and it is deliberately gone (POD-1704).
 *
 * It answered `repoBranchForCwd(...) !== null` and its one caller read the FALSE
 * as "this session's worktree was deleted", then offered to destroy the session
 * row. That inverts what this index can support. The scan is a POSITIVE index:
 * it says where a worktree IS. It cannot say one does not exist, because "absent
 * from the snapshot" also covers a scan that timed out, a machine that went
 * offline, a fan-out narrowed by `use` authz, and the boot window before the
 * first scan lands — none of which are facts about the directory.
 *
 * Whether a path exists is observable, and observable by exactly one party: the
 * daemon on that machine. Ask it (`ensureWorktree` already does, and rebuilds
 * from the branch when it is really missing) instead of inferring it from a list
 * that was never complete by contract.
 *
 * `repoBranchForCwd` below stays, because its callers use it POSITIVELY — a
 * match names the repo/branch badge, and a miss simply means no badge.
 */

/** Most-recent session activity per raw repo wire (containment over the repo
 *  root and its linked worktrees) — for sorting repo pickers by recent use. A
 *  session's activity time (`sessionActivityAt`, POD-8048), so a running one
 *  counts as used now. */
export function repoUsageAt(
  repo: { path: string; worktrees: readonly { path: string }[] },
  sessions: UsageSession[],
): number {
  const roots = [repo.path, ...repo.worktrees.map((w) => w.path)]
  let max = 0
  for (const s of sessions) {
    if (!roots.some((r) => isMachinePathWithinRoot(r, s.cwd))) continue
    const ts = Date.parse(sessionActivityAt(s)) || 0
    if (ts > max) max = ts
  }
  return max
}

// ---------------------------------------------------------------------------
// Host metrics — a per-machine fact, inheriting that machine's scoping.
// ---------------------------------------------------------------------------

export type MemorySeverity = 'ok' | 'warn' | 'critical'

export interface HostMemoryView {
  hostname: string
  /** Headline: `used/total GB`, e.g. "12.3/32 GB". RAM only — swap never bleeds in. */
  label: string
  /** Used percentage, 0–100. */
  pct: number
  severity: MemorySeverity
  /** Tooltip: hostname + the full numbers, including swap when the host has any. */
  title: string
}

const MIB = 1024 ** 2
const GIB = 1024 ** 3
const usedGib = (bytes: number): string => (bytes / GIB).toFixed(1)
// Totals are installed capacity — print "32", not "32.0".
const totalGib = (bytes: number): string => {
  const v = bytes / GIB
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/** Human size for breakdown rows: "12.3 GB" from 1 GiB up, whole "512 MB" below. */
export function formatMemBytes(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`
  return `${Math.round(bytes / MIB)} MB`
}

export interface HostDiskView {
  /** Headline: `used/total`, e.g. "412/916 GB" or "1.4/3.6 TB". */
  label: string
  /** What is still spendable, e.g. "462 GB free". */
  freeLabel: string
  /** Used percentage, 0–100 — `df`'s Use%. */
  pct: number
  severity: MemorySeverity
  /** Tooltip: the volume sampled and the full numbers. */
  title: string
}

const TIB = 1024 ** 4
/** Capacity at a disk's scale: TB past a terabyte, GB down to a gigabyte, else
 *  MB. One decimal throughout, whole numbers printed whole — "916", not "916.0",
 *  the same rule `totalGib` already applies to installed RAM. */
function formatDiskBytes(bytes: number): string {
  const [value, unit] =
    bytes >= TIB ? [bytes / TIB, 'TB'] : bytes >= GIB ? [bytes / GIB, 'GB'] : [bytes / MIB, 'MB']
  return `${Number.isInteger(value) ? String(value) : value.toFixed(1)} ${unit}`
}
/** The unit-less half of a `used/total` pair — the unit is printed once, on the
 *  total, so "412/916 GB" reads as one measurement rather than two. */
const formatDiskValue = (bytes: number, unitOf: number): string => {
  const value = unitOf >= TIB ? bytes / TIB : unitOf >= GIB ? bytes / GIB : bytes / MIB
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/**
 * Present one host's disk sample, in `df`'s arithmetic: the percentage is used ÷
 * (used + available), NOT used ÷ total, because the root-only reserve on a Linux
 * filesystem is neither in use nor yours to spend — counting it as headroom
 * would let the meter read 95% while `df` on the same box says 100%.
 *
 * `total` is still what the label prints as the denominator, because that is the
 * volume's size and the number the operator recognises.
 */
export function hostDiskView(disk: HostDiskWire): HostDiskView {
  const spendable = disk.usedBytes + disk.availableBytes
  const pct = spendable > 0 ? Math.round((disk.usedBytes / spendable) * 100) : 0
  const severity: MemorySeverity = pct >= 90 ? 'critical' : pct >= 75 ? 'warn' : 'ok'
  const label = `${formatDiskValue(disk.usedBytes, disk.totalBytes)}/${formatDiskBytes(disk.totalBytes)}`
  const freeLabel = `${formatDiskBytes(disk.availableBytes)} free`
  return {
    label,
    freeLabel,
    pct,
    severity,
    title: `disk ${label} used (${pct}%) on the volume holding ${disk.path} — ${freeLabel}`,
  }
}
export function reclaimSpaceLabel(
  estimate: {
    status: 'unknown' | 'measuring' | 'ready'
    recoverableBytes: number | null
  } | null,
): string {
  if (
    estimate?.status !== 'ready' ||
    estimate.recoverableBytes === null ||
    !Number.isFinite(estimate.recoverableBytes)
  ) {
    return estimate?.status === 'measuring' ? 'space unknown · measuring' : 'space unknown'
  }
  return `${formatMemBytes(estimate.recoverableBytes)} recoverable`
}

/**
 * Present one host's memory sample. Used = total − available (the kernel's
 * "allocatable without swapping" estimate), the convention of free/htop/Activity
 * Monitor — counting page cache as used would peg every warm box near 100%.
 */
export function hostMemoryView(host: HostMetricsWire): HostMemoryView {
  const m = host.memory
  const usedBytes = Math.max(0, m.totalBytes - m.availableBytes)
  const pct = m.totalBytes > 0 ? Math.round((usedBytes / m.totalBytes) * 100) : 0
  const severity: MemorySeverity = pct >= 90 ? 'critical' : pct >= 75 ? 'warn' : 'ok'
  const label = `${usedGib(usedBytes)}/${totalGib(m.totalBytes)} GB`
  const swap =
    m.swapTotalBytes > 0
      ? ` · swap ${usedGib(Math.max(0, m.swapTotalBytes - m.swapFreeBytes))}/${totalGib(m.swapTotalBytes)} GB`
      : ''
  return {
    hostname: host.hostname,
    label,
    pct,
    severity,
    title: `${host.hostname} — memory ${label} used (${pct}%)${swap}`,
  }
}

// ---------------------------------------------------------------------------
// Host pressure (POD-563 / POD-554 PR 6) — load + residency + reclaimable inventory.
// Pure derivations from the streamed host sample and the client sessions/issues
// slices. No new streaming channel; inventory is not GiB (no du probe yet).
// ---------------------------------------------------------------------------

/** Default load-per-core the meter fills against when policy has load pressure off. */
export const DEFAULT_LOAD_PER_CORE = 1.5

const RESIDENT_STATUSES: ReadonlySet<SessionStatus> = new Set(['live', 'starting'])

export interface HostLoadView {
  /** load1 ÷ cores, or null when the daemon has not shipped `load`. */
  perCore: number | null
  /** 0–100 meter fill against the parking threshold (clamped). */
  meterPct: number
  /** Display value, e.g. `1.8×` or `—`. */
  label: string
  severity: MemorySeverity
  title: string
}

/**
 * Present one host's load sample. The meter fills against `loadPerCore` (full =
 * parking is happening), not against a notional 100%. Past threshold clamps at
 * 100% and the value takes critical tone.
 */
export function hostLoadView(
  host: HostMetricsWire,
  loadPerCore: number | null = DEFAULT_LOAD_PER_CORE,
): HostLoadView {
  const load = host.load
  if (!load || load.cpuCount <= 0) {
    return {
      perCore: null,
      meterPct: 0,
      label: '—',
      severity: 'ok',
      title: `${host.hostname} — load unavailable`,
    }
  }
  const perCore = load.one / load.cpuCount
  const threshold = loadPerCore ?? DEFAULT_LOAD_PER_CORE
  const ratio = threshold > 0 ? perCore / threshold : 0
  const meterPct = Math.min(100, Math.round(ratio * 100))
  const severity: MemorySeverity = ratio >= 1 ? 'critical' : ratio >= 0.8 ? 'warn' : 'ok'
  const label = `${perCore.toFixed(1)}×`
  return {
    perCore,
    meterPct,
    label,
    severity,
    title: `${host.hostname} — load ${label} per core (threshold ${threshold.toFixed(1)}×)`,
  }
}

/** Sessions whose process is resident on this machine (not working-count). */
export function residentSessionsOnMachine(
  sessions: readonly SessionView[],
  machineId: MachineId | undefined,
): SessionView[] {
  if (!machineId) return []
  return sessions.filter(
    (s) => s.machineId === machineId && RESIDENT_STATUSES.has(s.status) && !s.archived,
  )
}

export interface OccupiedWorktreeRoot {
  machineId: MachineId | null
  cwd: string
}

/** Encode one machine and cwd without confusing path characters with separators. */
export function occupiedRootKey(root: { machineId?: MachineId | null; cwd: string }): string {
  return JSON.stringify([root.machineId ?? null, root.cwd])
}

/**
 * The ONLY thing {@link listReclaimableWorktreesClient} reads out of the
 * sessions slice: the machine and cwd where live agents are standing. Returned as a
 * stable string so a React memo can depend on the occupancy rather than on the
 * sessions array identity — that array is replaced on every token count, phase
 * flip and title edit (many per second under load), none of which can move a
 * checkout in or out of the candidate list.
 *
 * Sorted, so two renders that describe the same occupancy compare equal
 * whatever order the store happens to hold the sessions in.
 */
export function residentWorktreeKey(sessions: readonly SessionView[]): string {
  const cwds: string[] = []
  for (const s of sessions) if (RESIDENT_STATUSES.has(s.status)) cwds.push(occupiedRootKey(s))
  return cwds.sort().join('\n')
}

/** Split a {@link residentWorktreeKey} back into the machine/cwd pairs it encodes. */
export function occupiedRootsFromKey(key: string): OccupiedWorktreeRoot[] {
  return key === ''
    ? []
    : key.split('\n').map((root) => {
        const [machineId, cwd] = JSON.parse(root) as [MachineId | null, string]
        return { machineId, cwd }
      })
}

export interface HostAgentsView {
  /** Every live/starting/reconnecting, non-archived session on the machine. */
  count: number
  /** Observed live sessions in the policy's idle phases (a known lower bound). */
  observedIdleCount: number
  /** The eligible-idle convergence target; null means unlimited. */
  idleTarget: number | null
  /** Observed idle phases as a percentage of the target; null means no meter. */
  meterPct: number | null
  severity: MemorySeverity
  title: string
}

/**
 * Agent inventory and the client-visible part of the idle-policy cohort on one
 * machine. Residency stays a neutral count: `maxIdleSessions` does not apply to
 * working, errored, starting or reconnecting sessions.
 *
 * The server can additionally count long-quiet sessions whose phase is unknown;
 * their input/output timestamps are intentionally not on SessionView, so this
 * view names its numerator as observed idle rather than claiming an exact policy
 * count. It is nevertheless a safe lower bound: every phase counted here is in
 * the server's idle-live set.
 */
export function hostAgentsView(
  sessions: readonly SessionView[],
  machineId: MachineId | undefined,
  maxIdleSessions: number | null,
  hostname: string,
): HostAgentsView {
  const count = residentSessionsOnMachine(sessions, machineId).length
  const observedIdleCount = idleSessionSplit(sessions, machineId).idle
  return hostAgentsViewFromCounts(count, observedIdleCount, maxIdleSessions, hostname)
}

/** Format cached inventory independently of host names and policy updates. */
export function hostAgentsViewFromCounts(
  count: number,
  observedIdleCount: number,
  maxIdleSessions: number | null,
  hostname: string,
): HostAgentsView {
  if (maxIdleSessions == null) {
    return {
      count,
      observedIdleCount,
      idleTarget: null,
      meterPct: null,
      severity: 'ok',
      title: `${hostname} — ${count} agent session${count === 1 ? '' : 's'} live here`,
    }
  }
  const ratio =
    maxIdleSessions > 0 ? observedIdleCount / maxIdleSessions : observedIdleCount > 0 ? 1 : 0
  const meterPct = Math.min(100, Math.round(ratio * 100))
  // At the target is converged, not an alarm. Only a known overage is red.
  const severity: MemorySeverity = observedIdleCount > maxIdleSessions ? 'critical' : 'ok'
  return {
    count,
    observedIdleCount,
    idleTarget: maxIdleSessions,
    meterPct,
    severity,
    title: `${hostname} — ${count} agent session${count === 1 ? '' : 's'} live here; ${observedIdleCount} observed idle toward eligible-idle target ${maxIdleSessions} (long-quiet sessions without a phase may also count)`,
  }
}

/** Machine totals count live execution before classifying the other residents. */
export function hostSessionWord(session: StandingSource): SessionWord {
  if (worksNow(session)) return 'working'
  const standing = viewStanding(session)
  return standing.stale ? 'unknown' : standing.word
}

export const residencyBucket: Record<SessionWord, 'working' | 'idle' | 'waiting' | 'other'> = {
  working: 'working',
  waiting: 'waiting',
  'needs-you': 'waiting',
  error: 'other',
  unknown: 'other',
  idle: 'idle',
  done: 'idle',
}

/** Split idle-live sessions into parkable vs protected (needs_user / no resume). */
export function idleSessionSplit(
  sessions: readonly SessionView[],
  machineId: MachineId | undefined,
): { parkable: number; protected: number; idle: number } {
  if (!machineId) return { parkable: 0, protected: 0, idle: 0 }
  let parkable = 0
  let protectedCount = 0
  for (const s of sessions) {
    if (s.machineId !== machineId || s.status !== 'live' || s.archived) continue
    const word = hostSessionWord(s)
    if (word !== 'idle' && word !== 'done' && word !== 'needs-you') continue
    if (word === 'needs-you' || !s.resumable) protectedCount += 1
    else parkable += 1
  }
  return { parkable, protected: protectedCount, idle: parkable + protectedCount }
}

export interface ReclaimableWorktree {
  issueId: IssueId
  title: string
  worktreePath: string
  closedAt: string
  machineId: MachineId | null
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Closed issues whose checkout is still on disk and free of live sessions —
 * the same GC candidate predicate as the background job (POD-564), evaluated on the
 * client so the panel needs no new streaming channel. Age is measured from
 * `closedAt` against `afterDays`. No dirty-tree check (that is apply-time).
 *
 * Occupancy arrives as `occupiedRoots` (from {@link occupiedRootsFromKey})
 * rather than as the sessions array, so a caller can memoise on the small
 * stable key instead of on a slice that churns many times a second.
 *
 * Like the server's `listReclaimableWorktrees`, this lists candidates across
 * machines but checks occupancy on each worktree's machine. Missing machine
 * identities retain the conservative path-only guard. Placing results onto
 * host chips is {@link placeReclaimable}'s single job.
 */
export function listReclaimableWorktreesClient(args: {
  issues: readonly {
    id: string
    title: string
    stage: string
    closedReason?: string | null
    closedAt?: string | null
    deletedAt?: string | null
    worktreePath?: string | null
    machineId?: MachineId | null
  }[]
  /** Machine and cwd of resident sessions — see {@link residentWorktreeKey}. */
  occupiedRoots: readonly OccupiedWorktreeRoot[]
  afterDays: number
  nowMs?: number
}): ReclaimableWorktree[] {
  const nowMs = args.nowMs ?? Date.now()
  const cutoff = nowMs - args.afterDays * DAY_MS
  return args.issues
    .filter((row) => {
      if (!row.worktreePath || row.deletedAt) return false
      if (!isIssueClosed(row)) return false
      const closedMs = Date.parse(row.closedAt ?? '')
      if (!Number.isFinite(closedMs) || closedMs > cutoff) return false
      const occupied = args.occupiedRoots.some(
        ({ machineId, cwd }) =>
          (row.machineId == null || machineId === null || row.machineId === machineId) &&
          isMachinePathWithinRoot(row.worktreePath as string, cwd),
      )
      return !occupied
    })
    .map((row) => ({
      issueId: asIssueId(row.id),
      title: row.title,
      worktreePath: row.worktreePath as string,
      closedAt: row.closedAt as string,
      machineId: row.machineId ?? null,
    }))
    .sort((a, b) => a.closedAt.localeCompare(b.closedAt) || a.issueId.localeCompare(b.issueId))
}

/**
 * WHICH OF THESE CHECKOUTS BELONG TO THE MACHINE ON THIS CHIP.
 *
 * Historical issue rows may have a NULL `machineId` because the server used to
 * leave implicit routing decisions unrecorded. That did not necessarily mean
 * the hub: the daemon router selected an online machine by repository affinity,
 * then fell back to its default machine. The client cannot reconstruct which
 * machine handled an old operation after the fact.
 *
 * The client cannot recover that historical decision, so:
 *
 * - a row that NAMES a machine belongs to that machine and no other;
 * - a row that names none belongs here when this is the only machine, where its
 *   placement is unambiguous;
 * - otherwise it cannot be placed, and is COUNTED rather than dropped, so a
 *   multi-machine instance says "N unplaceable" instead of quietly under-
 *   reporting. Offering them under every chip would double-count them and offer
 *   a free that routes somewhere other than the chip you clicked.
 */
export function placeReclaimable(
  candidates: readonly ReclaimableWorktree[],
  args: { machineId?: MachineId | undefined; soleMachine: boolean },
): { here: ReclaimableWorktree[]; unplaceable: number } {
  const here: ReclaimableWorktree[] = []
  let unplaceable = 0
  for (const candidate of candidates) {
    if (candidate.machineId === null) {
      if (args.soleMachine) here.push(candidate)
      else unplaceable += 1
      continue
    }
    if (args.machineId === undefined || candidate.machineId === args.machineId) here.push(candidate)
  }
  return { here, unplaceable }
}

/** Phase breakdown for an AGT tooltip (working ≠ resident). */
export function residencyBreakdown(
  sessions: readonly SessionView[],
  machineId: MachineId | undefined,
): { working: number; idle: number; waiting: number; other: number } {
  const totals = { working: 0, idle: 0, waiting: 0, other: 0 }
  for (const session of residentSessionsOnMachine(sessions, machineId)) {
    totals[residencyBucket[hostSessionWord(session)]]++
  }
  return totals
}
