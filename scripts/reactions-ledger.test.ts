import { describe, expect, it } from 'vitest'
import { REACTIONS } from '../apps/server/src/composition/reactions'
import { renderReactionsLedger } from './reactions-ledger'

describe('generated reactions ledger', () => {
  it('contains every registered reaction and every operational declaration', () => {
    const ledger = renderReactionsLedger()
    for (const reaction of REACTIONS) {
      expect(ledger).toContain(`\`${reaction.id}\``)
      expect(ledger).toContain(reaction.idempotency.key)
      expect(ledger).toContain(reaction.failureOwner)
      expect(ledger).toContain(reaction.scopeInvariant)
    }
  })

  it('prints the reactions declared in the write path as a second table', async () => {
    const { createReactionRegistry } = await import('../apps/server/src/modules/reactions/define')
    const { createJobKinds } = await import('../apps/server/src/modules/jobs/kinds')
    const { sessions } = await import('../apps/server/src/migrations/schema')
    const registry = createReactionRegistry({ jobKinds: createJobKinds() })
    registry.define({
      id: 'test.ledger',
      description: 'Shown in the ledger.',
      on: { kind: 'session', sources: [{ table: sessions, ops: ['d'] }] },
      run: async () => 'done',
    })
    const ledger = renderReactionsLedger(registry.all())
    expect(ledger).toContain('## Declared reactions in the write path')
    expect(ledger).toContain(
      '| `test.ledger` | session | session: sessions (d) | record | worker | Shown in the ledger. |',
    )
  })
})
