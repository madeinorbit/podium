/**
 * A START THAT FAILED ENDS THE PROCESS (POD-9188). The crash net keeps a process alive through a
 * stray exception, and it did the same for a daemon that never came up: the supervisor saw a live
 * process, counted a running daemon and reported the machine as working.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const fixture = fileURLToPath(new URL('./test-support/failed-start.fixture.ts', import.meta.url))

async function run(role: 'server' | 'daemon', failure: string) {
  const dir = mkdtempSync(join(tmpdir(), 'podium-failed-start-'))
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ mode: role, ...(role === 'daemon' ? { serverUrl: 'ws://127.0.0.1:9' } : {}) }),
  )
  const child = spawn('bun', ['--conditions=@podium/source', fixture, role, '--takeover'], {
    env: {
      ...process.env,
      PODIUM_STATE_DIR: dir,
      // As a supervisor's child, with the line it reports on.
      PODIUM_UNDER_PARENT: '1',
      FIXTURE_FAILURE: failure,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let output = ''
  const frames: Array<{ type?: string; reason?: string }> = []
  child.stdout?.on('data', (chunk) => {
    output += chunk
  })
  child.stderr?.on('data', (chunk) => {
    output += chunk
  })
  child.on('message', (frame) => frames.push(frame as { type?: string; reason?: string }))
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
  const stop = async () => {
    child.kill('SIGKILL')
    await exited
    rmSync(dir, { recursive: true, force: true })
  }
  return { child, exited, frames, output: () => output, stop }
}

describe.skipIf(process.platform === 'win32')('a start that failed', () => {
  it.each([
    // 1 is a crash the supervisor retries with a growing delay; 78 is a refusal it does not.
    ['daemon', 'daemon', 1, 'the daemon fixture cannot start'],
    ['daemon', 'daemon-newer-database', 78, 'the daemon fixture cannot start'],
    ['server', 'server', 78, 'the server fixture cannot start'],
    ['server', 'server-database-busy', 1, 'database is locked'],
  ] as const)(
    '%s (%s) exits %i and names its reason to the supervisor',
    async (role, failure, code, reason) => {
      const started = await run(role, failure)
      try {
        expect(await started.exited, started.output()).toBe(code)
        expect(started.frames).toContainEqual(
          expect.objectContaining({ type: 'stopping', reason: expect.stringContaining(reason) }),
        )
        expect(started.frames.some((frame) => frame.type === 'ready')).toBe(false)
      } finally {
        await started.stop()
      }
    },
    30_000,
  )

  it('a stray exception after a start that worked does not end the daemon', async () => {
    const started = await run('daemon', 'later')
    try {
      await expect.poll(() => started.output(), { timeout: 20_000 }).toContain('fixture:survived')
      expect(started.child.exitCode).toBeNull()
      expect(started.frames.some((frame) => frame.type === 'ready')).toBe(true)
    } finally {
      await started.stop()
    }
  }, 30_000)
})
