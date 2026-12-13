/**
 * A machine command's status across Core processes (POD-8015), and its steps (POD-8017). A closed issue's worktree removal
 * is stored by the process that closed it, handed to a daemon connected to another process, and
 * a person waiting on its record (`effects.wait`) through yet another process is answered as soon
 * as the record ends: the record is in the database, written and moved in the command's
 * transactions, and the wait is woken by the change notice of whichever process wrote it. Nothing
 * is held in server memory and no timer runs. The waiting process holds no daemon link and its
 * effect runner never takes a record with a machine: the wait reads the table, the machine's
 * online state its saved row. The daemon is played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory } from './test-support/machine-reports'

const DATABASE_ID = 'core-test-daemon-db'
const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_REPORTS_V1]

/** The test's daemon: what the server sent it, and a way to answer. */
function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  return {
    frames,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

const isFree = (frame: ControlMessage): frame is MachineCommandMessage =>
  frame.type === 'machineCommand' && frame.kind === 'worktree.free'

interface WaitReply {
  readonly record: {
    readonly id: string
    readonly effect: { readonly status: string; readonly stage?: string }
  }
  readonly machineOnline: boolean | undefined
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a person waiting on a removal through one process hears its end on another', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const waiter = 0
    const daemon = await cluster.enrollDaemon(0)
    const reports = daemonReportHistory(DATABASE_ID)
    const socket = await cluster.connectDaemon(holder, daemon, CAPS)
    const link = daemonOn(socket)
    await reports.attach(link)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })

    // The close through process 0 asks for the removal: a command and its record.
    await cluster.session(0, {
      op: 'worktreeIssue',
      machineId: daemon.machineId,
      slug: 'two-process',
      close: true,
    })
    const command = await link.waitFor(isFree)
    expect(command.id.startsWith('effect:')).toBe(true)
    const effectId = command.id.slice('effect:'.length)
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: command.seq,
    })
    const client = cluster.client(waiter) as unknown as {
      effects: { wait: { query(input: unknown): Promise<WaitReply> } }
    }
    const first = await client.effects.wait.query({ id: effectId, waitMs: 0 })
    expect(first.record.effect.status).toBe('pending')
    // The waiter holds no link to the machine: it reads the machine's SAVED availability, which
    // the holder wrote when the daemon connected, never its own links (an api process has none).
    expect(first.machineOnline).toBe(true)

    // The machine starts it; the record runs.
    await reports.send([{ kind: 'machineCommandStarted', body: { epoch: 0, id: command.id } }])
    const startedBy = Date.now() + 10_000
    let now = first
    while (now.record.effect.status === 'pending' && Date.now() < startedBy) {
      await delay(50)
      now = await client.effects.wait.query({ id: effectId, waitMs: 0 })
    }
    expect(now.record.effect.status).toBe('running')

    // A step of the running command (POD-8017), applied by the process holding the socket, not
    // the one that created the command, moves the record as every process reads it.
    await reports.send([
      { kind: 'machineCommandProgress', body: { epoch: 0, id: command.id, stage: 'checking' } },
    ])
    const steppedBy = Date.now() + 10_000
    while (now.record.effect.stage !== 'checking' && Date.now() < steppedBy) {
      await delay(50)
      now = await client.effects.wait.query({ id: effectId, waitMs: 0 })
    }
    expect(now.record.effect).toMatchObject({ status: 'running', stage: 'checking' })

    // A person waits through process 0; the result reaches the process holding the socket.
    const asked = Date.now()
    const waiting = client.effects.wait.query({ id: effectId, waitMs: 20_000 })
    await delay(200)
    await reports.send([
      {
        kind: 'machineCommandResult',
        body: {
          epoch: 0,
          id: command.id,
          state: 'succeeded',
          result: { outcome: 'freed', branch: 'issue/two-process' },
        },
      },
    ])
    const ended = await waiting
    expect(ended.record.effect.status).toBe('succeeded')
    // Woken by the end, not by the wait running out.
    expect(Date.now() - asked).toBeLessThan(15_000)
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)

interface CommandClient {
  effects: { wait: { query(input: unknown): Promise<WaitReply> } }
  sync: {
    submit: { mutate(input: unknown): Promise<{ outcome: string; [key: string]: unknown }> }
  }
}

/** The record as it stands now, through process `index`. */
const recordNow = async (client: CommandClient, id: string) =>
  (await client.effects.wait.query({ id, waitMs: 0 })).record.effect.status

test.each([
  'sqlite',
  'pg',
] as const)('%s: a waiting removal outlives a restart of every process; a person asks through one process and waits on another', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const asker = 0
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)

    // The close stores the server's free while the machine is not linked to any process.
    const { issueId } = (await cluster.session(asker, {
      op: 'worktreeIssue',
      machineId: daemon.machineId,
      slug: 'restart',
      close: true,
    })) as { issueId: string }
    const lister = cluster.client(asker) as unknown as {
      effects: { list: { query(input: unknown): Promise<readonly WaitReply[]> } }
    }
    // The close commits first; its free follows in its own transaction.
    let listed: readonly WaitReply[] = []
    const listedBy = Date.now() + 10_000
    while (listed.length === 0 && Date.now() < listedBy) {
      listed = await lister.effects.list.query({ issueId })
      if (listed.length === 0) await delay(50)
    }
    expect(listed).toHaveLength(1)
    const serverFree = listed[0]!.record.id
    expect(listed[0]!.record.effect.status).toBe('pending')

    // Every process restarts: nothing about the record was held in any of them.
    for (let index = 0; index < cluster.size; index++) await cluster.stop(index)
    for (let index = 0; index < cluster.size; index++) await cluster.start(index)
    const client = (index: number) => cluster.client(index) as unknown as CommandClient
    expect(await recordNow(client(asker), serverFree)).toBe('pending')

    // The machine links to the holder; the asker stops before the machine answers.
    const reports = daemonReportHistory(DATABASE_ID)
    const socket = await cluster.connectDaemon(holder, daemon, CAPS)
    const link = daemonOn(socket)
    await reports.attach(link)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })
    const first = await link.waitFor(isFree)
    expect(first.id).toBe(`effect:${serverFree}`)
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: first.seq,
    })
    await cluster.stop(asker)
    await reports.send([
      { kind: 'machineCommandStarted', body: { epoch: 0, id: first.id } },
      {
        kind: 'machineCommandResult',
        body: {
          epoch: 0,
          id: first.id,
          state: 'succeeded',
          result: { outcome: 'kept-dirty', changes: [' M notes.md'] },
        },
      },
    ])
    const ended = await client(holder).effects.wait.query({ id: serverFree, waitMs: 20_000 })
    expect(ended.record.effect.status).toBe('failed')

    // A person asks again through the asker, and waits through the holder.
    await cluster.start(asker)
    const asked = `eff_${crypto.randomUUID()}`
    const receipt = await client(asker).sync.submit.mutate({
      mutationId: `mut_${crypto.randomUUID()}`,
      command: 'effects.create',
      version: 1,
      input: {
        id: asked,
        kind: 'worktree.free',
        target: { kind: 'issue', id: issueId },
        input: {},
      },
    })
    // The receipt comes before the machine answered: the record is the person's to watch.
    expect(receipt.outcome).toBe('applied')
    expect(await recordNow(client(holder), asked)).toBe('pending')
    const second = await link.waitFor(
      (frame): frame is MachineCommandMessage => isFree(frame) && frame.id === `effect:${asked}`,
    )
    link.send({
      type: 'machineCommandsReceived',
      databaseId: DATABASE_ID,
      epoch: 0,
      mark: second.seq,
    })
    const waiting = client(holder).effects.wait.query({ id: asked, waitMs: 20_000 })
    await delay(200)
    await reports.send([
      { kind: 'machineCommandStarted', body: { epoch: 0, id: second.id } },
      {
        kind: 'machineCommandResult',
        body: { epoch: 0, id: second.id, state: 'succeeded', result: { outcome: 'gone' } },
      },
    ])
    expect((await waiting).record.effect.status).toBe('succeeded')
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 180_000)
