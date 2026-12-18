/**
 * THE CONVERSATION READ ACROSS SERVER PROCESSES (POD-8163, reversed by POD-9056).
 * Two api processes and one machine process on one database. The conversation is the store's
 * (`chat_items`): no reader asks the machine, so every reader answers the same finished items
 * with the machine linked, with it off and with it revoked.
 *
 * One test per reader, in each state of the machine. The readers: the chat view's page (`sessions.transcriptRead`), the read toolkit's
 * window and recap (`sessions.read`, `sessions.recap`), the credential switch's hand-off tail,
 * the question card's options (synthesis once the question item is stored), and a typed
 * answer's delivery, which matches the answer against those options.
 *
 * The test's daemon answers every machine query `unknown-kind` and records it; a transcript
 * query that reaches it fails the test.
 *
 * SQLite runs the local adapter (Unix sockets in the shared state folder); Postgres runs the
 * network adapter (an internal listener for the `machine` process and a shared secret).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type AddressInfo, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { mintDeviceId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { reportInventoryOverSocket } from './test-support/machine-reports'
import type { TestStoreEngine } from './test-support/pg-test-database'

const SECRET = 'core-test-internal-secret-0123456789abcdef'
/** Process 0 and 1 are api processes; process 2 holds the machine's link. */
const ROLES = { 0: 'api', 1: 'api', 2: 'machine' } as const
const M = 2

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`never: ${what}`)
}

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

async function pipeEnv(engine: TestStoreEngine): Promise<Record<number, Record<string, string>>> {
  if (engine === 'sqlite') return {}
  const port = await freePort()
  return {
    0: { PODIUM_INTERNAL_SECRET: SECRET },
    1: { PODIUM_INTERNAL_SECRET: SECRET },
    [M]: {
      PODIUM_INTERNAL_SECRET: SECRET,
      PODIUM_INTERNAL_LISTEN: `127.0.0.1:${port}`,
      PODIUM_INTERNAL_URL: `http://127.0.0.1:${port}`,
    },
  }
}

/** The question the session's agent asks, as its AskUserQuestion tool call. */
const QUESTION = {
  questions: [
    {
      question: 'Which colour?',
      header: 'Colour',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'warm' },
        { label: 'Blue', description: 'cool' },
      ],
    },
  ],
}

/** The finished conversation the store holds for `sessionId`. */
const conversation = (sessionId: string) => [
  { id: `${sessionId}-1`, cursor: 'native-1', role: 'user', text: `asked in ${sessionId}` },
  { id: `${sessionId}-2`, cursor: 'native-2', role: 'assistant', text: 'answered from the store' },
  {
    id: `${sessionId}-3`,
    cursor: 'native-3',
    role: 'tool',
    text: 'AskUserQuestion',
    toolName: 'AskUserQuestion',
    toolInputJson: JSON.stringify(QUESTION),
  },
]

/** The test's daemon: every machine query is `unknown-kind`, and recorded. */
async function linkTo(cluster: Cluster, daemon: CoreTestDaemon) {
  const socket = await cluster.connectDaemon(M, daemon, [
    CAP_MACHINE_QUERIES_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const asked: string[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type !== 'machineQuery') return
    asked.push(frame.kind)
    const reply: DaemonMessage = {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: false,
      reason: 'unknown-kind',
    }
    socket.send(JSON.stringify(reply))
  })
  await reportInventoryOverSocket(socket, `database-${daemon.machineId}`, fixtureInventory())
  return { socket, asked }
}

const linkRow = async (cluster: Cluster, index: number, machineId: string) =>
  await cluster.machineQueries(index, { op: 'link', machineId })

type Page = { items: { id: string; text: string }[]; historyState?: unknown; rev?: number }

/** What a reader's test is given: the cluster and the session. */
interface World {
  readonly cluster: Cluster
  readonly sessionId: string
}

/** One reader of the conversation, and what it must answer in any state of the machine. */
const READERS: { readonly name: string; readonly check: (world: World) => Promise<void> }[] = [
  {
    name: "the chat view's page, in both api processes",
    check: async ({ cluster, sessionId }) => {
      const ids = conversation(sessionId).map((item) => item.id)
      for (const index of [0, 1]) {
        const page = (await cluster.client(index).sessions.transcriptRead.query({
          sessionId,
          direction: 'before',
          limit: 50,
        })) as Page
        expect({ index, ids: page.items.map((item) => item.id) }).toEqual({ index, ids })
        expect(page).toMatchObject({ rev: 3, historyState: null })
      }
    },
  },
  {
    name: "the read toolkit's window",
    check: async ({ cluster, sessionId }) => {
      for (const index of [0, 1]) {
        const read = (await cluster.client(index).sessions.read.query({ sessionId })) as Page
        expect(read.items.map((item) => item.text)).toContain('answered from the store')
      }
    },
  },
  {
    name: "the read toolkit's recap",
    check: async ({ cluster, sessionId }) => {
      for (const index of [0, 1]) {
        const recap = await cluster.client(index).sessions.recap.query({ sessionId, since: 's:1' })
        expect({ index, recap }).toMatchObject({
          index,
          recap: { newItems: 2, watermark: 's:3' },
        })
      }
    },
  },
  {
    name: "the credential switch's hand-off tail",
    check: async ({ cluster, sessionId }) => {
      const tail = (await cluster.session(M, {
        op: 'conversation',
        sessionId,
        action: 'tail',
        limit: 10,
      })) as { role: string; text: string }[]
      expect(tail.map((line) => line.text)).toContain('answered from the store')
    },
  },
  {
    name: "the question card's options, read from the stored question item",
    check: async ({ cluster, sessionId }) => {
      const open = (await cluster.session(M, {
        op: 'conversation',
        sessionId,
        action: 'questionStored',
      })) as { kind: string; payload: typeof QUESTION }[]
      const card = open.find((row) => row.kind === 'question')
      expect(card?.payload.questions[0]?.options?.map((option) => option.label)).toEqual([
        'Red',
        'Blue',
      ])
    },
  },
  {
    name: "a typed answer's delivery, matched against those options",
    check: async ({ cluster, sessionId }) => {
      // What fails afterwards is only the typing, which needs the machine.
      const answer = (await cluster.session(M, {
        op: 'conversation',
        sessionId,
        action: 'answer',
        answer: 'Blue',
      })) as { ok: boolean; message?: string }
      expect(answer.message ?? '').not.toMatch(/no pending|no parseable|could not match|transcript/)
    },
  },
]

describe.each(['sqlite', 'pg'] as const)('%s', (engine) => {
  let cluster: Cluster
  let world: World
  let daemon: CoreTestDaemon
  let link: Awaited<ReturnType<typeof linkTo>>

  beforeAll(async () => {
    cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: ROLES,
      env: await pipeEnv(engine),
    })
    const { code } = (await cluster.session(M, { op: 'pairingCode' })) as { code: string }
    daemon = await cluster.pairDaemon(M, code)
    const machineId = daemon.machineId
    // Pairing opened a link of its own and closed it: wait until M wrote it off.
    await until(async () => {
      const settled = (await cluster.machineQueries(M, { op: 'linkSettled', machineId })) as {
        linked: boolean
        pending: number
      }
      return !settled.linked && settled.pending === 0
    }, 'the pairing link is gone')
    link = await linkTo(cluster, daemon)
    await until(async () => (await linkRow(cluster, 0, machineId)) !== null, 'the link row')

    // A session waiting on its question: the state came before the question item.
    const sessionId = `sess-transcript-${mintDeviceId('tq_').slice(3, 15)}`
    await cluster.sessionRow(M, {
      op: 'seed',
      row: {
        sessionId,
        machineId,
        status: 'live',
        agentState: {
          phase: 'needs_user',
          since: '2026-12-01T00:00:00.000Z',
          nativeSubagentCount: 0,
          need: { kind: 'question', summary: 'Which colour?' },
        },
      },
    })
    await cluster.session(M, {
      op: 'conversation',
      sessionId,
      action: 'append',
      items: conversation(sessionId),
    })
    world = { cluster, sessionId }
  }, 240_000)
  afterAll(async () => await cluster?.close(), 60_000)

  test("another member's session is refused, in both api processes", async () => {
    const other = await cluster.addMember(M, { role: 'member', name: 'other' })
    const privateId = `sess-transcript-${mintDeviceId('tp_').slice(3, 15)}`
    await cluster.sessionRow(M, {
      op: 'seed',
      row: {
        sessionId: privateId,
        machineId: daemon.machineId,
        status: 'live',
        ownerUserId: other.memberId,
      },
    })
    for (const index of [0, 1]) {
      await expect(
        cluster.client(index).sessions.transcriptRead.query({
          sessionId: privateId,
          direction: 'before',
          limit: 50,
        }),
      ).rejects.toThrow('NOT_FOUND')
    }
  })

  for (const reader of READERS) {
    test(`linked: ${reader.name}`, async () => await reader.check(world))
  }

  test('the machine goes off: its link is gone', async () => {
    link.socket.close()
    await until(async () => (await linkRow(cluster, 0, daemon.machineId)) === null, 'no link')
  })
  for (const reader of READERS) {
    test(`off: ${reader.name}`, async () => await reader.check(world))
  }

  test('the machine is revoked', async () => {
    await cluster.client(0).machines.revoke.mutate({ id: daemon.machineId })
  })
  for (const reader of READERS) {
    test(`revoked: ${reader.name}`, async () => await reader.check(world))
  }

  test('no reader asked the machine for any part of a conversation', () => {
    expect(link.asked.filter((kind) => kind.startsWith('transcript.'))).toEqual([])
  })
})
