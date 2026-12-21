/**
 * MESSAGE DELIVERY AS THE MACHINE COMMAND `session.deliver` (POD-8062). Two levels:
 *
 * - On the store: `ensureDeliverCommands`, the only creator, reads every condition from rows and
 *   makes at most one open delivery per session, for the oldest row; its counter is the highest
 *   try plus one; a refused creation is an outcome.
 * - Through a registry and a test daemon: the hand-over (`prepare`: the reservation, the body
 *   without text, the text as a resolved command file), each end of the command, the order of a
 *   session's rows on a link that refuses one, and the withdraw (a cancel, or `session.retract`).
 *
 * The daemon's half (waiting for the session, reading the files, the receipt) is
 * `apps/daemon/src/runtime/deliver-command.test.ts`; the two-process path is
 * `queued-input.core-process.bun.test.ts`.
 */
import {
  asMachineId,
  asMutationId,
  asSessionId,
  asThreadId,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composedLedgerOf } from '../../composed-ledger'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer, TEST_DAEMON_DATABASE_ID } from '../../test-support/machine-reports'
import { addMachine } from '../../test-support/member-machine-fixture'
import { spawnMessage } from '../../test-support/message-spawn'
import { openTestStore } from '../../test-support/open-test-store'
import { seedMessage } from '../../test-support/seed-message'
import {
  deliverBody,
  deliverCommandsSent,
  deliveriesSettled,
  endDeliver,
  endRetract,
  nextDeliverCommand,
  readCommandFile,
  retractCommandsSent,
} from '../../test-support/session-deliver'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { runStarted } from '../../test-support/session-run'
import { countStatements } from '../../test-support/statement-count'
import { storeSql } from '../../test-support/store-sql'
import { cancelMachineCommand, createMachineCommand } from '../machine-commands/commands'
import { machineCommandKinds } from '../machine-commands/kinds'
import { askCustody, SESSION_CUSTODY_KIND } from './custody-command'
import {
  deliverEndAction,
  ensureDeliverCommands,
  SESSION_DELIVER_KIND,
  SESSION_RETRACT_KIND,
  withdrawQueuedRow,
} from './deliver-command'
import { NOT_ACCEPTING_INPUT_WAIT, SYSTEM_INBOX_PRINCIPAL } from './inbox'
import { inboxRowOf } from './queued-row'
import { SESSION_LAUNCH_KIND } from './session-launch-kind'
import { retractTurnOnRows } from './turn-rows'

const realSetTimeout = globalThis.setTimeout
const pause = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// On the store
// ---------------------------------------------------------------------------

describe('ensureDeliverCommands, on the store', () => {
  let store: SessionStore
  let rowSeq = 0

  type Status = 'starting' | 'live' | 'hibernated' | 'exited'

  /** A session of `machine` in `status` (and the columns given) holding `rows` queued rows. */
  async function seed(
    session: string,
    status: Status,
    rows: number,
    columns: Record<string, unknown> = {},
  ): Promise<SessionId> {
    const machineId = asMachineId('machine-a')
    if (!(await store.machines.getMachine(machineId)))
      await addMachine(store, machineId, firstAdminMemberId())
    await seedAgentSessions(store, [session], firstAdminMemberId(), { machineId })
    const row = (await store.sessions.getSession(asSessionId(session)))!
    const { stopping, ...rest } = columns
    await seedSessionRow(store, fixtureWriteScope(), { ...row, status, ...rest })
    // The saved stop is its own column write (the row seed does not carry it).
    if (stopping) await store.sessions.setStopping(asSessionId(session), stopping as never)
    for (let i = 0; i < rows; i++) {
      rowSeq += 1
      await store.sync.enqueueMessage({
        id: `row-${rowSeq}`,
        sessionId: asSessionId(session),
        text: `text ${rowSeq}`,
        queuedAt: rowSeq,
      })
    }
    return asSessionId(session)
  }

  const deliveries = async (sessionId: SessionId) =>
    await store.machineCommands.ofKindInPartitionWithIdPrefix(
      `session:${sessionId}`,
      SESSION_DELIVER_KIND,
      'deliver:',
    )

  beforeEach(async () => {
    store = await openTestStore(':memory:')
    rowSeq = 0
  })
  afterEach(async () => {
    await store.close()
  })

  it('makes ONE delivery, for the oldest row, numbered 1, in the session partition, with no time limit', async () => {
    const sessionId = await seed('live-a', 'live', 3)
    const made = await ensureDeliverCommands(store, sessionId)
    expect(made).toMatchObject({
      id: 'deliver:row-1:1',
      kind: SESSION_DELIVER_KIND,
      partition: `session:${sessionId}`,
    })
    // Waits for its machine however long: only the daemon's own limit ends it after hand-over.
    expect((await store.machineCommands.get('deliver:row-1:1'))?.startBy ?? null).toBeNull()
    // A second call while it is open makes nothing.
    expect(await ensureDeliverCommands(store, sessionId)).toBeUndefined()
    expect((await deliveries(sessionId)).map((row) => row.id)).toEqual(['deliver:row-1:1'])
  })

  it.each([
    ['a stopped session', 'exited' as const, {}],
    ['a parked session', 'hibernated' as const, {}],
    [
      'a session whose input a saved stop holds',
      'live' as const,
      { stopping: { commandId: 'stop-1', when: 'now', for: { member: firstAdminMemberId() } } },
    ],
    [
      'a session under an open move',
      'live' as const,
      { handoffTargetMachineId: asMachineId('machine-b') },
    ],
  ])('NO CHURN: %s holding a row gets no delivery in five tries', async (_name, status, columns) => {
    const sessionId = await seed('held', status, 1, columns)
    for (let i = 0; i < 5; i++)
      expect(await ensureDeliverCommands(store, sessionId, { retry: true })).toBeUndefined()
    expect(await deliveries(sessionId)).toEqual([])
    expect(await store.sync.listQueuedMessages(sessionId)).toHaveLength(1)
  })

  it('a STARTING session with stored items is rebinding: input waits for live, then goes at once, however old (POD-9054)', async () => {
    // Older than 14 days: its runtime events are long pruned, its items are in chat_items.
    const old = await seed('old-starting', 'starting', 1)
    await storeSql(store).transaction(
      async () =>
        await store.chatItems.append(old, [
          { id: 'old-1', role: 'assistant', text: 'old', ts: '2026-10-01T00:00:00.000Z' },
        ]),
    )
    expect(await store.events.runtimeItemCount(old, Number.MAX_SAFE_INTEGER)).toBe(0)
    expect((await store.sessions.getSession(old))?.hasTranscript).toBe(true)
    expect(await ensureDeliverCommands(store, old)).toBeUndefined()
    // Live again: its input goes at once.
    const row = (await store.sessions.getSession(old))!
    await seedSessionRow(store, fixtureWriteScope(), { ...row, status: 'live' })
    expect((await ensureDeliverCommands(store, old))?.id).toBe('deliver:row-1:1')
    // A new session (no stored item) takes input from admission.
    const fresh = await seed('new-starting', 'starting', 1)
    expect((await ensureDeliverCommands(store, fresh))?.id).toBe('deliver:row-2:1')
  })

  it('the counter is the highest try plus one: with :1 purged and :2 ended, the next is :3', async () => {
    const sessionId = await seed('live-a', 'live', 1)
    await ensureDeliverCommands(store, sessionId)
    // Withdrawn before hand-over each time: no machine ever had the row.
    await cancelMachineCommand(store, 'deliver:row-1:1', { now: 1_000 })
    expect((await ensureDeliverCommands(store, sessionId))?.id).toBe('deliver:row-1:2')
    await cancelMachineCommand(store, 'deliver:row-1:2', { now: 5_000 })
    await store.machineCommands.purgeEnded(2_000, 10)
    expect((await deliveries(sessionId)).map((row) => row.id)).toEqual(['deliver:row-1:2'])
    expect((await ensureDeliverCommands(store, sessionId))?.id).toBe('deliver:row-1:3')
  })

  it('a full partition is an outcome: nothing throws, and the row stays queued', async () => {
    const sessionId = await seed('live-a', 'live', 1)
    // Sixteen waiting commands fill the session's partition (`MACHINE_COMMAND_PARTITION_BACKLOG_MAX`).
    for (let i = 0; i < 16; i++) {
      await createMachineCommand(store, {
        id: `retract:other-${i}:1`,
        machineId: asMachineId('machine-a'),
        kind: 'session.retract',
        partition: `session:${sessionId}`,
        body: { sessionId, rowId: `other-${i}` },
      })
    }
    expect(await ensureDeliverCommands(store, sessionId)).toBeUndefined()
    expect(await deliveries(sessionId)).toEqual([])
    // Still queued, with the reason written on it.
    expect(await store.sync.listQueuedMessages(sessionId)).toEqual([
      expect.objectContaining({ id: 'row-1', deliveryWaitingReason: 'partition-backlog-full' }),
    ])
    // Room again: the delivery is made and the reason cleared.
    for (let i = 0; i < 16; i++) await cancelMachineCommand(store, `retract:other-${i}:1`)
    expect((await ensureDeliverCommands(store, sessionId))?.id).toBe('deliver:row-1:1')
    expect((await store.sync.listQueuedMessages(sessionId))[0]?.deliveryWaitingReason).toBeNull()
  })

  it('withdraws a row before hand-over: the row is deleted and its waiting delivery cancelled', async () => {
    const sessionId = await seed('live-a', 'live', 2)
    await ensureDeliverCommands(store, sessionId)
    const [raw] = await store.sync.listQueuedMessages(sessionId)
    const outcome = await withdrawQueuedRow(
      store,
      { id: sessionId, machineId: asMachineId('machine-a') },
      inboxRowOf(raw!),
    )
    expect(outcome).toBe('cancelled')
    expect((await store.sync.listQueuedMessages(sessionId)).map((row) => row.id)).toEqual(['row-2'])
    expect((await store.machineCommands.get('deliver:row-1:1'))?.state).toBe('cancelled')
  })

  /** What the message record reads of a row (POD-8292). */
  const delivery = async (rowId: string) => (await store.sync.queuedDeliveryOf([rowId])).get(rowId)

  it('a held row reads where its withdraw stands: waiting for the machine, then could not be withdrawn', async () => {
    const sessionId = await seed('live-a', 'live', 1)
    await ensureDeliverCommands(store, sessionId)
    // The hand-over's reservation: the machine holds the row ("sent to <machine>").
    await store.sync.reserveQueuedDelivery('row-1')
    expect(await delivery('row-1')).toMatchObject({ deliveryOwner: 'daemon', retractState: null })
    const [raw] = await store.sync.listQueuedMessages(sessionId)
    const session = { id: sessionId, machineId: asMachineId('machine-a') }
    expect(await withdrawQueuedRow(store, session, inboxRowOf(raw!))).toBe('waiting')
    // Its retract waits for the machine, which has not taken it.
    expect((await store.machineCommands.get('retract:row-1:1'))?.state).toBe('waiting')
    expect(await delivery('row-1')).toMatchObject({ retractState: 'waiting' })
    // It ends with no answer (here a cancel): the row stays, and it could not be withdrawn.
    await cancelMachineCommand(store, 'retract:row-1:1')
    expect(await delivery('row-1')).toMatchObject({
      deliveryOwner: 'daemon',
      retractState: 'failed',
    })
    // Asked again: it waits again.
    expect(await withdrawQueuedRow(store, session, inboxRowOf(raw!))).toBe('waiting')
    expect((await store.machineCommands.get('retract:row-1:2'))?.state).toBe('waiting')
    expect(await delivery('row-1')).toMatchObject({ retractState: 'waiting' })
  })

  it('withdraws an unstarted wake with a fixed statement count at 5 and 200 launches', async () => {
    for (const size of [5, 200]) {
      for (let i = 0; i < size; i++) {
        const messageId = `wake-${size}-${i}`
        const sessionId = asSessionId(`future-${size}-${i}`)
        await store.effects.insert(
          fixtureWriteScope(),
          {
            id: `effect-${size}-${i}`,
            kind: SESSION_LAUNCH_KIND,
            target: { kind: 'session', id: sessionId },
            input: {
              cwd: '/wake',
              agentKind: 'claude-code',
              spawnAgent: {
                ownerUserId: firstAdminMemberId(),
                spawnedBy: 'user',
                wakeMessageId: messageId,
              },
            },
            deadlineAt: undefined,
            createdBy: firstAdminMemberId(),
          },
          1_000,
        )
        await seedMessage(store.messages, {
          ...spawnMessage(messageId),
          deliveryStatus: 'dispatched',
          deliveredTo: sessionId,
        })
        await store.messages.requestRetract(
          fixtureWriteScope(),
          messageId,
          '2026-12-01T00:00:00.000Z',
        )
      }
      const { result, statements } = await countStatements(
        store,
        async () =>
          await retractTurnOnRows(
            {
              store,
              now: () => 1_000,
              withdrawn: async (id) => {
                await store.messages.markCancelled(fixtureWriteScope(), id)
              },
            },
            asSessionId(`future-${size}-0`),
            `wake-${size}-0`,
          ),
      )
      expect({ result, statements }).toEqual({ result: 'cancelled', statements: 4 })
      expect(await store.messages.getMessage(`wake-${size}-0`)).toMatchObject({
        deliveryStatus: 'cancelled',
      })
    }
  })

  it('takes a turn back by its message id, from rows (POD-8408): withdrawn here, held, or none', async () => {
    const sessionId = await seed('live-a', 'live', 0)
    for (const [id, queuedAt] of [
      ['msg-held', 1],
      ['msg-free', 2],
    ] as const) {
      await store.sync.enqueueMessage({ id, sessionId, text: id, queuedAt, sourceMessageId: id })
    }
    await ensureDeliverCommands(store, sessionId)
    // The machine holds the first row; the second waits behind its delivery, never handed over.
    await store.sync.reserveQueuedDelivery('msg-held')
    const withdrawn: string[] = []
    const parts = {
      store,
      now: () => 1_000,
      withdrawn: async (messageId: string) => {
        withdrawn.push(messageId)
      },
    }
    expect(await retractTurnOnRows(parts, sessionId, 'msg-free')).toBe('cancelled')
    expect(withdrawn).toEqual(['msg-free'])
    expect(await retractTurnOnRows(parts, sessionId, 'msg-held')).toBe('waiting')
    expect((await store.machineCommands.get('retract:msg-held:1'))?.state).toBe('waiting')
    // Only the retract's end settles a held row: the message is not moved here.
    expect(withdrawn).toEqual(['msg-free'])
    expect(await retractTurnOnRows(parts, sessionId, 'msg-none')).toBe('not-queued')
    expect(await retractTurnOnRows(parts, asSessionId('sess-none'), 'msg-held')).toBe('not-queued')
    expect((await store.sync.listQueuedMessages(sessionId)).map((row) => row.id)).toEqual([
      'msg-held',
    ])
  })

  it('a withdraw the server cannot ask of the machine could not be withdrawn', async () => {
    const sessionId = await seed('live-a', 'live', 1)
    await store.sync.reserveQueuedDelivery('row-1')
    for (let i = 0; i < 16; i++) {
      await createMachineCommand(store, {
        id: `retract:other-${i}:1`,
        machineId: asMachineId('machine-a'),
        kind: 'session.retract',
        partition: `session:${sessionId}`,
        body: { sessionId, rowId: `other-${i}` },
      })
    }
    const [raw] = await store.sync.listQueuedMessages(sessionId)
    expect(
      await withdrawQueuedRow(
        store,
        { id: sessionId, machineId: asMachineId('machine-a') },
        inboxRowOf(raw!),
      ),
    ).toBe('waiting')
    expect(await store.machineCommands.get('retract:row-1:1')).toBeUndefined()
    expect(await delivery('row-1')).toMatchObject({ retractState: 'failed' })
  })
})

describe('deliverEndAction: what each end of a delivery does with its row', () => {
  const view = (fields: Record<string, unknown>) =>
    ({
      id: 'deliver:r:1',
      kind: SESSION_DELIVER_KIND,
      state: 'failed',
      reason: null,
      handedOver: true,
      result: null,
      ...fields,
    }) as never

  it.each([
    // Succeeded: the machine's queue holds it; the next row goes.
    [{ state: 'succeeded' }, 'next'],
    // Never handed over: the machine never had it.
    [{ handedOver: false, reason: 'prepare-failed' }, 'wait'],
    [{ handedOver: false, reason: 'machine-deleted' }, 'wait'],
    [{ handedOver: false, state: 'cancelled', reason: null }, 'wait'],
    [{ handedOver: false, reason: 'row-gone' }, 'next'],
    [{ handedOver: false, reason: 'sender:revoked' }, 'next'],
    [{ handedOver: false, reason: 'sender:upload-gone' }, 'next'],
    // Handed over and proven unwritten: the reservation is released.
    [{ reason: 'not_running' }, 'release'],
    [{ reason: 'file-gone' }, 'release'],
    [{ reason: 'staging_failed' }, 'release'],
    [{ reason: 'held' }, 'release'],
    // Handed over and refused by the delivery queue for now: the row keeps its place.
    [{ reason: 'busy' }, 'wait'],
    [{ reason: 'needs_user' }, 'wait'],
    // Handed over and nothing proven: the server never types it again by itself.
    [{ state: 'unknown', reason: null }, 'unconfirmed'],
    [{ reason: 'result-too-large' }, 'unconfirmed'],
    [{ reason: 'unverified' }, 'unconfirmed'],
  ])('%j → %s', (fields, action) => {
    expect(deliverEndAction(view(fields))).toBe(action)
  })
})

// ---------------------------------------------------------------------------
// Through a registry and a test daemon
// ---------------------------------------------------------------------------

describe('a delivery through the machine', () => {
  const registries: SessionRegistry[] = []
  afterEach(async () => {
    for (const reg of registries.splice(0)) {
      try {
        await reg.dispose()
      } finally {
        await reg.sessionStore.close()
      }
    }
  })

  const bind = (sessionId: SessionId) =>
    ({
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/w',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    }) as const

  /** A live agent on the host machine, its daemon recording every frame and answering nothing. */
  async function live() {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    const machineId = store.hostMachine!.id
    const frames: ControlMessage[] = []
    await attachHostDaemon(reg, (message) => frames.push(message))
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(machineId, bind(sessionId))
    const queue = async (id: string, text: string) =>
      await reg.live.sessions.queueText({
        writer: reg.live.sessions.serverWriter,
        sessionId,
        text,
        mutationId: asMutationId(id),
      })
    const open = async () =>
      await store.machineCommands.openAllOfKindInPartition(
        `session:${sessionId}`,
        SESSION_DELIVER_KIND,
      )
    return { reg, store, machineId, frames, sessionId, queue, open }
  }

  it('hands over a body without text; the text is a command file; the row is reserved', async () => {
    const f = await live()
    // 32,768 three-byte characters: over a command body, never in one.
    const text = '界'.repeat(32_768)
    expect(await f.queue('row-big', text)).toMatchObject({ ok: true, queued: true })
    const command = await nextDeliverCommand(f.frames, f.sessionId)
    expect(command).toMatchObject({
      id: 'deliver:row-big:1',
      kind: SESSION_DELIVER_KIND,
      partition: `session:${f.sessionId}`,
    })
    expect(deliverBody(command)).toMatchObject({
      sessionId: f.sessionId,
      rowId: 'row-big',
      recovery: false,
    })
    expect(JSON.stringify(command.body)).not.toContain('界')
    const read = await readCommandFile(f.reg, f.machineId, command.id, 'text')
    expect(new TextDecoder().decode(read)).toBe(text)
    // The reservation, with the database the row was handed to (POD-7957).
    expect((await f.store.sync.listQueuedMessages(f.sessionId))[0]).toMatchObject({
      deliveryOwner: 'daemon',
      attempts: 1,
      deliveryJournal: TEST_DAEMON_DATABASE_ID,
    })

    await endDeliver(f.reg, f.machineId, command)
    await deliveriesSettled(f.reg, f.sessionId)
    // The text is the row's, never the command's; it is not readable once the command ended.
    expect((await f.store.machineCommands.get(command.id))?.bodyJson).not.toContain('界')
    expect(await readCommandFile(f.reg, f.machineId, command.id, 'text')).toBeUndefined()
    // Custody is not delivery: the row waits for the daemon's delivery event.
    expect(await f.store.sync.listQueuedMessages(f.sessionId)).toHaveLength(1)
  })

  it('twenty rows go in order, and the session never has two open deliveries', async () => {
    const f = await live()
    const ids = Array.from({ length: 20 }, (_, i) => `row-${String(i).padStart(2, '0')}`)
    for (const id of ids) {
      await f.queue(id, `text ${id}`)
      expect((await f.open()).length).toBeLessThanOrEqual(1)
    }
    const handed: string[] = []
    for (let i = 0; i < ids.length; i++) {
      const command = await nextDeliverCommand(f.frames, f.sessionId, { after: i })
      handed.push(deliverBody(command).rowId)
      expect(await f.open()).toHaveLength(1)
      await endDeliver(f.reg, f.machineId, command)
      expect((await f.open()).length).toBeLessThanOrEqual(1)
    }
    expect(handed).toEqual(ids)
    expect(deliverCommandsSent(f.frames, f.sessionId)).toHaveLength(20)
  })

  it('ORDER ON A REAL LINK: row 1 refused (staging_failed) holds rows 2 and 3 back until it goes', async () => {
    const f = await live()
    for (const id of ['row-1', 'row-2', 'row-3']) await f.queue(id, `text ${id}`)
    const first = await nextDeliverCommand(f.frames, f.sessionId)
    expect(first.id).toBe('deliver:row-1:1')
    await endDeliver(f.reg, f.machineId, first, { state: 'failed', reason: 'staging_failed' })
    await deliveriesSettled(f.reg, f.sessionId)
    await pause(50)
    // Rows 2 and 3 were never handed over; row 1 is released (nothing was typed).
    expect(deliverCommandsSent(f.frames, f.sessionId)).toHaveLength(1)
    expect((await f.store.sync.listQueuedMessages(f.sessionId))[0]).toMatchObject({
      id: 'row-1',
      deliveryOwner: null,
      attempts: 0,
    })
    // The retry job (its due time is the wait) makes row 1's next try.
    await ensureDeliverCommands(f.store, f.sessionId, { retry: true })
    const again = await nextDeliverCommand(f.frames, f.sessionId, { after: 1 })
    expect(again.id).toBe('deliver:row-1:2')
    await endDeliver(f.reg, f.machineId, again)
    const second = await nextDeliverCommand(f.frames, f.sessionId, { after: 2 })
    expect(second.id).toBe('deliver:row-2:1')
    await endDeliver(f.reg, f.machineId, second)
    const third = await nextDeliverCommand(f.frames, f.sessionId, { after: 3 })
    expect(third.id).toBe('deliver:row-3:1')
  })

  it('a machine that never answers proves nothing: the row is never handed over again by itself', async () => {
    const f = await live()
    await f.queue('row-1', 'text')
    const command = await nextDeliverCommand(f.frames, f.sessionId)
    await endDeliver(f.reg, f.machineId, command, { state: 'failed', reason: 'unverified' })
    await deliveriesSettled(f.reg, f.sessionId)
    await ensureDeliverCommands(f.store, f.sessionId, { retry: true })
    await pause(50)
    expect(deliverCommandsSent(f.frames, f.sessionId)).toHaveLength(1)
    // Still queued, reported failed: the daemon's delivery event settles it.
    expect((await f.store.sync.listQueuedMessages(f.sessionId))[0]?.failureReportedAt).not.toBe(
      null,
    )
  })

  it('A ROW WHOSE AGENT TOOK NO INPUT (POD-9032) goes again as a recovery and keeps its waiting reason', async () => {
    const f = await live()
    await f.queue('row-1', 'mail written to wait')
    const first = await nextDeliverCommand(f.frames, f.sessionId)
    await endDeliver(f.reg, f.machineId, first)
    await deliveriesSettled(f.reg, f.sessionId)
    // The machine holds it: nothing goes again by itself.
    expect(await ensureDeliverCommands(f.store, f.sessionId)).toBeUndefined()
    // What the inbox's `waitForInput` does when the daemon reports `not-accepting-input`.
    await f.store.transact(async () => {
      await f.store.sync.lapseQueuedCustody('row-1')
      await f.store.sync.markQueuedWaiting('row-1', NOT_ACCEPTING_INPUT_WAIT)
    })
    await ensureDeliverCommands(f.store, f.sessionId)
    const again = await nextDeliverCommand(f.frames, f.sessionId, { after: 1 })
    expect(again.id).toBe('deliver:row-1:2')
    expect(deliverBody(again)).toMatchObject({ rowId: 'row-1', recovery: true })
    expect((await f.store.sync.listQueuedMessages(f.sessionId))[0]).toMatchObject({
      id: 'row-1',
      deliveryOwner: 'daemon',
      deliveryWaitingReason: NOT_ACCEPTING_INPUT_WAIT,
    })
  })

  it('the same end twice, and an end whose row is gone, change nothing and throw nothing', async () => {
    const f = await live()
    await f.queue('row-1', 'one')
    await f.queue('row-2', 'two')
    const first = await nextDeliverCommand(f.frames, f.sessionId)
    // The row leaves before the end arrives (its delivery event settled it).
    await f.store.sync.deleteQueuedMessage('row-1')
    await endDeliver(f.reg, f.machineId, first)
    await endDeliver(f.reg, f.machineId, first)
    const second = await nextDeliverCommand(f.frames, f.sessionId, { after: 1 })
    expect(second.id).toBe('deliver:row-2:1')
    await pause(50)
    expect(deliverCommandsSent(f.frames, f.sessionId)).toHaveLength(2)
  })

  it('a fresh bind hands the rows the old process held over again, as recoveries', async () => {
    const f = await live()
    await f.queue('row-1', 'held across a restart')
    const first = await nextDeliverCommand(f.frames, f.sessionId)
    await endDeliver(f.reg, f.machineId, first)
    await deliveriesSettled(f.reg, f.sessionId)
    // The agent's process is replaced: its in-memory delivery queue is gone.
    await f.reg.gateway.routeDaemonFrame(f.machineId, bind(f.sessionId))
    const again = await nextDeliverCommand(f.frames, f.sessionId, { after: 1 })
    expect(again.id).toBe('deliver:row-1:2')
    expect(deliverBody(again)).toMatchObject({
      rowId: 'row-1',
      recovery: true,
      deliveryJournal: TEST_DAEMON_DATABASE_ID,
    })
  })

  it('withdraws a row the machine holds through session.retract: withdrawn deletes it, too late keeps it', async () => {
    const f = await live()
    await f.queue('row-1', 'pull me back')
    await f.queue('row-2', 'typed already')
    const first = await nextDeliverCommand(f.frames, f.sessionId)
    await endDeliver(f.reg, f.machineId, first)
    const second = await nextDeliverCommand(f.frames, f.sessionId, { after: 1 })
    await endDeliver(f.reg, f.machineId, second)
    await deliveriesSettled(f.reg, f.sessionId)

    const rows = (await f.store.sync.listQueuedMessages(f.sessionId)).map(inboxRowOf)
    const session = { id: f.sessionId, machineId: f.machineId }
    expect(await withdrawQueuedRow(f.store, session, rows[0]!)).toBe('waiting')
    expect(await withdrawQueuedRow(f.store, session, rows[1]!)).toBe('waiting')
    const waitFor = async (count: number): Promise<MachineCommandMessage[]> => {
      for (let i = 0; i < 500; i++) {
        const sent = retractCommandsSent(f.frames, f.sessionId)
        if (sent.length >= count) return sent
        await pause(2)
      }
      throw new Error('no retract handed over')
    }
    const [pull, late] = await waitFor(2)
    expect(pull?.id).toBe('retract:row-1:1')
    expect(late?.id).toBe('retract:row-2:1')
    // Handed over (POD-8292): no longer waiting for the machine.
    const states = async () =>
      [...(await f.store.sync.queuedDeliveryOf(['row-1', 'row-2'])).values()].map((row) => [
        row.id,
        row.retractState,
      ])
    expect(await states()).toEqual(
      expect.arrayContaining([
        ['row-1', 'sent'],
        ['row-2', 'sent'],
      ]),
    )
    await endRetract(f.reg, f.machineId, pull!, { withdrawn: true })
    await endRetract(f.reg, f.machineId, late!, { withdrawn: false, tooLate: 'typing' })
    expect((await f.store.sync.listQueuedMessages(f.sessionId)).map((row) => row.id)).toEqual([
      'row-2',
    ])
    // Too late: the row stays, and it could not be withdrawn.
    expect(await states()).toEqual([['row-2', 'failed']])
  })

  /**
   * A ROW THAT CARRIES A MESSAGE (POD-8332). Its `delivery_owner`, `delivery_waiting_reason` and
   * `retract_state` writes move the message's record, so the change capture sees each of them;
   * a write outside a change-log commit is refused when its transaction commits. The rows above
   * carry no message, which no capture trigger sees: they cannot catch that.
   */
  it('A ROW THAT CARRIES A MESSAGE: hand-over, release, withdraw and its end each commit', async () => {
    const f = await live()
    const composition = composedLedgerOf(f.store)
    if (!composition) throw new Error('the registry has no ledger')
    const messageId = 'msg-1'
    await composition.writes.system('boot.reconcile').commit({
      write: async () =>
        await seedMessage(f.store.messages, {
          id: messageId,
          threadId: asThreadId(messageId),
          inReplyTo: null,
          fromKind: 'system',
          fromName: 'deliver-command-test',
          fromSession: null,
          fromIssue: null,
          toKind: 'session',
          toId: f.sessionId,
          kind: 'message',
          urgency: 'next-turn',
          lifecycle: 'wait',
          body: 'carried by its queued row',
          expiresAt: null,
          createdAt: '2026-12-11T00:00:00.000Z',
          deliveryStatus: 'dispatched',
          deliveredAt: null,
          deliveredTo: f.sessionId,
          ackedBy: null,
          hop: 0,
          clampedFrom: null,
          remindedAt: null,
        }),
    })
    expect(
      await f.reg.live.sessions.queueText({
        writer: composition.writes.system('messages.delivery'),
        sessionId: f.sessionId,
        text: 'carried by its queued row',
        sourceMessageId: messageId,
        principal: SYSTEM_INBOX_PRINCIPAL,
      }),
    ).toMatchObject({ ok: true, queued: true })
    const row = async () => (await f.store.sync.queuedDeliveryOf([messageId])).get(messageId)
    expect((await row())?.sourceMessageId).toBe(messageId)

    // The hand-over's reservation (the `prepare` in the hand-over pass).
    const first = await nextDeliverCommand(f.frames, f.sessionId)
    expect(deliverBody(first)).toMatchObject({ rowId: messageId, recovery: false })
    expect(await row()).toMatchObject({ deliveryOwner: 'daemon' })

    // Refused with nothing typed: the release (an end handler in the report's transaction).
    await endDeliver(f.reg, f.machineId, first, { state: 'failed', reason: 'staging_failed' })
    await deliveriesSettled(f.reg, f.sessionId)
    expect(await row()).toMatchObject({ deliveryOwner: null })

    // Its next try is reserved again, and the machine takes it.
    await ensureDeliverCommands(f.store, f.sessionId, { retry: true })
    const again = await nextDeliverCommand(f.frames, f.sessionId, { after: 1 })
    expect(again.id).toBe(`deliver:${messageId}:2`)
    expect(await row()).toMatchObject({ deliveryOwner: 'daemon' })
    await endDeliver(f.reg, f.machineId, again)
    await deliveriesSettled(f.reg, f.sessionId)

    // The withdraw: waiting for the machine, then handed over (the retract's `prepare`).
    const [queued] = await f.store.sync.listQueuedMessages(f.sessionId)
    if (!queued) throw new Error('the row is no longer queued')
    expect(
      await withdrawQueuedRow(
        f.store,
        { id: f.sessionId, machineId: f.machineId },
        inboxRowOf(queued),
      ),
    ).toBe('waiting')
    let retract: MachineCommandMessage | undefined
    for (let i = 0; i < 500 && !retract; i++) {
      retract = retractCommandsSent(f.frames, f.sessionId)[0]
      if (!retract) await pause(2)
    }
    if (!retract) throw new Error('no retract handed over')
    expect(await row()).toMatchObject({ retractState: 'sent' })

    // It ends without an answer: could not be withdrawn (an end handler again).
    await endRetract(f.reg, f.machineId, retract, { failed: 'unverified' })
    for (let i = 0; i < 500 && (await row())?.retractState !== 'failed'; i++) await pause(2)
    expect(await row()).toMatchObject({ deliveryOwner: 'daemon', retractState: 'failed' })
  })
})

/**
 * WHICH ROWS THE MACHINE HOLDS (POD-9031, `custody-command.ts`). A row handed to a machine stayed
 * the machine's until its delivery event, even when the machine had lost it while the session
 * kept running: it stayed `dispatched` for good. A check names the open rows the server handed
 * over; the answer's missing rows go again once, as recoveries; a row the queue holds is left
 * alone however long it waits.
 */
describe('session.custody: a lost row goes again, a held row stays', () => {
  const registries: SessionRegistry[] = []
  afterEach(async () => {
    for (const reg of registries.splice(0)) {
      try {
        await reg.dispose()
      } finally {
        await reg.sessionStore.close()
      }
    }
  })

  const bind = (sessionId: SessionId) =>
    ({
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/w',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    }) as const

  async function live() {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    const machineId = store.hostMachine!.id
    const frames: ControlMessage[] = []
    await attachHostDaemon(reg, (message) => frames.push(message))
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(machineId, bind(sessionId))
    const queue = async (id: string, text: string) =>
      await reg.live.sessions.queueText({
        writer: reg.live.sessions.serverWriter,
        sessionId,
        text,
        mutationId: asMutationId(id),
      })
    /** Queue `ids` and let the machine take each (a `queued` receipt: custody, not delivery). */
    const handOver = async (...ids: string[]) => {
      for (const id of ids) {
        const before = deliverCommandsSent(frames, sessionId).length
        await queue(id, `text of ${id}`)
        await endDeliver(
          reg,
          machineId,
          await nextDeliverCommand(frames, sessionId, { after: before }),
        )
      }
      await deliveriesSettled(reg, sessionId)
    }
    const checks = () =>
      frames.filter(
        (frame): frame is MachineCommandMessage =>
          frame.type === 'machineCommand' && frame.kind === SESSION_CUSTODY_KIND,
      )
    const nextCheck = async (after = 0): Promise<MachineCommandMessage> => {
      for (let i = 0; i < 2_500; i++) {
        const check = checks()[after]
        if (check) return check
        await pause(2)
      }
      throw new Error('no session.custody handed over')
    }
    const answer = async (check: MachineCommandMessage, result: { held: string[] } | 'failed') =>
      await reportToServer(reg, machineId, 'machineCommandResult', {
        epoch: check.epoch,
        id: check.id,
        ...(result === 'failed'
          ? { state: 'failed', reason: 'not_running' }
          : { state: 'succeeded', result }),
      } as never)
    const rows = async () =>
      Object.fromEntries(
        (await store.sync.listQueuedMessages(sessionId)).map((row) => [
          row.id,
          { owner: row.deliveryOwner, attempts: row.attempts },
        ]),
      )
    return { reg, store, machineId, frames, sessionId, handOver, nextCheck, answer, rows, checks }
  }

  it('a row the machine lost goes again once, as a recovery; a row it holds is left alone', async () => {
    const f = await live()
    await f.handOver('row-lost', 'row-held')
    const asked = await askCustody(f.store, f.sessionId)
    expect(asked).toMatchObject({ kind: SESSION_CUSTODY_KIND, partition: `session:${f.sessionId}` })
    // Only one check at a time.
    expect(await askCustody(f.store, f.sessionId)).toBeUndefined()
    const check = await f.nextCheck()
    expect(check.body).toEqual({ sessionId: f.sessionId, rowIds: ['row-lost', 'row-held'] })

    await f.answer(check, { held: ['row-held'] })
    const again = await nextDeliverCommand(f.frames, f.sessionId, { after: 2 })
    expect(again.id).toBe('deliver:row-lost:2')
    expect(deliverBody(again)).toMatchObject({ rowId: 'row-lost', recovery: true })
    await endDeliver(f.reg, f.machineId, again)
    await deliveriesSettled(f.reg, f.sessionId)
    // The held row was never handed over again; the lost one went once.
    expect(deliverCommandsSent(f.frames, f.sessionId).map((command) => command.id)).toEqual([
      'deliver:row-lost:1',
      'deliver:row-held:1',
      'deliver:row-lost:2',
    ])

    // A later check whose answer holds both changes nothing.
    await askCustody(f.store, f.sessionId)
    await f.answer(await f.nextCheck(1), { held: ['row-lost', 'row-held'] })
    await pause(20)
    expect(deliverCommandsSent(f.frames, f.sessionId)).toHaveLength(3)
    // A recovery keeps the row's attempts and journal (POD-7957): only custody moved.
    expect(await f.rows()).toEqual({
      'row-lost': { owner: 'daemon', attempts: 1 },
      'row-held': { owner: 'daemon', attempts: 1 },
    })
  })

  it('a check the machine could not answer (no driver) lapses nothing', async () => {
    const f = await live()
    await f.handOver('row-1')
    await askCustody(f.store, f.sessionId)
    await f.answer(await f.nextCheck(), 'failed')
    await pause(20)
    expect(deliverCommandsSent(f.frames, f.sessionId)).toHaveLength(1)
    expect(await f.rows()).toEqual({ 'row-1': { owner: 'daemon', attempts: 1 } })
  })

  it('asks nothing while no row it handed over is open', async () => {
    const f = await live()
    expect(await askCustody(f.store, f.sessionId)).toBeUndefined()
    await f.handOver('row-1')
    expect(await askCustody(f.store, f.sessionId)).toBeDefined()
  })
})

describe('the kinds in every role', () => {
  // Every role's composition (api, machine, background worker) loads the ledger composition,
  // which defines the kinds and their end handlers at module load: any process can create a
  // delivery and apply its end.
  it('are defined with their end handlers, and a delivery empties its body when it ends', async () => {
    await import('../../ledger-composition')
    for (const kind of [SESSION_DELIVER_KIND, SESSION_RETRACT_KIND, SESSION_CUSTODY_KIND]) {
      expect(machineCommandKinds.get(kind), kind).toBeDefined()
      expect(machineCommandKinds.endedHandlers(kind).length, kind).toBeGreaterThan(0)
    }
    expect(machineCommandKinds.get(SESSION_DELIVER_KIND)?.scrubOnEnd).toBe(true)
  })
})
