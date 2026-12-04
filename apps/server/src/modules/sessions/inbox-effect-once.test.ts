/**
 * THE SESSION INBOX'S NOTICES HAPPEN ONCE (POD-7911, design POD-7834 D3, D4), on the real store
 * and the real wiring: a server registry over one database, opened again for each "restart".
 *
 *  - settled once: the daemon's report that a person's row was never typed writes the owner's
 *    notice once, whether it is repeated in one process or reaches a new process after a crash
 *    before the commit (`claimQueuedMessage`: the row's delete is the claim);
 *  - reported once: a row whose delivery nobody can confirm, and a shell row that cannot be
 *    typed, are reported once (`markQueuedFailureReported`).
 *
 * The two-process check of the settlement is `inbox-settle.core-process.bun.test.ts`.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asThreadId, type SessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { composedLedgerOf } from '../../ledger-composition'
import { SessionRegistry } from '../../relay'
import type { SessionStore } from '../../store'
import {
  type EffectOnceCase,
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  TransactionFault,
} from '../../test-support/effect-once'
import {
  EFFECT_ONCE_ROW,
  EFFECT_ONCE_SCENARIOS,
  EFFECT_ONCE_SESSION,
  promptFailureEvents,
  seedQueuedFailure,
} from '../../test-support/effect-once-scenarios'
import { openTestStore } from '../../test-support/open-test-store'
import { seedMessage } from '../../test-support/seed-message'
import { commitMessages } from '../messages/writer'
import type { QueuedInboxMessage, SessionInbox, SessionInboxDeps } from './inbox'
import type { Session } from './session'

const TEST_MACHINE = asMachineId('effect-once-machine')

interface Instance {
  readonly store: SessionStore
  readonly registry: SessionRegistry
}

/** The inbox's private steps a test reaches: its deps, and the two failure reports. */
interface InboxInside {
  deps: SessionInboxDeps
  reportContractUnconfirmed(
    sessionId: SessionId,
    row: QueuedInboxMessage,
    reason: string,
  ): Promise<void>
  reportShellBlocked(session: Session, head: QueuedInboxMessage, reason: string): Promise<void>
}
const inside = (inbox: SessionInbox): InboxInside => inbox as unknown as InboxInside

async function open(file: string, fault: TransactionFault): Promise<Instance> {
  const store = await openTestStore(file, TEST_MACHINE)
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  // The inbox's ONE transaction (its `transact` dep) is the one a crash breaks.
  const deps = inside(registry.modules.sessions.inbox).deps
  deps.transact = fault.wrap(deps.transact.bind(deps))
  return { store, registry }
}

async function close({ store, registry }: Instance): Promise<void> {
  await registry.dispose()
  await store.close()
}

/** A database holding the session and its queued row; `trigger` runs on each instance. */
async function inboxCase(
  trigger: (registry: SessionRegistry) => Promise<void>,
): Promise<EffectOnceCase<Instance>> {
  const file = join(mkdtempSync(join(tmpdir(), 'podium-effect-once-')), 'podium.db')
  const seeded = await open(file, new TransactionFault())
  try {
    await seedQueuedFailure(seeded.store, TEST_MACHINE)
  } finally {
    await close(seeded)
  }
  return {
    open: async (fault) => await open(file, fault),
    trigger: async ({ registry }) => await trigger(registry),
    count: async ({ store }) => await promptFailureEvents(store, EFFECT_ONCE_SESSION),
    close,
  }
}

/** Run `step` with the fixture's session resident and its queued row as the inbox reads it. */
async function withQueuedRow(
  registry: SessionRegistry,
  step: (inbox: InboxInside, session: Session, row: QueuedInboxMessage) => Promise<void>,
): Promise<void> {
  const sessions = registry.modules.sessions
  const inbox = inside(sessions.inbox)
  await sessions.residency.withSession(EFFECT_ONCE_SESSION, 'effectOnce', async (session) => {
    if (!session) throw new Error('the fixture session is missing')
    const row = (await inbox.deps.queue.list(EFFECT_ONCE_SESSION)).find(
      (entry) => entry.id === EFFECT_ONCE_ROW,
    )
    // A row already settled is gone: the report finds nothing, as a repeat would.
    if (!row) return
    await step(inbox, session, row)
  })
}

const settleFailed = async (registry: SessionRegistry) => {
  const scenario = EFFECT_ONCE_SCENARIOS['inbox.settle-failed']
  if (!scenario) throw new Error('the settlement scenario is missing')
  await scenario.trigger(registry)
}
const reportUnconfirmed = async (registry: SessionRegistry) =>
  await withQueuedRow(
    registry,
    async (inbox, _session, row) =>
      await inbox.reportContractUnconfirmed(EFFECT_ONCE_SESSION, row, 'no answer came'),
  )
const reportShellBlocked = async (registry: SessionRegistry) =>
  await withQueuedRow(
    registry,
    async (inbox, session, row) => await inbox.reportShellBlocked(session, row, 'archived'),
  )

describe('the inbox settles a delivery report once (design D4)', () => {
  it('a failed report repeated in one process notifies the owner once', async () => {
    await expectEffectOnceTwice(await inboxCase(settleFailed))
  })

  it('a failed report after a crash before the commit, then in two new processes, notifies once', async () => {
    await expectEffectOnceAcrossRestart(await inboxCase(settleFailed))
  })
})

describe('the inbox reports a failure once (design D3)', () => {
  for (const [name, trigger] of [
    ['an unconfirmed delivery', reportUnconfirmed],
    ['a shell row that cannot be typed', reportShellBlocked],
  ] as const) {
    it(`${name}, reported twice in one process, is told once`, async () => {
      await expectEffectOnceTwice(await inboxCase(trigger))
    })

    it(`${name}, after a crash before the commit and in two new processes, is told once`, async () => {
      await expectEffectOnceAcrossRestart(await inboxCase(trigger))
    })
  }
})

/**
 * HOW A MESSAGE WRITE NESTS IN THE INBOX'S TRANSACTION (POD-7911). `commitMessages` commits on a
 * Ledger writer, whose Authority opens its span with the store's `transact`; inside the inbox's
 * open transaction (`deps.transact`, the store's `transact`) that is a savepoint of the same
 * transaction, not a commit of its own. So the message row's move and the change it appends are
 * visible inside, and roll back with the enclosing transaction.
 */
describe('a message write inside the inbox transaction', () => {
  it('joins it: visible inside, rolled back with it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'podium-effect-once-')), 'podium.db')
    const instance = await open(file, new TransactionFault())
    try {
      const { store, registry } = instance
      const composition = composedLedgerOf(store)
      if (!composition) throw new Error('the registry composes the ledger')
      const writer = composition.writes.system('boot.reconcile')
      const id = 'nested-message'
      await writer.commit({
        write: async () =>
          await seedMessage(store.messages, {
            id,
            threadId: asThreadId(id),
            inReplyTo: null,
            fromKind: 'system',
            fromName: 'effect-once-test',
            fromSession: null,
            fromIssue: null,
            toKind: 'operator',
            toId: null,
            kind: 'message',
            urgency: 'next-turn',
            lifecycle: 'wait',
            body: 'nested',
            expiresAt: null,
            createdAt: new Date().toISOString(),
            deliveredAt: null,
            deliveredTo: null,
            ackedBy: null,
            hop: 0,
            clampedFrom: null,
            remindedAt: null,
          }),
      })
      const changes = async () => (await store.sync.changesSince(0)).length
      const before = await changes()
      const deps = inside(registry.modules.sessions.inbox).deps
      const rolledBack = new Error('rolled back')
      await expect(
        deps.transact(async () => {
          await commitMessages(
            writer,
            async (scope) => await store.messages.markCancelled(scope, id),
          )
          expect((await store.messages.getMessage(id))?.deliveryStatus).toBe('cancelled')
          expect(await changes()).toBeGreaterThan(before)
          throw rolledBack
        }),
      ).rejects.toBe(rolledBack)
      expect((await store.messages.getMessage(id))?.deliveryStatus).toBe('stored')
      expect(await changes()).toBe(before)
    } finally {
      await close(instance)
    }
  })
})
