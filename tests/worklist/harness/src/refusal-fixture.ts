import { omitGone } from '@podium/client-graph/lookup'
import { NOTICE_ENTITIES } from '@podium/client-graph/notice-schema'
/** Focused recovery proof over the production kernel queue and pool writer. */
import { NoticeSource } from '@podium/client-graph/notice-source'
import { createRuntimeWorklistPool } from '@podium/client-graph/runtime-pool'
import { noticeSourcePorts } from '@podium/client-graph/source-ports'
import { mobileWorkView } from '@podium/client-graph/worklist/mobile'
import { sidebarView } from '@podium/client-graph/worklist/sidebar'
import { autorun } from 'mobx'
import { startScenarioEngine } from '../../shared/src/scenarios'

interface SentUpdate {
  readonly patch?: Readonly<Record<string, unknown>>
  readonly expectedRevision?: number
}

export async function refusalFixture(scale: 1 | 4 = 1) {
  const updates: SentUpdate[] = []
  let online = false
  let refuses = true
  const onlineListeners = new Set<() => void>()
  const ctx = await startScenarioEngine(scale, {
    outbox: 'kernel',
    settleMs: 10,
    network: {
      isOnline: () => online,
      onlineEvents: {
        add: (listener) => onlineListeners.add(listener),
        remove: (listener) => onlineListeners.delete(listener),
      },
    },
    server: {
      issueUpdate: async (input) => {
        const sent = input as SentUpdate
        updates.push(sent)
        // As the real server: a revision is positive, whatever the fields need.
        if (sent.expectedRevision !== undefined && !(sent.expectedRevision > 0))
          throw Object.assign(new Error('expectedRevision'), {
            data: { code: 'BAD_REQUEST', httpStatus: 400 },
          })
        if (refuses)
          throw Object.assign(new Error('Synthetic refusal'), {
            data: { code: 'CONFLICT', httpStatus: 409 },
          })
        return {}
      },
    },
  })

  const handle = createRuntimeWorklistPool(ctx.engine)
  const { pool } = handle
  pool.sources.register(NOTICE_ENTITIES, new NoticeSource(noticeSourcePorts(ctx.engine)))
  const id = ctx.targets.visibleRootId
  const stop = autorun(() => {
    omitGone(pool.row('issue', id))
    sidebarView(pool).row(id)
    mobileWorkView(pool).mobileRow(id)
  })
  for (let round = 0; round < 20 && pool.hydrate(); round++) {}
  stop()
  const original = ctx.replica.row!('issueProjections', id)!.title
  return {
    ctx,
    handle,
    pool,
    id,
    original,
    /** Every update the server was sent, in order. */
    sent: updates as readonly SentUpdate[],
    get outbox() {
      return ctx.engine.services.outbox.queue
    },
    setOnline(next: boolean) {
      online = next
      if (next) for (const listener of onlineListeners) listener()
    },
    accept() {
      refuses = false
    },
    dispose() {
      handle.dispose()
      ctx.engine.dispose()
    },
  }
}
