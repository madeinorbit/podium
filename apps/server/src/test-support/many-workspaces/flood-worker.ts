/**
 * THE NOISY WORKSPACE, IN ITS OWN THREAD (POD-8459, noisy-neighbour.core-process.bun.test.ts).
 *
 * A worker drives workspace A: its client app and its daemon, through the router, as the
 * harness driver does. It floods on the test's word, so the test's own thread, which times B's
 * round trips, does none of the flood's work: what B's round trip measures is the server.
 *
 * Messages in: `start` (A's workspace and the router), `queries`, `flood`, `stop`.
 * Messages out: `ready`, `queries`, `flooding`, `done`, `stopped`, or `failed` with the error.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { WORKSPACE_RATE_LIMITED_CLOSE } from '@podium/protocol'
import { WorkspaceDriver } from './driver'
import type { ProvisionedWorkspace } from './provision'

declare const self: Worker

export type FloodCommand =
  | {
      readonly type: 'start'
      readonly workspace: ProvisionedWorkspace
      readonly routerUrl: string
      readonly reportBurst: number
      readonly queryBurst: number
    }
  | { readonly type: 'queries' }
  | { readonly type: 'flood' }
  | { readonly type: 'stop' }

export type FloodReply =
  | { readonly type: 'ready' }
  | {
      readonly type: 'queries'
      /** Each answer's HTTP status and refusal reason (a refusal is a 200 answer). */
      readonly answers: readonly { status: number; reason: string | undefined }[]
      /** Queries A's daemon was asked. */
      readonly asked: number
      readonly ms: number
    }
  | { readonly type: 'flooding'; readonly at: number }
  | {
      readonly type: 'done'
      readonly sentFrames: number
      readonly closedAfterMs: number
      readonly sawRateLimitedNotice: boolean
      readonly reports: { sent: number; saved: number; maxThrough: number; confirmed: number }
      readonly daemonCloseCodes: readonly number[]
      readonly reopened: boolean
    }
  | { readonly type: 'stopped' }
  | { readonly type: 'failed'; readonly error: string }

let driver: WorkspaceDriver | undefined
let options: Extract<FloodCommand, { type: 'start' }> | undefined

const post = (reply: FloodReply) => self.postMessage(reply)

async function until(check: () => boolean, what: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await delay(25)
  }
}

function every(everyMs: number, tick: () => void): () => void {
  const timer = setInterval(tick, everyMs)
  return () => clearInterval(timer)
}

async function start(command: Extract<FloodCommand, { type: 'start' }>): Promise<void> {
  options = command
  driver = new WorkspaceDriver(command.workspace, () => command.routerUrl)
  await driver.firstVisit()
  driver.client.keepOpen = true
  driver.daemon.keepLinked = true
  post({ type: 'ready' })
}

/** Folder listings, each its own, past the workspace's query burst. */
async function queries(): Promise<void> {
  const a = driver as WorkspaceDriver
  const { workspace } = a
  const started = performance.now()
  // In waves of five: under the pipe's eight calls in flight per workspace (`busy`), so what
  // refuses the rest is the workspace's query rate.
  const answers: Awaited<ReturnType<typeof a.client.call>>[] = []
  const burst = options?.queryBurst ?? 0
  for (let first = 0; first < burst; first += 5) {
    const wave = Array.from({ length: Math.min(5, burst - first) }, (_, i) =>
      a.client.call(
        'machineQueries.ask',
        {
          machineId: workspace.machineId,
          kind: 'dir.browse',
          request: { path: `/tmp/a-${first + i}` },
        },
        'query',
      ),
    )
    answers.push(...(await Promise.all(wave)))
  }
  post({
    type: 'queries',
    answers: answers.map((answer) => ({
      status: answer.status,
      reason: (answer.value as { reason?: string } | undefined)?.reason,
    })),
    asked: a.daemon.queries['dir.browse'] ?? 0,
    ms: performance.now() - started,
  })
}

/**
 * Flood until A's `/client` is closed for its rate: frames at ten times the socket's rate (a topic
 * read and terminal input), terminal output past its byte rate, and a burst of reports past the
 * link's burst. Then wait for every report to be saved and for the socket to open again.
 */
async function flood(): Promise<void> {
  const a = driver as WorkspaceDriver
  const { workspace, client, daemon } = a
  const started = Date.now()
  post({ type: 'flooding', at: started })
  const input = Buffer.alloc(512, 'x').toString('base64')
  let sentFrames = 0
  const stopFrames = every(4, () => {
    sentFrames += 2
    client.send({ type: 'topicSubscribe', key: `session.condition:${workspace.sessionId}` })
    client.send({
      type: 'input',
      input: { stream: 'fixture', seq: 1 },
      sessionId: workspace.sessionId,
      data: input,
    })
  })
  const burst = options?.reportBurst ?? 0
  // A finite burst crosses the link's frame budget and the terminal byte budget. Keeping
  // the daemon overloaded for 30 s would correctly close it under the current link policy;
  // this case instead proves that bounded bursts drain without losing reports.
  for (let n = 0; n < burst; n++) daemon.print()
  // Inventory is a value report: concurrent writes coalesce before the production sender
  // reaches the wire. Await each saved value so this burst exercises distinct report frames.
  const reports = (async () => {
    const saved: Awaited<ReturnType<typeof daemon.report>>[] = []
    for (let n = 0; n < burst; n++) saved.push(await daemon.report())
    return saved
  })()
  let closedAfterMs = -1
  try {
    await until(
      () => client.closes.some((close) => close.code === WORKSPACE_RATE_LIMITED_CLOSE.code),
      "A's /client closed for its rate",
      45_000,
    )
    closedAfterMs = Date.now() - started
  } finally {
    stopFrames()
  }
  const saved = await reports
  let reopened = true
  try {
    await until(() => client.socketOpen, "A's /client open again", 30_000)
  } catch {
    reopened = false
  }
  post({
    type: 'done',
    sentFrames,
    closedAfterMs,
    sawRateLimitedNotice: client.clientFrames.some((frame) => frame.type === 'rateLimited'),
    reports: {
      sent: burst,
      saved: saved.length,
      maxThrough: Math.max(...saved.map((one) => one.through)),
      confirmed: daemon.confirmedReport,
    },
    daemonCloseCodes: daemon.closes.map((close) => close.code),
    reopened,
  })
}

async function stop(): Promise<void> {
  if (driver) {
    driver.daemon.keepLinked = false
    driver.client.keepOpen = false
    await driver.disconnect().catch(() => undefined)
  }
  post({ type: 'stopped' })
}

self.onmessage = (event: MessageEvent<FloodCommand>) => {
  const command = event.data
  const run =
    command.type === 'start'
      ? start(command)
      : command.type === 'queries'
        ? queries()
        : command.type === 'flood'
          ? flood()
          : stop()
  run.catch((error: unknown) =>
    post({
      type: 'failed',
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    }),
  )
}
