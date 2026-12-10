/** The database owner counts actual writes, armed with changed checkout values. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { repositoryCheckoutsValue } from '../checkouts/watch'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { connectionOf } from './connection'
import { machineReportsOf } from './index'

it('an hour of unchanged checkout values writes nothing, including new commit SHAs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkout-report-writes-'))
  try {
    const reports = testReportStore(dir)
    const value = machineReportsOf(reports).kinds.repositoryCheckouts
    const count = connectionOf(reports.db).sql.prepare('SELECT total_changes() AS n')
    const changes = () => (count.get() as { n: number }).n
    const body = {
      path: '/repo',
      kind: 'repository' as const,
      branch: 'main',
      worktrees: [{ path: '/tree' }],
    }
    const initial = changes()
    value.set(repositoryCheckoutsValue(body))
    expect(changes()).toBeGreaterThan(initial)
    const before = changes()
    for (let look = 0; look < 120; look++) {
      value.retain(new Set(['/repo']))
      value.set(repositoryCheckoutsValue({ ...body, headSha: String(look) }))
    }
    expect(changes()).toBe(before)
    value.set(repositoryCheckoutsValue({ ...body, worktrees: [] }))
    expect(changes()).toBeGreaterThan(before)
  } finally {
    releaseTestReportStores()
    rmSync(dir, { recursive: true, force: true })
  }
})
