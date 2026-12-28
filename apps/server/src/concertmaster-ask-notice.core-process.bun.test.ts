/**
 * A CONCERTMASTER'S ASK IS AN INBOX NOTICE, ACROSS PROCESSES (POD-8422).
 *
 * The api process saves the agent's ask; the worker's reaction on the ask's row raises the
 * person's `concertmaster-ask` notice and the notices push sends it to their phone; a client
 * served by the machine process (its request socket there, its saved-data socket on the Sync
 * process, as a hosted client's) receives the notice. Settling the ask resolves the notice, and
 * the client's row goes. On both database engines.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mintDeviceId, type NoticeWire } from '@podium/model'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedDeltaMessageLenient,
  type ServerMessage,
} from '@podium/protocol'
import WebSocket from 'ws'
import { concertmasterAskAttention } from './modules/concertmaster/reactions'
import type { CoreAttentionPush } from './test-support/core-test-attention-push'
import { type CoreTestRoute, startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { liveDial } from './test-support/live-dial'

const API = 0
const WORKER = 1
const SYNC = 2
const MACHINE = 3
const roles = { [API]: 'api', [WORKER]: 'worker', [SYNC]: 'sync', [MACHINE]: 'machine' }
const REACTION = concertmasterAskAttention.jobKind.kind

/** A frame as a client app parses it: a record kind without an arm of its own arrives too. */
type ReceivedFrame = Exclude<ServerMessage, { type: 'feedDelta' }> | FeedDeltaMessageLenient

async function until(what: string, done: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
  }
}

const HELLO = JSON.stringify({
  type: 'hello',
  clientId: '',
  viewport: { cols: 80, rows: 24, dpr: 1 },
  caps: [CAP_SYNC_HTTP_V1],
  wireVersion: CLIENT_WIRE_VERSION,
})

/**
 * A client: its request socket on `serving`, its saved-data socket on `feed`, and every saved-data
 * frame it received, in order.
 */
async function openDevice(serving: CoreTestRoute, feed: CoreTestRoute) {
  const request = new WebSocket(liveDial(serving.clientSocketUrl), {
    headers: serving.clientHeaders,
  })
  await once(request, 'open')
  request.send(HELLO)
  const socket = new WebSocket(liveDial(feed.feedSocketUrl), { headers: feed.clientHeaders })
  const frames: ReceivedFrame[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ReceivedFrame))
  await once(socket, 'open')
  socket.send(HELLO)
  await until('feedResume', () => frames.some((frame) => frame.type === 'feedResume'))
  return {
    /** The notice rows this client received, in order. */
    notices: () =>
      frames
        .filter((frame): frame is FeedDeltaMessageLenient => frame.type === 'feedDelta')
        .flatMap((frame) => frame.changes.filter((change) => change.entity === 'inboxNotice')),
    async close() {
      await Promise.all(
        [request, socket].map(async (link) => {
          if (link.readyState === WebSocket.CLOSED) return
          const closed = once(link, 'close')
          link.close()
          await closed
        }),
      )
    },
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`${engine}: a Concertmaster's ask reaches its person as a notice`, () => {
    let cluster: Awaited<ReturnType<typeof startCoreTestCluster>>
    const sessionId = `ses-cm-notice-${engine}`

    /** The agent of the Concertmaster writes `command` through the api process's services. */
    const asAgent = async (command: string, input: unknown) => {
      const reply = (await cluster.apiAlone(API, {
        op: 'agent',
        sessionId,
        call: { kind: 'sync', command, mutationId: mintDeviceId('mut_'), input },
      })) as { ok?: { outcome?: string }; error?: string }
      expect(reply.ok?.outcome, JSON.stringify(reply)).toBe('applied')
    }
    const reactionRuns = async (index: number) =>
      (await cluster.jobDiagnostics(index)).runners.reduce(
        (sum, runner) => sum + (runner.kinds[REACTION]?.runs ?? 0),
        0,
      )

    beforeAll(async () => {
      cluster = await startCoreTestCluster(engine, {
        postgresProcesses: 4,
        sqliteProcesses: 4,
        roles,
        jobPollMs: 200,
        env: Object.fromEntries(
          [API, WORKER, SYNC, MACHINE].map((index) => [
            index,
            { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
          ]),
        ),
      })
      const daemon = await enrollCoreTestMachine(cluster, MACHINE)
      await cluster.sessionRow(API, {
        op: 'seed',
        row: { sessionId, machineId: daemon.machineId, status: 'live', agentKind: 'claude-code' },
      })
      // The feature on, the session marked: as its person does, through the api process.
      await cluster.apiAlone(API, { op: 'concertmaster', sessionId })
      // Their phone's topic; the push itself is observed, never sent.
      await cluster.attentionPush(MACHINE, { action: 'configure' })
    }, 180_000)
    afterAll(async () => await cluster?.close(), 60_000)

    test('the ask saved on the api process is raised by the worker, received on the machine process, and resolved when settled', async () => {
      const device = await openDevice(cluster.route(MACHINE), cluster.route(SYNC))
      try {
        // The window is in the background: no window of the person is visible.
        expect(await cluster.attentionPush(MACHINE, { action: 'expire' })).toBe(false)
        const title = `Ship the ${engine} build?`
        await asAgent('concertmaster.ask', { title })

        await until('the notice reached the client', () =>
          device.notices().some((change) => change.op === 'upsert'),
        )
        const raised = device.notices().filter((change) => change.op === 'upsert')
        expect(raised).toHaveLength(1)
        const notice = raised[0]!.value as NoticeWire
        expect(notice).toMatchObject({
          kind: 'concertmaster-ask',
          subjectKind: 'session',
          subjectId: sessionId,
          body: title,
        })
        expect(notice.title).toEndWith(' needs you')

        // The worker ran the reaction; the api and machine processes run no worker lane (the Sync
        // process runs no jobs at all).
        expect(await reactionRuns(WORKER)).toBeGreaterThan(0)
        for (const other of [API, MACHINE]) expect(await reactionRuns(other)).toBe(0)

        // No window of the person is visible: the notices push sent it to their phone, once.
        await until('the notice was pushed', async () =>
          ((await cluster.attentionPush(WORKER, { action: 'pushes' })) as CoreAttentionPush[]).some(
            (push) => push.title === notice.title,
          ),
        )
        const pushes = (await cluster.attentionPush(WORKER, {
          action: 'pushes',
        })) as CoreAttentionPush[]
        expect(pushes.filter((push) => push.title === notice.title)).toHaveLength(1)

        // Settled by the agent: the notice is resolved and leaves the client.
        await asAgent('concertmaster.resolve', { number: 1, answer: 'yes' })
        await until('the resolved notice left the client', () =>
          device
            .notices()
            .some((change) => change.op === 'remove' && change.entityId === raised[0]!.entityId),
        )
      } finally {
        await device.close()
      }
    }, 120_000)
  })
}
