import type { ReplicaAddressedBatch } from '@podium/client-core/replica'
import { SideMap } from '@podium/sync/side-state'
import { autorun } from 'mobx'
import { expect, it, vi } from 'vitest'
import { attachIssuePageSource } from './issue-page-source'
import { MobxPool } from './pool'

it('tracks issue exit evidence by the addressed signal through removal and readmission', () => {
  const exits = new SideMap<string, 'removed'>('test.issueExits')
  let addressed!: (batch: ReplicaAddressedBatch) => void
  const unsubscribe = vi.fn()
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: 0 })
  const detach = attachIssuePageSource(pool, {
    replica: {
      exitKind: (_kind, id) => exits.get(id),
      subscribeAddressedBatch(listener) {
        addressed = listener
        return unsubscribe
      },
    },
  })
  const seen: unknown[] = []
  const stop = autorun(() => {
    seen.push(pool.issueObject('target').exitKind)
  })
  const update = (id: string) =>
    addressed({ type: 'update', rows: [{ kind: 'issueProjections', id }] })
  try {
    expect(seen).toEqual([undefined])
    exits.set('target', 'removed')
    update('unrelated')
    expect(seen).toEqual([undefined])
    update('target')
    expect(seen).toEqual([undefined, 'removed'])
    exits.delete('target')
    addressed({ type: 'replace', reason: 'bootstrap' })
    expect(seen).toEqual([undefined, 'removed', undefined])
  } finally {
    stop()
    detach()
    pool.dispose()
  }
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})
