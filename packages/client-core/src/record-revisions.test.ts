import { describe, expect, it } from 'vitest'
import { inputOnLatest } from './record-revisions'
import type { Replica } from './replica/contract'

const ISSUE = 'iss_00000000-0000-4000-8000-000000000001'
const holding = (rows: Record<string, unknown>) =>
  ({ row: (kind: string, id: string) => rows[`${kind}/${id}`] }) as unknown as Pick<Replica, 'row'>
const title = { kind: 'issueProjection', id: ISSUE, patch: { title: 'Mine' } }
const stop = { kind: 'session', id: 'ses-1', patch: { desired: 'stopped' } }

describe('a refused write put on the latest version', () => {
  it('names the revision the device holds now', async () => {
    const replica = holding({
      [`issueProjections/${ISSUE}`]: { revision: 9 },
      'sessions/ses-1': { revision: 5 },
    })
    expect(await inputOnLatest('recordEdit', { ...title, expectedRevision: 3 }, replica)).toEqual({
      ...title,
      expectedRevision: 9,
    })
    expect(await inputOnLatest('recordEdit', { ...stop, expectedRevision: 2 }, replica)).toEqual({
      ...stop,
      expectedRevision: 5,
    })
  })

  it('leaves an input that named no revision alone: a made-up one would be refused', async () => {
    const replica = holding({ [`issueProjections/${ISSUE}`]: { revision: 9 } })
    expect(await inputOnLatest('recordEdit', title, replica)).toBe(title)
    const close = { id: ISSUE, reason: 'done' }
    expect(await inputOnLatest('issueClose', close, replica)).toBe(close)
  })

  it('without the record: a plain field goes without a revision, another as it was made', async () => {
    const replica = holding({})
    expect(await inputOnLatest('recordEdit', { ...title, expectedRevision: 3 }, replica)).toEqual(
      title,
    )
    const stale = { ...stop, expectedRevision: 2 }
    expect(await inputOnLatest('recordEdit', stale, replica)).toBe(stale)
    const kill = { kind: 'session', id: 'ses-1', expectedRevision: 2 }
    expect(await inputOnLatest('recordRemove', kill, replica)).toBe(kill)
  })
})
