/**
 * A CONCERTMASTER'S OPENED ASK REACHES ITS PERSON, FROM ROWS (POD-7536, POD-8408).
 *
 * An ask opened is the moment its person is needed. The ask is a synced record: every client of
 * the person already has the open ask row (the "needs you" list draws it). What a row cannot do
 * is reach a person who has no Podium window open, so the push to their phone is this reaction:
 * a job of the background worker on each inserted Concertmaster entry, whichever process wrote
 * it. No process holds the ask in memory, so the agent's `ask` is served by any process.
 *
 * It reads the rows as they are when it runs: an ask still open, of a session still marked and
 * owned, while the `concertmaster` feature is on. ONE PUSH PER ASK: the push claims a
 * notification fact keyed on the entry in the job's finish, so a second run finds the claim and
 * stays quiet. The push itself is network work after that commit, gated, like every attention
 * push, on whether a window of the person is visible.
 */

import { asUserId, machinePathBasename, type UserId } from '@podium/model'
import { isFeatureEnabled } from '../../features'
import { concertmasterEntries } from '../../migrations/schema'
import type { SessionStore } from '../../store'
import { NotificationArbiter } from '../../store/notification-facts'
import { NotificationDelivery, type NotificationPushers } from '../notify/delivery'
import { DEFAULT_NOTIFICATION_PUSHERS } from '../notify/service'
import { defineReaction } from '../reactions/define'
import { CONCERTMASTER_RESULT_TTL_MS, noticeLine } from './attention'

/** The notification fact an opened ask's push claims. */
export const concertmasterAskFact = (entryId: string): string => `concertmaster.ask:${entryId}`

export interface OpenedAskParts {
  readonly store: SessionStore
  readonly pushers: NotificationPushers
  /** Whether a Podium window of the person is visible: the push then waits for none. */
  visible(ownerUserId: UserId): Promise<boolean>
  /** The claim, in the job's finish; answers whether this run won it. */
  commit(claim: () => Promise<boolean>): Promise<boolean>
  now(): number
}

/** Push an opened ask to its person once. Answers whether it pushed. */
export async function pushOpenedAsk(parts: OpenedAskParts, entryId: string): Promise<boolean> {
  const { store } = parts
  const entry = await store.concertmaster.entry(entryId)
  if (entry?.kind !== 'ask' || entry.status !== 'open') return false
  const session = await store.sessions.getSession(entry.sessionId)
  if (!session?.ownerUserId || session.concertmaster !== true || session.deletedAt) return false
  if (!isFeatureEnabled('concertmaster', await store.settings.getSettings())) return false
  const arbiter = new NotificationArbiter(store.notificationFacts, () =>
    new Date(parts.now()).toISOString(),
  )
  const won = await parts.commit(
    async () =>
      await arbiter.claim(concertmasterAskFact(entry.id), entry.sessionId, {
        source: 'concertmaster.ask',
        ttlMs: CONCERTMASTER_RESULT_TTL_MS,
      }),
  )
  if (!won) return false
  const owner = asUserId(session.ownerUserId)
  const name = session.name || session.title || machinePathBasename(session.cwd) || 'Concertmaster'
  const settings = await store.settings.getSettingsFor(owner)
  await new NotificationDelivery({ getSettings: () => settings }, parts.pushers).notifyExternal(
    { title: `${name} needs you`, body: noticeLine(entry.body) },
    owner,
    async () => await parts.visible(owner),
  )
  return true
}

export const concertmasterAskAttention = defineReaction({
  id: 'concertmaster.ask-attention',
  description: 'Push an opened Concertmaster ask to its person once.',
  on: { kind: 'concertmasterEntry', sources: [{ table: concertmasterEntries, ops: ['i'] }] },
  // An ask only: a say, an ack or a person's message schedules nothing. Without the built
  // record the run reads the row itself.
  when: (change) => {
    const value = change.value as { kind?: unknown } | undefined
    return change.op === 'upsert' && (value === undefined || value.kind === 'ask')
  },
  key: 'record',
  maxItems: 1,
  run: async (ctx) => {
    const store = ctx.store
    if (store === undefined) throw new Error('an ask notice requires a workspace')
    let finished = false
    await pushOpenedAsk(
      {
        store,
        pushers: DEFAULT_NOTIFICATION_PUSHERS,
        now: () => Date.now(),
        visible: async (owner) =>
          ctx.signal.aborted ||
          (await ctx.database.memberWindowPresence.isVisible(store.workspaceId, owner)),
        commit: async (claim) => {
          finished = true
          let won = false
          await ctx.commit(async () => {
            won = await claim()
          }, 'done')
          return won
        },
      },
      ctx.recordId,
    )
    // Finished by the claim's commit, or nothing to push.
    return finished ? undefined : 'done'
  },
})
