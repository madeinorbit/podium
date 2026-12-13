/**
 * The inventory writers' store-only decision across processes (POD-8111). Test
 * endpoints call the writers on two api stores beside one machine,worker process.
 * Production still calls both from its one machine inventory listener; the unit
 * cases model link hand-over with separate service instances over one database.
 */

import { expect, test } from 'bun:test'
import type { CredentialId } from '@podium/model'
import type { BoundHomeLogin } from './modules/credentials/sign-in'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

const development = { PODIUM_DEVELOPMENT: '1' }

for (const engine of ['sqlite', 'pg'] as const) {
  for (const scenario of ['credentials.found-login', 'credentials.home-login']) {
    test(`${engine}: ${scenario} saves one credential for fingerprint F across processes`, async () => {
      const seen = await expectEffectOnceAcrossProcesses(engine, scenario, undefined, {
        // Separate machine processes (POD-8102): the trigger runs on the live registry, which only a
        // process with the `machine` role holds; hosted `api,machine` is not a supported shape.
        roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
        triggerAt: [0, 1],
        machineAt: 2,
        env: { 0: development, 1: development, 2: development },
      })
      expect(seen.triggers).toEqual(['ok', 'ok'])
      expect(seen.counts).toEqual([1, 1])
      if (scenario === 'credentials.found-login') {
        expect((seen.answers as CredentialId[][]).flat()).toHaveLength(1)
      } else {
        const answers = seen.answers as [BoundHomeLogin, CredentialId[]][]
        expect(new Set(answers.map(([bound]) => bound.credentialId)).size).toBe(1)
        expect(
          answers.flatMap(([bound, created]) => [
            ...(bound.outcome === 'new' ? [bound.credentialId] : []),
            ...created,
          ]),
        ).toHaveLength(1)
        expect(answers.some(([bound]) => bound.outcome === 'attached')).toBe(true)
      }
    }, 180_000)
  }
}
