import { hostname } from 'node:os'
import { scanHostUsageSources, UsageScanCache } from '@podium/harness/inventory'
import type { UsageBucketWire, UsageSourceWire } from '@podium/model'
import { MACHINE_QUERY_KINDS, type QueryAnswer } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { githubCliList, githubCliStatus } from '../github-cli'
import type { HarnessManagementContext } from '../harness-management.js'
import { resolveManagementAccount } from '../harness-management.js'
import { QueryFailure, registerQueryKind } from '../machine-queries/kinds'
import { repoOpCommand } from '../repo-op'
import { execRepoOpCommand } from '../repo-op-exec'
import { checkRepoOpRoot } from '../repo-root-check'
import type { ControlHandlers, DaemonContext } from './context'

async function runRepoOp(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'repoOpRequest' }>,
): Promise<void> {
  const args = { ...(msg.args ?? {}) }
  const cmd = repoOpCommand(msg.op, args)
  if ('error' in cmd) {
    ctx.send({ type: 'repoOpResult', requestId: msg.requestId, ok: false, output: cmd.error })
    return
  }
  /**
   * A CALLER'S ROOT IS CHECKED ON DISK (POD-7503).
   *
   * `repoRoot` arrives when `cwd` is a caller's text (the git panel, file
   * search) rather than a server record. The server matched it against the
   * registered repositories as text, which a symlink inside a repository passes
   * while pointing at another checkout. Both are resolved here, a `cwd` outside
   * the repository is refused, and git runs in the resolved folder so the link
   * cannot be swapped between this check and the command. Git is then asked
   * which working tree and repository data it would use there, and both must
   * stay in the repository (or in the linked worktree the server recorded for
   * it, `worktreeRoot`; POD-7505).
   */
  let cwd = msg.cwd
  if (msg.repoRoot !== undefined) {
    const checked = await checkRepoOpRoot({
      cwd: msg.cwd,
      repoRoot: msg.repoRoot,
      worktreeRoot: msg.worktreeRoot,
    })
    if (!checked.ok) {
      ctx.send({ type: 'repoOpResult', requestId: msg.requestId, ok: false, output: checked.error })
      return
    }
    cwd = checked.cwd
  }
  try {
    const { stdout, stderr } = await execRepoOpCommand(msg.op, cmd, cwd)
    if (['worktreeAdd', 'worktreeAddExisting', 'worktreeRemove'].includes(msg.op)) {
      await ctx.refreshCheckouts?.()
    }
    ctx.send({
      type: 'repoOpResult',
      requestId: msg.requestId,
      ok: true,
      output: `${stdout}${stderr ? `\n${stderr}` : ''}`.trim(),
    })
  } catch (err) {
    ctx.send({
      type: 'repoOpResult',
      requestId: msg.requestId,
      ok: false,
      output: err instanceof Error ? err.message : String(err),
    })
  }
}

// A usage scan reads every recently-active transcript — memo it (ctx.usageMemo)
// so the status chip's poll doesn't redo the walk per client. The TTL must exceed
// the chip's poll interval (UsageView polls every 90s); at 60s the memo was always
// stale by the next poll, so every poll re-read every recent transcript end to end.
const USAGE_MEMO_TTL_MS = 120_000

/**
 * PAST THE TTL, SERVE STALE AND RESCAN BEHIND IT (POD-1624) — the same shape the
 * quota memo uses, and here it protects more than one reader's latency. This scan
 * JSON.parses every usage-bearing line of every Claude and Codex transcript
 * touched in the last 7 days, and it runs on the DAEMON's event loop, which is
 * the loop carrying PTY traffic. POD-570 added the Codex half, roughly doubling
 * the walk (see POD-577). A memo that only bounds how OFTEN the scan runs still
 * lets it block that loop for the duration whenever it does; serving the previous
 * buckets keeps the request off the critical path entirely.
 *
 * WORST-CASE STALENESS: TTL + one scan (~120s + the scan's own duration). The
 * rescan is kicked off by the first read past the TTL, never deferred.
 */
// Keyed by context, never module-global: two daemon runtimes in one process (the
// test lane makes them routinely) must not share one another's in-flight scan.
const usageRescans = new WeakMap<HarnessManagementContext, Promise<void>>()

/**
 * MANAGEMENT OWNERSHIP (POD-4305 F11): historical usage, account quota and quota
 * boot seed are non-live harness-management services. They read account/disk
 * evidence (transcripts, quota endpoints, rollout files) — never a live
 * `AgentSessionHandle`. `handle.usage()` reports one live session's context
 * percentage only and cannot replace them. These handlers take
 * `HarnessManagementContext` so legacy turn-path removal cannot delete them as
 * "legacy control" and live-session cleanup cannot retire them. Memoization
 * (usage memo + quota TTL), historical-source attribution (`sources`,
 * `sourcesSinceMs`) and instance isolation (`homeDir`) stay with the owner.
 */
function rescanUsage(ctx: HarnessManagementContext, sinceMs: number): Promise<void> {
  // One scan at a time — concurrent pollers must not stack copies of a
  // CPU-bound walk onto the loop they are already competing with.
  const pending = usageRescans.get(ctx)
  if (pending) return pending
  const started = (async () => {
    let scan: { buckets: UsageBucketWire[]; sources: UsageSourceWire[] }
    try {
      // The cache lives on the memo box, so the SECOND walk on this daemon reads
      // only the bytes appended since the first one. Transcripts are append-only,
      // which is what makes that exact rather than a guess.
      ctx.usageMemo.cache ??= new UsageScanCache()
      // The ACCOUNT's folders (POD-6534, F08): each harness's roots come from
      // the credential home and the env its child gets, never the daemon's.
      const account = await resolveManagementAccount(ctx)
      scan = account
        ? await scanHostUsageSources({
            sinceMs,
            cache: ctx.usageMemo.cache,
            homeDir: account.home,
            env: account.machineEnv,
            // The machine's own login where it is the Podium home (POD-7496).
            ...(account.ownLoginHomes ? { homeDirs: account.ownLoginHomes } : {}),
          })
        : { buckets: [], sources: [] }
    } catch {
      scan = { buckets: [], sources: [] }
    }
    ctx.usageMemo.value = { atMs: Date.now(), sinceMs, ...scan }
  })().finally(() => {
    usageRescans.delete(ctx)
  })
  usageRescans.set(ctx, started)
  return started
}

/** What `usage.read` answers. */
type UsageAnswer = QueryAnswer<typeof MACHINE_QUERY_KINDS.usageRead>

/**
 * The machine's token usage (`usage.read`, POD-8163), from the memo of its last transcript
 * walk; a stale memo starts a walk in the background, a missing one is waited for.
 */
export async function readUsage(
  ctx: HarnessManagementContext,
  request: { sinceMs?: number | undefined; withSources?: boolean | undefined },
): Promise<UsageAnswer> {
  const sinceMs = request.sinceMs ?? Date.now() - 7 * 24 * 3_600_000
  const memo = ctx.usageMemo.value
  const usable = memo && memo.sinceMs <= sinceMs
  if (!usable) {
    // No buckets covering this window have ever been computed — this one caller
    // has nothing to be served and must wait.
    await rescanUsage(ctx, sinceMs)
  } else if (Date.now() - memo.atMs >= USAGE_MEMO_TTL_MS) {
    void rescanUsage(ctx, sinceMs)
  }
  const current = ctx.usageMemo.value
  const buckets = current
    ? current.buckets.filter((b) => Date.parse(b.hour) >= sinceMs - 3_600_000)
    : []
  return {
    hostname: hostname(),
    ...(current ? { sampledAt: new Date(current.atMs).toISOString() } : {}),
    buckets,
    // Only when asked: the per-file breakdown is an order of magnitude larger and
    // has exactly one reader, the server's cost fold.
    ...(request.withSources && current
      ? { sources: current.sources, sourcesSinceMs: current.sinceMs }
      : {}),
  }
}

registerQueryKind(MACHINE_QUERY_KINDS.usageRead, async (request, context) => {
  if (!context.usage) throw new QueryFailure('This machine does not report token usage.')
  return await readUsage(context.usage, request)
})

export const execHandlers: Pick<ControlHandlers, 'repoOpRequest'> = {
  repoOpRequest: (ctx, msg) => {
    void runRepoOp(ctx, msg)
  },
}

registerQueryKind(MACHINE_QUERY_KINDS.githubStatus, async () => ({
  status: await githubCliStatus(),
}))
registerQueryKind(MACHINE_QUERY_KINDS.githubList, async () => await githubCliList())
