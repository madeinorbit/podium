/**
 * POD-4795 — INTERRUPT AND FILE SENDS ARE DURABLE ROWS, END TO END.
 *
 * Over a real registry and an on-disk store, the two sends that used to go
 * straight to the agent's machine without a row now leave the server the way
 * every other send does: one `session.deliver` machine command keyed by the
 * message id (POD-8062; the row id is the turn id and the message id), carrying
 * the delivery mode and the staged files. Because the row and the command are
 * stored, they outlive the server process that accepted them; a daemon that
 * states an older mark after the restart is handed the SAME command again, which
 * its runner knows by id and its delivery queue by row id, so nothing is typed
 * twice and no second command is made
 * (packages/harness/src/driver/delivery-queue.test.ts pins the daemon's half).
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, type SessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import { attachHostDaemon } from './test-support/host-daemon'
import { messageTestWriter, messageTestWriters } from './test-support/message-writer'
import { openTestStore } from './test-support/open-test-store'
import { deliverBody, deliverCommandsSent } from './test-support/session-deliver'

const TEST_MACHINE = asMachineId('machine-under-test')

const tmpDirs: string[] = []
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})
function dbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-durable-sends-'))
  tmpDirs.push(dir)
  return join(dir, 'podium.db')
}

const bind = (sessionId: SessionId) =>
  ({
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  }) as const

/** The deliveries handed over for the session: their bodies, with the command id. */
const durableSends = (daemon: ControlMessage[], sessionId: SessionId) =>
  deliverCommandsSent(daemon, sessionId).map((command) => ({
    commandId: command.id,
    ...deliverBody(command),
  }))

/** Every `session.deliver` the store holds for the session, open or ended. */
const deliverRows = async (registry: SessionRegistry, sessionId: SessionId) =>
  (
    await registry.sessionStore.machineCommands.ofKindInPartitionWithIdPrefix(
      `session:${sessionId}`,
      'session.deliver',
      'deliver:',
    )
  ).map((row) => row.id)
const directSends = (daemon: ControlMessage[], sessionId: SessionId) =>
  daemon.filter(
    (message) => message.type === 'runtimeSendRequest' && message.sessionId === sessionId,
  )

/** A staged ref, shaped the way the daemon's staging directory mints one. */
const staged = (sessionId: SessionId) => ({
  id: 'att-1',
  path: `/state/uploads/${sessionId}/att-1.png`,
  filename: 'shot.png',
  mediaType: 'image/png',
  kind: 'image' as const,
})

async function boot(file: string, daemon: ControlMessage[]) {
  const registry = await SessionRegistry.create(
    await openTestStore(file, TEST_MACHINE),
    undefined,
    {
      instanceId: 'default',
    },
  )
  await attachHostDaemon(registry, (message) => daemon.push(message))
  return registry
}

describe('interrupt and file sends ride the durable queue (POD-4795)', () => {
  it('keeps a send with files stored across a server restart, and forwards it with its files', async () => {
    const file = dbFile()
    const first: ControlMessage[] = []
    const reg1 = await boot(file, first)
    const { sessionId } = await reg1.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/repo',
    })
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, bind(sessionId))
    const attachment = staged(sessionId)

    const sent = await reg1.modules.messages.send(
      reg1.modules.sessions.serverWriter,
      { kind: 'operator' },
      {
        to: { kind: 'session', id: sessionId },
        body: 'here is the screenshot',
        attachments: [attachment],
      },
    )
    // Handed on as a row, never answered `delivered` ahead of the agent.
    expect(sent.message.deliveryStatus).toBe('dispatched')
    await vi.waitFor(() => expect(durableSends(first, sessionId)).toHaveLength(1))
    // A person's chat is a steer (POD-5855): the daemon hands it to a running
    // turn where the agent program queues mid-turn input.
    expect(durableSends(first, sessionId)[0]).toMatchObject({
      commandId: `deliver:${sent.message.id}:1`,
      rowId: sent.message.id,
      delivery: 'steer',
      attachments: [attachment],
      recovery: false,
    })
    expect(directSends(first, sessionId)).toEqual([])

    // The server goes away while the row waits for the agent.
    await reg1.dispose()
    await reg1.sessionStore.close()

    const second: ControlMessage[] = []
    const reg2 = await boot(file, second)
    try {
      expect(await reg2.modules.sessions.hasQueuedMessage(sessionId, sent.message.id)).toBe(true)
      await reg2.gateway.routeDaemonFrame(reg2.sessionStore.hostMachine!.id, bind(sessionId))
      await vi.waitFor(() => expect(durableSends(second, sessionId)).toHaveLength(1))
      // The same command, row, mode and files: the daemon knows it by id and types nothing
      // twice; the server made no second command for the row.
      expect(durableSends(second, sessionId)[0]).toMatchObject({
        commandId: `deliver:${sent.message.id}:1`,
        rowId: sent.message.id,
        delivery: 'steer',
        attachments: [attachment],
      })
      expect(await deliverRows(reg2, sessionId)).toEqual([`deliver:${sent.message.id}:1`])
      expect(directSends(second, sessionId)).toEqual([])
    } finally {
      await reg2.dispose()
      await reg2.sessionStore.close()
    }
  })

  it("keeps every other sender's words for the turn boundary (POD-5855)", async () => {
    const file = dbFile()
    const daemon: ControlMessage[] = []
    const reg = await boot(file, daemon)
    try {
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo',
      })
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
      const chat = await reg.modules.messages.send(
        reg.modules.sessions.serverWriter,
        { kind: 'operator' },
        { to: { kind: 'session', id: sessionId }, body: 'typed by a person', urgency: 'next-turn' },
      )
      const mail = await reg.modules.messages.send(
        reg.modules.sessions.serverWriter,
        { kind: 'system', name: 'a job' },
        {
          to: { kind: 'session', id: sessionId },
          body: 'written for the boundary',
          urgency: 'next-turn',
        },
      )
      // Stored with its mode, which travels to the daemon with the row.
      const stored = await reg.sessionStore.sync.listQueuedMessages(sessionId)
      expect(Object.fromEntries(stored.map((row) => [row.id, row.delivery]))).toEqual({
        [chat.message.id]: 'steer',
        [mail.message.id]: 'when-ready',
      })
      await vi.waitFor(() => expect(durableSends(daemon, sessionId).length).toBeGreaterThan(0))
      expect(durableSends(daemon, sessionId)[0]).toMatchObject({
        rowId: chat.message.id,
        delivery: 'steer',
      })
    } finally {
      await reg.dispose()
      await reg.sessionStore.close()
    }
  })

  it('sends an interrupt as one row under the message id, and hands the same command over again after a restart', async () => {
    const file = dbFile()
    const first: ControlMessage[] = []
    const reg1 = await boot(file, first)
    const { sessionId } = await reg1.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/repo',
    })
    await reg1.gateway.routeDaemonFrame(reg1.sessionStore.hostMachine!.id, bind(sessionId))

    const sent = await reg1.modules.messages.send(
      reg1.modules.sessions.serverWriter,
      { kind: 'operator' },
      { to: { kind: 'session', id: sessionId }, body: 'stop and read this', urgency: 'interrupt' },
    )
    expect(sent.message.deliveryStatus).toBe('dispatched')
    await vi.waitFor(() => expect(durableSends(first, sessionId)).toHaveLength(1))
    expect(durableSends(first, sessionId)[0]).toMatchObject({
      commandId: `deliver:${sent.message.id}:1`,
      rowId: sent.message.id,
      delivery: 'interrupt',
      recovery: false,
    })
    // No second pipeline: no direct send, and no stop command of the server's own.
    expect(directSends(first, sessionId)).toEqual([])
    expect(
      first.filter(
        (message) => message.type === 'machineCommand' && message.kind === 'session.interrupt',
      ),
    ).toEqual([])

    await reg1.dispose()
    await reg1.sessionStore.close()

    const second: ControlMessage[] = []
    const reg2 = await boot(file, second)
    try {
      await reg2.gateway.routeDaemonFrame(reg2.sessionStore.hostMachine!.id, bind(sessionId))
      await vi.waitFor(() => expect(durableSends(second, sessionId)).toHaveLength(1))
      // The daemon recognises the command and the row: never a second cut or a second typing.
      expect(durableSends(second, sessionId)[0]).toMatchObject({
        commandId: `deliver:${sent.message.id}:1`,
        rowId: sent.message.id,
        delivery: 'interrupt',
      })
      expect(await deliverRows(reg2, sessionId)).toEqual([`deliver:${sent.message.id}:1`])
    } finally {
      await reg2.dispose()
      await reg2.sessionStore.close()
    }
  })
})
