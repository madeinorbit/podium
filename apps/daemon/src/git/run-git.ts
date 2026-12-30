/**
 * ONE GIT STEP ON THIS MACHINE, by its argv (POD-8176). The daemon's git kinds run their steps
 * through this, under the repository lock (`./repo-lock.ts`) and the lock-file retry
 * (`./git-lock-retry.ts`). Never throws: a failure is `ok: false` with git's own words.
 *
 * Git runs with `-C <cwd>`, no terminal prompt and the C locale, so the messages the callers
 * match ("already exists", "Unable to create '…lock'") read the same on every machine.
 */
import { execFile } from 'node:child_process'

/** The output a step keeps at most while it runs; a result keeps far less (`./output.ts`). */
export const GIT_MAX_BUFFER_BYTES = 1024 * 1024
const GIT_TIMEOUT_MS = 120_000

export interface GitResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
  /** stdout, then stderr, trimmed; on a failure also the error's message when git said nothing. */
  readonly output: string
  /** The step ran past its 120 s and was killed. */
  readonly timedOut?: true
}

export type GitRunner = (
  argv: readonly string[],
  cwd: string,
  /** Variables for this step, over the daemon's own. */
  env?: Readonly<Record<string, string>>,
) => Promise<GitResult>

/** Killed by its time limit: killed, and not for printing past the buffer. */
const timedOut = (error: Error): boolean => {
  const failure = error as Error & { killed?: boolean; code?: unknown }
  return failure.killed === true && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
}

export const runGit: GitRunner = (argv, cwd, env) =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...argv],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANG: 'C' },
      },
      (error, stdout, stderr) => {
        const out = String(stdout)
        const err = String(stderr)
        const joined = `${out}${err ? `\n${err}` : ''}`.trim()
        if (!error) {
          resolve({ ok: true, stdout: out, stderr: err, output: joined })
          return
        }
        resolve({
          ok: false,
          stdout: out,
          stderr: err,
          output: joined || error.message,
          ...(timedOut(error) ? { timedOut: true as const } : {}),
        })
      },
    )
  })
