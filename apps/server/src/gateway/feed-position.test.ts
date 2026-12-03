/**
 * Where a feed stands without a socket (POD-7766, design 8 and 9): the durable-rows answer to
 * "did this person's access move after the cursor", for a process that records no moves.
 */

import { asUserId } from '@podium/model'
import type { Principal } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { userClientPrincipal } from './client-principal'
import { type AccessMoveFacts, FeedPosition } from './feed-position'

const BOB = userClientPrincipal('conn-1', asUserId('bob'), 'member') as Principal

function positionWith(facts: AccessMoveFacts | 'fails' | undefined): FeedPosition {
  return new FeedPosition({
    authority: { cursor: async () => 100 } as never,
    identity: {} as never,
    retention: { minAvailableSeq: async () => 1 },
    accessMoves: {
      accessMovedAfter: async () => true,
      ...(facts === undefined
        ? {}
        : {
            readAccessMoveFacts: async () => {
              if (facts === 'fails') throw new Error('read failed')
              return facts
            },
          }),
    },
  })
}

describe('FeedPosition.accessMoveVerdict (the Sync process, design 8)', () => {
  it('is moved when a move of the person is recorded after the cursor, whatever the mark', async () => {
    const position = positionWith({ lastMove: 60, since: 1, through: 10 })
    expect(await position.accessMoveVerdict(BOB, 50, 100)).toBe('moved')
  })

  it('is not-moved only when the record is complete through the head and holds no later move', async () => {
    expect(
      await positionWith({ lastMove: 40, since: 1, through: 100 }).accessMoveVerdict(BOB, 50, 100),
    ).toBe('not-moved')
    expect(
      await positionWith({ lastMove: 40, since: 1, through: 99 }).accessMoveVerdict(BOB, 50, 100),
    ).toBe('unknown')
  })

  it('is unknown when recording started after the cursor, when the rows cannot be read, or with no reader', async () => {
    expect(
      await positionWith({ lastMove: 0, since: 70, through: 100 }).accessMoveVerdict(BOB, 50, 100),
    ).toBe('unknown')
    expect(await positionWith('fails').accessMoveVerdict(BOB, 50, 100)).toBe('unknown')
    expect(await positionWith(undefined).accessMoveVerdict(BOB, 50, 100)).toBe('unknown')
  })
})
