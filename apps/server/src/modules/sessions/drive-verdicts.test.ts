/**
 * THE DRIVE VERDICTS (POD-8862): a declared cache of allows of the live drive check, removed by
 * the local refresh of the kinds the check reads. The feed here is told by the test what changed;
 * that a commit of each kind reaches it from another process is `drive-verdicts.refresh.test.ts`.
 */
import {
  asMachineId,
  asSessionId,
  asUserId,
  machineAccessRowId,
  type SessionId,
} from '@podium/model'
import { beforeEach, describe, expect, it } from 'vitest'
import type { LocalRefreshChange } from '../local-refresh'
import {
  DRIVE_VERDICT_KINDS,
  type DriveQuestion,
  DriveVerdicts,
  type DriveVerdictsFeed,
} from './drive-verdicts'

const BOB = asUserId('user:bob')
const CAROL = asUserId('user:carol')
const M1 = asMachineId('m1')
const M2 = asMachineId('m2')
const S1 = asSessionId('s1')
const S2 = asSessionId('s2')

let listeners: ((change: LocalRefreshChange) => unknown)[]
let kinds: readonly string[]
let positioned: () => void
let feed: DriveVerdictsFeed

beforeEach(() => {
  listeners = []
  kinds = []
  const position = new Promise<void>((resolve) => {
    positioned = resolve
  })
  feed = {
    on: (k: readonly string[], listener: (change: LocalRefreshChange) => unknown) => {
      kinds = k
      listeners.push(listener)
      return () => {
        listeners = listeners.filter((l) => l !== listener)
      }
    },
    positioned: () => position,
  }
})

const tell = (change: LocalRefreshChange) => {
  for (const listener of listeners) listener(change)
}

const question = (patch: Partial<DriveQuestion> = {}): DriveQuestion => ({
  sessionId: S1,
  user: BOB,
  role: 'member',
  owner: BOB,
  machineId: M1,
  ...patch,
})

/** A full read that answers `allowed`, counting its calls. */
function reader(allowed = true) {
  const read = async () => {
    read.calls += 1
    return read.allowed
  }
  read.calls = 0
  read.allowed = allowed
  return read
}

/** A cache whose feed has its position, and one allow held for `question()`. */
async function holding(q: DriveQuestion = question()) {
  const verdicts = new DriveVerdicts({ feed })
  const read = reader()
  await verdicts.authorize(q, read) // registers
  positioned()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await verdicts.authorize(q, read, true)
  expect(verdicts.size).toBe(1)
  return { verdicts, read }
}

describe('filled by the full read, answered without it', () => {
  it('listens to session, machine and machineAccess', async () => {
    await holding()
    expect([...kinds]).toEqual([...DRIVE_VERDICT_KINDS])
  })

  it('a held allow answers with no read; fresh reads in full', async () => {
    const { verdicts, read } = await holding()
    const before = read.calls
    expect(await verdicts.authorize(question(), read)).toBe(true)
    expect(read.calls).toBe(before)
    expect(await verdicts.authorize(question(), read, true)).toBe(true)
    expect(read.calls).toBe(before + 1)
  })

  it('a fill before the local refresh has its position is not held', async () => {
    const verdicts = new DriveVerdicts({ feed })
    const read = reader()
    expect(await verdicts.authorize(question(), read)).toBe(true)
    expect(await verdicts.authorize(question(), read)).toBe(true)
    expect(read.calls).toBe(2)
    expect(verdicts.size).toBe(0)
  })

  it('the key is the session, the user and the role', async () => {
    const { verdicts, read } = await holding()
    const before = read.calls
    await verdicts.authorize(question({ role: 'admin' }), read)
    await verdicts.authorize(question({ user: CAROL }), read)
    await verdicts.authorize(question({ sessionId: S2 }), read)
    expect(read.calls).toBe(before + 3)
  })

  it('a resident session with another owner or machine than judged is a miss', async () => {
    const { verdicts, read } = await holding()
    const before = read.calls
    await verdicts.authorize(question({ machineId: M2 }), read)
    expect(read.calls).toBe(before + 1)
    await verdicts.authorize(question({ owner: CAROL }), read)
    expect(read.calls).toBe(before + 2)
  })
})

describe('a denial is never held (acceptance 4)', () => {
  it('every refused frame reads; the first allowed one after is held again', async () => {
    const { verdicts, read } = await holding()
    tell({ kind: 'session', ids: [S1] })
    read.allowed = false
    const before = read.calls
    expect(await verdicts.authorize(question(), read)).toBe(false)
    expect(await verdicts.authorize(question(), read)).toBe(false)
    expect(read.calls).toBe(before + 2)
    read.allowed = true
    expect(await verdicts.authorize(question(), read)).toBe(true)
    expect(await verdicts.authorize(question(), read)).toBe(true)
    expect(read.calls).toBe(before + 3)
  })

  it('a fresh read that denies removes the allow held', async () => {
    const { verdicts, read } = await holding()
    read.allowed = false
    expect(await verdicts.authorize(question(), read, true)).toBe(false)
    expect(verdicts.size).toBe(0)
  })
})

describe('removed by the local refresh of each kind', () => {
  it('session: the named sessions only', async () => {
    const { verdicts, read } = await holding()
    await verdicts.authorize(question({ sessionId: S2 }), read)
    tell({ kind: 'session', ids: [S2] })
    expect(verdicts.size).toBe(1)
    tell({ kind: 'session', ids: [S1] })
    expect(verdicts.size).toBe(0)
  })

  it('machine: the entries on the named machines', async () => {
    const { verdicts, read } = await holding()
    await verdicts.authorize(question({ sessionId: S2, machineId: M2 }), read)
    tell({ kind: 'machine', ids: [M2] })
    expect(verdicts.size).toBe(1)
    tell({ kind: 'machine', ids: [M1] })
    expect(verdicts.size).toBe(0)
  })

  it('machineAccess: the named (member, machine) pairs', async () => {
    const { verdicts, read } = await holding()
    await verdicts.authorize(question({ sessionId: S2, user: CAROL, owner: CAROL }), read)
    tell({ kind: 'machineAccess', ids: [machineAccessRowId(BOB, M2)] })
    expect(verdicts.size).toBe(2)
    tell({ kind: 'machineAccess', ids: [machineAccessRowId(BOB, M1)] })
    expect(verdicts.size).toBe(1)
    tell({ kind: 'machineAccess', ids: [machineAccessRowId(CAROL, M1)] })
    expect(verdicts.size).toBe(0)
  })

  it('a machineAccess name this build cannot read drops everything', async () => {
    const { verdicts } = await holding()
    tell({ kind: 'machineAccess', ids: ['not-a-pair'] })
    expect(verdicts.size).toBe(0)
  })

  it('all: true drops everything', async () => {
    const { verdicts } = await holding()
    tell({ kind: 'machineAccess', all: true })
    expect(verdicts.size).toBe(0)
  })

  it('a session that leaves this process takes its allows', async () => {
    const { verdicts } = await holding()
    verdicts.forgetSession(S1)
    expect(verdicts.size).toBe(0)
  })

  it('stop drops everything and holds nothing after', async () => {
    const { verdicts, read } = await holding()
    verdicts.stop()
    expect(verdicts.size).toBe(0)
    await verdicts.authorize(question(), read)
    expect(verdicts.size).toBe(0)
    expect(listeners).toHaveLength(0)
  })
})

describe('the order of fills and drops (acceptance 3)', () => {
  it('a read that started before a drop does not restore the allow the drop removed', async () => {
    const { verdicts } = await holding()
    tell({ kind: 'session', ids: [S1] })
    // A full read that began before the change was heard and answers after it: it saw the
    // rows before the commit, so its allow is stale.
    let answer!: (allowed: boolean) => void
    const slow = () =>
      new Promise<boolean>((resolve) => {
        answer = resolve
      })
    const racing = verdicts.authorize(question(), slow)
    await Promise.resolve()
    tell({ kind: 'machineAccess', ids: [machineAccessRowId(BOB, M1)] })
    answer(true)
    expect(await racing).toBe(true)
    // The frame it answered went through (the read allowed it), but nothing is held.
    expect(verdicts.size).toBe(0)
  })

  it('a drop of another key leaves a fill in flight alone', async () => {
    const { verdicts } = await holding()
    tell({ kind: 'session', ids: [S1] })
    let answer!: (allowed: boolean) => void
    const racing = verdicts.authorize(
      question(),
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve
        }),
    )
    await Promise.resolve()
    tell({ kind: 'session', ids: [S2 as SessionId] })
    answer(true)
    await racing
    expect(verdicts.size).toBe(1)
  })
})

describe('the entry limit', () => {
  it('past the limit the least recently used goes, and is a miss', async () => {
    const verdicts = new DriveVerdicts({ feed, limit: 2 })
    const read = reader()
    await verdicts.authorize(question(), read)
    positioned()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const a = question({ sessionId: asSessionId('a') })
    const b = question({ sessionId: asSessionId('b') })
    const c = question({ sessionId: asSessionId('c') })
    await verdicts.authorize(a, read)
    await verdicts.authorize(b, read)
    await verdicts.authorize(a, read) // a is now the most recent
    await verdicts.authorize(c, read) // b goes
    expect(verdicts.size).toBe(2)
    const before = read.calls
    await verdicts.authorize(a, read)
    expect(read.calls).toBe(before)
    await verdicts.authorize(b, read)
    expect(read.calls).toBe(before + 1)
  })
})
