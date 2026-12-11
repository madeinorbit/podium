// Read toolkit tier 1 (#237): status shape (no transcript text), issue-ref target
// resolution and the per-read event log. Tiers 2 and 3, the transcript's read and recap,
// are `transcript-reads.test.ts`.

import { asRepoId, asSessionId, type SessionMeta, type SessionMetaInput } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { sessionReadPorts } from '../../test-support/session-facts'
import type { IssueService } from '../issues/service'
import type { MessageDeliveryService } from '../messages/service'
import { SessionReadToolkit } from './read-toolkit'
import { readSessionRefs } from './refs'

function session(
  // `contextUsagePercent` is a live reading (POD-6764): a fact of the running
  // session, which the fixture's facts read, never a record field.
  over: Partial<SessionMetaInput> & {
    displayRef?: string
    machineName?: string
    contextUsagePercent?: number
  },
): SessionMeta {
  return {
    sessionId: asSessionId('s1'),
    cwd: '/wt/a',
    agentKind: 'claude-code',
    status: 'live',
    createdAt: 't',
    machineId: 'm1',
    agentState: { phase: 'working', since: 't', nativeSubagentCount: 0 },
    ...over,
  } as SessionMeta
}

const ISSUE = {
  id: 'iss_a',
  seq: 228,
  stage: 'in_progress',
  title: 'The issue',
  worktreePath: '/wt/a',
  panel: { todos: [{ text: 'a', done: false }], artifacts: [], deferred: [] },
}

function harness(opts?: {
  sessions?: SessionMeta[]
  hidden?: Set<string>
  closedReason?: string
  offline?: ReadonlySet<string>
}) {
  const events: { kind: string; subject: string; payload: unknown }[] = []
  const repoOps: string[] = []
  const all = (): SessionMeta[] => opts?.sessions ?? [session({ issueId: ISSUE.id })]
  const boundIssue = {
    ...ISSUE,
    ...(opts?.closedReason ? { stage: 'done', closedReason: opts.closedReason } : {}),
  }
  const sourceRepo = asRepoId('repo:birth')
  const refSource = {
    issues: {
      getIssues: async (ids: readonly string[]) =>
        new Map(
          ids
            .filter((id) => id === 'iss_birth')
            .map((id) => [id, { id, seq: 529, repoId: sourceRepo }]),
        ),
    },
    repos: { prefixForRepoId: async () => 'POD' },
  } as unknown as Parameters<typeof readSessionRefs>[0]
  const toolkit = new SessionReadToolkit({
    ...sessionReadPorts(() => all()),
    sessionById: async (sessionId) =>
      all().find((s) => s.sessionId === sessionId && !opts?.hidden?.has(s.sessionId)),
    sessionsById: async (sessionIds) => {
      const wanted = new Set(sessionIds)
      return all().filter((s) => wanted.has(s.sessionId) && !opts?.hidden?.has(s.sessionId))
    },
    sessionRefs: async (sessions) => await readSessionRefs(refSource, sessions),
    machineName: async () => 'buildbox',
    connectedMachines: async () =>
      new Set(
        all().flatMap((s) =>
          s.machineId && !opts?.offline?.has(s.machineId) ? [s.machineId] : [],
        ),
      ),
    issues: {
      reports: {
        resolveRef: (ref: string) => {
          if (ref === '#228' || ref === '228' || ref === ISSUE.id) return ISSUE.id
          throw new Error(`unknown ref ${ref}`)
        },
        getMeta: (id: string) => (id === ISSUE.id ? boundIssue : undefined),
        get: (id: string) => (id === ISSUE.id ? boundIssue : undefined),
        issueForCwd: () => null,
      },
    } as unknown as IssueService,
    messages: {
      deliveredUnacked: () => [{ id: 'm1' }, { id: 'm2' }],
    } as unknown as MessageDeliveryService,
    events: {
      appendEvent: async (e) => {
        events.push({ kind: e.kind, subject: e.subject, payload: e.payload })
        return 1
      },
    },
    readRepo: async (op) => {
      repoOps.push(op)
      return op === 'log'
        ? { ok: true, output: 'c1 one\nc2 two\nc3\nc4\nc5\nc6\nc7' }
        : { ok: true, output: '## branch\n M a.ts\n?? b.ts' }
    },
    now: () => 't0',
  })
  return { toolkit, events, repoOps }
}

describe('session status (tier 1)', () => {
  it('shows a running session as reconnecting while this server has no daemon link to its machine (ADR 12 D1)', async () => {
    const child = session({ sessionId: asSessionId('child1'), spawnedBy: 'session:s1' })
    const parked = session({ sessionId: asSessionId('s2'), status: 'hibernated' })
    const sessions = [session({ issueId: ISSUE.id }), child, parked]
    const offline = harness({ sessions, offline: new Set(['m1']) })
    const s = await offline.toolkit.status('s1', 'operator')
    expect(s.status).toBe('reconnecting')
    expect(s.subagents.map((c) => c.status)).toEqual(['reconnecting'])
    // A parked session is not running, so it does not reconnect.
    expect((await offline.toolkit.status('s2', 'operator')).status).toBe('hibernated')
    const online = harness({ sessions })
    expect((await online.toolkit.status('s1', 'operator')).status).toBe('live')
  })
  it.each([
    'done',
    'cancelled',
    'duplicate',
    'superseded',
    'wontfix',
  ])('preserves the bound task closing reason %s', async (closedReason) => {
    const { toolkit } = harness({ closedReason })
    const status = await toolkit.status('s1', 'operator')
    expect(status.issue).toMatchObject({ stage: 'done', closedReason })
  })
  it('returns phase, issue stage/todos, ≤5 commits, files, unacked count — no transcript', async () => {
    const { toolkit, events } = harness({
      sessions: [
        session({
          issueId: ISSUE.id,
          machineName: 'stale-buildbox',
          model: 'requested-model',
          observedModel: 'claude-opus-4-8',
          effort: 'medium',
          observedEffort: 'high',
          contextUsagePercent: 22.3,
          accountId: 'native:claude-code',
          driverId: 'claude-pty',
          requestedDriverId: 'opencode-server',
          draftUpdatedAt: '2026-07-17T20:00:00.000Z',
          agentState: {
            phase: 'working',
            since: 't',
            nativeSubagentCount: 2,
            nativeSubagents: [{ id: 'native-1', type: 'Explore' }],
          },
        }),
        session({
          sessionId: 'child1',
          agentKind: 'codex',
          spawnedBy: 'session:s1',
          observedModel: 'gpt-5.7',
          observedEffort: 'high',
          contextUsagePercent: 10,
        }),
      ],
    })
    const s = await toolkit.status('s1', 'operator')
    expect(s).toMatchObject({
      sessionId: asSessionId('s1'),
      harness: 'claude-code',
      driverId: 'claude-pty',
      requestedDriverId: 'opencode-server',
      phase: 'working',
      machine: 'buildbox',
      model: 'claude-opus-4-8',
      contextUsagePercent: 22.3,
      nativeSubagents: [{ id: 'native-1', type: 'Explore' }],
      subagents: [
        expect.objectContaining({ sessionId: 'child1', harness: 'codex', model: 'gpt-5.7' }),
      ],
      effort: 'high',
      account: 'native:claude-code',
      draft: true,
      nativeSubagentCount: 2,
      error: null,
      issue: { seq: 228, stage: 'in_progress', todos: ['[ ] a'] },
      unackedMessages: 2,
    })
    expect(s.commits).toHaveLength(5)
    expect(s.files).toEqual(['## branch', ' M a.ts', '?? b.ts'])
    expect(JSON.stringify(s)).not.toContain('transcript')
    expect(events).toEqual([
      { kind: 'session.status_read', subject: 's1', payload: { reader: 'operator' } },
    ])
  })

  it('reports needs_user as blocked and includes errored details only for errors', async () => {
    const blocked = harness({
      sessions: [
        session({
          agentState: {
            phase: 'needs_user',
            since: 't',
            nativeSubagentCount: 1,
            need: { kind: 'question' },
          },
        }),
      ],
    })
    expect(await blocked.toolkit.status('s1', 'operator')).toMatchObject({
      phase: 'blocked',
      error: null,
      nativeSubagentCount: 1,
    })

    const errored = harness({
      sessions: [
        session({
          agentState: {
            phase: 'errored',
            since: 't',
            nativeSubagentCount: 0,
            error: { class: 'rate_limit', retryable: true },
          },
        }),
      ],
    })
    expect(await errored.toolkit.status('s1', 'operator')).toMatchObject({
      phase: 'errored',
      error: { class: 'rate_limit', retryable: true },
    })
  })

  it('resolves an issue ref to its best member session', async () => {
    const { toolkit } = harness()
    const s = await toolkit.status('#228', 'operator')
    expect(s.sessionId).toBe('s1')
    await expect(toolkit.status('#999', 'operator')).rejects.toThrow(/no session found/)
  })

  it('resolves a permanent session birth ref before treating it as an issue ref', async () => {
    const birthRef = 'POD-529-A'
    const { toolkit } = harness({
      sessions: [
        // The source row supplies seq 529 and repo:birth's current prefix.
        // The wired label is deliberately stale.
        session({
          sessionId: asSessionId('dc9086cd-8bc9-4eb5-b1da-83094fafa7e4'),
          displayRef: 'OLD-529-A',
          refIssueId: 'iss_birth',
          refLetter: 'A',
        }),
      ],
    })
    const s = await toolkit.status(birthRef, 'operator')
    expect(s.sessionId).toBe('dc9086cd-8bc9-4eb5-b1da-83094fafa7e4')
  })

  it('subagent status and typed refs share source labels with the legacy field absent or stale', async () => {
    const child = session({
      sessionId: 'child',
      spawnedBy: 'session:s1',
      refIssueId: 'iss_birth',
      refLetter: 'A',
    })
    for (const displayRef of [undefined, 'OLD-529-A']) {
      const { toolkit } = harness({ sessions: [session({}), session({ ...child, displayRef })] })
      expect((await toolkit.status('s1', 'operator')).subagents).toEqual([
        expect.objectContaining({ sessionId: 'child', displayRef: 'POD-529-A' }),
      ])
      expect(await toolkit.resolveIdentifier('  POD-529-A  ')).toEqual({
        kind: 'session',
        sessionId: 'child',
      })
      expect(await toolkit.resolveIdentifier('OLD-529-A')).toEqual({ kind: 'absent' })
    }
  })

  it('source refs preserve invisible ancestors and invisible typed-ref candidates', async () => {
    const { toolkit } = harness({
      sessions: [
        session({}),
        session({
          sessionId: 'hidden',
          spawnedBy: 'session:s1',
          refIssueId: 'iss_birth',
          refLetter: 'A',
        }),
        session({
          sessionId: 'grandchild',
          spawnedBy: 'session:hidden',
          refIssueId: 'iss_birth',
          refLetter: 'B',
        }),
      ],
      hidden: new Set(['hidden']),
    })
    expect((await toolkit.status('s1', 'operator')).subagents).toEqual([])
    expect(await toolkit.resolveIdentifier('POD-529-A')).toEqual({ kind: 'absent' })
    expect(await toolkit.resolveIdentifier('POD-529-B')).toEqual({
      kind: 'session',
      sessionId: 'grandchild',
    })
  })

  it('resolves an 8-char id prefix like the full uuid (POD-4536)', async () => {
    const full = 'e10d1055-e770-44a6-bfd4-993c4867297d'
    const { toolkit } = harness({
      sessions: [session({ sessionId: asSessionId(full), issueId: ISSUE.id })],
    })
    const byFull = await toolkit.status(full, 'operator')
    const byPrefix = await toolkit.status(full.slice(0, 8), 'operator')
    expect(byFull.sessionId).toBe(full)
    expect(byPrefix.sessionId).toBe(full)
    expect(byPrefix.sessionId).toBe(byFull.sessionId)
  })

  it('refuses an ambiguous prefix naming the candidates (POD-4536)', async () => {
    const a = 'aaaaaaaa-1111-4111-8111-111111111111'
    const b = 'aaaaaaaa-2222-4222-8222-222222222222'
    const { toolkit } = harness({
      sessions: [session({ sessionId: asSessionId(a) }), session({ sessionId: asSessionId(b) })],
    })
    await expect(toolkit.status('aaaaaaaa', 'operator')).rejects.toThrow(/ambiguous/)
    await expect(toolkit.status('aaaaaaaa', 'operator')).rejects.toThrow(a)
    await expect(toolkit.status('aaaaaaaa', 'operator')).rejects.toThrow(b)
    // Still not-found for a prefix matching nothing — distinct from ambiguous.
    await expect(toolkit.status('bbbbbbbb', 'operator')).rejects.toThrow(/no session found/)
  })
})

/**
 * THE LINK RESOLVER (POD-4637). A web pane link and a phone session route ask
 * the server what a short id names, through the SAME rule `podium session
 * status` uses — never a client-side prefix matcher. The answer is structured
 * so a client can say "ambiguous" or "not found" instead of "not here yet".
 */
describe('session identifier resolution for links', () => {
  const a = 'aaaaaaaa-1111-4111-8111-111111111111'
  const b = 'aaaaaaaa-2222-4222-8222-222222222222'
  const c = '214a3887-6146-4a1d-9c3e-0123456789ab'

  it('resolves an unambiguous prefix to the full id', async () => {
    const { toolkit } = harness({
      sessions: [session({ sessionId: asSessionId(a) }), session({ sessionId: asSessionId(c) })],
    })
    expect(await toolkit.resolveIdentifier('214a3887')).toEqual({ kind: 'session', sessionId: c })
    expect(await toolkit.resolveIdentifier('214a')).toEqual({ kind: 'session', sessionId: c })
    expect(await toolkit.resolveIdentifier(c)).toEqual({ kind: 'session', sessionId: c })
  })

  it('answers ambiguous with the candidates and the CLI message', async () => {
    const { toolkit } = harness({
      sessions: [session({ sessionId: asSessionId(a) }), session({ sessionId: asSessionId(b) })],
    })
    const res = await toolkit.resolveIdentifier('aaaaaaaa')
    expect(res).toEqual({
      kind: 'ambiguous',
      prefix: 'aaaaaaaa',
      candidates: [a, b],
      message: `ambiguous session id prefix 'aaaaaaaa' matches 2 sessions: ${a}, ${b}`,
    })
  })

  it('answers absent for a prefix naming nothing', async () => {
    const { toolkit } = harness({ sessions: [session({ sessionId: asSessionId(a) })] })
    expect(await toolkit.resolveIdentifier('bbbb')).toEqual({ kind: 'absent' })
  })

  it('resolves a permanent birth ref too', async () => {
    const { toolkit } = harness({
      sessions: [
        session({
          sessionId: asSessionId(c),
          displayRef: 'POD-529-A',
          refIssueId: 'iss_birth',
          refLetter: 'A',
        }),
      ],
    })
    expect(await toolkit.resolveIdentifier('POD-529-A')).toEqual({ kind: 'session', sessionId: c })
  })

  it('does not resolve an issue ref: a session link names a session', async () => {
    const { toolkit } = harness()
    expect(await toolkit.resolveIdentifier('#228')).toEqual({ kind: 'absent' })
  })
})

/**
 * THE THIRD ARM OF THE MODEL READ (POD-3081).
 *
 * `status` answers with ONE model, so it answers the question it is asked —
 * WHAT IS ANSWERING — and the observation keeps precedence. The runtime request
 * sits between the observation and the launch value, and it earns its place in
 * exactly one window: a session reconfigured before anything was ever observed,
 * where the launch value would otherwise name a model nobody is on.
 */
describe('the runtime-requested model (tier 1)', () => {
  it('prefers the runtime request over the LAUNCH value when nothing is observed yet', async () => {
    const { toolkit } = harness({
      sessions: [
        session({
          issueId: ISSUE.id,
          model: 'gpt-5-codex',
          effort: 'medium',
          requestedModel: 'gpt-5.1-codex-max',
          requestedEffort: 'high',
        }),
      ],
    })

    expect(await toolkit.status('s1', 'operator')).toMatchObject({
      model: 'gpt-5.1-codex-max',
      effort: 'high',
    })
  })

  it('still lets the OBSERVATION win, because that is what is answering', async () => {
    const { toolkit } = harness({
      sessions: [
        session({
          issueId: ISSUE.id,
          model: 'gpt-5-codex',
          requestedModel: 'gpt-5.1-codex-max',
          observedModel: 'gpt-5-codex',
        }),
      ],
    })

    /**
     * NOT AN OVERSIGHT. `configure` is `next-turn` on every headless driver, so
     * a session mid-turn genuinely IS still on the old model; answering with the
     * new one would be the change-looks-applied misreport. `SessionMeta` carries
     * both halves for a consumer that wants to show the difference.
     */
    expect(await toolkit.status('s1', 'operator')).toMatchObject({ model: 'gpt-5-codex' })
  })

  it('changes nothing for a session nobody has reconfigured', async () => {
    const { toolkit } = harness({
      sessions: [session({ issueId: ISSUE.id, model: 'gpt-5-codex', effort: 'medium' })],
    })

    // The arm is ADDITIVE: absent `requestedModel` must read exactly as before.
    expect(await toolkit.status('s1', 'operator')).toMatchObject({
      model: 'gpt-5-codex',
      effort: 'medium',
    })
  })
})
