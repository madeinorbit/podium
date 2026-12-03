import { asIssueId, asRepoId, asSessionId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it, vi } from 'vitest'
import { afterCommit } from '../../store/executor/executor'
import { openTestStore } from '../../test-support/open-test-store'
import { countStatements } from '../../test-support/statement-count'
import { message } from '../../test-support/workspace-seeds/messages'
import { DEFAULT_LOCK_TTL_SECONDS, LockService, normalizeWorkspace } from './service'

/**
 * LockService + LocksRepository semantics: grant, same-session
 * renew, FIFO enqueue + position, release→advance (with dead-waiter pruning),
 * lazy expiry, steal, session-bound release, waiter dedup. Runs over a real
 * in-memory SessionStore so the store aggregate (migration 011) is exercised
 * end-to-end.
 */

const REPO = '/repo'

async function harness(opts?: {
  alive?: Set<string>
  /** Alive-but-parked: in `alive` (the row exists) yet never polling. */
  hibernated?: Set<string>
  workspace?: Map<string, string>
}) {
  const store = await openTestStore(':memory:')
  const alive = opts?.alive ?? new Set<string>()
  const hibernated = opts?.hibernated ?? new Set<string>()
  const workspace = opts?.workspace ?? new Map<string, string>()
  let nowMs = Date.parse('2026-07-13T12:00:00.000Z')
  // Promise-shaped, because the deps are [POD-3820]. `vi.fn()` returning
  // undefined no longer satisfies `Promise<void>`, which is the compiler
  // refusing the stub that hid POD-3802 in the first place.
  const sendMail = vi.fn(async (_issueId: string, _from: string, _body: string) => {})
  const appendEvent = vi.fn(
    async (_e: { ts: string; kind: string; subject: string; payload?: unknown }) => {},
  )
  const svc = new LockService({
    locks: store.locks,
    transact: async (fn) => await store.transact(fn),
    funnel: { run: (op) => op.write() },
    now: () => nowMs,
    resolveRepoId: (repoPath) => asRepoId(`repo:${repoPath}`),
    sessionAlive: async (sessionId) => alive.has(sessionId),
    sessionRunning: (sessionId) => alive.has(sessionId) && !hibernated.has(sessionId),
    sessionWorkspace: async (sessionId) => workspace.get(sessionId) ?? null,
    sendMail,
    appendEvent,
  })
  return {
    svc,
    store,
    alive,
    hibernated,
    workspace,
    sendMail,
    appendEvent,
    advance: (ms: number) => {
      nowMs += ms
    },
  }
}

const agent = (n: number, workspace: string | null = null) => ({
  sessionId: asSessionId(`sess_${n}`),
  issueId: asIssueId(`iss_${n}`),
  label: `issue:#${n}`,
  workspace,
})
const OPERATOR = { sessionId: null, issueId: null, label: 'operator', workspace: null }

describe('LockService', () => {
  it('does not let a stale shipping generation release its successor principal', async () => {
    const { svc, advance } = await harness()
    const stale = {
      sessionId: asSessionId('system:shipping:order-1:attempt-1:1'),
      issueId: asIssueId('iss_1'),
      label: 'Shipping order-1 attempt 1',
      workspace: null,
    }
    const successor = {
      ...stale,
      sessionId: asSessionId('system:shipping:order-1:attempt-2:2'),
      label: 'Shipping order-1 attempt 2',
    }
    expect(
      await svc.acquire(stale, { repoPath: REPO, name: 'merge:main', ttlSeconds: 1 }),
    ).toMatchObject({
      granted: true,
    })
    advance(1_001)
    expect(await svc.acquire(successor, { repoPath: REPO, name: 'merge:main' })).toMatchObject({
      granted: true,
    })
    await expect(svc.release(stale, { repoPath: REPO, name: 'merge:main' })).rejects.toThrow(
      /not by you/,
    )
    expect((await svc.status({ repoPath: REPO, name: 'merge:main' }))[0]?.holder.sessionId).toBe(
      successor.sessionId,
    )
  })

  it('isolates two worker incarnations of the same attempt and generation', async () => {
    const { svc, advance } = await harness()
    const caller = (incarnation: string) => ({
      sessionId: asSessionId(`system:shipping:${incarnation}:order-1:attempt-1:1`),
      issueId: asIssueId('iss_1'),
      label: `Shipping order-1 worker ${incarnation}`,
      workspace: null,
    })
    const first = caller('worker-a')
    const restarted = caller('worker-b')
    expect(
      await svc.acquire(first, { repoPath: REPO, name: 'merge:main', ttlSeconds: 1 }),
    ).toMatchObject({ granted: true })
    await expect(svc.renew(restarted, { repoPath: REPO, name: 'merge:main' })).rejects.toThrow(
      /not by you/,
    )
    await expect(svc.release(restarted, { repoPath: REPO, name: 'merge:main' })).rejects.toThrow(
      /not by you/,
    )

    advance(1_001)
    expect(await svc.acquire(restarted, { repoPath: REPO, name: 'merge:main' })).toMatchObject({
      granted: true,
    })
    await expect(svc.renew(first, { repoPath: REPO, name: 'merge:main' })).rejects.toThrow(
      /not by you/,
    )
    await expect(svc.release(first, { repoPath: REPO, name: 'merge:main' })).rejects.toThrow(
      /not by you/,
    )
    expect((await svc.status({ repoPath: REPO, name: 'merge:main' }))[0]?.holder.sessionId).toBe(
      restarted.sessionId,
    )
  })

  it('grants a free lock with the default TTL and holder identity', async () => {
    const { svc } = await harness()
    const r = await svc.acquire(agent(1), { repoPath: REPO, name: 'merge:main' })
    expect(r.granted).toBe(true)
    if (!r.granted) throw new Error('unreachable')
    expect(r.alreadyHeld).toBe(false)
    expect(r.lock.holder).toEqual({
      sessionId: asSessionId('sess_1'),
      issueId: 'iss_1',
      label: 'issue:#1',
      alive: false, // harness sessionAlive defaults to empty set
      workspace: null,
    })
    expect(r.lock.secondsLeft).toBe(DEFAULT_LOCK_TTL_SECONDS)
    expect(r.lock.queue).toEqual([])
  })

  it('same-session re-acquire renews (extends expiry, keeps acquired_at, reports already held)', async () => {
    const { svc, advance } = await harness()
    const first = await svc.acquire(agent(1), { repoPath: REPO, name: 'l', ttlSeconds: 60 })
    if (!first.granted) throw new Error('expected grant')
    advance(30_000)
    const again = await svc.acquire(agent(1), { repoPath: REPO, name: 'l', ttlSeconds: 60 })
    expect(again.granted).toBe(true)
    if (!again.granted) throw new Error('unreachable')
    expect(again.alreadyHeld).toBe(true)
    expect(again.lock.secondsLeft).toBe(60) // extended from NOW, not from the old expiry
    expect(again.lock.acquiredAt).toBe(first.lock.acquiredAt)
  })

  it('enqueues FIFO with 1-based positions; re-acquire while queued is idempotent', async () => {
    const { svc, advance } = await harness()
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    const q2 = await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    expect(q2).toMatchObject({ granted: false, position: 1 })
    advance(1_000)
    const q3 = await svc.acquire(agent(3), { repoPath: REPO, name: 'l' })
    expect(q3).toMatchObject({ granted: false, position: 2 })
    // waiter dedup: same session again → same position, no duplicate row
    const q2again = await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    expect(q2again).toMatchObject({ granted: false, position: 1 })
    if (q2again.granted) throw new Error('unreachable')
    expect(q2again.lock.queue).toHaveLength(2)
    expect(q2again.lock.holder.label).toBe('issue:#1')
    expect(q2again.lock.queue).toEqual([
      {
        position: 1,
        sessionId: asSessionId('sess_2'),
        issueId: asIssueId('iss_2'),
        label: 'issue:#2',
        enqueuedAt: '2026-07-13T12:00:00.000Z',
        alive: false,
        workspace: null,
      },
      {
        position: 2,
        sessionId: asSessionId('sess_3'),
        issueId: asIssueId('iss_3'),
        label: 'issue:#3',
        enqueuedAt: '2026-07-13T12:00:01.000Z',
        alive: false,
        workspace: null,
      },
    ])
  })

  it('retains queued lease metadata and updates it in place on re-acquire', async () => {
    const { svc, store, alive, advance, sendMail } = await harness()
    alive.add('sess_1').add('sess_2').add('sess_3')
    await svc.acquire(agent(1), { repoPath: REPO, name: 'test:heavy' })
    await svc.acquire(agent(2), {
      repoPath: REPO,
      name: 'test:heavy',
      ttlSeconds: 1_800,
      note: 'first request',
    })
    advance(1_000)
    await svc.acquire(agent(3), { repoPath: REPO, name: 'test:heavy' })

    const before = await store.locks.listWaiters(asRepoId('repo:/repo'), 'test:heavy')
    expect(before[0]).toMatchObject({
      sessionId: asSessionId('sess_2'),
      ttlSeconds: 1_800,
      note: 'first request',
      enqueuedAt: '2026-07-13T12:00:00.000Z',
    })

    const again = await svc.acquire(agent(2), {
      repoPath: REPO,
      name: 'test:heavy',
      ttlSeconds: 2_400,
      note: 'updated request',
    })
    expect(again).toMatchObject({ granted: false, position: 1 })
    const after = await store.locks.listWaiters(asRepoId('repo:/repo'), 'test:heavy')
    expect(after).toHaveLength(2)
    expect(after[0]).toMatchObject({
      id: before[0]?.id,
      sessionId: asSessionId('sess_2'),
      ttlSeconds: 2_400,
      note: 'updated request',
      enqueuedAt: '2026-07-13T12:00:00.000Z',
    })
    expect(after[1]?.sessionId).toBe(asSessionId('sess_3'))

    await svc.release(agent(1), { repoPath: REPO, name: 'test:heavy' })
    const granted = (await svc.status({ repoPath: REPO, name: 'test:heavy' }))[0]!
    expect(granted.holder.sessionId).toBe(asSessionId('sess_2'))
    expect(granted.note).toBe('updated request')
    expect(granted.secondsLeft).toBe(2_400)
    expect(sendMail).toHaveBeenCalledWith(
      'iss_2',
      'lock-manager',
      expect.stringContaining('TTL 40m'),
    )
  })

  it('status reports per-row liveness from sessionAlive (dead waiters stay visible until advance)', async () => {
    const { svc, alive } = await harness()
    alive.add('sess_1').add('sess_2') // sess_3 dead
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(3), { repoPath: REPO, name: 'l' })
    const status = (await svc.status({ repoPath: REPO, name: 'l' }))[0]!
    expect(status.holder).toMatchObject({ sessionId: 'sess_1', alive: true })
    expect(status.queue).toEqual([
      expect.objectContaining({ sessionId: 'sess_2', alive: true }),
      expect.objectContaining({ sessionId: 'sess_3', alive: false }),
    ])
  })

  it('refuses a sibling on the same issue that already holds or is queued; --allow-sibling opts in', async () => {
    const { svc, alive } = await harness()
    alive.add('sess_1').add('sess_1b').add('sess_2')
    const a = agent(1)
    const sibling = {
      sessionId: asSessionId('sess_1b'),
      issueId: asIssueId('iss_1'),
      label: 'issue:#1',
      workspace: null,
    }
    const otherIssue = agent(2)
    await svc.acquire(a, { repoPath: REPO, name: 'l' })
    // Same issue, different session, holder is sibling → refuse
    await expect(svc.acquire(sibling, { repoPath: REPO, name: 'l' })).rejects.toThrow(
      /sibling sess_1 \(issue:#1\) already holds.*same issue/,
    )
    // Other issue may still queue (different issue + no shared workspace)
    expect(await svc.acquire(otherIssue, { repoPath: REPO, name: 'l' })).toMatchObject({
      granted: false,
      position: 1,
    })
    // Sibling still refuses while another issue is queued
    await expect(svc.acquire(sibling, { repoPath: REPO, name: 'l' })).rejects.toThrow(
      /already holds/,
    )
    // allowSibling queues behind
    const allowed = await svc.acquire(sibling, { repoPath: REPO, name: 'l', allowSibling: true })
    expect(allowed).toMatchObject({ granted: false, position: 2 })

    // After holder releases, sibling holds; a third sibling on same issue still
    // refuses when a same-issue waiter exists.
    alive.add('sess_1c')
    await svc.release(a, { repoPath: REPO, name: 'l' }) // advances to otherIssue
    // queue was otherIssue then sibling; advance grants otherIssue, sibling remains
    const mid = (await svc.status({ repoPath: REPO, name: 'l' }))[0]!
    expect(mid.holder.sessionId).toBe('sess_2')
    expect(mid.queue.map((w) => w.sessionId)).toEqual([asSessionId('sess_1b')])
    const third = {
      sessionId: asSessionId('sess_1c'),
      issueId: asIssueId('iss_1'),
      label: 'issue:#1',
      workspace: null,
    }
    await expect(svc.acquire(third, { repoPath: REPO, name: 'l' })).rejects.toThrow(
      /sibling sess_1b \(issue:#1\) is already queued/,
    )
    expect(
      await svc.acquire(third, { repoPath: REPO, name: 'l', allowSibling: true }),
    ).toMatchObject({
      granted: false,
      position: 2,
    })
  })

  it('refuses co-located sessions that share a worktree even on different issues', async () => {
    // POD-516 incident: many issues in one checkout; issue-keyed refuse misses them.
    const wt = '/repo/.worktrees/issue-516'
    const { svc, alive, workspace } = await harness()
    alive.add('sess_516').add('sess_539').add('sess_527')
    workspace.set('sess_516', wt).set('sess_539', wt).set('sess_527', '/repo/.worktrees/issue-527')
    const on516 = {
      sessionId: asSessionId('sess_516'),
      issueId: asIssueId('iss_516'),
      label: 'issue:#516',
      workspace: wt,
    }
    const on539 = {
      sessionId: asSessionId('sess_539'),
      issueId: asIssueId('iss_539'),
      label: 'issue:#539',
      workspace: wt,
    }
    const on527 = {
      sessionId: asSessionId('sess_527'),
      issueId: asIssueId('iss_527'),
      label: 'issue:#527',
      workspace: '/repo/.worktrees/issue-527',
    }
    await svc.acquire(on516, { repoPath: REPO, name: 'test:heavy' })
    await expect(svc.acquire(on539, { repoPath: REPO, name: 'test:heavy' })).rejects.toThrow(
      /sharing this worktree/,
    )
    // Different worktree may still queue
    expect(await svc.acquire(on527, { repoPath: REPO, name: 'test:heavy' })).toMatchObject({
      granted: false,
      position: 1,
    })
    // Status surfaces the live workspace on each row
    const status = (await svc.status({ repoPath: REPO, name: 'test:heavy' }))[0]!
    expect(status.holder).toMatchObject({ sessionId: 'sess_516', workspace: wt, alive: true })
    expect(status.queue[0]).toMatchObject({
      sessionId: 'sess_527',
      workspace: '/repo/.worktrees/issue-527',
      alive: true,
    })
    // Override still works for genuine concurrent access
    expect(
      await svc.acquire(on539, { repoPath: REPO, name: 'test:heavy', allowSibling: true }),
    ).toMatchObject({ granted: false, position: 2 })
  })

  it('re-acquire while already queued is still idempotent and skips the sibling refuse', async () => {
    const { svc, alive } = await harness()
    alive.add('sess_1').add('sess_1b')
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    const sibling = {
      sessionId: asSessionId('sess_1b'),
      issueId: asIssueId('iss_1'),
      label: 'issue:#1',
      workspace: null,
    }
    const first = await svc.acquire(sibling, { repoPath: REPO, name: 'l', allowSibling: true })
    expect(first).toMatchObject({ granted: false, position: 1 })
    // Same session again — position unchanged, no error
    const again = await svc.acquire(sibling, { repoPath: REPO, name: 'l' })
    expect(again).toMatchObject({ granted: false, position: 1 })
  })

  it('same-session re-acquire renews (does not queue) — FIFO was never violated by re-hold', async () => {
    // Pin POD-527's measurement so nobody re-diagnoses renewal as queue-jumping.
    const { svc, advance } = await harness()
    const first = await svc.acquire(agent(1), { repoPath: REPO, name: 'l', ttlSeconds: 120 })
    if (!first.granted) throw new Error('expected grant')
    const acquiredAt = first.lock.acquiredAt
    advance(30_000)
    // A foreign waiter sits in the queue
    expect(await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })).toMatchObject({
      granted: false,
      position: 1,
    })
    const renewed = await svc.acquire(agent(1), { repoPath: REPO, name: 'l', ttlSeconds: 120 })
    expect(renewed).toMatchObject({ granted: true, alreadyHeld: true })
    if (!renewed.granted) throw new Error('unreachable')
    expect(renewed.lock.acquiredAt).toBe(acquiredAt)
    // Waiter is still position 1 — holder did not re-enter the queue ahead of them
    expect(renewed.lock.queue).toHaveLength(1)
    expect(renewed.lock.queue[0]?.sessionId).toBe(asSessionId('sess_2'))
  })

  it('release advances the queue FIFO and mails the new holder; non-holder release errors', async () => {
    const { svc, alive, sendMail } = await harness()
    alive.add('sess_1').add('sess_2')
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    await expect(svc.release(agent(2), { repoPath: REPO, name: 'l' })).rejects.toThrow(/not by you/)
    const r = await svc.release(agent(1), { repoPath: REPO, name: 'l' })
    expect(r.next?.label).toBe('issue:#2')
    expect(sendMail).toHaveBeenCalledWith(
      'iss_2',
      'lock-manager',
      expect.stringContaining("Lock 'l' granted to you"),
    )
    const status = await svc.status({ repoPath: REPO, name: 'l' })
    expect(status[0]?.holder.sessionId).toBe('sess_2')
    // releasing the last holder with an empty queue frees the lock
    await svc.release(agent(2), { repoPath: REPO, name: 'l' })
    expect(await svc.status({ repoPath: REPO, name: 'l' })).toEqual([])
    await expect(svc.release(agent(2), { repoPath: REPO, name: 'l' })).rejects.toThrow(/not held/)
  })

  it('release prunes waiters whose sessions are gone before granting', async () => {
    const { svc, alive, sendMail } = await harness()
    alive.add('sess_1').add('sess_3') // sess_2 is dead
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(3), { repoPath: REPO, name: 'l' })
    const r = await svc.release(agent(1), { repoPath: REPO, name: 'l' })
    expect(r.next?.label).toBe('issue:#3')
    expect(sendMail).toHaveBeenCalledTimes(1)
    const status = await svc.status({ repoPath: REPO, name: 'l' })
    expect(status[0]?.queue).toEqual([])
  })

  it('release prunes a hibernated waiter: a parked session is not a live waiter', async () => {
    // POD-3807: `sessionAlive` was `status !== 'exited'`, so a session parked
    // the previous day still won the grant, sat on the lease until it expired,
    // and re-entered the queue on the next advance — the `test:heavy` queue
    // never drained. A hibernated session does not poll, so it cannot use a
    // grant; it re-queues itself when it wakes.
    const { svc, alive, hibernated, sendMail } = await harness()
    alive.add('sess_1').add('sess_2').add('sess_3')
    hibernated.add('sess_2') // parked, not exited: still in the live map
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(3), { repoPath: REPO, name: 'l' })
    // A queued parked session reads dead, so status is not misleading about
    // who the next advance will actually grant to.
    const queued = (await svc.status({ repoPath: REPO, name: 'l' }))[0]!.queue
    expect(queued).toEqual([
      expect.objectContaining({ sessionId: 'sess_2', alive: false }),
      expect.objectContaining({ sessionId: 'sess_3', alive: true }),
    ])
    const r = await svc.release(agent(1), { repoPath: REPO, name: 'l' })
    expect(r.next?.label).toBe('issue:#3')
    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(sendMail).toHaveBeenCalledWith('iss_3', 'lock-manager', expect.any(String))
    expect((await svc.status({ repoPath: REPO, name: 'l' }))[0]?.queue).toEqual([])
  })

  it('a hibernated HOLDER keeps its lease and still reads alive (a park is not a death)', async () => {
    // The waiter rule does not travel to the holder: hibernation is an
    // intentional park and must keep the leases (see session-exit.test.ts).
    const { svc, alive, hibernated } = await harness()
    alive.add('sess_1').add('sess_2')
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    hibernated.add('sess_1')
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    const status = (await svc.status({ repoPath: REPO, name: 'l' }))[0]!
    expect(status.holder).toMatchObject({ sessionId: 'sess_1', alive: true })
    expect(status.queue).toEqual([expect.objectContaining({ sessionId: 'sess_2', position: 1 })])
  })

  it('renew extends the lease for the holder only', async () => {
    const { svc, advance } = await harness()
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l', ttlSeconds: 60 })
    advance(50_000)
    const wire = await svc.renew(agent(1), { repoPath: REPO, name: 'l', ttlSeconds: 120 })
    expect(wire.secondsLeft).toBe(120)
    await expect(svc.renew(agent(2), { repoPath: REPO, name: 'l' })).rejects.toThrow(/not by you/)
    await expect(svc.renew(agent(1), { repoPath: REPO, name: 'nope' })).rejects.toThrow(/not held/)
  })

  it('lazy expiry: an expired lease is swept on the next op, advancing the queue with mail', async () => {
    const { svc, alive, advance, sendMail } = await harness()
    alive.add('sess_1').add('sess_2')
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l', ttlSeconds: 10 })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    advance(11_000)
    const status = await svc.status({ repoPath: REPO, name: 'l' })
    expect(status[0]?.holder.label).toBe('issue:#2')
    expect(sendMail).toHaveBeenCalledWith(
      'iss_2',
      'lock-manager',
      expect.stringContaining('granted'),
    )
    // an expired lock with NO waiters just frees
    await svc.release(agent(2), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(1), { repoPath: REPO, name: 'solo', ttlSeconds: 5 })
    advance(6_000)
    expect(await svc.status({ repoPath: REPO })).toEqual([])
  })

  it('steal force-takes, logs an event, and mails the previous holder issue', async () => {
    const { svc, sendMail, appendEvent } = await harness()
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    const r = await svc.steal(agent(2), { repoPath: REPO, name: 'l' })
    expect(r.previousHolder?.label).toBe('issue:#1')
    expect(r.lock.holder.label).toBe('issue:#2')
    // the stealer's own queue entry is removed; nobody else was queued
    expect(r.lock.queue).toEqual([])
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'lock.stolen', subject: 'repo:/repo:l' }),
    )
    expect(sendMail).toHaveBeenCalledWith(
      'iss_1',
      'lock-manager',
      expect.stringContaining('stolen'),
    )
    // steal on a free lock is just an acquire
    const free = await svc.steal(agent(3), { repoPath: REPO, name: 'other' })
    expect(free.previousHolder).toBeNull()
  })

  it('releaseForSession releases held locks (advancing queues) and prunes queue entries', async () => {
    const { svc, alive, sendMail } = await harness()
    alive.add('sess_1').add('sess_2').add('sess_3')
    await svc.acquire(agent(1), { repoPath: REPO, name: 'a' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'a' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'b' })
    await svc.acquire(agent(1), { repoPath: REPO, name: 'b' }) // sess_1 queued on b
    await svc.releaseForSession(asSessionId('sess_1'))
    // a: advanced to sess_2 (mailed); b: sess_1's queue entry pruned, sess_2 still holds
    expect((await svc.status({ repoPath: REPO, name: 'a' }))[0]?.holder.sessionId).toBe('sess_2')
    expect((await svc.status({ repoPath: REPO, name: 'b' }))[0]?.queue).toEqual([])
    expect(sendMail).toHaveBeenCalledWith('iss_2', 'lock-manager', expect.stringContaining("'a'"))
  })

  it('operator (no session) can hold, renew, and queue via the sentinel', async () => {
    const { svc } = await harness()
    const r = await svc.acquire(OPERATOR, { repoPath: REPO, name: 'l' })
    expect(r.granted).toBe(true)
    const again = await svc.acquire(OPERATOR, { repoPath: REPO, name: 'l' })
    expect(again).toMatchObject({ granted: true, alreadyHeld: true })
    const r2 = await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    expect(r2).toMatchObject({ granted: false, position: 1 })
    const rel = await svc.release(OPERATOR, { repoPath: REPO, name: 'l' })
    // agent 1's session is NOT alive in this harness → pruned; lock freed
    expect(rel.next).toBeNull()

    // operator waits behind an agent and is never pruned as "session gone"
    const h2 = await harness({ alive: new Set(['sess_1']) })
    await h2.svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    const qOp = await h2.svc.acquire(OPERATOR, { repoPath: REPO, name: 'l' })
    expect(qOp).toMatchObject({ granted: false, position: 1 })
    const rel2 = await h2.svc.release(agent(1), { repoPath: REPO, name: 'l' })
    expect(rel2.next?.label).toBe('operator')
    expect(rel2.next?.sessionId).toBeNull()
  })

  it('cancel removes the caller from the wait queue; holder/non-queued cancels error', async () => {
    const { svc, alive } = await harness()
    alive.add('sess_1').add('sess_2').add('sess_3')
    await svc.acquire(agent(1), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(2), { repoPath: REPO, name: 'l' })
    await svc.acquire(agent(3), { repoPath: REPO, name: 'l' })
    await expect(svc.cancel(agent(1), { repoPath: REPO, name: 'l' })).rejects.toThrow(
      /use `release`/,
    )
    expect(await svc.cancel(agent(2), { repoPath: REPO, name: 'l' })).toEqual({ cancelled: true })
    await expect(svc.cancel(agent(2), { repoPath: REPO, name: 'l' })).rejects.toThrow(/not queued/)
    // FIFO integrity: sess_3 is now first in line
    const r = await svc.release(agent(1), { repoPath: REPO, name: 'l' })
    expect(r.next?.label).toBe('issue:#3')
  })

  it('locks are scoped by repo_id: the same name in another repo is independent', async () => {
    const { svc } = await harness()
    await svc.acquire(agent(1), { repoPath: '/repo-a', name: 'merge:main' })
    const other = await svc.acquire(agent(2), { repoPath: '/repo-b', name: 'merge:main' })
    expect(other.granted).toBe(true)
  })
})

describe('lock mail and audit rows share the lease transaction', () => {
  async function harnessWithStoreMail(defer = false) {
    const h = await harness()
    let next = 0
    const pending: Promise<void>[] = []
    const send = async (issueId: string, from: string, body: string) => {
      await h.store.transact(async () => {
        await h.store.messages.addMessage(
          fixtureWriteScope(),
          message('a', {
            id: `lock-mail-${++next}`,
            fromKind: 'system',
            fromName: from,
            toKind: 'issue',
            toId: issueId,
            body,
          }),
        )
      })
    }
    const append = async (event: Parameters<typeof h.store.events.appendEvent>[0]) => {
      await h.store.events.appendEvent(event)
    }
    h.sendMail.mockImplementation(async (issueId, from, body) => {
      if (defer)
        afterCommit(() => {
          const task = send(issueId, from, body)
          pending.push(task)
          return task
        }, 'test-old-lock-mail')
      else await send(issueId, from, body)
    })
    h.appendEvent.mockImplementation(async (event) => {
      if (defer)
        afterCommit(() => {
          const task = append(event)
          pending.push(task)
          return task
        }, 'test-old-lock-audit')
      else await append(event)
    })
    h.alive.add('sess_1').add('sess_2').add('sess_3')
    return {
      ...h,
      flushed: async () => {
        await Promise.all(pending)
      },
    }
  }
  const mailTo = async (h: Awaited<ReturnType<typeof harness>>, n: number) =>
    await h.store.messages.listMessagesFor({ kind: 'issue', id: agent(n).issueId })

  it.each([false, true])('grant mail is written with the lease (rollback=%s)', async (rollback) => {
    const h = await harnessWithStoreMail()
    await h.svc.acquire(agent(1), { repoPath: REPO, name: 'lease' })
    await h.svc.acquire(agent(2), { repoPath: REPO, name: 'lease' })
    const write = h.store.transact(async () => {
      await h.svc.release(agent(1), { repoPath: REPO, name: 'lease' })
      expect(await mailTo(h, 2)).toMatchObject([
        { body: expect.stringContaining('granted to you') },
      ])
      // A further write proves every nested transaction has closed.
      await h.store.locks.renewLock(
        asRepoId('repo:/repo'),
        'lease',
        agent(2).sessionId,
        '2026-07-13T12:05:00.000Z',
      )
      if (rollback) throw new Error('roll back grant')
    })
    if (rollback) await expect(write).rejects.toThrow('roll back grant')
    else await write
    expect((await h.store.locks.getLock(asRepoId('repo:/repo'), 'lease'))?.holderSessionId).toBe(
      agent(rollback ? 1 : 2).sessionId,
    )
    expect(await mailTo(h, 2)).toHaveLength(rollback ? 0 : 1)
  })

  it.each([
    false,
    true,
  ])('steal mail and audit are written with the lease (rollback=%s)', async (rollback) => {
    const h = await harnessWithStoreMail()
    await h.svc.acquire(agent(1), { repoPath: REPO, name: 'lease' })
    const events = () => h.store.events.listEventsSince(0, { kinds: ['lock.stolen'] })
    const write = h.store.transact(async () => {
      await h.svc.steal(agent(2), { repoPath: REPO, name: 'lease' })
      expect(await mailTo(h, 1)).toMatchObject([
        { body: "Lock 'lease' was stolen from you by issue:#2." },
      ])
      expect(await events()).toHaveLength(1)
      await h.store.locks.renewLock(
        asRepoId('repo:/repo'),
        'lease',
        agent(2).sessionId,
        '2026-07-13T12:05:00.000Z',
      )
      if (rollback) throw new Error('roll back steal')
    })
    if (rollback) await expect(write).rejects.toThrow('roll back steal')
    else await write
    expect((await h.store.locks.getLock(asRepoId('repo:/repo'), 'lease'))?.holderSessionId).toBe(
      agent(rollback ? 1 : 2).sessionId,
    )
    expect(await mailTo(h, 1)).toHaveLength(rollback ? 0 : 1)
    expect(await events()).toHaveLength(rollback ? 0 : 1)
  })

  it.each([
    'acquire',
    'release',
    'renew',
    'status',
    'steal',
    'cancel',
    'releaseForSession',
  ] as const)('%s completes after an expired lease grants a waiter', async (op) => {
    const h = await harnessWithStoreMail()
    await h.svc.acquire(agent(1), { repoPath: REPO, name: 'expired', ttlSeconds: 1 })
    await h.svc.acquire(agent(2), { repoPath: REPO, name: 'expired' })
    if (op === 'cancel') await h.svc.acquire(agent(1), { repoPath: REPO, name: 'other' })
    await h.svc.acquire(agent(3), { repoPath: REPO, name: 'other' })
    h.advance(1_001)
    if (op === 'status') await h.svc.status({ repoPath: REPO })
    else if (op === 'releaseForSession') await h.svc.releaseForSession(agent(1).sessionId)
    else await h.svc[op](agent(3), { repoPath: REPO, name: 'other' })
    expect(await mailTo(h, 2)).toHaveLength(1)
    expect((await h.store.locks.getLock(asRepoId('repo:/repo'), 'expired'))?.holderSessionId).toBe(
      agent(2).sessionId,
    )
  })

  it.each([
    'grant',
    'steal',
  ] as const)('%s uses no more statements than deferred row writes', async (op) => {
    const measure = async (defer: boolean) => {
      const h = await harnessWithStoreMail(defer)
      await h.svc.acquire(agent(1), { repoPath: REPO, name: 'lease' })
      if (op === 'grant') await h.svc.acquire(agent(2), { repoPath: REPO, name: 'lease' })
      const tally = await countStatements(h.store, async () => {
        if (op === 'grant') await h.svc.release(agent(1), { repoPath: REPO, name: 'lease' })
        else await h.svc.steal(agent(2), { repoPath: REPO, name: 'lease' })
        await h.flushed()
      })
      expect(await mailTo(h, op === 'grant' ? 2 : 1)).toHaveLength(1)
      return tally.statements
    }
    expect(await measure(false)).toBeLessThanOrEqual(await measure(true))
  })
})

it.each([
  ['/repo/', '/repo'],
  ['C:\\repo\\', 'c:/REPO'],
])('machine paths: lock co-location key for %s', (a, b) => {
  expect(normalizeWorkspace(a)).toBe(normalizeWorkspace(b))
})
