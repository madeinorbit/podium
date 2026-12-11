/**
 * A settings write in one api process is seen at the next read in another (POD-8387), on both
 * engines. Before this, each process kept the settings blob it read at boot and refreshed it
 * only on its own writes (and, on SQLite, a second writer's commit): on Postgres another
 * process's write stayed invisible until a restart.
 *
 * Process 0 reads first, so a value it held between operations would answer with the old
 * setting after process 1's write. The reads are the readers production has: the settings
 * repository's `resolve` (the sign-in waiver `authOpenMode`, the Connect switch, the fleet
 * update channel), and over tRPC, Settings → Updates (`setup.channel`) and the login policy's
 * source (`auth.status`).
 */
import { expect, test } from 'bun:test'
import { type ApiAloneProcess, sendProcedure } from './test-support/api-alone'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreSettingsRead } from './test-support/core-test-settings'

const READER = 0
const WRITER = 1

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a settings write in one api process is read by another at its next read`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { [READER]: 'api', [WRITER]: 'api', 2: 'machine,worker' },
    })
    try {
      const read = async (index: number) =>
        (await cluster.settings(index, { op: 'read' })) as CoreSettingsRead
      // One client request, unbatched: a failure throws with its answer.
      const call = async (index: number, name: string): Promise<Record<string, unknown>> => {
        const to: ApiAloneProcess = { name: 'A', route: cluster.route(index), op: async () => null }
        const answer = await sendProcedure(to, name, 'query', undefined)
        if (answer.status !== 200) {
          throw new Error(
            `${name} on process ${index}: ${answer.status} ${JSON.stringify(answer.body)}`,
          )
        }
        const data = (answer.body as { result?: { data?: unknown } }).result?.data
        return (
          data !== null && typeof data === 'object' && 'json' in data
            ? (data as { json: unknown }).json
            : data
        ) as Record<string, unknown>
      }

      // The reader answers from the defaults first.
      const before = await read(READER)
      expect(before.updateChannel.source).toBe('default')
      expect(before.authOpenMode.source).toBe('default')
      expect((await call(READER, 'setup.channel')).channelSource).toBe('default')
      expect((await call(READER, 'auth.status')).loginPolicySource).toBe('default')

      // The other api process writes.
      await cluster.settings(WRITER, {
        op: 'write',
        deployment: { updateChannel: 'edge', authOpenMode: true },
      })

      // The reader's next read is the database's.
      expect(await read(READER)).toEqual({
        updateChannel: { value: 'edge', source: 'settings' },
        authOpenMode: { value: true, source: 'settings' },
      })
      expect(await call(READER, 'setup.channel')).toMatchObject({
        channel: 'edge',
        channelSource: 'settings',
        configured: 'edge',
      })
      expect((await call(READER, 'auth.status')).loginPolicySource).toBe('settings')

      // And back: a second write is seen as promptly as the first.
      await cluster.settings(WRITER, { op: 'write', deployment: { updateChannel: 'stable' } })
      expect((await read(READER)).updateChannel).toEqual({ value: 'stable', source: 'settings' })
      expect((await call(READER, 'setup.channel')).channel).toBe('stable')
    } finally {
      await cluster.close()
    }
  }, 180_000)
}
