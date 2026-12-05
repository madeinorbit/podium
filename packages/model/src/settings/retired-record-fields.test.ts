import { describe, expect, it } from 'vitest'
import { UserPreferencesWire } from '../user-state/synced-records'
import { InstancePreferencesWire } from './instance-record'

describe('retired settings record fields', () => {
  it('ignores cached preferences for a removed role and preserves current leaves', () => {
    expect(
      UserPreferencesWire.parse({
        userId: 'operator',
        'roles.retired.harness': 'codex',
        'roles.background.model': 'saved-model',
      }),
    ).toEqual({ userId: 'operator', 'roles.background.model': 'saved-model' })
    expect(
      UserPreferencesWire.safeParse({ userId: 'operator', 'roles.background.typo': true }).success,
    ).toBe(false)
  })
  for (const [name, schema, current] of [
    ['personal', UserPreferencesWire, { userId: 'operator', 'sidebar.repoSort': 'alphabetical' }],
    ['instance', InstancePreferencesWire, { 'gitWorkflow.defaultParentBranch': 'release' }],
  ] as const) {
    it(`${name} reads pre-redesign records without retaining retired leaves`, () => {
      expect(
        schema.parse({
          ...current,
          'sidebar.groupByRepo': true,
          'gitWorkflow.mergeStyle': 'pr',
        }),
      ).toEqual(current)
    })
    it(`${name} still rejects an unrelated unknown field`, () => {
      expect(schema.safeParse({ ...current, unrelated: true }).success).toBe(false)
    })
  }
})
