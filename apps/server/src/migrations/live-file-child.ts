/**
 * Byte-level reads of the LIVE database files, done in a child process (POD-7865).
 *
 * POSIX advisory locks belong to the process, and closing ANY descriptor of a file
 * releases every lock the process holds on it. SQLite takes its SHARED lock on the
 * main database file once, in WAL mode, and never takes it again; so a serving server
 * that opens `podium.db` with a descriptor of its own and closes it runs without that
 * lock for the rest of its life. A read-write connection in another process
 * (`podium update-key`, the daemon's server transfer) then closes as if it were the
 * last one: it checkpoints and unlinks `-wal` and `-shm` under the running server,
 * whose later commits go to a WAL no other process reads and a crash throws away.
 * (POD-7839 was the same mistake on `-shm`: the copy's close dropped the DMS lock.)
 *
 * A child's descriptors, and their closes, touch only the child's own locks. So the
 * boot backup's copy and seed refresh, and the old server's seed copy, read the live
 * files here, in a child of this same binary. The server process never opens them.
 *
 * Reached like the snapshot verifier (`snapshot-verifier-child.ts`): the compiled
 * entry checks {@link LIVE_FILE_CHILD_ENV} before the CLI; from a source checkout this
 * module is the child's entry. The request travels in the environment, so `ps` shows
 * no state-dir paths; the result leaves on stdout.
 */

import { type ChildProcess, execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

/** Environment variable carrying the JSON {@link LiveFileRequest}. */
export const LIVE_FILE_CHILD_ENV = 'PODIUM_LIVE_FILE_REQUEST'

/**
 * One step of the boot backup. `copy` copies `from` to a new file `to`. `refresh`
 * brings the seed already at `to` level with `from` (`refreshFromSeed`); when the
 * seed turns out not to be a file of its own, it removes that name and copies.
 */
export interface LiveFileStep {
  op: 'copy' | 'refresh' | 'compare'
  from: string
  to: string
}

/** What a step did. */
export type LiveFileStepResult =
  | { op: 'copy' }
  | { op: 'compare'; identical: boolean }
  | { op: 'refresh'; bytes: number; rewrittenBytes: number }
  | { op: 'refresh'; refused: string }

export type LiveFileRequest =
  | { kind: 'steps'; steps: LiveFileStep[] }
  | { kind: 'stream'; path: string }

type StepsReply =
  | { ok: true; results: LiveFileStepResult[] }
  | { ok: false; error: { message: string; code?: string } }

// ---------------------------------------------------------------------------------
// The child.
// ---------------------------------------------------------------------------------

/**
 * Serve the request when this process was launched as the live-file child; answer
 * `false` when it was not, so the caller proceeds to the CLI.
 */
export async function runLiveFileChildIfRequested(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<boolean> {
  const raw = env[LIVE_FILE_CHILD_ENV]
  if (!raw) return false
  const request = JSON.parse(raw) as LiveFileRequest
  if (request.kind === 'stream') {
    // The whole file as it is now, on stdout; the parent decides what to keep.
    await streamToStdout(request.path)
    return true
  }
  process.stdout.write(`${JSON.stringify(await runSteps(request.steps))}\n`)
  return true
}

async function streamToStdout(path: string): Promise<void> {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1 << 20)
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      // A copy: the stream may still hold the chunk when the buffer is read into again.
      if (!process.stdout.write(Buffer.from(buffer.subarray(0, bytesRead)))) {
        await once(process.stdout, 'drain')
      }
    }
  } finally {
    await file.close()
  }
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()))
}

async function runSteps(steps: LiveFileStep[]): Promise<StepsReply> {
  const { identicalDatabaseFiles, refreshFromSeed, SeedIdentityError } = await import(
    './backup-seed'
  )
  const results: LiveFileStepResult[] = []
  try {
    for (const step of steps) {
      if (step.op === 'compare') {
        results.push({ op: 'compare', identical: identicalDatabaseFiles(step.from, step.to) })
        continue
      }
      if (step.op === 'copy') {
        copyFileSync(step.from, step.to)
        results.push({ op: 'copy' })
        continue
      }
      try {
        results.push({ op: 'refresh', ...refreshFromSeed(step.from, step.to) })
      } catch (err) {
        if (!(err instanceof SeedIdentityError)) throw err
        // Removes only this name: a link to the database leaves the database in place.
        rmSync(step.to, { force: true })
        copyFileSync(step.from, step.to)
        results.push({ op: 'refresh', refused: err.message })
      }
    }
    return { ok: true, results }
  } catch (err) {
    const error = err as NodeJS.ErrnoException
    return {
      ok: false,
      error: {
        message: error?.message ?? String(err),
        ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      },
    }
  }
}

if (import.meta.main) {
  try {
    if (!(await runLiveFileChildIfRequested())) {
      console.error(`live-file child: ${LIVE_FILE_CHILD_ENV} is not set`)
      process.exitCode = 2
    }
  } catch (err) {
    console.error(err)
    process.exitCode = 1
  }
}

// ---------------------------------------------------------------------------------
// The parent.
// ---------------------------------------------------------------------------------

/** How the child is launched; injectable for tests that run the source entry. */
export interface LiveFileChildDeps {
  execPath?: string
  compiled?: boolean
}

function childCommand(deps: LiveFileChildDeps): { file: string; args: string[] } {
  // A compiled binary's modules live under /$bunfs/ on POSIX and B:/~BUN/ on Windows.
  const compiled = deps.compiled ?? /\/\$bunfs\/|~bun|%7ebun/i.test(import.meta.url)
  const file = deps.execPath ?? process.execPath
  return compiled
    ? { file, args: ['live-file'] }
    : {
        file,
        args: ['--conditions=@podium/source', fileURLToPath(new URL(import.meta.url))],
      }
}

function childEnv(request: LiveFileRequest): NodeJS.ProcessEnv {
  return { ...process.env, [LIVE_FILE_CHILD_ENV]: JSON.stringify(request) }
}

/**
 * Run the boot backup's steps in a child, in order, and wait for it. Throws what a step
 * threw (with its errno `code`), or why the child failed; steps after a failed one do
 * not run.
 */
export function runLiveFileSteps(
  steps: LiveFileStep[],
  deps: LiveFileChildDeps = {},
): LiveFileStepResult[] {
  const { file, args } = childCommand(deps)
  const run = spawnSync(file, args, {
    env: childEnv({ kind: 'steps', steps }),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 << 20,
  })
  if (run.error) throw run.error
  if (run.status !== 0) {
    throw new Error(
      `the database copy process failed (exit ${run.status ?? run.signal}): ${run.stderr?.trim() || 'no output'}`,
    )
  }
  return readStepsReply(run.stdout)
}

/** The boot thread must stay free to tell the supervisor it is still copying. */
export async function runLiveFileStepsAsync(steps: LiveFileStep[]): Promise<LiveFileStepResult[]> {
  const { file, args } = childCommand({})
  const { stdout } = await promisify(execFile)(file, args, {
    env: childEnv({ kind: 'steps', steps }),
    encoding: 'utf8',
    maxBuffer: 16 << 20,
  })
  return readStepsReply(stdout)
}

function readStepsReply(stdout: string): LiveFileStepResult[] {
  const line = stdout?.trim().split('\n').at(-1)
  let reply: StepsReply | undefined
  try {
    reply = line ? (JSON.parse(line) as StepsReply) : undefined
  } catch {
    reply = undefined
  }
  if (!reply) throw new Error('the database copy process returned no valid result')
  if (!reply.ok) {
    throw Object.assign(
      new Error(reply.error.message),
      reply.error.code ? { code: reply.error.code } : {},
    )
  }
  return reply.results
}

/**
 * The bytes of the file at `path`, read by a child, in chunks the caller sizes. The
 * caller must call `close()`: it stops the child when the caller stopped early, and
 * reports a child that failed.
 */
export interface LiveFileStream {
  /** Fill up to `buffer.length` bytes; fewer only at the end of the file. */
  read(buffer: Buffer): Promise<number>
  /** Stop reading. Throws when the child failed after the caller read to the end. */
  close(): Promise<void>
}

/** Start a child that writes the whole file at `path` to its stdout. */
export function streamLiveFile(path: string, deps: LiveFileChildDeps = {}): LiveFileStream {
  const { file, args } = childCommand(deps)
  const child: ChildProcess = spawn(file, args, {
    env: childEnv({ kind: 'stream', path }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once('error', (error) => resolve({ code: null, error }))
    child.once('close', (code) => resolve({ code }))
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString()
  })

  const stdout = child.stdout
  if (!stdout) throw new Error('the database copy process has no stdout')
  const queue: Buffer[] = []
  let queued = 0
  let ended = false
  let failure: Error | undefined
  let wake: (() => void) | undefined
  const notify = () => {
    const resume = wake
    wake = undefined
    resume?.()
  }
  stdout.on('data', (chunk: Buffer) => {
    queue.push(chunk)
    queued += chunk.length
    // Backpressure: hold the child while more than a chunk's worth waits here.
    if (queued >= 16 << 20) stdout.pause()
    notify()
  })
  stdout.once('end', () => {
    ended = true
    notify()
  })
  stdout.once('error', (error) => {
    failure = error
    notify()
  })

  let finished = false
  return {
    async read(buffer) {
      while (queued < buffer.length && !ended && !failure) {
        await new Promise<void>((resolve) => {
          wake = resolve
          stdout.resume()
        })
      }
      if (failure) throw failure
      let filled = 0
      while (filled < buffer.length && queue.length > 0) {
        const head = queue[0] as Buffer
        const take = Math.min(head.length, buffer.length - filled)
        head.copy(buffer, filled, 0, take)
        filled += take
        queued -= take
        if (take === head.length) queue.shift()
        else queue[0] = head.subarray(take)
      }
      if (filled === 0 && ended) finished = true
      return filled
    },
    async close() {
      if (!finished) {
        // Stopped early (budget, disk, an error): the rest of the file is not wanted.
        child.kill('SIGKILL')
        stdout.destroy()
        await exited
        return
      }
      const { code, error } = await exited
      if (error) throw error
      if (code !== 0) {
        throw new Error(
          `the database copy process failed (exit ${code}): ${stderr.trim() || 'no output'}`,
        )
      }
    },
  }
}
