/**
 * A CONCERTMASTER'S OPENED ASK REACHES ITS PERSON, FROM ROWS (POD-7536, POD-8408, POD-8422).
 *
 * An ask opened is the moment its person is needed. The ask is a synced record: every client of
 * the person already has the open ask row (the "needs you" list draws it). What reaches them
 * outside that list is an INBOX NOTICE of kind `concertmaster-ask`, a condition kind: open while
 * the ask is open, resolved once it is settled, retracted or gone. Its row goes to the person's
 * clients on the feed, where a hidden window raises the system notification, and the notices
 * push (`notices.push`) sends it to their phone under the `concertmasterAsk` switch while no
 * window of theirs is visible.
 *
 * This reaction keeps the two in step: a job of the background worker on each insert, status
 * change or removal of a Concertmaster ask, whichever process wrote it. No process holds the ask
 * in memory, so the agent's `ask` is served by any process. One job per entry, and every run
 * reads the rows as they are when it runs, in the transaction that finishes it, so the last run
 * after a settle always resolves: an ask still open, of a session still marked and owned, while
 * the `concertmaster` feature is on, has its notice; anything else has none. ONE NOTICE PER ASK:
 * the notice's key is the entry, and a second open of an open key is a no-op.
 */

import { asUserId, machinePathBasename, parseConcertmasterEntryRowId } from '@podium/model'
import type { ServerFeatureFacts } from '@podium/protocol'
import { isFeatureEnabledFromFacts, serverFeatureFacts } from '../../features'
import { concertmasterEntries } from '../../migrations/schema'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { NoticeService } from '../notices/emit'
import { defineReaction } from '../reactions/define'
import { noticeLine } from './attention'

/** The notice key of an ask: one open notice per ask. */
export const concertmasterAskNoticeKey = (entryId: string): string => `concertmaster-ask:${entryId}`

/** What one run did with an ask's notice. */
export type AskNoticeOutcome = 'raised' | 'resolved'

/**
 * Bring an ask's notice in step with its row: raise it for an open ask whose person should hear
 * of it, resolve it otherwise. Run in the caller's transaction.
 */
export async function reconcileAskNotice(
  store: SessionStore,
  entryId: string,
  facts: ServerFeatureFacts,
  now: () => string = () => new Date().toISOString(),
): Promise<AskNoticeOutcome> {
  const notices = new NoticeService({ notices: store.notices, now })
  const key = concertmasterAskNoticeKey(entryId)
  const entry = await store.concertmaster.entry(entryId)
  const session =
    entry?.kind === 'ask' && entry.status === 'open'
      ? await store.sessions.getSession(entry.sessionId)
      : undefined
  const owner = session?.ownerUserId
  if (
    entry === undefined ||
    session === undefined ||
    !owner ||
    session.concertmaster !== true ||
    session.deletedAt ||
    !isFeatureEnabledFromFacts('concertmaster', await store.settings.getSettings(), facts)
  ) {
    await asSystemWrite(async () => await notices.resolveNotices(key))
    return 'resolved'
  }
  const name = session.name || session.title || machinePathBasename(session.cwd) || 'Concertmaster'
  await asSystemWrite(
    async () =>
      await notices.emitNotice({
        recipientUserId: asUserId(owner),
        kind: 'concertmaster-ask',
        subject: { kind: 'session', id: entry.sessionId, anchor: entry.id },
        title: `${name} needs you`,
        body: noticeLine(entry.body),
        dedupeKey: key,
      }),
  )
  return 'raised'
}

export const concertmasterAskAttention = defineReaction({
  id: 'concertmaster.ask-attention',
  description: "Keep a Concertmaster ask's inbox notice open while the ask is.",
  on: {
    kind: 'concertmasterEntry',
    sources: [
      {
        table: concertmasterEntries,
        ops: ['i', 'u', 'd'],
        columns: [concertmasterEntries.status],
      },
    ],
  },
  // An ask only: a say, an ack or a person's message schedules nothing. A removal carries no
  // built record, and the run reads the row itself.
  when: (change) => {
    const value = change.value as { kind?: unknown } | undefined
    return value === undefined || value.kind === 'ask'
  },
  key: 'record',
  maxItems: 1,
  run: async (ctx) => {
    const store = ctx.store
    if (store === undefined) throw new Error('an ask notice requires a workspace')
    // The record id is the feed id: the session, then the entry.
    const { entryId } = parseConcertmasterEntryRowId(ctx.recordId)
    const facts = serverFeatureFacts()
    return await ctx.commit(async () => await reconcileAskNotice(store, entryId, facts), 'done')
  },
})
