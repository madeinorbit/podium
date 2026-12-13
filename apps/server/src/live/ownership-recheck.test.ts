/**
 * THE RE-CHECK AFTER A STALL (POD-8469): a frame past the limit makes the next frame wait for one
 * read of every held workspace's holder; a workspace another process holds now is handed to
 * `lost`; frames under the limit read nothing.
 */
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { HOLDS_CALL_TIMEOUT_MS } from './holder-check'
import { type HeldWorkspace, OwnershipRecheck } from './ownership-recheck'

const A = asWorkspaceId('ws_a')
const B = asWorkspaceId('ws_b')
const ME = 'me'

function harness(
  held: HeldWorkspace[],
  rows: Map<WorkspaceId, { holder: string | null; epoch: number }>,
) {
  const reads: WorkspaceId[][] = []
  const lost: WorkspaceId[] = []
  const recheck = new OwnershipRecheck({
    holder: ME,
    held: () => held,
    read: async (ids) => {
      reads.push([...ids])
      return rows
    },
    lost: (id) => lost.push(id),
  })
  return { recheck, reads, lost }
}

describe('the ownership re-check', () => {
  it('reads nothing while no frame took longer than the holds call limit', () => {
    const { recheck, reads } = harness([{ id: A, epoch: 1 }], new Map())
    recheck.noteFrame(HOLDS_CALL_TIMEOUT_MS)
    expect(recheck.gate()).toBeUndefined()
    expect(reads).toEqual([])
  })

  it('after a frame past the limit: one read of every held workspace, and each lost one is drained', async () => {
    const { recheck, reads, lost } = harness(
      [
        { id: A, epoch: 3 },
        { id: B, epoch: 1 },
      ],
      new Map([
        [A, { holder: ME, epoch: 3 }],
        [B, { holder: 'another-process', epoch: 2 }],
      ]),
    )
    recheck.noteFrame(HOLDS_CALL_TIMEOUT_MS + 1)
    const waiting = recheck.gate()
    expect(waiting).toBeInstanceOf(Promise)
    // A frame that arrives while the read runs waits for the same read.
    expect(recheck.gate()).toBe(waiting)
    await waiting
    expect(reads).toEqual([[A, B]])
    expect(lost).toEqual([B])
    // Done: the next frame is handled at once.
    expect(recheck.gate()).toBeUndefined()
  })

  it('a workspace whose row is gone, or taken again at another number by this process, is lost', async () => {
    const { recheck, lost } = harness(
      [
        { id: A, epoch: 3 },
        { id: B, epoch: 1 },
      ],
      new Map([[B, { holder: ME, epoch: 4 }]]),
    )
    recheck.noteFrame(HOLDS_CALL_TIMEOUT_MS + 1)
    await recheck.gate()
    expect(lost).toEqual([A, B])
  })

  it('a read that fails drains nothing: the fence still refuses the writes', async () => {
    const lost: WorkspaceId[] = []
    const recheck = new OwnershipRecheck({
      holder: ME,
      held: () => [{ id: A, epoch: 1 }],
      read: async () => {
        throw new Error('the database is away')
      },
      lost: (id) => lost.push(id),
    })
    recheck.noteFrame(HOLDS_CALL_TIMEOUT_MS + 1)
    await recheck.gate()
    expect(lost).toEqual([])
  })
})
