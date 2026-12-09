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
          // lsFiles [POD-412] is the one op whose output scales with the size
          // of the checkout rather than with a fixed record count: ~46 bytes
          // per path here, so the shared 1 MiB ceiling would start truncating
          // — as an execFile ERROR, not a short read — at roughly 23k tracked
          // files. 8 MiB carries ~180k. Past that the op fails and the picker
          // simply offers no file rows (see `files.search`), which is the
          // right failure: an @-menu is a convenience, never a correctness
          // surface.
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
 * it: `ok` and the output (stdout, then stderr), or `ok: false` with the reason. Never throws.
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
      err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    ) {
      throw new QueryFailure(
        'The git output is too large to show. Choose a smaller diff.',
        'result-too-large',
      )
    }
    return { ok: false, output: err instanceof Error ? err.message : String(err) }
  }
}
