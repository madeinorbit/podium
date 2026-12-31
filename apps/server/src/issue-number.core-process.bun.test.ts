/**
 * TASK NUMBERS ACROSS PROCESSES (POD-9620), on both engines: process M, with only the
 * `machine` role, makes the draft tasks of agent starts while process A, with only the `api`
 * role, files tasks in the same project. Each create takes its number under the write lock of
 * its own transaction, so no start and no filed task is refused for a number the other took.
 */
import { expect, test } from 'bun:test'
import { mintDeviceId } from '@podium/model'
import { SESSION_LAUNCH_KIND } from './modules/sessions/session-launch-kind'
import type { EffectRow } from './store/effects'
import { sendProcedure, startApiAlone } from './test-support/api-alone'
import type { CoreSnapshot } from './test-support/core-test-api-alone'

const ROUNDS = 8
const STARTS = 2
const FILED = 3

/** One request; a request refused for the workspace's request limit never ran, so it is sent again. */
async function send(...request: Parameters<typeof sendProcedure>) {
  for (;;) {
    const answer = await sendProcedure(...request)
    if (answer.status !== 429) return answer
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: starts on one process and filed tasks on another never lose a task`, async () => {
    const h = await startApiAlone(engine)
    try {
      const effects: string[] = []
      const answers: { status: number; body: unknown }[] = []
      const issueIds: string[] = []
      for (let round = 0; round < ROUNDS; round += 1) {
        await Promise.all([
          ...Array.from({ length: STARTS }, async () => {
            const effectId = mintDeviceId('eff_')
            const issueId = `iss_${crypto.randomUUID()}`
            effects.push(effectId)
            issueIds.push(issueId)
            answers.push(
              await send(h.a, 'sync.submit', 'mutation', {
                mutationId: `mut_${effectId}`,
                command: 'effects.create',
                version: 1,
                input: {
                  id: effectId,
                  kind: SESSION_LAUNCH_KIND,
                  target: { kind: 'session', id: crypto.randomUUID() },
                  input: {
                    agentKind: 'shell',
                    cwd: '/srv/repo',
                    machineId: h.fixtures.machineId,
                    draftIssue: { repoPath: '/srv/repo', issueId },
                  },
                },
              }),
            )
          }),
          ...Array.from({ length: FILED }, async (_, n) => {
            const id = `iss_${crypto.randomUUID()}`
            issueIds.push(id)
            answers.push(
              await send(h.a, 'issues.create', 'mutation', {
                id,
                repoPath: '/srv/repo',
                title: `filed ${round}-${n}`,
                startNow: false,
              }),
            )
          }),
        ])
      }
      expect(answers.filter((answer) => answer.status !== 200)).toEqual([])

      const deadline = Date.now() + 30_000
      for (const effectId of effects) {
        let row: EffectRow | null
        do {
          row = (await h.machineOp({ op: 'effect', effectId })) as EffectRow | null
          if (row !== null && row.status !== 'pending' && row.status !== 'running') break
          await new Promise((resolve) => setTimeout(resolve, 50))
        } while (Date.now() < deadline)
        expect({ status: row?.status, error: row?.error ?? null }).toEqual({
          status: 'succeeded',
          error: null,
        })
      }

      const snapshot = (await h.a.op({ op: 'snapshot' })) as CoreSnapshot
      const rows = (snapshot.tables.issues ?? []).map(
        (row) => JSON.parse(row) as { id: string; seq: number | string; repo_id: string },
      )
      const made = rows.filter((row) => issueIds.includes(row.id))
      expect(made).toHaveLength(issueIds.length)
      const numbers = made.map((row) => `${row.repo_id}#${row.seq}`)
      expect(new Set(numbers).size).toBe(numbers.length)
    } finally {
      await h.close()
    }
  }, 300_000)
}
