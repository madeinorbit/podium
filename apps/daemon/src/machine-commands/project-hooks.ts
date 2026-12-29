import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import { ProjectHookBody, type ProjectHookReport } from '@podium/protocol/daemon'
import type { SessionStartMaterialClient } from '../runtime/session-start-material'
import type { CommandKindDefinition } from './kinds'

export const PROJECT_HOOK_LIMIT_MS = { setup: 20 * 60_000, resume: 10_000 }
type Hook = keyof typeof PROJECT_HOOK_LIMIT_MS

// Buffer before redaction so a value spanning writes cannot leak into either log.
// Keep draining a noisy child, but never persist a partially captured secret.
const LIMIT = 256 * 1024
function capture() {
  const data = Buffer.alloc(LIMIT)
  let used = 0
  let truncated = false
  return {
    add(chunk: Buffer) {
      if (chunk.length > LIMIT - used) truncated = true
      used += chunk.copy(data, used)
    },
    finish(values: string[]) {
      let text = data.toString('utf8', 0, used)
      data.fill(0)
      if (truncated) text = text.slice(0, Math.max(0, text.lastIndexOf('\n') + 1))
      // Mask against the original text so even overlapping values are hidden.
      // Bound the work for pathological multi-line environments.
      if (values.length > 512) return '[output withheld]'
      const hidden = new Uint8Array(text.length)
      for (const value of values) {
        let end = 0
        for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) {
          hidden.fill(1, Math.max(i, end), i + value.length)
          end = i + value.length
        }
      }
      const parts: string[] = []
      let from = 0
      for (let i = 0; i < hidden.length; i++) {
        if (!hidden[i]) continue
        parts.push(text.slice(from, i), '[redacted]')
        while (hidden[i + 1]) i++
        from = i + 1
      }
      text = parts.join('') + text.slice(from)
      return text + (truncated ? '\n[output truncated]' : '')
    },
  }
}

async function runScript(
  cwd: string,
  hook: Hook,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<ProjectHookReport> {
  const directory = join(cwd, '.podium')
  const script = join(directory, hook)
  const stat = async (path: string) =>
    lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
  const folder = await stat(directory)
  if (folder && !folder.isDirectory()) throw new Error('Invalid script directory')
  const file = await stat(script)
  if (!file) return { ran: false, failed: false, log: '' }
  if (!file.isFile()) throw new Error('Invalid script')
  signal.throwIfAborted()
  // Same OS user as the agent and terminal. Do not copy the daemon's private environment.
  const inherited = Object.fromEntries(
    ['HOME', 'USER', 'LOGNAME', 'LANG', 'PATH', 'TMPDIR', 'SHELL', 'TERM'].flatMap((key) => {
      const value = process.env[key]
      return value ? [[key, value]] : []
    }),
  )
  const executable = (file.mode & 0o111) !== 0
  const child = spawn(executable ? script : '/bin/sh', executable ? [] : [script], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inherited, ...env },
  })
  const out = capture()
  const err = capture()
  child.stdout.on('data', out.add)
  child.stderr.on('data', err.add)
  const code = await new Promise<number | null>((resolve) => {
    const finish = (code: number | null) => {
      signal.removeEventListener('abort', stop)
      resolve(code)
    }
    const stop = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      child.stdout.destroy()
      child.stderr.destroy()
      finish(null)
    }
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', () => finish(null))
    child.once('close', finish)
  })
  const values = [
    ...new Set(
      Object.values(env)
        .flatMap((value) => [value, ...value.split(/\r?\n/)])
        .filter(Boolean),
    ),
  ].sort((a, b) => b.length - a.length)
  const result = signal.aborted
    ? 'Time limit reached'
    : code === null
      ? 'Could not run script'
      : `Exit code ${code}`
  return {
    ran: true,
    failed: code !== 0,
    log: [out.finish(values), err.finish(values), result].filter(Boolean).join('\n'),
  }
}

export function projectHookCommand(
  hook: Hook,
  material: Pick<SessionStartMaterialClient, 'fetch'>,
  stateRoot: string,
  limit = PROJECT_HOOK_LIMIT_MS[hook],
): CommandKindDefinition<ProjectHookBody> {
  return {
    schema: ProjectHookBody,
    // Scripts can be non-idempotent. An interrupted attempt is a failure, never replay it.
    onRestart: 'unknown',
    async run(body, context) {
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(limit)])
      let report: ProjectHookReport
      try {
        const answer = await material.fetch(
          { commandId: context.commandId, sessionId: asSessionId(body.sessionId), cwd: body.path },
          signal,
        )
        // The server explicitly approves a live sandbox, even with zero values.
        if (!answer.ok || !answer.projectEnv) throw new Error('Sandbox environment unavailable')
        report = await runScript(body.path, hook, answer.projectEnv, signal)
      } catch {
        report = {
          ran: true,
          failed: true,
          log: signal.aborted
            ? 'Time limit reached'
            : 'Could not prepare or run the sandbox script.',
        }
      }
      if (context.signal.aborted) return { state: 'cancelled' }
      if (report.ran) {
        const project = createHash('sha256').update(body.repoId).digest('hex')
        const directory = join(stateRoot, 'project-logs', project)
        const logPath = join(directory, `${hook}.log`)
        try {
          await mkdir(directory, { recursive: true, mode: 0o700 })
          await writeFile(logPath, report.log, { mode: 0o600 })
          report.logPath = logPath
        } catch {
          // The task keeps a copy even if the disk is full.
        }
        report.log = report.log.slice(-8192)
      }
      return report.failed
        ? { state: 'failed', reason: 'script-failed', result: report }
        : { state: 'succeeded', result: report }
    },
  }
}
