/**
 * WHAT A CONCERTMASTER NEEDS FROM ITS PERSON (POD-7211, POD-7524): the open
 * asks of one session, oldest first, and under a fold the ones already settled.
 * The Concertmaster tab draws it under "Now", so what needs you stays in view
 * after the chat has moved on. The cards are the chat's ({@link
 * ConcertmasterAskCard}), over the same records.
 */

import {
  concertmasterConversationHeld,
  openConcertmasterAskIds,
  respondToConcertmasterAsk,
  settledConcertmasterAskIds,
} from '@podium/client-graph/concertmaster'
import { here } from '@podium/client-graph/lookup'
import type { MobxPool } from '@podium/client-graph/pool'
import { observer } from '@podium/client-graph/react'
import type { SessionId } from '@podium/model/browser'
import type { SyncSubmitTransport } from '@podium/protocol'
import { type JSX, useCallback, useState } from 'react'
import {
  ConcertmasterAskCard,
  type RespondToAsk,
} from '@/features/chat/concertmaster/ConcertmasterAskCard'

const Ask = observer(function Ask({
  pool,
  id,
  onRespond,
}: {
  pool: MobxPool
  id: string
  onRespond: RespondToAsk
}): JSX.Element | null {
  const entry = here(pool.model('concertmasterEntry', id))
  return entry ? <ConcertmasterAskCard entry={entry} dock onRespond={onRespond} /> : null
})

export const ConcertmasterNeedsYou = observer(function ConcertmasterNeedsYou({
  pool,
  transport,
  sessionId,
}: {
  pool: MobxPool
  transport: SyncSubmitTransport
  sessionId: SessionId
}): JSX.Element {
  // Reading the conversation holds it while this panel is shown.
  const held = concertmasterConversationHeld(pool, sessionId)
  const open = openConcertmasterAskIds(pool, sessionId)
  const settled = settledConcertmasterAskIds(pool, sessionId)
  const [showSettled, setShowSettled] = useState(false)
  const respond = useCallback<RespondToAsk>(
    (entry, response, text) =>
      respondToConcertmasterAsk(transport, {
        sessionId,
        entryId: entry.entryId,
        response,
        ...(text !== undefined ? { text } : {}),
      }),
    [transport, sessionId],
  )
  return (
    <section className="cm-dock-section" data-testid="concertmaster-needs-you">
      <header className="cm-dock-section-head">
        <h3 className="cm-dock-section-title">Needs you</h3>
        {open.length > 0 && (
          <span className="cm-dock-count cm-dock-count--signal">{open.length}</span>
        )}
        <span className="flex-1" />
        {settled.length > 0 && (
          <button
            data-pressable
            type="button"
            aria-expanded={showSettled}
            onClick={() => setShowSettled((shown) => !shown)}
            className="cm-dock-aside"
          >
            {showSettled ? 'Hide settled' : `Settled · ${settled.length}`}
          </button>
        )}
      </header>
      {open.length === 0 && (
        <p className="cm-dock-empty">
          {held ? 'Nothing needs you. Its questions, decisions and to-dos land here.' : 'Loading…'}
        </p>
      )}
      <div className="flex flex-col gap-2">
        {open.map((id) => (
          <Ask key={id} pool={pool} id={id} onRespond={respond} />
        ))}
      </div>
      {showSettled && (
        <div className="mt-2 flex flex-col gap-1.5 border-t border-hairline-soft pt-2">
          {settled.map((id) => (
            <Ask key={id} pool={pool} id={id} onRespond={respond} />
          ))}
        </div>
      )}
    </section>
  )
})
