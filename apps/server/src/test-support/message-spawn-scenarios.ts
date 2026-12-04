/** The spawn guard's two-process races, with one saved session per external spawn call. */
import { asIssueId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../relay'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { spawnedSessionCount, spawnFixture, spawnMessage } from './message-spawn'

const FANOUT_ISSUE = asIssueId('spawn-fanout-issue')

async function fixture(registry: SessionRegistry) {
  const composition = composedLedgerOf(registry.sessionStore)
  if (!composition) throw new Error('spawn fixture needs the writing composition')
  return await spawnFixture(registry.sessionStore, {
    writer: composition.writes.system('boot.reconcile'),
  })
}

function fanoutScenario(offset: number): EffectOnceScenario {
  return {
    seed: async (registry) => {
      const h = await fixture(registry)
      try {
        for (let i = 0; i < 12; i++) await h.seed(spawnMessage(`fanout-${i}`))
      } finally {
        h.service.dispose()
      }
    },
    trigger: async (registry) => {
      const h = await fixture(registry)
      try {
        await Promise.all(
          Array.from(
            { length: 6 },
            async (_, i) => await h.trigger(spawnMessage(`fanout-${offset + i}`), FANOUT_ISSUE),
          ),
        )
      } finally {
        h.service.dispose()
      }
    },
    count: async (registry) => await spawnedSessionCount(registry.sessionStore, 'fanout-'),
  }
}

export const SPAWN_BUDGET_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'messages.spawn-once': {
    seed: async (registry) => {
      const h = await fixture(registry)
      try {
        await h.seed()
      } finally {
        h.service.dispose()
      }
    },
    trigger: async (registry) => {
      const h = await fixture(registry)
      try {
        await h.trigger()
      } finally {
        h.service.dispose()
      }
    },
    count: async (registry) => await spawnedSessionCount(registry.sessionStore, 'spawn-once-'),
  },
  'messages.spawn-budget-left': fanoutScenario(0),
  'messages.spawn-budget-right': fanoutScenario(6),
}
