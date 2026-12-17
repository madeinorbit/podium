/**
 * A REMOVED SESSION TAKES ITS WAITING MESSAGES WITH IT (POD-4816).
 *
 * Deleting a session drops its queue in the tombstone's transaction; before
 * this, the messages that queue held stayed open forever and their senders were
 * never told. Through the real composition: kill and issue deletion each fail
 * every open message bound to the session, with its sender's notice, in the
 * same commit as the tombstone — and a rolled-back tombstone takes the failures
 * back with it.
 */
import { asThreadId, type MessageDeliveryStatus, type SessionId } from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { composedLedgerOf } from './composed-ledger'
import { SessionRegistry } from './live/relay'
import { failureNoticeId } from './message-ids'
import { cancelMachineCommand } from './modules/machine-commands/commands'
import type { SessionStore } from './store'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportToServer, TEST_DAEMON_DATABASE_ID } from './test-support/machine-reports'
import { runRegistryDeliveryJobs } from './test-support/message-delivery-jobs'
import { openTestStore } from './test-support/open-test-store'
import { seedMessage } from './test-support/seed-message'
import { seedSessionRow } from './test-support/session-row-seed'

async function registryWithDaemon() {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await attachHostDaemon(registry, () => {}, { repos: ['/repo'] })
  onTestFinished(async () => await registry.dispose())
  return { registry, store }
}

let seq = 0
async function seed(
  store: SessionStore,
  input: {
    from: SessionId
    to: { kind: 'session' | 'issue'; id: string }
    status: MessageDeliveryStatus
    handedTo?: SessionId
  },
): Promise<string> {
  const id = `msg_removal_${++seq}`
  await seedMessage(store.messages, {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'agent',
    fromSession: input.from,
    fromIssue: null,
    toKind: input.to.kind,
    toId: input.to.id,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wait',
    body: `message ${id}`,
    expiresAt: null,
    createdAt: new Date(Date.UTC(2026, 8, 29, 12, 0, seq)).toISOString(),
    deliveryStatus: input.status,
    deliveredAt: null,
    deliveredTo: input.handedTo ?? null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
  })
  return id
}

const statusOf = async (store: SessionStore, id: string) =>
  (await store.messages.getMessage(id))?.deliveryStatus
const noticeOf = async (store: SessionStore, id: string) =>
  await store.messages.getMessage(failureNoticeId(id))

describe('a removed session takes its waiting messages with it (POD-4816)', () => {
  it('kill fails every open message for the session, each sender told once, a confirmed one untouched', async () => {
    const { registry, store } = await registryWithDaemon()
    const create = async () =>
      (await registry.live.sessions.createSession({ agentKind: 'shell', cwd: '/repo' })).sessionId
    const sender = await create()
    const target = await create()
    const toTarget = { kind: 'session', id: target } as const
    const stored = await seed(store, { from: sender, to: toTarget, status: 'stored' })
    const handed = await seed(store, {
      from: sender,
      to: toTarget,
      status: 'dispatched',
      handedTo: target,
    })
    const typed = await seed(store, {
      from: sender,
      to: toTarget,
      status: 'typed',
      handedTo: target,
    })
    const confirmed = await seed(store, {
      from: sender,
      to: toTarget,
      status: 'confirmed',
      handedTo: target,
    })

    await registry.live.sessions.killSession(registry.live.sessions.serverWriter, {
      sessionId: target,
    })

    for (const id of [stored, handed, typed]) {
      expect(await store.messages.getMessage(id)).toMatchObject({
        deliveryStatus: 'failed',
        deliveryDeferredReason: null,
      })
      expect(await noticeOf(store, id)).toMatchObject({
        toKind: 'session',
        toId: sender,
        fromKind: 'system',
      })
    }
    expect((await noticeOf(store, handed))?.body).toContain(
      `to session ${target} was not delivered: that session has ended.`,
    )
    expect((await noticeOf(store, typed))?.body).toContain(
      `to session ${target} may not have been delivered: that session ended before anything confirmed it arrived`,
    )
    expect(await statusOf(store, confirmed)).toBe('confirmed')
    expect(await noticeOf(store, confirmed)).toBeNull()

    // A repeated delete finds nothing open and tells nobody twice.
    const before = await store.messages.listLedger({ limit: 100 })
    await registry.live.sessions.killSession(registry.live.sessions.serverWriter, {
      sessionId: target,
    })
    expect(await store.messages.listLedger({ limit: 100 })).toHaveLength(before.length)
  })

  it('fails the messages in the tombstone’s own commit: a tombstone that rolls back leaves them open', async () => {
    const { registry, store } = await registryWithDaemon()
    const create = async () =>
      (await registry.live.sessions.createSession({ agentKind: 'shell', cwd: '/repo' })).sessionId
    const sender = await create()
    const target = await create()
    const handed = await seed(store, {
      from: sender,
      to: { kind: 'session', id: target },
      status: 'dispatched',
      handedTo: target,
    })
    vi.spyOn(store.sessions, 'softDeleteSessions').mockImplementationOnce(async () => {
      throw new Error('tombstone failed')
    })

    await expect(
      registry.live.sessions.killSession(registry.live.sessions.serverWriter, {
        sessionId: target,
      }),
    ).rejects.toThrow('tombstone failed')

    expect(await statusOf(store, handed)).toBe('dispatched')
    expect(await noticeOf(store, handed)).toBeNull()
    expect(
      (await registry.live.sessions.listSessions(undefined, 'rpc')).some(
        (s) => s.sessionId === target,
      ),
    ).toBe(true)
  })

  it('issue deletion fails its sessions’ messages as the issue’s end', async () => {
    const { registry, store } = await registryWithDaemon()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Going away',
      startNow: false,
    })
    const sender = (
      await registry.live.sessions.createSession({ agentKind: 'shell', cwd: '/repo' })
    ).sessionId
    const member = (
      await registry.live.sessions.createSession({
        agentKind: 'shell',
        cwd: '/repo',
        issueId: issue.id,
      })
    ).sessionId
    const toMember = await seed(store, {
      from: sender,
      to: { kind: 'session', id: member },
      status: 'dispatched',
      handedTo: member,
    })
    const toIssue = await seed(store, {
      from: sender,
      to: { kind: 'issue', id: issue.id },
      status: 'dispatched',
      handedTo: member,
    })

    await registry.services.issueSessions.deleteIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )

    expect(await statusOf(store, toMember)).toBe('failed')
    expect((await noticeOf(store, toMember))?.body).toContain(
      'that session has ended. Nobody else holds that conversation; do not wait for a reply.',
    )
    expect(await statusOf(store, toIssue)).toBe('failed')
    expect((await noticeOf(store, toIssue))?.body).toContain(
      'was deleted. Do not wait for a reply.',
    )
  })

  it('a stored issue message is bound to its issue, not to the session that is killed', async () => {
    const { registry, store } = await registryWithDaemon()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Stays',
      startNow: false,
    })
    const sender = (
      await registry.live.sessions.createSession({ agentKind: 'shell', cwd: '/repo' })
    ).sessionId
    const member = (
      await registry.live.sessions.createSession({
        agentKind: 'shell',
        cwd: '/repo',
        issueId: issue.id,
      })
    ).sessionId
    // `stored` is what says it was never handed on, whatever `delivered_to`
    // holds: a row can be stored with one already named.
    const held = await seed(store, {
      from: sender,
      to: { kind: 'issue', id: issue.id },
      status: 'stored',
      handedTo: member,
    })
    const handed = await seed(store, {
      from: sender,
      to: { kind: 'issue', id: issue.id },
      status: 'dispatched',
      handedTo: member,
    })

    await registry.live.sessions.killSession(registry.live.sessions.serverWriter, {
      sessionId: member,
    })

    // Handed to the killed session: stranded with it, so it ends, pointing the
    // sender back at the issue, which is still open.
    expect(await statusOf(store, handed)).toBe('failed')
    expect((await noticeOf(store, handed))?.body).toContain(
      'the session it was handed to has ended.',
    )
    expect((await noticeOf(store, handed))?.body).toContain('to reach whoever works it now.')
    // Never handed on: still the issue's, for whoever works it next.
    expect(await statusOf(store, held)).not.toBe('failed')
    expect(await noticeOf(store, held)).toBeNull()
  })
})

describe('a deleted issue takes the messages still waiting for it (POD-4817)', () => {
  async function withIssue(title: string) {
    const { registry, store } = await registryWithDaemon()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title,
      startNow: false,
    })
    const sender = (
      await registry.live.sessions.createSession({ agentKind: 'shell', cwd: '/repo' })
    ).sessionId
    return { registry, store, issue, sender }
  }

  it('fails a message never handed on, with its sender told in the deletion’s commit; restore does not reopen it', async () => {
    const { registry, store, issue, sender } = await withIssue('Deleted with mail waiting')
    const other = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Stays',
      startNow: false,
    })
    const held = await seed(store, {
      from: sender,
      to: { kind: 'issue', id: issue.id },
      status: 'stored',
    })
    const elsewhere = await seed(store, {
      from: sender,
      to: { kind: 'issue', id: other.id },
      status: 'stored',
    })

    await registry.services.issueSessions.deleteIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )

    expect(await store.messages.getMessage(held)).toMatchObject({
      deliveryStatus: 'failed',
      deliveryDeferredReason: null,
    })
    const notice = await noticeOf(store, held)
    expect(notice).toMatchObject({ toKind: 'session', toId: sender, fromKind: 'system' })
    expect(notice?.body).toContain('was not delivered: ')
    expect(notice?.body).toContain('was deleted. Do not wait for a reply.')
    expect(await statusOf(store, elsewhere)).toBe('stored')
    expect(await noticeOf(store, elsewhere)).toBeNull()

    // The sender was told not to wait; bringing the issue back does not
    // resurrect a message it already gave up on.
    await registry.services.issueSessions.restoreIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )
    expect(await statusOf(store, held)).toBe('failed')
  })

  it('a deletion that rolls back leaves the message waiting', async () => {
    const { registry, store, issue, sender } = await withIssue('Delete fails')
    const held = await seed(store, {
      from: sender,
      to: { kind: 'issue', id: issue.id },
      status: 'stored',
    })
    vi.spyOn(store.issues, 'upsertIssue').mockImplementationOnce(async () => {
      throw new Error('issue tombstone failed')
    })

    await expect(
      registry.services.issueSessions.deleteIssue(
        registry.issues.reports.store.serverWriter,
        issue.id,
      ),
    ).rejects.toThrow('issue tombstone failed')

    expect(await statusOf(store, held)).toBe('stored')
    expect(await noticeOf(store, held)).toBeNull()
  })

  it('a message reaching an issue already deleted fails on its delivery attempt', async () => {
    const { registry, store, issue, sender } = await withIssue('Already gone')
    await registry.services.issueSessions.deleteIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )
    // Stored after the deletion committed: a send that raced it.
    const late = await seed(store, {
      from: sender,
      to: { kind: 'issue', id: issue.id },
      status: 'stored',
    })

    await runRegistryDeliveryJobs(registry, 'all')

    expect(await statusOf(store, late)).toBe('failed')
    expect((await noticeOf(store, late))?.body).toContain('was deleted. Do not wait for a reply.')
  })
})

/**
 * AN ISSUE'S END ENDS THE MAIL OF ITS STOPPED SESSIONS (POD-9031). A close or an archive parked
 * the sessions and left every row queued to them, and their messages `dispatched`, for good: a
 * parked session's queue is typed only on a resume that an ended issue never gets. Now each row
 * goes: one no machine was given at once, its message failed with the sender's notice; one a
 * machine was given when that machine says, from its journal, whether typing started (`unknown`
 * then, failed otherwise).
 */
describe('an issue’s end ends the mail of its stopped sessions (POD-9031)', () => {
  async function ended() {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const frames: ControlMessage[] = []
    await attachHostDaemon(registry, (message) => frames.push(message), { repos: ['/repo'] })
    onTestFinished(async () => await registry.dispose())
    const machineId = store.hostMachine!.id
    const writer = registry.issues.reports.store.serverWriter
    const issue = await registry.issues.crud.create(writer, {
      repoPath: '/repo',
      title: 'Ending',
      startNow: false,
    })
    const sender = (
      await registry.live.sessions.createSession({ agentKind: 'shell', cwd: '/repo' })
    ).sessionId
    const member = (
      await registry.live.sessions.createSession({
        agentKind: 'shell',
        cwd: '/repo',
        issueId: issue.id,
      })
    ).sessionId
    // Parked earlier, with mail queued for its resume.
    const row = (await store.sessions.getSession(member))!
    await seedSessionRow(store, fixtureWriteScope(), { ...row, status: 'hibernated' })
    const queued = async (handed: boolean): Promise<string> => {
      const id = await seed(store, {
        from: sender,
        to: { kind: 'session', id: member },
        status: 'dispatched',
        handedTo: member,
      })
      await composedLedgerOf(store)!
        .writes.system('messages.daemon')
        .commit({
          write: async () => {
            await store.sync.enqueueMessage({
              id,
              sessionId: member,
              text: `text of ${id}`,
              queuedAt: Date.now(),
              sourceMessageId: id,
            })
            if (handed) await store.sync.reserveQueuedDelivery(id, TEST_DAEMON_DATABASE_ID)
          },
        })
      return id
    }
    /** The release the end asked of the machine, once every command before it is out of the way. */
    const answered = new Set<string>()
    const release = async (): Promise<MachineCommandMessage> => {
      for (let i = 0; i < 2_500; i++) {
        // The stop's own park of the parked session runs first in the partition: the machine
        // answers it (nothing ran), or it is cancelled before its hand-over.
        for (const frame of frames) {
          if (frame.type !== 'machineCommand' || frame.kind !== 'session.park') continue
          if (answered.has(frame.id)) continue
          answered.add(frame.id)
          await reportToServer(registry, machineId, 'machineCommandResult', {
            epoch: frame.epoch,
            id: frame.id,
            state: 'succeeded',
            result: { wasRunning: false },
          } as never)
        }
        for (const open of await store.machineCommands.openAllOfKindInPartition(
          `session:${member}`,
          'session.park',
        ))
          if (!answered.has(open.id)) await cancelMachineCommand(store, open.id)
        const sent = frames.find(
          (frame): frame is MachineCommandMessage =>
            frame.type === 'machineCommand' &&
            frame.kind === 'session.custody' &&
            (frame.body as { release?: boolean }).release === true,
        )
        if (sent) return sent
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      throw new Error('no release handed over')
    }
    const answer = async (command: MachineCommandMessage, started: string[]) =>
      await reportToServer(registry, machineId, 'machineCommandResult', {
        epoch: command.epoch,
        id: command.id,
        state: 'succeeded',
        result: { held: [], started },
      } as never)
    return { registry, store, writer, issue, member, queued, release, answer }
  }

  it.each([
    ['closing', 'close'],
    ['archiving', 'archive'],
  ] as const)('%s the issue: never handed fails now, typing started ends unknown, never typed fails', async (_name, how) => {
    const f = await ended()
    const neverHanded = await f.queued(false)
    const started = await f.queued(true)
    const neverTyped = await f.queued(true)

    if (how === 'close') await f.registry.issues.crud.close(f.writer, f.issue.id)
    else await f.registry.issues.crud.update(f.writer, f.issue.id, { archived: true })

    // At once: the row no machine had, and its message with its sender's notice.
    expect(await statusOf(f.store, neverHanded)).toBe('failed')
    expect(await noticeOf(f.store, neverHanded)).not.toBeNull()
    expect((await f.store.sync.listQueuedMessages(f.member)).map((row) => row.id).sort()).toEqual(
      [started, neverTyped].sort(),
    )
    // The rows a machine was given are never handed over again, and wait for its answer.
    expect(await statusOf(f.store, started)).toBe('dispatched')
    const command = await f.release()
    expect((command.body as { rowIds?: string[] }).rowIds?.sort()).toEqual(
      [started, neverTyped].sort(),
    )

    await f.answer(command, [started])
    for (let i = 0; i < 500 && (await f.store.sync.listQueuedMessages(f.member)).length; i++)
      await new Promise((resolve) => setTimeout(resolve, 2))
    expect(await f.store.sync.listQueuedMessages(f.member)).toEqual([])
    expect(await statusOf(f.store, started)).toBe('unknown')
    expect((await noticeOf(f.store, started))?.body).toContain('may not have been delivered')
    expect(await statusOf(f.store, neverTyped)).toBe('failed')
    expect(await noticeOf(f.store, neverTyped)).not.toBeNull()
  })

  it('a machine that never answers leaves every handed row "may have arrived"', async () => {
    const f = await ended()
    const handed = await f.queued(true)
    await f.registry.issues.crud.close(f.writer, f.issue.id)
    const command = await f.release()
    await reportToServer(f.registry, f.store.hostMachine!.id, 'machineCommandResult', {
      epoch: command.epoch,
      id: command.id,
      state: 'unknown',
      reason: 'interrupted-by-restart',
    } as never)
    for (let i = 0; i < 500 && (await f.store.sync.listQueuedMessages(f.member)).length; i++)
      await new Promise((resolve) => setTimeout(resolve, 2))
    expect(await statusOf(f.store, handed)).toBe('unknown')
  })

  /**
   * A MAIL READ IN THE INBOX TAKES ITS QUEUED COPY WITH IT (POD-9031). `podium mail inbox` marked
   * it confirmed and left the row; the next resume typed it into the agent a second time.
   */
  it('reading a mail in the inbox deletes the copy queued for a parked session', async () => {
    const f = await ended()
    const handed = await f.queued(true)
    const read = await f.registry.services.messages.readInbox(
      composedLedgerOf(f.store)!.writes.system('messages.delivery'),
      [{ kind: 'session', id: f.member }],
      { consume: f.member },
    )
    expect(read.map((message) => message.id)).toContain(handed)
    expect(await statusOf(f.store, handed)).toBe('confirmed')
    expect(await f.store.sync.listQueuedMessages(f.member)).toEqual([])
  })
})
