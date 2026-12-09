/** Lock-mail rows survive the writer and reach a session on another Core. */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type { MessageRow } from './store/types'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { reportInventoryOverSocket } from './test-support/machine-reports'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
type Rows = { lock: { holderSessionId: string }; mails: MessageRow[] }

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`)
    await delay(25)
  }
}

async function target(cluster: Cluster, index: number) {
  const daemon = await cluster.enrollDaemon(index)
  const issue = await cluster.client(index).issues.create.mutate({
    repoPath: '/core-test',
    title: 'Lock mail recipient',
    startNow: false,
    machineId: daemon.machineId,
  } as never)
  await cluster.client(index).issues.update.mutate({
    id: issue.id,
    patch: { worktreePath: '/proj' },
  } as never)
  return { daemon, issueId: issue.id, name: `mail-${randomUUID()}` }
}

const lockMail = (
  cluster: Cluster,
  index: number,
  input: { issueId: string; name: string },
  action: 'prepare' | 'grant' | 'rows' | 'deliver',
  holdAfterCommit = false,
) => cluster.session(index, { op: 'lockMail', action, ...input, holdAfterCommit })

async function delivered(
  cluster: Cluster,
  index: number,
  recipient: Awaited<ReturnType<typeof target>>,
  connected: Awaited<ReturnType<typeof attach>>,
  timeoutMs = 10_000,
) {
  const { sessionId, frames } = connected
  try {
    await until(
      async () => {
        const { mails } = (await lockMail(cluster, index, recipient, 'rows')) as Rows
        const mail = mails[0]
        return (
          mail?.deliveredTo === sessionId &&
          mail?.deliveryStatus === 'dispatched' &&
          frames.some(
            (frame) =>
              frame.type === 'runtimeDurableSendRequest' &&
              frame.rowId === mail.id &&
              frame.sessionId === sessionId &&
              frame.text.includes('granted to you'),
          )
        )
      },
      'the grant mail to reach its session',
      timeoutMs,
    )
  } catch (cause) {
    const before = await lockMail(cluster, index, recipient, 'rows')
    const afterDeliver = await lockMail(cluster, index, recipient, 'deliver')
    const session = await cluster.session(index, { op: 'messages', sessionId })
    throw new Error(JSON.stringify({ before, afterDeliver, session, frames }), { cause })
  }
}

async function attach(
  cluster: Cluster,
  index: number,
  recipient: Awaited<ReturnType<typeof target>>,
) {
  const socket = await cluster.connectDaemon(index, recipient.daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const frames: ControlMessage[] = []
  socket.on('message', (raw, binary) => {
    if (!binary) frames.push(JSON.parse(raw.toString()) as ControlMessage)
  })
  const send = (frame: DaemonMessage) => socket.send(JSON.stringify(frame))
  await reportInventoryOverSocket(
    socket,
    `database-${recipient.daemon.machineId}`,
    fixtureInventory(),
  )
  await until(
    async () =>
      (await cluster.client(index).machines.list.query()).some(
        (machine) =>
          machine.id === recipient.daemon.machineId &&
          machine.inventory?.agents.some(
            (agent) => agent.kind === 'claude-code' && agent.installed,
          ),
      ),
    'the daemon inventory to finish probing',
  )
  const { sessionId } = (await cluster.session(index, {
    op: 'create',
    machineId: recipient.daemon.machineId,
    agentKind: 'claude-code',
    issueId: recipient.issueId,
  })) as { sessionId: string }
  send({
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/proj',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  } as DaemonMessage)
  await until(
    async () =>
      ((await cluster.session(index, { op: 'messages', sessionId })) as { resident: string })
        .resident === 'live',
    'the recipient to bind on the receiving Core',
  )
  return { socket, frames, sessionId }
}

test.skipIf(process.platform === 'win32')(
  'a committed lock mail survives SIGKILL before delivery and its delivery job hands it on after restart',
  async () => {
    const cluster = await startCoreTestCluster('sqlite', { sqliteProcesses: 1 })
    try {
      const recipient = await target(cluster, 0)
      await lockMail(cluster, 0, recipient, 'prepare')
      expect(await lockMail(cluster, 0, recipient, 'grant', true)).toBe('committed')
      await cluster.kill(0)
      await cluster.start(0)
      const before = (await lockMail(cluster, 0, recipient, 'rows')) as Rows
      expect(before.lock.holderSessionId).toBe('system:core-lock-waiter')
      expect(before.mails).toMatchObject([
        { deliveryStatus: 'stored', body: expect.stringContaining('granted to you') },
      ])
      const connected = await attach(cluster, 0, recipient)
      try {
        // No walk at start and no sweep (POD-7917): the row's delivery job, saved with it,
        // hands it on (due at once on the session's bind, at the latest 30 s after the insert).
        await delivered(cluster, 0, recipient, connected, 45_000)
        expect(((await lockMail(cluster, 0, recipient, 'rows')) as Rows).mails[0]?.id).toBe(
          before.mails[0]?.id,
        )
      } finally {
        connected.socket.terminate()
      }
    } finally {
      await cluster.close()
    }
  },
  90_000,
)

test('Postgres: a grant on one Core hands its mail to the session connected to another', async () => {
  const cluster = await startCoreTestCluster('pg')
  try {
    const recipient = await target(cluster, 1)
    await lockMail(cluster, 0, recipient, 'prepare')
    const connected = await attach(cluster, 1, recipient)
    try {
      const start = Date.now()
      await lockMail(cluster, 0, recipient, 'grant')
      await delivered(cluster, 1, recipient, connected, 5_000)
      expect(Date.now() - start).toBeLessThan(5_000)
    } finally {
      connected.socket.terminate()
    }
  } finally {
    await cluster.close()
  }
}, 90_000)
