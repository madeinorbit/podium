import { messageTestWriter, messageTestWriters } from '../../test-support/message-writer'

// Spawn-on-wake wiring (#237): the makeSpawnOnWake
// adapter over the real session-spawn machinery — issue resolution, cwd
// choice, provenance stamping — plus the end-to-end wake→spawn→first-prompt
// path through MessageDeliveryService and the parent clamp it unlocks.

import type { SessionMeta } from '@podium/model'
import { asIssueId, asSessionId, asUserId, firstAdminMemberId, type SessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { isMemberCwd, sessionsForIssue } from '../../issue-util'
import { openTestStore } from '../../test-support/open-test-store'
import { metasAsFacts } from '../../test-support/session-facts'
import type { IssueService } from '../issues/service'
import { type MessageDeliveryDeps, MessageDeliveryService } from './service'
import { makeSpawnOnWake, spawnedByForMessage } from './spawn'

const ISSUE = {
  id: 'iss_a',
  seq: 228,
  worktreePath: '/wt/a',
  repoPath: '/repo',
  defaultAgent: 'claude-code',
  defaultModel: 'auto',
  defaultEffort: 'auto',
  ownerUserId: firstAdminMemberId(),
}

function fakeIssues(over?: Partial<typeof ISSUE>) {
  const issue = { ...ISSUE, ...over }
  return {
    reports: {
      resolveRef: (ref: string) => {
        if (ref === issue.id || ref === `#${issue.seq}`) return issue.id
        throw new Error(`unknown ref ${ref}`)
      },
      get: (id: string) => (id === issue.id ? issue : undefined),
      getMeta: (id: string) => (id === issue.id ? issue : undefined),
      has: (id: string) => id === issue.id,
      ownedTarget: () => undefined,
      niceRef: (r: { seq: number }) => `#${r.seq}`,
    },
    hierarchy: {
      ancestorIds: () => [],
    },
  } as unknown as IssueService
}

function row(over: Record<string, unknown>) {
  return {
    id: 'msg_1',
    threadId: 'msg_1',
    inReplyTo: null,
    fromKind: 'agent',
    fromSession: null,
    fromIssue: null,
    toKind: 'issue',
    toId: ISSUE.id,
    kind: 'message',
    urgency: 'fyi',
    lifecycle: 'wake',
    body: 'b',
    expiresAt: null,
    createdAt: 't',
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
    // biome-ignore lint/suspicious/noExplicitAny: test literal
    ...over,
  } as any
}

describe('makeSpawnOnWake', () => {
  it('spawns on the issue worktree via createSession with issue defaults + parent provenance', async () => {
    const calls: Record<string, unknown>[] = []
    const seam = makeSpawnOnWake({
      issues: fakeIssues({ machineId: 'm1' } as Partial<typeof ISSUE>),
      createSession: (i) => {
        calls.push(i)
        return { sessionId: asSessionId('child1') }
      },
    })
    const r = await seam.spawn({
      issueId: asIssueId(ISSUE.id),
      message: row({ fromKind: 'agent', fromSession: 'sParent' }),
    })
    expect(r).toEqual({ ok: true, sessionId: asSessionId('child1') })
    expect(calls[0]).toMatchObject({
      cwd: '/wt/a',
      agentKind: 'claude-code',
      issueId: ISSUE.id,
      spawnedBy: 'session:sParent',
      machineId: 'm1',
    })
  })

  it('falls back to the repo root for an unstarted issue; never starts the issue itself', async () => {
    const calls: Record<string, unknown>[] = []
    const seam = makeSpawnOnWake({
      issues: fakeIssues({ worktreePath: null } as unknown as Partial<typeof ISSUE>),
      createSession: (i) => {
        calls.push(i)
        return { sessionId: asSessionId('c') }
      },
    })
    expect((await seam.spawn({ issueId: asIssueId(ISSUE.id), message: row({}) })).ok).toBe(true)
    expect(calls[0]!.cwd).toBe('/repo')
  })

  it('fails soft on a missing/unknown issue and on a throwing spawn', async () => {
    const seam = makeSpawnOnWake({
      issues: fakeIssues(),
      createSession: () => {
        throw new Error('daemon offline')
      },
    })
    expect((await seam.spawn({ issueId: null, message: row({}) })).ok).toBe(false)
    expect((await seam.spawn({ issueId: asIssueId('iss_nope'), message: row({}) })).ok).toBe(false)
    expect(await seam.spawn({ issueId: asIssueId(ISSUE.id), message: row({}) })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(
        /^The server could not complete this request; the server log has the details \(reference: [0-9a-f-]{36}\)/,
      ),
    })
  })

  it('a woken session acts for the human whose mail woke it, not the task owner (POD-6286)', async () => {
    const bob = asUserId('mem_bob')
    const owners: unknown[] = []
    const seam = makeSpawnOnWake({
      issues: fakeIssues(),
      createSession: (i) => {
        owners.push(i.ownerUserId)
        return { sessionId: asSessionId('woken') }
      },
    })
    // Bob's agent mails Alice's task (its owner is the first admin, Alice).
    await seam.spawn({
      issueId: asIssueId(ISSUE.id),
      message: row({
        fromKind: 'agent',
        fromSession: 'sBob',
        attribution: { actor: { kind: 'agent', id: 'sBob' }, onBehalfOf: bob },
      }),
    })
    // A server job's mail has no human: the task's owner is the one left.
    await seam.spawn({
      issueId: asIssueId(ISSUE.id),
      message: row({
        fromKind: 'system',
        attribution: { actor: { kind: 'system', job: 'steward' }, onBehalfOf: null },
      }),
    })
    expect(owners).toEqual([bob, ISSUE.ownerUserId])
  })

  it('spawnedByForMessage maps every principal to an existing provenance shape', () => {
    expect(spawnedByForMessage(row({ fromKind: 'operator' }))).toBe('user')
    expect(spawnedByForMessage(row({ fromKind: 'superagent' }))).toBe('superagent')
    expect(spawnedByForMessage(row({ fromKind: 'system' }))).toBe('system')
    expect(spawnedByForMessage(row({ fromKind: 'agent', fromIssue: 'iss_b' }))).toBe('issue:iss_b')
  })
})

describe('wake → spawn → first prompt (service integration)', () => {
  async function harness() {
    const store = await openTestStore(':memory:')
    const sessions: SessionMeta[] = []
    const queued: { sessionId: SessionId; text: string }[] = []
    const interrupted: { sessionId: SessionId; text: string }[] = []
    const deps: MessageDeliveryDeps = {
      writers: messageTestWriters(store),
      soleActiveMember: async () => (await store.users.soleActiveMember())?.id as never,
      legacyRowOwner: () => firstAdminMemberId(store),
      messages: store.messages,
      notificationFacts: store.notificationFacts,
      events: store.events,
      transact: store.transact.bind(store),
      issues: fakeIssues(),
      sessions: {
        readSessionFactsByIssue: async (worktreePath, issueId) =>
          sessionsForIssue(worktreePath, metasAsFacts(sessions), issueId),
        readSessionFactsByWorktree: async (worktreePath) =>
          worktreePath
            ? metasAsFacts(sessions).filter((s) => isMemberCwd(worktreePath, s.cwd))
            : [],
        sessionById: async (sessionId) => sessions.find((s) => s.sessionId === sessionId),
        listSessionsForIssue: async (worktreePath, issueId) =>
          sessionsForIssue(worktreePath, sessions, issueId),
        sendText: async () => ({ ok: true }),
        queueText: async (i) => {
          queued.push(i)
          return { ok: true, queued: true }
        },
        interruptText: async (i) => {
          interrupted.push(i)
          return { ok: true, queued: true }
        },
      },
      spawnOnWake: makeSpawnOnWake({
        issues: fakeIssues(),
        createSession: (i) => {
          // The real createSession registers the session; mirror that so
          // follow-up sends resolve the child.
          sessions.push({
            sessionId: asSessionId('child1'),
            cwd: i.cwd,
            agentKind: 'claude-code',
            status: 'live',
            createdAt: 't',
            agentState: { phase: 'working', since: 't', nativeSubagentCount: 0 },
            spawnedBy: i.spawnedBy,
            issueId: i.issueId,
          } as SessionMeta)
          return { sessionId: asSessionId('child1') }
        },
      }),
      now: () => '2026-07-13T00:00:00.000Z',
    }
    return { svc: new MessageDeliveryService(deps), queued, interrupted, sessions }
  }

  it('a wake to an empty issue spawns a fresh agent and the message is its first prompt', async () => {
    const { svc, queued } = await harness()
    const r = await svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('sParent'), issueId: asIssueId('iss_b') },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'get going', lifecycle: 'wake' },
    )
    // Enqueued to the fresh agent's boot queue; queued until it drains + echoes.
    expect(r.message.deliveryStatus).toBe('dispatched')
    expect(r.disposition).toBe('spawning')
    expect(r.message.deliveredTo).toBe('child1')
    expect(queued).toHaveLength(1)
    expect(queued[0]!.sessionId).toBe('child1')
    expect(queued[0]!.text).toContain('get going')
  })

  it('the spawn unlocks parent-grade clamps: the waker may interrupt its child', async () => {
    const { svc, interrupted } = await harness()
    await svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('sParent'), issueId: asIssueId('iss_b') },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'go', lifecycle: 'wake' },
    )
    const r = await svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('sParent'), issueId: asIssueId('iss_b') },
      { to: { kind: 'session', id: 'child1' }, body: 'stop!', urgency: 'interrupt' },
    )
    expect(r.message.urgency).toBe('interrupt') // not clamped to next-turn
    expect(r.message.clampedFrom).toBeNull()
    expect(interrupted).toHaveLength(1)
    // A PEER (not the parent) is still clamped.
    const peer = await svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('sOther'), issueId: asIssueId('iss_b') },
      { to: { kind: 'session', id: 'child1' }, body: 'hey', urgency: 'interrupt' },
    )
    expect(peer.message.urgency).toBe('next-turn')
  })
})
