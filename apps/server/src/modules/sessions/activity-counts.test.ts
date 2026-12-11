/**
 * WHAT TEN COMMANDS WRITE (POD-8050, acceptance 17). One shell session runs ten commands, one a
 * minute, with an offer waiting before the first. Per command the daemon reports three values:
 * busy at the input, not busy at the last output, quiet 30 s later. Counted with temporary
 * triggers on the store's own connection: the change-log entries, the writes of the `sessions`
 * row and the rows written to `session_activity`.
 *
 * Before this task every changed value was written to the session row (thirty writes); the
 * change log took an entry only where the busy edge moved the last-active time, and the offer
 * a later input made stale took none. Now the values go to `session_activity`, the session row
 * is written only where the last-active time moves, and hiding the offer is one more entry.
 */
import { sql } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { SessionRegistry } from '../../relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionColumns } from '../../test-support/session-columns'
import { storeSql } from '../../test-support/store-sql'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

it('(17) ten commands of one shell: change-log entries, session row writes, saved values', async () => {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await attachHostDaemon(reg, () => {})
  const machineId = reg.sessionStore.hostMachine!.id
  const { sessionId } = await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/a' })
  await reg.gateway.routeDaemonFrame(machineId, {
    type: 'bind',
    sessionId,
    cmd: 'bash',
    cwd: '/a',
    agentKind: 'shell',
    geometry: { cols: 80, rows: 24 },
  })
  const sessions = reg.modules.sessions
  await sessionColumns(reg).setOffer(sessions.serverWriter, {
    sessionId,
    message: 'Ready',
    actions: [],
  })
  const start = Date.parse(sessions.sessions.get(sessionId)!.offer!.createdAt) + 1_000

  const raw = storeSql(store)
  await raw.run(sql`CREATE TEMP TABLE pod8050_writes (what TEXT NOT NULL)`)
  await raw.run(
    sql.raw(`CREATE TEMP TRIGGER pod8050_sessions AFTER UPDATE ON main.sessions FOR EACH ROW
      BEGIN INSERT INTO pod8050_writes VALUES ('sessions'); END`),
  )
  let savedTable = true
  try {
    for (const op of ['INSERT', 'UPDATE'])
      await raw.run(
        sql.raw(`CREATE TEMP TRIGGER pod8050_activity_${op} AFTER ${op} ON main.session_activity
          FOR EACH ROW BEGIN INSERT INTO pod8050_writes VALUES ('session_activity'); END`),
      )
  } catch {
    // The arm before this task has no such table.
    savedTable = false
  }
  const from = (await store.sync.changesSince(0, 100_000)).at(-1)?.seq ?? 0

  const iso = (ms: number) => new Date(ms).toISOString()
  let lastOutput: string | null = null
  for (let n = 0; n < 10; n++) {
    const input = start + n * 60_000
    const output = input + 5_000
    const report = (body: { active: boolean; busy: boolean }, observedAt: number) =>
      reportToServer(reg, machineId, 'sessionActivity', {
        sessionId,
        ...body,
        lastInputAt: iso(input),
        lastHumanInputAt: iso(input),
        lastOutputAt: lastOutput,
        activityAt: null,
        submittedAt: null,
        personSubmittedAt: null,
        observedAt: iso(observedAt),
      })
    await report({ active: true, busy: true }, input)
    lastOutput = iso(output)
    await report({ active: true, busy: false }, output)
    await report({ active: false, busy: false }, output + 30_000)
  }

  const changes = (await store.sync.changesSince(from, 100_000)).length
  const writes = await raw.all<{ what: string; n: number }>(
    sql`SELECT what, count(*) AS n FROM pod8050_writes GROUP BY what ORDER BY what`,
  )
  const count = (what: string) => Number(writes.find((w) => w.what === what)?.n ?? 0)
  console.info(
    `[POD-8050] ten commands: change-log entries ${changes}, sessions row writes ${count('sessions')}, session_activity rows written ${savedTable ? count('session_activity') : 'n/a'}`,
  )
  // Thirty values, each its own saved row. The session row is written only where a busy edge
  // moves the last-active time (twice a command) and once more for the hidden offer's asking
  // flag, not for every value as before; the change log takes the same entries as before, plus
  // at most the hidden offer. The measured numbers are in POD-8050's report.
  expect(count('session_activity')).toBe(30)
  expect(count('sessions')).toBeLessThanOrEqual(21)
  expect(changes).toBeGreaterThanOrEqual(20)
  expect(changes).toBeLessThanOrEqual(21)
})
