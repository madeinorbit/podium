import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { GitReadOp, type RepoOp } from '@podium/protocol'
import { QueryFailure } from './machine-queries/kinds'
import { type RepoOpCommand, repoOpCommand } from './repo-op'

const execFileAsync = promisify(execFile)

/**
 * Run one allow-listed repository operation's git command in `cwd` (POD-7677: the daemon's own
 * git work, the state probe, the ref watch and the git reads). Rejects as `execFile` does.
 */
export async function execRepoOpCommand(
  op: RepoOp,
  cmd: Exclude<RepoOpCommand, { error: string }>,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(cmd.bin, ['-C', cwd, ...cmd.argv], {
    // Read output is collected above the 4 MiB query-answer limit, so an oversized diff gets
    // result-too-large rather than a truncated patch. Search ranks the ls-files index here and
    // returns at most 50 paths. Repository changes keep a 1 MiB process-output limit.
    signal,
    timeout: 120_000,
    maxBuffer: GitReadOp.safeParse(op).success ? 8 * 1024 * 1024 : 1024 * 1024,
  })
  return { stdout: String(stdout), stderr: String(stderr) }
}

/**
 * One read-only repository operation on this machine: `ok` and its output, or `ok: false`
 * with the reason. lsFiles, changedFiles and changesDiff return raw stdout; other operations
 * combine stdout and stderr.
 * A read whose process output exceeds the collection bound throws the query's
 * result-too-large refusal.
 */
export async function localRepoOp(
  op: RepoOp,
  cwd: string,
  args?: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  const cmd = repoOpCommand(op, args)
  if ('error' in cmd) return { ok: false, output: cmd.error }
  try {
    const { stdout, stderr } = await execRepoOpCommand(op, cmd, cwd, signal)
    // Paths and patches are data: their whitespace counts, and stderr is no part of them.
    if (op === 'lsFiles' || op === 'changedFiles' || op === 'changesDiff')
      return { ok: true, output: stdout }
    return { ok: true, output: `${stdout}${stderr ? `\n${stderr}` : ''}`.trim() }
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
      GitReadOp.safeParse(op).success
    ) {
      throw new QueryFailure(
        'The git output is too large to show. Choose a smaller diff.',
        'result-too-large',
      )
    }
    return { ok: false, output: err instanceof Error ? err.message : String(err) }
  }
}
