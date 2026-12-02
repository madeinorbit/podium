/**
 * Start a second writer of a SQLite file from a test, as a second PROCESS or as a worker THREAD
 * of the test's process (POD-7704), and talk to it. See `host.ts` for what it runs.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type {
  SecondWriterCommand,
  SecondWriterMemory,
  SecondWriterOptions,
  SecondWriterReply,
} from './host'

export type SecondWriterShape = 'process' | 'thread'

/** A command without its id: the client numbers them. */
type Request = SecondWriterCommand extends infer C
  ? C extends SecondWriterCommand
    ? Omit<C, 'id'>
    : never
  : never

export interface SecondWriter {
  readonly shape: SecondWriterShape
  /** The process id (a process), or the test's own (a thread). */
  readonly pid: number
  /** The writer's own start-up time and memory at ready. */
  readonly ready: { readonly startupMs: number; readonly memory: SecondWriterMemory }
  /** Wall time from the start call to ready, measured by the test. */
  readonly wallStartupMs: number
  request<T = unknown>(command: Request, timeoutMs?: number): Promise<T>
  /** Send a command and resolve once the writer reports `hanging` (the kill test). */
  hang(userId: string, key: string): Promise<void>
  /** Count wake-ups of the writer's workspace from now on. */
  watchWakeUps(): Promise<{
    count(): number
    reach(target: number, timeoutMs?: number): Promise<void>
  }>
  /** End it at once: SIGKILL for a process, `terminate` for a thread. */
  kill(): Promise<void>
  /** Close its store and wait for it to end. */
  close(): Promise<void>
}

interface Channel {
  send(command: SecondWriterCommand): void
  onReply(listener: (reply: SecondWriterReply) => void): void
  output(): string
  kill(): Promise<void>
  exited: Promise<void>
}

function processChannel(options: SecondWriterOptions): Channel {
  // The test runtime's guards stay; the deployment's settings do not.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('PODIUM_')),
  )
  const child: ChildProcess = spawn(
    process.execPath,
    [
      '--no-env-file',
      '--conditions=@podium/source',
      fileURLToPath(new URL('./process-entry.ts', import.meta.url)),
    ],
    {
      env: {
        ...env,
        PODIUM_TEST_RUNTIME: process.env.PODIUM_TEST_RUNTIME,
        PODIUM_LIVE_STATE_DIR: process.env.PODIUM_LIVE_STATE_DIR,
        PODIUM_STATE_DIR: process.env.PODIUM_STATE_DIR,
        PODIUM_SECOND_WRITER: JSON.stringify(options),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  )
  let output = ''
  const capture = (data: Buffer | Error) => {
    output = (output + data.toString()).slice(-8000)
  }
  child.stdout?.on('data', capture)
  child.stderr?.on('data', capture)
  child.on('error', capture)
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()))
  return {
    send: (command) => child.send(command),
    onReply: (listener) => child.on('message', listener),
    output: () => output,
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    },
    exited,
  }
}

function threadChannel(options: SecondWriterOptions): Channel {
  const worker = new Worker(new URL('./thread-entry.ts', import.meta.url), { workerData: options })
  let output = ''
  worker.on('error', (error) => {
    output = `${output}${error.stack ?? error.message}\n`.slice(-8000)
  })
  const exited = new Promise<void>((resolve) => worker.once('exit', () => resolve()))
  return {
    send: (command) => worker.postMessage(command),
    onReply: (listener) => worker.on('message', listener),
    output: () => output,
    async kill() {
      await worker.terminate()
      await exited
    },
    exited,
  }
}

/** Start a second writer and wait for it to be ready (its store open, its socket connected). */
export async function startSecondWriter(
  shape: SecondWriterShape,
  options: SecondWriterOptions,
  timeoutMs = 30_000,
): Promise<SecondWriter> {
  const started = performance.now()
  const channel = shape === 'process' ? processChannel(options) : threadChannel(options)
  const replies = new Set<(reply: SecondWriterReply) => void>()
  channel.onReply((reply) => {
    for (const listener of [...replies]) listener(reply)
  })
  const waitFor = <R extends SecondWriterReply>(
    matches: (reply: SecondWriterReply) => reply is R,
    what: string,
    timeout: number,
  ): Promise<R> =>
    new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        replies.delete(listener)
        reject(
          new Error(`second writer (${shape}): no ${what} in ${timeout} ms\n${channel.output()}`),
        )
      }, timeout)
      const listener = (reply: SecondWriterReply) => {
        if (!matches(reply)) return
        clearTimeout(timer)
        replies.delete(listener)
        resolve(reply)
      }
      replies.add(listener)
      void channel.exited.then(() => {
        if (!replies.has(listener)) return
        clearTimeout(timer)
        replies.delete(listener)
        reject(new Error(`second writer (${shape}) ended before ${what}\n${channel.output()}`))
      })
    })
  let ready: Extract<SecondWriterReply, { type: 'ready' }>
  try {
    ready = await waitFor(
      (reply): reply is Extract<SecondWriterReply, { type: 'ready' }> => reply.type === 'ready',
      'ready',
      timeoutMs,
    )
  } catch (error) {
    await channel.kill()
    throw error
  }
  const wallStartupMs = performance.now() - started
  let nextId = 0
  const request = async <T>(command: Request, timeout = 120_000): Promise<T> => {
    const id = ++nextId
    const done = waitFor(
      (reply): reply is Extract<SecondWriterReply, { type: 'done' }> =>
        reply.type === 'done' && reply.id === id,
      `answer to ${command.type}`,
      timeout,
    )
    channel.send({ ...command, id } as SecondWriterCommand)
    const reply = await done
    if (reply.error !== undefined) throw new Error(`second writer (${shape}): ${reply.error}`)
    return reply.value as T
  }
  return {
    shape,
    pid: process.pid,
    ready: { startupMs: ready.startupMs, memory: ready.memory },
    wallStartupMs,
    request,
    async hang(userId, key) {
      const id = ++nextId
      const hanging = waitFor(
        (reply): reply is Extract<SecondWriterReply, { type: 'hanging' }> =>
          reply.type === 'hanging' && reply.id === id,
        'hanging',
        30_000,
      )
      channel.send({ type: 'hang', id, userId, key })
      await hanging
    },
    async watchWakeUps() {
      let count = 0
      const waiters = new Set<() => void>()
      replies.add((reply) => {
        if (reply.type !== 'wakeUp') return
        count++
        for (const wake of [...waiters]) wake()
      })
      await request({ type: 'watch' })
      return {
        count: () => count,
        reach: (target, timeout = 5_000) =>
          new Promise<void>((resolve, reject) => {
            if (count >= target) return resolve()
            const timer = setTimeout(() => {
              waiters.delete(wake)
              reject(new Error(`${count} of ${target} wake-ups within ${timeout} ms`))
            }, timeout)
            const wake = () => {
              if (count < target) return
              clearTimeout(timer)
              waiters.delete(wake)
              resolve()
            }
            waiters.add(wake)
          }),
      }
    },
    kill: () => channel.kill(),
    async close() {
      try {
        await request({ type: 'close' }, 30_000)
      } finally {
        await Promise.race([channel.exited, new Promise((r) => setTimeout(r, 5_000))])
        await channel.kill()
      }
    },
  }
}
