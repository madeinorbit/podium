/**
 * THE SECURITY TRAIL KEEPS 400 DAYS AND CANNOT BE EDITED (POD-8457, acceptance 5 and 7).
 *
 * The event-log-prune job removes rows older than 400 days and none younger, on either
 * engine. The repository has no update and no delete but that retention, and no other
 * source file updates or deletes a row of `settings_audit_events`.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defineHousekeepingJobs } from '../modules/housekeeping/jobs'
import { housekeepingJob } from '../modules/housekeeping/schedule'
import { createJobKinds } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { testRecordWritingStores } from '../test-support/record-writing-stores'
import {
  SETTINGS_AUDIT_MAX_AGE_DAYS,
  SettingsAuditRepository,
  type SettingsAuditRow,
} from './settings-audit'

const DAY_MS = 24 * 60 * 60_000
const NOW = Date.parse('2026-12-12T12:00:00.000Z')

let store: SessionStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

const row = (command: string, ageDays: number): SettingsAuditRow => ({
  command,
  outcome: 'applied',
  actorKind: 'system',
  actorId: null,
  onBehalfOf: null,
  detail: { ageDays },
  redactedPaths: [],
  createdAt: new Date(NOW - ageDays * DAY_MS).toISOString(),
})

describe('the retention of the security trail (acceptance 5)', () => {
  it('keeps 400 days', () => {
    expect(SETTINGS_AUDIT_MAX_AGE_DAYS).toBe(400)
  })

  it('the event-log-prune job removes rows older than 400 days and keeps younger ones', async () => {
    store = await openTestStore(':memory:')
    const s = store
    const before = (await s.settingsAudit.list(10_000)).length
    for (const [command, age] of [
      ['members.old', 900],
      ['members.past', 401],
      ['members.edge', 400.01],
      ['members.inside', 399.99],
      ['members.young', 399],
      ['members.today', 0],
    ] as const)
      await s.settingsAudit.append(row(command, age))
    const kinds = createJobKinds()
    defineHousekeepingJobs(kinds, () => NOW)
    const runner = new JobRunner({
      database: s.database,
      kinds,
      lane: 'worker',
      workspaceStore: testRecordWritingStores(s.database, {
        now: () => NOW,
        effectExecutors: { get: () => undefined },
      }).workspaceStore,
    })
    try {
      const result = await runner.runNow(housekeepingJob('event-log-prune').kind, s.workspaceId)
      expect(result?.error).toBeUndefined()
    } finally {
      await runner.close(0)
    }
    const left = (await s.settingsAudit.list(10_000)).map((r) => r.command)
    expect(left.filter((c) => c.startsWith('members.'))).toEqual([
      'members.inside',
      'members.young',
      'members.today',
    ])
    // Rows the store wrote itself while opening are today's: none of them went.
    expect(left.length).toBe(before + 3)
  })

  it('removes in batches, oldest first, and answers how many', async () => {
    store = await openTestStore(':memory:')
    const s = store
    for (let n = 0; n < 5; n++) await s.settingsAudit.append(row(`members.old${n}`, 500 - n))
    await s.settingsAudit.append(row('members.kept', 10))
    const cutoff = new Date(NOW - SETTINGS_AUDIT_MAX_AGE_DAYS * DAY_MS).toISOString()
    expect(await s.settingsAudit.pruneOlderThan(cutoff, 2)).toBe(2)
    const left = () =>
      s.settingsAudit.list(10_000).then((rows) => rows.map((r) => r.command).filter(Boolean))
    expect((await left()).filter((c) => c.startsWith('members.'))).toEqual([
      'members.old2',
      'members.old3',
      'members.old4',
      'members.kept',
    ])
    expect(await s.settingsAudit.pruneOlderThan(cutoff, 100)).toBe(3)
    expect(await s.settingsAudit.pruneOlderThan(cutoff, 100)).toBe(0)
    expect((await left()).filter((c) => c.startsWith('members.'))).toEqual(['members.kept'])
  })
})

describe('the trail cannot be edited (acceptance 7)', () => {
  it('the repository has no update or delete but the retention', () => {
    const methods = Object.getOwnPropertyNames(SettingsAuditRepository.prototype).filter(
      (name) => name !== 'constructor',
    )
    // A new method fails this list on purpose: if it changes or removes a row, it must not
    // exist; if it only reads or appends, add it here.
    expect(methods.sort()).toEqual(
      ['append', 'db', 'list', 'pruneOlderThan', 'rowOf', 'securityEvents'].sort(),
    )
  })

  it('no source file updates or deletes a row of settings_audit_events, but the retention', () => {
    const root = join(__dirname, '..')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) {
          // Migrations rebuild the table (a copy, never an edit of a row's facts).
          if (name === 'migrations' || name === 'node_modules') continue
          walk(path)
        } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) files.push(path)
      }
    }
    walk(root)
    expect(files.length).toBeGreaterThan(100)
    const writers: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const drizzle = /\.(update|delete)\(\s*t\.settingsAuditEvents\b/g
      const raw = /(UPDATE|DELETE\s+FROM)\s+[`"]?settings_audit_events\b/gi
      for (const match of [...text.matchAll(drizzle), ...text.matchAll(raw)])
        writers.push(`${relative(root, file)}: ${match[0]}`)
    }
    // The one: the 400-day retention in settings-audit.ts. When the removal of a whole
    // workspace (POD-8429) deletes its rows, add that file here with its reason.
    expect(writers).toEqual(['store/settings-audit.ts: .delete(t.settingsAuditEvents'])
  })
})
