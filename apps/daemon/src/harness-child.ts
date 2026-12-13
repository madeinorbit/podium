import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { BoundCommand } from '@podium/harness'

const execFileAsync = promisify(execFile)

/** Run a bound harness command with stdin closed and bounded time and output. */
export function defaultRunChild(
  command: BoundCommand,
  opts: { timeout: number; maxBuffer: number; cwd?: string; env: NodeJS.ProcessEnv },
  stdin: string,
): Promise<{ stdout: string }> {
  const pending = execFileAsync(command.cmd, command.args, {
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    env: opts.env,
  })
  // ALWAYS close stdin: stdin-appending CLIs (codex) block on EOF, and
  // claude's variadic --allowedTools would eat an argv prompt, so the prompt
  // rides stdin even when the manifest also places it positionally.
  pending.child.stdin?.end(stdin)
  return pending.then(({ stdout }) => ({ stdout }))
}
