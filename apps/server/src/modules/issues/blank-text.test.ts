import { asSessionId, asUserId, firstAdminMemberId, type UserId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { describe, expect, it, vi } from 'vitest'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionReadPorts } from '../../test-support/session-facts'
import { BLANK_TO_NULL_COLUMNS, normalizeBlankIssueText } from './blank-text'
import { type IssueDeps, IssueService } from './service'
import { issueTestPlumbing } from './service/test-plumbing'

/**
 * POD-820 — `''` and `null` were two spellings of "absent" on every nullable
 * text column. These assert the ONE spelling that survives a write, at the
 * `persistWith` choke point rather than at any single caller.
 */
async function harness() {
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  // Issues are placed on a machine that reported their repo (2b803efb5 refuses
  // implicit placement), so the fixture's repo is reported by the host machine.
  await store.repos.addRepo('/repo', TEST_MACHINE_ID)
  const deps: IssueDeps = {
    resolveMachine: async () => TEST_MACHINE_ID,
    store,
    ...sessionReadPorts(() => []),
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: 'main',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession: vi.fn(async () => ({
      sessionId: asSessionId('s1'),
      machine: 'machine-under-test',
    })),
    readRepo: vi.fn(async () => ({ ok: true, output: '' })),
    ...issueTestPlumbing(() => {}, { store }),
    setSessionArchived: vi.fn(),
    now: () => '2026-06-30T00:00:00.000Z',
  }
  return { store, svc: await IssueService.create(deps) }
}

describe('blank issue text normalizes to null', () => {
  it('collapses an empty acceptance written through update()', async () => {
    const { store, svc } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'T',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, created.id, { acceptance: '' })

    // Read back through the STORE, not the wire: the wire's truthiness omission
    // renders both spellings identically, which is why this was invisible.
    // (`assignee`, the column this used to write, takes no writes since POD-6287.)
    expect((await store.issues.getIssue(created.id))?.acceptance).toBeNull()
  })

  it('leaves a non-empty value and a legitimately empty description alone', async () => {
    const { store, svc } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'T',
      description: '',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, created.id, { acceptance: 'it works' })

    const row = await store.issues.getIssue(created.id)
    expect(row?.acceptance).toBe('it works')
    // NOT NULL with a legitimate '' value — the rule is scoped to nullable text.
    expect(row?.description).toBe('')
  })

  it('applies to the whole nullable-text class, not just the measured column', async () => {
    const { store, svc } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'T',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, created.id, {
      acceptance: '',
      branch: '',
      closedReason: '',
    })

    const row = await store.issues.getIssue(created.id)
    expect(row?.acceptance).toBeNull()
    expect(row?.branch).toBeNull()
    expect(row?.closedReason).toBeNull()
  })

  it('normalizes every listed column in one pass', () => {
    // Guards the loop itself: a column present in the list but skipped at
    // runtime (a typo'd key, a short-circuit) fails here rather than waiting for
    // a caller that happens to write that column.
    const row = Object.fromEntries(BLANK_TO_NULL_COLUMNS.map((c) => [c, ''])) as never
    const normalized = normalizeBlankIssueText(row) as unknown as Record<string, unknown>
    for (const column of BLANK_TO_NULL_COLUMNS) {
      expect({ column, value: normalized[column] }).toEqual({
        column,
        value: null,
      })
    }
  })
})
