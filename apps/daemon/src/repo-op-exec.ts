import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { GitReadOp, type RepoOp } from '@podium/protocol'
import { QueryFailure } from './machine-queries/kinds'
import { type RepoOpCommand, repoOpCommand } from './repo-op'

const execFileAsync = promisify(execFile)

/**
 * Run one allow-listed repository operation's command in `cwd` (POD-7677: shared by the
 * `repoOpRequest` handler and the daemon's own git work, the state probe and the ref watch).
 * Git runs with `-C cwd`; `gh` runs in `cwd`. Rejects as `execFile` does.
 */
export async function execRepoOpCommand(
  op: RepoOp,
  cmd: Exclude<RepoOpCommand, { error: string }>,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  const runArgs = cmd.bin === 'git' ? ['-C', cwd, ...cmd.argv] : cmd.argv
  const opts =
    cmd.bin === 'git'
      ? {
          // Read output is collected above the 4 MiB query-answer limit, so an oversized
          // diff gets result-too-large rather than a truncated patch. Search ranks the
          // ls-files index here and returns at most 50 paths. Repository changes keep
          // their existing 1 MiB process-output limit.
          signal,
          timeout: 120_000,
          maxBuffer: GitReadOp.safeParse(op).success ? 8 * 1024 * 1024 : 1024 * 1024,
          ...(op === 'clone' ? { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } } : {}),
        }
      : { cwd, signal, timeout: 120_000, maxBuffer: 1024 * 1024 }
  const { stdout, stderr } = await execFileAsync(cmd.bin, runArgs, opts)
  return { stdout: String(stdout), stderr: String(stderr) }
}

/**
 * One read-only repository operation on this machine, answered as the server's `repoOp` answers
 * it: `ok` and the output (stdout, then stderr), or `ok: false` with the reason. A read whose
 * process output exceeds the collection bound throws the query's result-too-large refusal.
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
