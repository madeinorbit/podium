/** Git steps of a sandbox's save and restore: with an environment of their own, and long lists. */
import { execFile } from 'node:child_process'
import type { GitResult } from '../git/run-git'

const LIST_MAX_BYTES = 256 * 1024 * 1024
const STEP_MAX_MS = 10 * 60_000

export function gitStep(
  cwd: string,
  argv: readonly string[],
  opts: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal } = {},
): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...argv],
      {
        timeout: STEP_MAX_MS,
        maxBuffer: LIST_MAX_BYTES,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          // A look never takes the index lock from under an agent's own git.
          GIT_OPTIONAL_LOCKS: '0',
          LC_ALL: 'C',
          LANG: 'C',
          ...opts.env,
        },
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim()
        resolve({ ok: !error, stdout, stderr, output: output || (error?.message ?? '') })
      },
    )
  })
}

/** The step's output, or a throw with git's words. */
export async function mustGit(
  cwd: string,
  argv: readonly string[],
  opts: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal } = {},
): Promise<string> {
  const result = await gitStep(cwd, argv, opts)
  if (!result.ok) throw new Error(`git ${argv[0]}: ${result.output.slice(-1000)}`)
  return result.stdout
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/

/** The commit `rev` names here, or undefined. */
export async function commitOf(cwd: string, rev: string): Promise<string | undefined> {
  const found = await gitStep(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
  const sha = found.stdout.trim()
  return found.ok && SHA.test(sha) ? sha : undefined
}

export const lines = (text: string): string[] => text.split('\n').filter(Boolean)
