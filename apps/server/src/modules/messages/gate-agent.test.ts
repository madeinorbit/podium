import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { fixtureNow } from '../../test-support/agent-state-body'
import { messageTestWriter, messageTestWriters } from '../../test-support/message-writer'
// Cross-harness subagent spawn + bounded await (#237): gate authz ordering, deliberate-only issue creation, #285
// pass-through metadata, parent provenance, and the never-hangs await contract.

import type { AgentState, SessionMeta, SessionMetaInput } from '@podium/model'
import {
  asCredentialId,
  asIssueId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import { COORDINATION_RULE } from '@podium/protocol'
import { MutationLedger } from '@podium/sync'
import { describe, expect, it, vi } from 'vitest'
import type { Capability } from '../../issue-authz'
import { isMemberCwd, sessionsForIssue } from '../../issue-util'
import type { SessionStore } from '../../store'
import { permissiveFixturePrincipalAsync } from '../../test-support/capabilities'
import { openTestStore } from '../../test-support/open-test-store'
import { metasAsFacts } from '../../test-support/session-facts'
import { ConcertmasterRefusal, ConcertmasterService } from '../concertmaster/service'
import type { IssueService } from '../issues/service'
import { SPAWN_BUDGET_PER_DAY } from './brakes'
import { MessageGate, type MessageGateDeps } from './gate'
import { MailRefusal } from './refusal'
import { type MessageDeliveryDeps, MessageDeliveryService } from './service'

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
const SENDER_ISSUE = { ...ISSUE, id: 'iss_b', seq: 212, worktreePath: '/wt/b' }

function fakeIssues(
  created: Record<string, unknown>[] = [],
  /** Per-test overrides on the primary issue — e.g. homing it on a machine
   *  (POD-1386/POD-1424). Applied to a COPY so one test cannot leak into the next. */
  issueOverrides: Record<string, unknown> = {},
) {
  const byId = new Map<string, Record<string, unknown>>([
    [ISSUE.id, { ...ISSUE, ...issueOverrides }],
    [SENDER_ISSUE.id, SENDER_ISSUE],
  ])
  return {
    reports: {
      resolveRef: (ref: string) => {
        if (byId.has(ref)) return ref
        if (ref === `#${ISSUE.seq}`) return ISSUE.id
        throw new Error(`unknown ref ${ref}`)
      },
      get: (id: string) => byId.get(id),
      getMeta: (id: string) => byId.get(id),
      niceRef: (row: { seq: number }) => `#${row.seq}`,
      has: (id: string) => byId.has(id),
      ownedTarget: (id: string) => {
        const row = byId.get(id)
        return row
          ? { kind: 'issue', id, owner: row.ownerUserId ?? firstAdminMemberId() }
          : undefined
      },
    },
    hierarchy: {
      ancestorIds: () => [],
    },
    crud: {
      create: (input: Record<string, unknown>) => {
        created.push(input)
        const id = 'iss_new'
        byId.set(id, { ...ISSUE, id, seq: 300, worktreePath: null })
        return byId.get(id)
      },
    },
  } as unknown as IssueService
}

const OPERATOR: Capability = {
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
  role: 'admin',
  scope: { kind: 'all' },
  actorUser: firstAdminMemberId(),
  onBehalfOf: firstAdminMemberId(),
}
const PARENT: Capability = {
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
  role: 'worker',
  scope: { kind: 'subtree', rootId: asIssueId(SENDER_ISSUE.id) },
  actorSessionId: asSessionId('sParent'),
  onBehalfOf: firstAdminMemberId(),
}

async function harness(opts?: {
  sessions?: SessionMeta[]
  spawnSession?: MessageGateDeps['spawnSession']
  spawnOnWake?: MessageDeliveryDeps['spawnOnWake']
  resolveWorkflowStepLaunch?: MessageGateDeps['resolveWorkflowStepLaunch']
  findAgentProfile?: MessageGateDeps['findAgentProfile']
  concertmasterTeammate?: MessageGateDeps['concertmasterTeammate']
  awaitPollMs?: number
  /** Poll-sleep seam (blocking-send tests drive confirmation here). */
  sleep?: (ms: number) => Promise<void>
  /** The workspace change-log wake-up `awaitAgent` subscribes to (POD-8164). */
  changes?: MessageGateDeps['changes']
  /** What the child does now, and the signal that it changed (POD-9454). */
  sessionNow?: MessageGateDeps['sessionNow']
  agentStateChanged?: MessageGateDeps['agentStateChanged']
  /** Fake clock shared by service + gate (awaitAgent freshness tests). */
  now?: () => string
  /** Reuse a prior harness's store — simulates a server restart. */
  store?: SessionStore
  /** Optional override; default wires store.notificationFacts.retire (POD-917). */
  retireNotificationFact?: MessageGateDeps['retireNotificationFact']
  /** When true, omit retireNotificationFact entirely (optional-safe path). */
  omitRetireNotificationFact?: boolean
  /** Fields to override on the primary issue — `machineId`/`worktreePath` for the
   *  cross-machine spawn refusal (POD-1386). */
  issueOverrides?: Record<string, unknown>
}) {
  const store = opts?.store ?? (await openTestStore(':memory:'))
  const sessions = opts?.sessions ?? []
  const spawns: Record<string, unknown>[] = []
  const created: Record<string, unknown>[] = []
  const issues = fakeIssues(created, opts?.issueOverrides ?? {})
  const sent: { fn: string; sessionId: SessionId; text: string }[] = []
  const retired: { factKey: string; target: string }[] = []
  const svc = new MessageDeliveryService({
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
        worktreePath ? metasAsFacts(sessions).filter((s) => isMemberCwd(worktreePath, s.cwd)) : [],
      sessionById: async (sessionId) => sessions.find((s) => s.sessionId === sessionId),
      listSessionsForIssue: async (worktreePath, issueId) =>
        sessionsForIssue(worktreePath, sessions, issueId),
      sendText: async (i) => {
        sent.push({ fn: 'sendText', ...i })
        return { ok: true }
      },
      queueText: async (i) => {
        sent.push({ fn: 'queueText', ...i })
        return { ok: true, queued: true }
      },
      interruptText: async (i) => {
        sent.push({ fn: 'interruptText', ...i })
        return { ok: true, queued: true }
      },
    },
    now: opts?.now ?? (() => new Date().toISOString()),
    ...(opts?.spawnOnWake ? { spawnOnWake: opts.spawnOnWake } : {}),
  })
  const defaultRetire: MessageGateDeps['retireNotificationFact'] = (factKey, target) => {
    retired.push({ factKey, target })
    store.notificationFacts.retire(factKey, target, opts?.now?.() ?? new Date().toISOString())
  }
  const gate = new MessageGate({
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    // Every capability in this file acts for the first admin (see below).
    principalFor: async (capability) =>
      await permissiveFixturePrincipalAsync(SELF_HOSTED_WORKSPACE_ID, capability),
    messages: svc,
    directWriter: messageTestWriter(),
    issues,
    sessionById: async (sessionId) => sessions.find((s) => s.sessionId === sessionId),
    sessionNow:
      opts?.sessionNow ??
      (async (sessionId) => fixtureNow(sessions.find((s) => s.sessionId === sessionId))),
    ...(opts?.agentStateChanged ? { agentStateChanged: opts.agentStateChanged } : {}),
    // Every session here is the first admin's, the human every capability in
    // this file acts for (POD-6283: only a session's own human mails it).
    sessionOwnerUserId: async (sessionId) =>
      sessions.some((s) => s.sessionId === sessionId) ? firstAdminMemberId() : undefined,
    messageRecords: async () => [],
    mutations: new MutationLedger(
      store.sync,
      () => Date.now(),
      async (fn) => await store.transact(fn),
    ),
    spawnSession:
      opts?.spawnSession ??
      (async (i) => {
        spawns.push(i)
        return { sessionId: asSessionId('child1') }
      }),
    ...(opts?.resolveWorkflowStepLaunch
      ? { resolveWorkflowStepLaunch: opts.resolveWorkflowStepLaunch }
      : {}),
    ...(opts?.findAgentProfile ? { findAgentProfile: opts.findAgentProfile } : {}),
    ...(opts?.concertmasterTeammate ? { concertmasterTeammate: opts.concertmasterTeammate } : {}),
    // The deliberate --new path registers in the same fake registry so the
    // follow-up issues.get() resolves it (mirrors the real IssueService).
    createIssue: async (_writer, i) =>
      await (issues.crud as unknown as { create(x: unknown): Promise<{ id: string }> }).create(i),
    appendEvent: async (e) => {
      await store.events.appendEvent(e)
    },
    sleep: opts?.sleep ?? (() => Promise.resolve()), // never actually blocks the test
    awaitPollMs: opts?.awaitPollMs ?? 1,
    ...(opts?.changes ? { changes: opts.changes } : {}),
    ...(opts?.now ? { now: opts.now } : {}),
    ...(opts?.omitRetireNotificationFact
      ? {}
      : {
          retireNotificationFact: opts?.retireNotificationFact ?? defaultRetire,
        }),
  })
  return { gate, svc, store, spawns, created, sessions, sent, retired }
}

describe('agent spawn (gate)', () => {
  it('spawns a full session on the issue with parent provenance + #285 metadata pass-through', async () => {
    const { gate, spawns, created, store } = await harness()
    const r = (await gate.dispatch(PARENT, true, 'spawnAgent', {
      issue: `#${ISSUE.seq}`,
      harness: 'codex',
      prompt: 'do the thing',
      model: 'gpt-5.2',
      effort: 'high',
      workflowRunId: 'run_1',
      workflowStepId: 'step_2',
    })) as { ok: boolean; sessionId: SessionId; issueId: string }
    expect(r).toMatchObject({ ok: true, sessionId: asSessionId('child1'), issueId: ISSUE.id })
    expect(spawns[0]).toMatchObject({
      cwd: '/wt/a',
      agentKind: 'codex',
      initialPrompt: 'do the thing',
      issueId: ISSUE.id,
      spawnedBy: 'session:sParent', // parent-grade clamps unlock off this
      model: 'gpt-5.2',
      effort: 'high',
      workflowRunId: 'run_1',
      workflowStepId: 'step_2',
    })
    // No issue auto-created when one was supplied.
    expect(created).toHaveLength(0)
    // Ledgered.
    const evs = await store.events.listEventsSince(0, { kinds: ['agent.spawned'] })
    expect(evs).toHaveLength(1)
    expect(evs[0]!.payload).toMatchObject({
      sessionId: asSessionId('child1'),
      workflowRunId: 'run_1',
    })
  })

  describe("the issue's stored model and effort (POD-7363)", () => {
    const storedPick = { defaultAgent: 'codex', defaultModel: 'gpt-6.2-sol', defaultEffort: 'max' }

    it('runs the stored model and effort when the spawn names neither', async () => {
      const { gate, spawns } = await harness({ issueOverrides: storedPick })
      await gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'go' })
      expect(spawns[0]).toMatchObject({ agentKind: 'codex', model: 'gpt-6.2-sol', effort: 'max' })
    })

    it('keeps them when --harness names the issue’s own harness, and lets each flag win', async () => {
      const { gate, spawns } = await harness({ issueOverrides: storedPick })
      await gate.dispatch(PARENT, true, 'spawnAgent', {
        issue: ISSUE.id,
        prompt: 'go',
        harness: 'codex',
        effort: 'low',
      })
      expect(spawns[0]).toMatchObject({ agentKind: 'codex', model: 'gpt-6.2-sol', effort: 'low' })
    })

    it('treats a stored auto as no pick', async () => {
      const { gate, spawns } = await harness()
      await gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'go' })
      expect(spawns[0]).not.toHaveProperty('model')
      expect(spawns[0]).not.toHaveProperty('effort')
    })

    it('drops them for a different --harness, whose slugs they were not chosen for', async () => {
      const { gate, spawns } = await harness({ issueOverrides: storedPick })
      await gate.dispatch(PARENT, true, 'spawnAgent', {
        issue: ISSUE.id,
        prompt: 'go',
        harness: 'claude-code',
      })
      expect(spawns[0]).toMatchObject({ agentKind: 'claude-code' })
      expect(spawns[0]).not.toHaveProperty('model')
      expect(spawns[0]).not.toHaveProperty('effort')
    })

    it('drops them under an explicit --profile, which replaces the issue’s pick', async () => {
      const { gate, spawns } = await harness({
        issueOverrides: storedPick,
        findAgentProfile: async () => ({ id: 'agp_build', name: 'build' }),
      })
      await gate.dispatch(PARENT, true, 'spawnAgent', {
        issue: ISSUE.id,
        prompt: 'go',
        agentProfile: 'build',
      })
      expect(spawns[0]).toMatchObject({ agentProfileId: 'agp_build' })
      expect(spawns[0]?.agentKind).toBeUndefined()
      expect(spawns[0]).not.toHaveProperty('model')
      expect(spawns[0]).not.toHaveProperty('effort')
    })
  })

  it('launches a workflow step from the agent profile its run pinned, and audits it (POD-6114)', async () => {
    const { gate, spawns, store } = await harness({
      resolveWorkflowStepLaunch: async (input) => {
        expect(input).toMatchObject({ runId: 'run_1', stepId: 'review', cwd: '/wt/a' })
        return {
          profile: { id: 'agp_review', name: 'review' },
          agentKind: 'codex',
          model: 'gpt-5.6',
          effort: 'medium',
          machineId: asMachineId('machine-review'),
        }
      },
    })
    await gate.dispatch(PARENT, true, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'review the change',
      harness: 'claude-code',
      model: 'wrong-model',
      effort: 'low',
      workflowRunId: 'run_1',
      workflowStepId: 'review',
    })
    expect(spawns[0]).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-5.6',
      effort: 'medium',
      machineId: 'machine-review',
      workflowRunId: 'run_1',
      workflowStepId: 'review',
      agentProfileId: 'agp_review',
    })
    const events = await store.events.listEventsSince(0, { kinds: ['agent.spawned'] })
    expect(events[0]?.payload).toMatchObject({
      harness: 'codex',
      model: 'gpt-5.6',
      effort: 'medium',
      machineId: 'machine-review',
      agentProfileId: 'agp_review',
    })
  })

  it('spawns as asked when the workflow step pins no profile', async () => {
    const { gate, spawns } = await harness({
      resolveWorkflowStepLaunch: async () => null,
    })
    await gate.dispatch(PARENT, true, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'go',
      harness: 'codex',
      workflowRunId: 'run_1',
      workflowStepId: 'plain',
    })
    expect(spawns[0]).toMatchObject({ agentKind: 'codex' })
    expect(spawns[0]).not.toHaveProperty('agentProfileId')
  })

  it('refuses a --profile that differs from the one the step pinned', async () => {
    const { gate, spawns } = await harness({
      resolveWorkflowStepLaunch: async () => ({
        profile: { id: 'agp_review', name: 'review' },
        agentKind: 'codex',
        model: 'auto',
        effort: 'auto',
        machineId: null,
      }),
      findAgentProfile: async (ref) =>
        ref === 'build' ? { id: 'agp_build', name: 'build' } : { id: 'agp_review', name: 'review' },
    })
    await expect(
      gate.dispatch(PARENT, true, 'spawnAgent', {
        issue: ISSUE.id,
        prompt: 'go',
        workflowRunId: 'run_1',
        workflowStepId: 'review',
        agentProfile: 'build',
      }),
    ).rejects.toThrow(/runs with agent profile 'review'; drop --profile build/u)
    expect(spawns).toHaveLength(0)
    // The same profile named again is not a conflict.
    await gate.dispatch(PARENT, true, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'go',
      workflowRunId: 'run_1',
      workflowStepId: 'review',
      agentProfile: 'review',
    })
    expect(spawns[0]).toMatchObject({ agentProfileId: 'agp_review', agentKind: 'codex' })
  })

  /**
   * POD-1386 — a delegate shares its issue's worktree, and a worktree lives on
   * exactly ONE machine. Only a workflow step's agent profile can name a
   * machine independently of the issue, so it is the only way to reach this state.
   */
  describe('cross-machine spawn', () => {
    const profileOn =
      (machineId: string): MessageGateDeps['resolveWorkflowStepLaunch'] =>
      async () => ({
        profile: { id: 'agp_x', name: 'x' },
        agentKind: 'claude-code',
        model: 'auto',
        effort: 'auto',
        machineId: asMachineId(machineId),
      })
    const step = { workflowRunId: 'run_1', workflowStepId: 'step_x' }

    it('refuses to spawn a delegate on a machine other than the issue’s home', async () => {
      const { gate, spawns } = await harness({
        issueOverrides: { machineId: 'machine-home', worktreePath: '/wt/a' },
        resolveWorkflowStepLaunch: profileOn('machine-elsewhere'),
      })
      await expect(
        gate.dispatch(PARENT, true, 'spawnAgent', {
          issue: ISSUE.id,
          prompt: 'go',
          ...step,
        }),
      ).rejects.toThrow(/would create a second checkout of the same branch/u)
      // The refusal is the point: nothing was spawned. The silent alternative
      // returns an agent id and a session row, and the divergence only surfaces
      // later as work that cannot be merged.
      expect(spawns).toHaveLength(0)
    })

    it('names handoff, because that is the operation that would make it legal', async () => {
      const { gate } = await harness({
        issueOverrides: { machineId: 'machine-home', worktreePath: '/wt/a' },
        resolveWorkflowStepLaunch: profileOn('machine-elsewhere'),
      })
      await expect(
        gate.dispatch(PARENT, true, 'spawnAgent', {
          issue: ISSUE.id,
          prompt: 'go',
          ...step,
        }),
      ).rejects.toThrow(/podium session handoff/u)
    })

    it('allows a profile that names the issue’s OWN machine', async () => {
      const { gate, spawns } = await harness({
        issueOverrides: { machineId: 'machine-home', worktreePath: '/wt/a' },
        resolveWorkflowStepLaunch: profileOn('machine-home'),
      })
      await gate.dispatch(PARENT, true, 'spawnAgent', {
        issue: ISSUE.id,
        prompt: 'go',
        ...step,
      })
      expect(spawns).toHaveLength(1)
      expect(spawns[0]).toMatchObject({ machineId: 'machine-home' })
    })

    it('allows a machine-pinned profile on an issue with no worktree yet', async () => {
      // Nothing to diverge from: starting on a pinned machine is a legitimate way
      // to HOME an issue, so the guard keys on the worktree, not on the pin.
      const { gate, spawns } = await harness({
        issueOverrides: { machineId: 'machine-home', worktreePath: null },
        resolveWorkflowStepLaunch: profileOn('machine-elsewhere'),
      })
      await gate.dispatch(PARENT, true, 'spawnAgent', {
        issue: ISSUE.id,
        prompt: 'go',
        ...step,
      })
      expect(spawns).toHaveLength(1)
    })

    it('allows a spawn with no profile at all — it inherits the issue home', async () => {
      // The counterfactual for the refusals above: a pinned step profile is the ONLY
      // input that can name a machine independently of the issue, so every other
      // caller is already correct and must not be caught by the guard.
      const { gate, spawns } = await harness({
        issueOverrides: { machineId: 'machine-home', worktreePath: '/wt/a' },
      })
      await gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'inherit' })
      expect(spawns).toHaveLength(1)
      expect(spawns[0]).toMatchObject({ machineId: 'machine-home' })
    })
  })

  it('returns and audits the placement actually produced by the spawn seam', async () => {
    const { gate, store } = await harness({
      spawnSession: async () => ({
        sessionId: asSessionId('child-actual'),
        agentId: 'child-actual',
        harness: 'codex',
        model: 'fallback-model',
        effort: 'medium',
        machine: 'fallback-box',
        machineId: asMachineId('machine-fallback'),
        credentialId: asCredentialId('cred_00000000-0000-4000-8000-0000000000aa'),
      }),
    })
    const result = await gate.dispatch(PARENT, true, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'use actual placement',
      harness: 'claude-code',
      model: 'requested-model',
      effort: 'low',
    })
    expect(result).toMatchObject({
      agentId: 'child-actual',
      harness: 'codex',
      model: 'fallback-model',
      effort: 'medium',
      machine: 'fallback-box',
    })
    const events = await store.events.listEventsSince(0, { kinds: ['agent.spawned'] })
    expect(events[0]?.payload).toMatchObject({
      harness: 'codex',
      model: 'fallback-model',
      effort: 'medium',
      machineId: 'machine-fallback',
      credentialId: 'cred_00000000-0000-4000-8000-0000000000aa',
    })
  })

  it('authz: a subtree caller spawning onto ANOTHER issue needs --outside-scope', async () => {
    const { gate } = await harness()
    await expect(
      gate.dispatch(PARENT, undefined, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' }),
    ).rejects.toThrow(/outside your subtree/)
  })

  it('--new is the DELIBERATE issue-create path (parented under the caller scope)', async () => {
    const { gate, created, spawns } = await harness()
    const r = (await gate.dispatch(PARENT, undefined, 'spawnAgent', {
      newTitle: 'follow-up work',
      prompt: 'go',
    })) as { ok: boolean }
    expect(r.ok).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      title: 'follow-up work',
      repoPath: SENDER_ISSUE.repoPath,
      parentId: SENDER_ISSUE.id,
      origin: 'agent',
    })
    expect(spawns[0]).toMatchObject({ issueId: 'iss_new' })
  })

  it('--new under another member’s task is assigned to the agent’s own human (POD-6287)', async () => {
    // Alice's task; the agent works on it for the instance's first admin. The
    // new task is the creating human's, not the parent's owner's (design §2.2).
    const onAlicesTask: Capability = {
      ...PARENT,
      scope: { kind: 'subtree', rootId: asIssueId(ISSUE.id) },
    }
    const { gate, created } = await harness({ issueOverrides: { ownerUserId: 'mem_alice' } })
    await gate.dispatch(onAlicesTask, undefined, 'spawnAgent', {
      newTitle: 'side task',
      prompt: 'go',
    })
    expect(created[0]).toMatchObject({
      parentId: ISSUE.id,
      ownerUserId: firstAdminMemberId(),
      createdByOnBehalfOf: firstAdminMemberId(),
    })
  })

  describe('a Concertmaster teammate (POD-7720)', () => {
    /** The real Concertmaster service over one session's mark, wired as relay.ts wires it. */
    function teammates(state: { enabled: boolean; marked: boolean }) {
      const service = new ConcertmasterService({
        entries: {} as never,
        enabled: () => state.enabled,
        now: () => 0,
        mint: () => 't',
        session: async (id) =>
          id === 'sParent'
            ? {
                concertmaster: state.marked,
                agentKind: 'claude-code',
                deleted: false,
              }
            : undefined,
        setMark: async () => {},
        send: async () => {
          throw new Error('a teammate is briefed by its first prompt, not a message')
        },
        message: async () => null,
        timeZone: async () => 'Europe/Berlin',
      })
      const launch: NonNullable<MessageGateDeps['concertmasterTeammate']> = async (id, input) => {
        try {
          return await service.teammate(id, input)
        } catch (error) {
          if (error instanceof ConcertmasterRefusal)
            throw new MailRefusal(error.kind, error.message)
          throw error
        }
      }
      return launch
    }
    const TEAMMATE = { name: 'Ledger', role: 'Keeps the household budget' }

    it('is born marked, for the same person, on a new issue under its creator', async () => {
      const { gate, spawns, created, store } = await harness({
        concertmasterTeammate: teammates({ enabled: true, marked: true }),
      })
      const r = (await gate.dispatch(PARENT, undefined, 'spawnAgent', {
        teammate: TEAMMATE,
        prompt: 'Sort the November bills.',
      })) as { ok: boolean; sessionId: SessionId; issueId: string; spawnBudget?: unknown }
      expect(r).toMatchObject({ ok: true, sessionId: asSessionId('child1'), issueId: 'iss_new' })
      // Its own issue, under the creator's, owned by the creator's person, with
      // its standing in the brief that `prime` shows again.
      expect(created).toHaveLength(1)
      expect(created[0]).toMatchObject({
        title: 'Ledger',
        description: 'Ledger: Keeps the household budget',
        parentId: SENDER_ISSUE.id,
        ownerUserId: firstAdminMemberId(),
        createdByOnBehalfOf: firstAdminMemberId(),
        origin: 'agent',
      })
      expect(created[0]!.brief).toContain('You are Ledger')
      // Born a Concertmaster, named, briefed, its creator's child, its person's.
      expect(spawns).toHaveLength(1)
      expect(spawns[0]).toMatchObject({
        concertmaster: true,
        name: 'Ledger',
        issueId: 'iss_new',
        spawnedBy: 'session:sParent',
        ownerUserId: firstAdminMemberId(),
      })
      const prompt = spawns[0]!.initialPrompt as string
      expect(prompt).toContain('podium concertmaster say')
      expect(prompt).toContain("Your person's timezone: Europe/Berlin.")
      expect(prompt).toContain('Your role: Keeps the household budget')
      expect(prompt).toContain('podium mail send --to sParent')
      expect(prompt).toContain('Your first task:\nSort the November bills.')
      // Charged to the creator's issue, whose budget it shares with `agent spawn`.
      expect(r.spawnBudget).toEqual({ used: 1, limit: SPAWN_BUDGET_PER_DAY })
      const evs = await store.events.listEventsSince(0, { kinds: ['agent.spawned'] })
      expect((evs[0]!.payload as { budgetIssue?: string }).budgetIssue).toBe(SENDER_ISSUE.id)
      await expect(
        gate.dispatch(PARENT, undefined, 'spawnAgent', { issue: SENDER_ISSUE.id, prompt: 'x' }),
      ).resolves.toMatchObject({ spawnBudget: { used: 2 } })
    })

    it('needs no task: it introduces itself and waits', async () => {
      const { gate, spawns } = await harness({
        concertmasterTeammate: teammates({ enabled: true, marked: true }),
      })
      await gate.dispatch(PARENT, undefined, 'spawnAgent', { teammate: TEAMMATE })
      expect(spawns[0]!.initialPrompt).toContain('There is no task yet')
    })

    it('is refused while the feature is off, and for a session that is not a Concertmaster', async () => {
      const off = await harness({
        concertmasterTeammate: teammates({ enabled: false, marked: true }),
      })
      await expect(
        off.gate.dispatch(PARENT, undefined, 'spawnAgent', { teammate: TEAMMATE }),
      ).rejects.toThrow(/Concertmaster is not enabled/)
      const plain = await harness({
        concertmasterTeammate: teammates({ enabled: true, marked: false }),
      })
      await expect(
        plain.gate.dispatch(PARENT, undefined, 'spawnAgent', { teammate: TEAMMATE }),
      ).rejects.toThrow(/Only a Concertmaster can create a teammate.*podium agent spawn/)
      // Refused before anything was written or started.
      for (const h of [off, plain]) {
        expect(h.created).toHaveLength(0)
        expect(h.spawns).toHaveLength(0)
      }
    })

    it('is refused for a caller with no session, and beside --issue, --new or --title', async () => {
      const { gate, spawns, created } = await harness({
        concertmasterTeammate: teammates({ enabled: true, marked: true }),
      })
      await expect(
        gate.dispatch(OPERATOR, undefined, 'spawnAgent', { teammate: TEAMMATE }),
      ).rejects.toThrow(/only a Concertmaster session/)
      for (const extra of [{ issue: ISSUE.id }, { newTitle: 'x' }, { title: 'x' }]) {
        await expect(
          gate.dispatch(PARENT, undefined, 'spawnAgent', { teammate: TEAMMATE, ...extra }),
        ).rejects.toThrow(/drop --issue, --new and --title/)
      }
      expect(created).toHaveLength(0)
      expect(spawns).toHaveLength(0)
    })

    it('still needs --prompt for an ordinary spawn', async () => {
      const { gate } = await harness()
      await expect(
        gate.dispatch(PARENT, undefined, 'spawnAgent', { issue: SENDER_ISSUE.id }),
      ).rejects.toThrow(/spawn needs --prompt/)
    })
  })

  it('rejects --issue AND --new together, and neither', async () => {
    const { gate } = await harness()
    await expect(
      gate.dispatch(OPERATOR, undefined, 'spawnAgent', {
        issue: ISSUE.id,
        newTitle: 't',
        prompt: 'x',
      }),
    ).rejects.toThrow(/not both/)
    await expect(gate.dispatch(OPERATOR, undefined, 'spawnAgent', { prompt: 'x' })).rejects.toThrow(
      /--issue|--new/,
    )
  })

  it('brake 2: agent spawns share the per-issue daily budget; the Nth is refused + ledgered', async () => {
    const { gate, store, spawns } = await harness()
    for (let i = 0; i < SPAWN_BUDGET_PER_DAY; i++) {
      // Each success reports how much of the budget is used, so a fan-out can
      // plan before the refusal (POD-2062).
      await expect(
        gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' }),
      ).resolves.toMatchObject({ spawnBudget: { used: i + 1, limit: SPAWN_BUDGET_PER_DAY } })
    }
    expect(spawns).toHaveLength(SPAWN_BUDGET_PER_DAY)
    await expect(
      gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' }),
    ).rejects.toThrow(/spawn budget exhausted.*nothing was spawned/)
    expect(spawns).toHaveLength(SPAWN_BUDGET_PER_DAY) // the refused spawn never ran
    // Durably ledgered for the audit trail.
    const evs = await store.events.listEventsSince(0, { kinds: ['agent.spawn_budget_exhausted'] })
    expect(evs).toHaveLength(1)
    // Operator spawns are never budgeted, and report no budget.
    const operator = await gate.dispatch(OPERATOR, undefined, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'x',
    })
    expect(operator).toMatchObject({ ok: true })
    expect(operator).not.toHaveProperty('spawnBudget')
  })

  it('the prime coordination rule states the budget brake 2 enforces (POD-2062)', () => {
    expect(COORDINATION_RULE).toContain(
      `${SPAWN_BUDGET_PER_DAY} agent spawns per target issue per UTC day`,
    )
  })

  it('brake 2 survives a server restart through the saved counter', async () => {
    const first = await harness()
    for (let i = 0; i < SPAWN_BUDGET_PER_DAY; i++) {
      await first.gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' })
    }
    // Fresh service + gate over the SAME store: the budget is still spent.
    const second = await harness({ store: first.store })
    await expect(
      second.gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' }),
    ).rejects.toThrow(/spawn budget exhausted/)
  })

  /**
   * THE THREE BUDGET PROPERTIES INHERITED FROM `characterization.spawn-await.test.ts`
   * (POD-521), which pinned brake 2 for the POD-728/729 cutover and is retired.
   *
   * `brake 2` above already owns the headline — the Nth spawn is refused, the
   * refusal is ledgered, it survives a restart, and the operator is not budgeted.
   * These three are the ones it did not assert, and each is a property somebody
   * could change without any of the assertions above moving.
   */
  it('takes the budget BEFORE the spawn and retains a failed charge across restart', async () => {
    const { gate, svc, store } = await harness({
      spawnSession: () => {
        throw new Error("machine 'Builder' is offline")
      },
    })
    await expect(
      gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' }),
    ).rejects.toThrow("machine 'Builder' is offline")
    // Recorded as-is rather than judged: the unit is consumed before the seam
    // runs and is NOT refunded when the seam throws, so the next call is the
    // second of the day. A looping agent whose spawns all fail is still braked,
    // which is the reason the ordering is this way round.
    expect((await svc.takeSpawnBudget(asIssueId(ISSUE.id))).count).toBe(2)
    // The failed spawn has no success event, but its counter unit survives.
    expect(await store.events.listEventsSince(0, { kinds: ['agent.spawned'] })).toEqual([])
    const restarted = await harness({ store })
    expect(await restarted.svc.takeSpawnBudget(asIssueId(ISSUE.id))).toEqual({ ok: true, count: 3 })
  })

  it('charges a message-started spawn and podium agent spawn against the same counter', async () => {
    const { svc, gate, spawns } = await harness({
      spawnOnWake: { spawn: async () => ({ ok: true, sessionId: asSessionId('message-child') }) },
    })
    const result = await svc.send(
      messageTestWriter(),
      { kind: 'system', name: 'spawn-budget-test' },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'start', lifecycle: 'wake' },
    )
    expect(result.disposition).toBe('spawning')
    for (let used = 2; used <= SPAWN_BUDGET_PER_DAY; used++) {
      await expect(
        gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' }),
      ).resolves.toMatchObject({ spawnBudget: { used, limit: SPAWN_BUDGET_PER_DAY } })
    }
    await expect(
      gate.dispatch(PARENT, true, 'spawnAgent', { issue: ISSUE.id, prompt: 'x' }),
    ).rejects.toThrow(/spawn budget exhausted/)
    expect(spawns).toHaveLength(SPAWN_BUDGET_PER_DAY - 1)
  })

  it('records NO budgetIssue on an operator spawn, and does not spend an agent’s budget', async () => {
    const { gate, svc, store } = await harness()
    for (let i = 0; i < SPAWN_BUDGET_PER_DAY + 3; i++) {
      await gate.dispatch(OPERATOR, undefined, 'spawnAgent', { issue: ISSUE.id, prompt: `p${i}` })
    }
    // The exemption is visible in the LEDGER, not just in the absence of a
    // refusal: an operator spawn carries no `budgetIssue` in its audit record.
    const spawned = await store.events.listEventsSince(0, { kinds: ['agent.spawned'] })
    expect(spawned).toHaveLength(SPAWN_BUDGET_PER_DAY + 3)
    expect(spawned.some((e) => 'budgetIssue' in (e.payload as object))).toBe(false)
    // And an agent's budget on the same issue is untouched — the operator's
    // spawns did not spend it.
    expect(await svc.takeSpawnBudget(asIssueId(ISSUE.id))).toEqual({ ok: true, count: 1 })
  })

  it('--new needs --repo when the caller has NO issue scope to inherit one from', async () => {
    // The complement of the `--new` case above, which inherits the parent's repo
    // from a subtree scope. An operator has scope `all` and therefore no issue to
    // inherit from, so the repo has to be named or the child has nowhere to live.
    const { gate, created } = await harness()
    await expect(
      gate.dispatch(OPERATOR, undefined, 'spawnAgent', { newTitle: 'orphan', prompt: 'p' }),
    ).rejects.toThrow('--new needs --repo (no issue scope to inherit a repo from)')
    expect(created).toEqual([])
    await gate.dispatch(OPERATOR, undefined, 'spawnAgent', {
      newTitle: 'orphan',
      prompt: 'p',
      repo: '/other-repo',
    })
    // Named explicitly, it is created — and it is a ROOT, because there was no
    // caller scope to parent it under.
    expect(created).toMatchObject([{ repoPath: '/other-repo' }])
  })

  it('reports agentId defaulting to the session id when the spawn seam names none', async () => {
    // What the parent gets back is what it must pass to `awaitAgent`, so the
    // default cannot be undefined or the round trip has no handle.
    //
    // The retired suite paired this with "and the child is LISTED so the parent
    // can await it". That assertion is NOT carried over: it was true of
    // `mailHarness`, whose fake `spawnSession` registers the session, and says
    // nothing about the gate — the real registration is the session service's.
    // Transferred by running it rather than by reading it, which is how the
    // difference showed up.
    const { gate } = await harness()
    const r = (await gate.dispatch(OPERATOR, undefined, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'p',
    })) as { sessionId: SessionId; agentId: string }
    expect(r.agentId).toBe(r.sessionId)
  })

  it('rolls the budget over per UTC DAY, not per elapsed 24h', async () => {
    // Keyed on `now().slice(0, 10)`, so the reset is a calendar boundary. One
    // minute either side of midnight UTC is the whole difference.
    let clock = '2026-07-20T23:59:00.000Z'
    const { svc } = await harness({ now: () => clock })
    for (let i = 0; i < SPAWN_BUDGET_PER_DAY; i++) await svc.takeSpawnBudget(asIssueId(ISSUE.id))
    expect((await svc.takeSpawnBudget(asIssueId(ISSUE.id))).ok).toBe(false)
    clock = '2026-07-21T00:01:00.000Z'
    expect(await svc.takeSpawnBudget(asIssueId(ISSUE.id))).toEqual({ ok: true, count: 1 })
  })

  it('--worktree on an unstarted issue refuses (issue start stays deliberate)', async () => {
    const { gate } = await harness()
    await gate.dispatch(PARENT, undefined, 'spawnAgent', { newTitle: 'w', prompt: 'x' }) // iss_new: no worktree
    await expect(
      gate.dispatch(OPERATOR, undefined, 'spawnAgent', {
        issue: 'iss_new',
        prompt: 'x',
        worktree: true,
      }),
    ).rejects.toThrow(/podium issue start/)
  })

  it('maps input.title to spawnSession.name (curated slot, not derived title)', async () => {
    const { gate, spawns } = await harness()
    await gate.dispatch(PARENT, true, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'implement placement',
      title: 'Spawn placement worker',
    })
    expect(spawns[0]).toMatchObject({
      name: 'Spawn placement worker',
      initialPrompt: 'implement placement',
    })
    // Must not land in a derived-title field on the spawn seam.
    expect(spawns[0]).not.toHaveProperty('title')
  })

  it('omits name on spawnSession when no title is passed (child self-titles)', async () => {
    const { gate, spawns } = await harness()
    await gate.dispatch(PARENT, true, 'spawnAgent', {
      issue: ISSUE.id,
      prompt: 'x',
    })
    expect(spawns[0]).not.toHaveProperty('name')
  })
})

describe('one id per send and per spawn [POD-4763]', () => {
  const REQUEST = '00000000-0000-4000-8000-000000004763'
  const MESSAGE = 'msg_00000000-0000-4000-8000-000000004763'

  it('a rerun of a spawn under its request id is answered with the child the first run started', async () => {
    const { gate, spawns } = await harness()
    const input = { requestId: REQUEST, issue: ISSUE.id, prompt: 'start once' }

    const first = await gate.dispatch(PARENT, true, 'spawnAgent', input)
    const rerun = await gate.dispatch(PARENT, true, 'spawnAgent', input)

    expect(rerun).toEqual(first)
    expect(spawns).toHaveLength(1)
  })

  it('two concurrent spawns without an entry point both run; a later retry replays the first', async () => {
    // POD-7832: the unfenced ledger receipt joins nothing in flight. The sync write entry
    // point's transaction is what makes a spawn once; a bare gate answers only a later retry.
    let release!: () => void
    const starting = new Promise<void>((resolve) => {
      release = resolve
    })
    const spawns: unknown[] = []
    const { gate } = await harness({
      spawnSession: async (i) => {
        spawns.push(i)
        await starting
        return { sessionId: asSessionId('child1') }
      },
    })
    const input = { requestId: REQUEST, issue: ISSUE.id, prompt: 'start once' }

    const first = gate.dispatch(PARENT, true, 'spawnAgent', input)
    const rerun = gate.dispatch(PARENT, true, 'spawnAgent', input)
    release()

    expect(await first).toMatchObject({ ok: true, spawnBudget: { used: 1 } })
    expect(await rerun).toMatchObject({ ok: true, spawnBudget: { used: 2 } })
    expect(spawns).toHaveLength(2)
    expect(await gate.dispatch(PARENT, true, 'spawnAgent', input)).toEqual(await first)
    expect(spawns).toHaveLength(2)
  })

  it('a resent mail under its message id is the same message', async () => {
    const { gate, store } = await harness()
    const input = { to: `#${ISSUE.seq}`, body: 'exactly once', messageId: MESSAGE }

    const first = await gate.dispatch(PARENT, true, 'send', input)
    const resent = await gate.dispatch(PARENT, true, 'send', input)

    expect(resent).toEqual(first)
    expect(first).toMatchObject({ id: MESSAGE, ok: true })
    expect(
      (await store.messages.listLedger({ issueId: asIssueId(ISSUE.id) })).map((m) => m.id),
    ).toEqual([MESSAGE])
  })

  it('refuses an id that is not a message id before anything is written', async () => {
    const { gate, store } = await harness()

    for (const messageId of ['m-1', `msg_${'x'.repeat(36)}`, `${MESSAGE}/../x`]) {
      await expect(
        gate.dispatch(PARENT, true, 'send', { to: `#${ISSUE.seq}`, body: 'x', messageId }),
      ).rejects.toThrow()
    }
    await expect(
      gate.dispatch(PARENT, true, 'spawnAgent', { requestId: 'r1', issue: ISSUE.id, prompt: 'x' }),
    ).rejects.toThrow()
    expect(await store.messages.listLedger({ issueId: asIssueId(ISSUE.id) })).toEqual([])
  })
})

describe('agent await (bounded, never hangs)', () => {
  const child = (over: Partial<SessionMetaInput>): SessionMeta =>
    ({
      sessionId: asSessionId('child1'),
      cwd: '/wt/a',
      agentKind: 'claude-code',
      status: 'live',
      title: 'child',
      createdAt: 't',
      issueId: ISSUE.id,
      spawnedBy: 'session:sParent',
      agentState: { phase: 'working', since: 't', nativeSubagentCount: 0 },
      ...over,
    }) as SessionMeta

  it('returns "still working" + a status snapshot at the deadline instead of hanging', async () => {
    const { gate } = await harness({ sessions: [child({})] })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 0,
    })) as { done: boolean; result: string; snapshot: { state?: string } }
    expect(r.done).toBe(false)
    expect(r.result).toBe('working')
    expect(r.snapshot).toMatchObject({
      sessionId: asSessionId('child1'),
      status: 'live',
      state: 'working',
    })
  })

  // Actionable result split (docs/agent-comms-target.html §09-D/§09-E): parent
  // must never get a false "working" when the child is blocked/done/gone.
  it('phase needs_user → blocked (overnight-stall: child waiting on a question)', async () => {
    const { gate } = await harness({
      sessions: [
        child({
          agentState: {
            phase: 'needs_user',
            since: 't',
            nativeSubagentCount: 0,
            need: { kind: 'question', summary: 'pick a model' },
          },
        }),
      ],
    })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string; snapshot: { state?: string; need?: unknown } }
    expect(r).toMatchObject({
      done: true,
      result: 'blocked',
      snapshot: {
        state: 'blocked',
        need: { kind: 'question', summary: 'pick a model' },
      },
    })
  })

  it('phase errored → blocked (needs escalation)', async () => {
    const { gate } = await harness({
      sessions: [
        child({
          agentState: {
            phase: 'errored',
            since: 't',
            nativeSubagentCount: 0,
            error: { class: 'rate_limit', retryable: true },
          },
        }),
      ],
    })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string; snapshot: { state?: string; error?: unknown } }
    expect(r).toMatchObject({
      done: true,
      result: 'blocked',
      snapshot: {
        state: 'error',
        error: { class: 'rate_limit', retryable: true },
      },
    })
  })

  it('phase idle → done', async () => {
    const { gate } = await harness({
      sessions: [child({ agentState: { phase: 'idle', since: 't', nativeSubagentCount: 0 } })],
    })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string }
    expect(r).toMatchObject({ done: true, result: 'done' })
  })

  it('phase ended → done', async () => {
    const { gate } = await harness({
      sessions: [child({ agentState: { phase: 'ended', since: 't', nativeSubagentCount: 0 } })],
    })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string }
    expect(r).toMatchObject({ done: true, result: 'done' })
  })

  it('status hibernated → done (parked cleanly)', async () => {
    const { gate } = await harness({ sessions: [child({ status: 'hibernated' })] })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string }
    expect(r).toMatchObject({ done: true, result: 'done' })
  })

  it('status exited with NO ack since waitStart → gone (exit-without-report)', async () => {
    const { gate } = await harness({ sessions: [child({ status: 'exited' })] })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string; snapshot: { status?: string } }
    expect(r).toMatchObject({ done: true, result: 'gone', snapshot: { status: 'exited' } })
  })

  /** A change-log wake-up a test fires by hand, and a promise of the wait's subscription. */
  const wakeUps = () => {
    const listeners = new Set<() => void>()
    let subscribed!: () => void
    const ready = new Promise<void>((resolve) => {
      subscribed = resolve
    })
    return {
      changes: (listener: () => void) => {
        listeners.add(listener)
        subscribed()
        return () => listeners.delete(listener)
      },
      ready,
      fire: () => {
        for (const listener of [...listeners]) listener()
      },
      count: () => listeners.size,
    }
  }

  it('session missing mid-await → gone', async () => {
    // Authz sees the child (parent provenance); the row vanishes, and the change
    // log's wake-up wakes the wait (POD-8164) — the documented "session missing →
    // gone" path inside the loop.
    const sessions = [child({})]
    const wake = wakeUps()
    const { gate } = await harness({ sessions, changes: wake.changes })
    const pending = gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 30,
    }) as Promise<{ done: boolean; result: string; snapshot: null }>
    await wake.ready
    sessions.length = 0
    wake.fire()
    expect(await pending).toMatchObject({ done: true, result: 'gone', snapshot: null })
    // The wait let go of its subscription.
    expect(wake.count()).toBe(0)
  })

  it('a wait with no change in its time ends as working, at its time limit (POD-8164)', async () => {
    const wake = wakeUps()
    const { gate } = await harness({ sessions: [child({})], changes: wake.changes })
    const started = Date.now()
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 1,
    })) as { done: boolean; result: string }
    expect(r).toMatchObject({ done: false, result: 'working' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(wake.count()).toBe(0)
  })

  /** The child's saved agent state, and the signal that it changed. No entry in the change log. */
  const savedState = (first: AgentState) => {
    const wake = wakeUps()
    let state = first
    return {
      ports: {
        sessionNow: async () => ({ state }),
        agentStateChanged: (sessionId: SessionId, listener: () => void) => {
          expect(sessionId).toBe('child1')
          return wake.changes(listener)
        },
      },
      ready: wake.ready,
      count: wake.count,
      becomes(next: AgentState) {
        state = next
        wake.fire()
      },
    }
  }
  const awaitChild = (gate: MessageGate, timeoutSeconds: number) =>
    gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds,
    }) as Promise<{ done: boolean; result: string; snapshot: Record<string, unknown> }>
  const idle: AgentState = { state: 'idle', since: 't', outcome: 'done' }

  it.each([
    { agents: 0, commands: 1, timers: 0 },
    { agents: 0, commands: 0, timers: 1 },
    { agents: 1, commands: 0, timers: 0 },
  ])('a child that ended its turn and left %o running is not done', async (waitingOn) => {
    const saved = savedState({ ...idle, waitingOn })
    const { gate, retired } = await harness({ sessions: [child({})], ...saved.ports })
    expect(await awaitChild(gate, 0)).toMatchObject({
      done: false,
      result: 'working',
      snapshot: { state: 'idle', waitingOn },
    })
    expect(retired).toEqual([])
  })

  it('a child parked on an error is blocked, also when the reading has lost it to a wake that never ran', async () => {
    const saved = savedState({ state: 'idle', since: 't' })
    const error = { class: 'usage_limit', retryable: false }
    const parked = child({
      status: 'hibernated',
      agentState: undefined,
      finalState: { state: 'error', since: 't', error },
    })
    const { gate } = await harness({ sessions: [parked], ...saved.ports })
    expect(await awaitChild(gate, 30)).toMatchObject({
      done: true,
      result: 'blocked',
      snapshot: { state: 'error', error },
    })
  })

  it('is done within a second after the command ended, with no turn and no change-log entry', async () => {
    const saved = savedState({ ...idle, waitingOn: { agents: 0, commands: 1, timers: 0 } })
    const { gate } = await harness({ sessions: [child({})], ...saved.ports })
    const pending = awaitChild(gate, 30)
    await saved.ready
    const at = Date.now()
    saved.becomes(idle)
    expect(await pending).toMatchObject({ done: true, result: 'done' })
    expect(Date.now() - at).toBeLessThan(1_000)
    expect(saved.count()).toBe(0)
  })

  it('answers unknown at the time limit when nobody knows what the child does', async () => {
    const saved = savedState({ state: 'unknown', since: 't' })
    const { gate, retired } = await harness({ sessions: [child({})], ...saved.ports })
    expect(await awaitChild(gate, 1)).toMatchObject({
      done: false,
      result: 'unknown',
      snapshot: { state: 'unknown' },
    })
    expect(retired).toEqual([])
  })

  it('surfaces the child ack (rich result wins over settle / exit)', async () => {
    let t = 1_000
    const now = () => new Date(t).toISOString()
    const sessions = [child({})] // live + working: the await actually waits
    const wake = wakeUps()
    const { gate, svc } = await harness({ sessions, now, changes: wake.changes })
    // Parent messages the child; the child acks back to the parent session.
    const sent = await svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('sParent'), issueId: asIssueId(SENDER_ISSUE.id) },
      { to: { kind: 'session', id: 'child1' }, body: 'report in' },
    )
    sessions.push(
      child({ sessionId: asSessionId('sParent'), status: 'live', spawnedBy: undefined }),
    )
    t = 2_000
    const p = gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 5,
    }) as Promise<{ done: boolean; result: string; ack?: { body: string } }>
    await wake.ready
    // The ack postdates the await start (the freshness contract); its commit wakes the wait.
    t = 3_000
    await svc.sendReply(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('child1'), issueId: asIssueId(ISSUE.id) },
      { inReplyTo: sent.message.id, body: 'done: merged 3 commits' },
    )
    wake.fire()
    const r = await p
    expect(r.done).toBe(true)
    expect(r.result).toBe('acked')
    expect(r.ack?.body).toBe('done: merged 3 commits')
  })

  it('status exited WITH a fresh ack → acked (reported-then-exited, not gone)', async () => {
    let t = 1_000
    const now = () => new Date(t).toISOString()
    const sessions = [child({ status: 'exited' })]
    const { gate, svc } = await harness({ sessions, now })
    const sent = await svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('sParent'), issueId: asIssueId(SENDER_ISSUE.id) },
      { to: { kind: 'session', id: 'child1' }, body: 'report in' },
    )
    sessions.push(
      child({ sessionId: asSessionId('sParent'), status: 'live', spawnedBy: undefined }),
    )
    // Ack after waitStart but child already exited — ack wins over gone.
    t = 2_000
    await svc.sendReply(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('child1'), issueId: asIssueId(ISSUE.id) },
      { inReplyTo: sent.message.id, body: 'shipped; exiting' },
    )
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string; ack?: { body: string } }
    expect(r.done).toBe(true)
    expect(r.result).toBe('acked')
    expect(r.ack?.body).toBe('shipped; exiting')
  })

  it('a stale ack from a previous round never satisfies a NEW await', async () => {
    let t = 1_000
    const now = () => new Date(t).toISOString()
    const sessions = [child({ status: 'exited' })]
    const { gate, svc } = await harness({ sessions, now })
    // Round 1: parent asked, child acked, parent awaited — all in the past.
    const sent = await svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('sParent'), issueId: asIssueId(SENDER_ISSUE.id) },
      { to: { kind: 'session', id: 'child1' }, body: 'first instruction' },
    )
    sessions.push(
      child({ sessionId: asSessionId('sParent'), status: 'live', spawnedBy: undefined }),
    )
    await svc.sendReply(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('child1'), issueId: asIssueId(ISSUE.id) },
      { inReplyTo: sent.message.id, body: 'round 1 done' },
    )
    // Round 2: a NEW await must not be satisfied by the round-1 ack.
    // Child is exited with no fresh report → gone (not a false working/settled).
    t = 600_000
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 0,
    })) as { done: boolean; result: string }
    expect(r).toMatchObject({ done: true, result: 'gone' })
  })

  it('the parent relationship alone authorizes await; strangers hit the scope gate', async () => {
    const { gate } = await harness({ sessions: [child({})] })
    const stranger: Capability = {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(SENDER_ISSUE.id) },
      actorSessionId: asSessionId('sStranger'),
      onBehalfOf: firstAdminMemberId(),
    }
    await expect(
      gate.dispatch(stranger, undefined, 'awaitAgent', {
        sessionId: asSessionId('child1'),
        timeoutSeconds: 0,
      }),
    ).rejects.toThrow(/outside your subtree/)
    // Same scope, but the PARENT session: allowed without --outside-scope.
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 0,
    })) as { result: string }
    expect(r.result).toBe('working')
  })

  // POD-917/POD-923: parent await observing settled consumes the session-parent
  // wake sticky so a later genuine re-completion can re-fire once.
  it('parent await on settled child retires sessionparentnudge:phase-reported (consume-on-ack)', async () => {
    const now = () => '2026-01-01T00:00:00.000Z'
    const { gate, store, retired } = await harness({
      sessions: [child({ agentState: { phase: 'idle', since: 't', nativeSubagentCount: 0 } })],
      now,
    })
    // Pre-claim as the steward would after the first parent wake.
    expect(
      await store.notificationFacts.claim({
        factKey: 'sessionparentnudge:phase-reported:child1',
        target: 'sParent',
        source: 'steward.session-parent-nudge:done',
        issueId: null,
        createdAt: now(),
        expiresAt: '2026-01-02T00:00:00.000Z',
      }),
    ).toBe(true)

    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string }
    expect(r).toMatchObject({ done: true, result: 'done' })
    expect(retired).toEqual([
      { factKey: 'sessionparentnudge:phase-reported:child1', target: 'sParent' },
    ])
    // Fact is re-claimable after consume (genuine later re-completion path).
    expect(
      await store.notificationFacts.claim({
        factKey: 'sessionparentnudge:phase-reported:child1',
        target: 'sParent',
        source: 'steward.session-parent-nudge:done',
        issueId: null,
        createdAt: now(),
        expiresAt: '2026-01-02T00:00:00.000Z',
      }),
    ).toBe(true)
  })

  it('parent await on working child does NOT retire the sticky', async () => {
    const h = await harness({ sessions: [child({})] })
    const r = (await h.gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 0,
    })) as { result: string }
    expect(r.result).toBe('working')
    expect(h.retired).toEqual([])
  })

  it('parent await gone/exited also consumes the sticky', async () => {
    const h = await harness({ sessions: [child({ status: 'exited' })] })
    await h.gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })
    expect(h.retired).toEqual([
      { factKey: 'sessionparentnudge:phase-reported:child1', target: 'sParent' },
    ])
  })

  it('missing retireNotificationFact dep is optional-safe (await still returns)', async () => {
    const { gate } = await harness({
      sessions: [child({ agentState: { phase: 'idle', since: 't', nativeSubagentCount: 0 } })],
      omitRetireNotificationFact: true,
    })
    const r = (await gate.dispatch(PARENT, undefined, 'awaitAgent', {
      sessionId: asSessionId('child1'),
      timeoutSeconds: 300,
    })) as { done: boolean; result: string }
    expect(r).toMatchObject({ done: true, result: 'done' })
  })
})

describe('a send never blocks on the agent (gate wiring) [POD-4661]', () => {
  // A target on the PARENT's own issue subtree, so `messages.send` authz passes.
  const target = (over: Partial<SessionMetaInput>): SessionMeta =>
    ({
      sessionId: asSessionId('s1'),
      cwd: '/wt/b',
      agentKind: 'claude-code',
      status: 'live',
      createdAt: 't',
      issueId: SENDER_ISSUE.id,
      agentState: { phase: 'idle', since: 't', nativeSubagentCount: 0 },
      ...over,
    }) as SessionMeta

  // A SEND ANSWERS WITHOUT WAITING ON THE AGENT [POD-4661]. The send is
  // forwarded to the daemon at once; "delivered" comes later from the daemon's
  // receipt. A Stop right after a send therefore never queues behind a poll.
  for (const urgency of ['next-turn', 'interrupt'] as const) {
    it(`a ${urgency} send to a working target answers at once, forwarded, with no poll [POD-4661]`, async () => {
      let sleeps = 0
      const { gate, sent } = await harness({
        // The parent: its clamp allows an interrupt through unchanged.
        sessions: [
          target({
            agentState: { phase: 'working', since: 't', nativeSubagentCount: 0 },
            spawnedBy: 'session:sParent',
          }),
        ],
        sleep: async () => {
          sleeps += 1
        },
      })
      const first = (await gate.dispatch(PARENT, undefined, 'send', {
        to: 's1',
        body: 'one',
        urgency,
      })) as { disposition: string }
      const second = (await gate.dispatch(PARENT, undefined, 'send', {
        to: 's1',
        body: 'two',
        urgency,
      })) as { disposition: string }
      expect(sleeps).toBe(0)
      expect(first.disposition).toBe('queued')
      expect(second.disposition).toBe('queued')
      expect(sent.map((s) => s.fn)).toEqual(
        urgency === 'interrupt' ? ['interruptText', 'interruptText'] : ['queueText', 'queueText'],
      )
    })
  }

  it('an fyi send returns at queued without blocking', async () => {
    const { gate } = await harness({
      sessions: [target({ agentState: { phase: 'working', since: 't', nativeSubagentCount: 0 } })],
    })
    const r = (await gate.dispatch(PARENT, undefined, 'send', {
      to: 's1',
      body: 'note',
      urgency: 'fyi',
    })) as { disposition: string }
    expect(r.disposition).toBe('queued')
  })
})

describe('session ask — the seance (#237 tier 4)', () => {
  const child = (over: Partial<SessionMetaInput>): SessionMeta =>
    ({
      sessionId: asSessionId('child1'),
      cwd: '/wt/a',
      agentKind: 'claude-code',
      status: 'live',
      title: 'child',
      createdAt: 't',
      issueId: ISSUE.id,
      spawnedBy: 'session:sParent',
      agentState: { phase: 'idle', since: 't', nativeSubagentCount: 0 },
      ...over,
    }) as SessionMeta

  it('round-trips: question → delivery with the answer-then-resume envelope → ack carries the answer back', async () => {
    const { gate, svc, sent } = await harness({
      sessions: [child({})],
      sleep: async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      },
    })
    const p = gate.dispatch(PARENT, true, 'ask', {
      sessionId: asSessionId('child1'),
      question: 'which port does the relay use?',
      timeoutSeconds: 5,
    }) as Promise<{ answered: boolean; answer?: string; questionId: string }>
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    // The question is delivered to the idle target as a kind:'question'
    // envelope that CONSTRAINS the receiver: answer, then resume — server-
    // rendered, so a body can never fake or omit it.
    expect(sent).toHaveLength(1)
    const text = sent[0]!.text
    expect(text).toContain('which port does the relay use?')
    expect(text).toContain('this is a question')
    expect(text).toContain('RETURN TO WHAT YOU WERE DOING')
    const id = /podium message (msg_\S+) /.exec(text)![1]!
    expect(text).toContain(`podium mail reply ${id}`)
    // The child answers via the ack — only the answer crosses back.
    await svc.sendReply(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('child1'), issueId: asIssueId(ISSUE.id) },
      { inReplyTo: id, body: 'port 18787' },
    )
    const r = await p
    expect(r).toMatchObject({ answered: true, questionId: id, answer: 'port 18787' })
  })

  it('an OPERATOR ask against a live idle target round-trips: the question frame carries the reply pointer', async () => {
    const { gate, svc, sent } = await harness({
      sessions: [child({ spawnedBy: 'user' })],
      sleep: async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      },
    })
    const p = gate.dispatch(OPERATOR, undefined, 'ask', {
      sessionId: asSessionId('child1'),
      question: 'which port does the relay use?',
      timeoutSeconds: 5,
    }) as Promise<{ answered: boolean; answer?: string; questionId: string }>
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    // Operator bodies normally land unwrapped, but a QUESTION must carry the
    // reply frame or the target can never ack (the ask would always time out).
    expect(sent).toHaveLength(1)
    const text = sent[0]?.text ?? ''
    expect(text).toContain('which port does the relay use?')
    expect(text).toContain('from the operator')
    expect(text).toContain('this is a question')
    const id = /podium message (msg_\S+) /.exec(text)?.[1] ?? ''
    expect(id).not.toBe('')
    expect(text).toContain(`podium mail reply ${id}`)
    // The target acks with the answer — the round trip completes.
    await svc.sendReply(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('child1'), issueId: asIssueId(ISSUE.id) },
      { inReplyTo: id, body: 'port 18787' },
    )
    const r = await p
    expect(r).toMatchObject({ answered: true, questionId: id, answer: 'port 18787' })
  })

  it('ask on a parked session resumes it (wake → queueText, harness-native resume path)', async () => {
    const { gate, sent } = await harness({ sessions: [child({ status: 'hibernated' })] })
    const r = (await gate.dispatch(OPERATOR, undefined, 'ask', {
      sessionId: asSessionId('child1'),
      question: 'status?',
      timeoutSeconds: 0,
    })) as { answered: boolean; snapshot: { status: string } }
    // wake lifecycle rides queueText, which durably queues + resurrects.
    expect(sent[0]).toMatchObject({ fn: 'queueText', sessionId: asSessionId('child1') })
    // Bounded wait returned instead of hanging: no answer yet + snapshot.
    expect(r.answered).toBe(false)
    expect(r.snapshot).toMatchObject({ sessionId: asSessionId('child1'), status: 'hibernated' })
  })

  /**
   * INHERITED FROM `characterization.spawn-await.test.ts` (POD-521). The rest of
   * that suite's ask coverage is owned above and by `service.test.ts`; this is
   * the arm none of them assert.
   *
   * `ask` is a wake carrying a question, so it rides the same containment brakes
   * as any other send — a peer does not get an exemption for phrasing its wake as
   * a question. Without this, "ask is a send plus a bounded wait" is a claim about
   * the implementation rather than an observed property, and a future ask path
   * that reached the transport directly would pass every other test here.
   */
  it('is clamped like any other send — a peer asking twice is NOT exempt from the wake cooldown', async () => {
    const { gate, svc } = await harness({ sessions: [child({ status: 'hibernated' })] })
    // First ask from a peer: keeps `wake`, which is what resumes the session.
    await gate.dispatch(PARENT, true, 'ask', {
      sessionId: asSessionId('child1'),
      question: 'q1',
      timeoutSeconds: 0,
    })
    // Second inside the cooldown window: clamped down to `wait`, and the caller
    // is TOLD rather than silently downgraded.
    const second = (await gate.dispatch(PARENT, true, 'ask', {
      sessionId: asSessionId('child1'),
      question: 'q2',
      timeoutSeconds: 0,
    })) as { clamped?: boolean; questionId: string }
    expect(second.clamped).toBe(true)
    expect((await svc.message(second.questionId))?.lifecycle).toBe('wait')
  })

  it('is subject to the session-target scope gate: denied outside the subtree without --outside-scope', async () => {
    const { gate } = await harness({ sessions: [child({ spawnedBy: 'user' })] })
    await expect(
      gate.dispatch(PARENT, undefined, 'ask', {
        sessionId: asSessionId('child1'),
        question: 'q',
        timeoutSeconds: 0,
      }),
    ).rejects.toThrow(/outside your subtree/)
    const r = (await gate.dispatch(PARENT, true, 'ask', {
      sessionId: asSessionId('child1'),
      question: 'q',
      timeoutSeconds: 0,
    })) as { answered: boolean }
    expect(r.answered).toBe(false)
  })
})

// The web ledger view (#237): operator-only, per-issue /
// per-session, pure read (never consumes queued status), newest first, and
// carries the delivery-ledger fields the CLI wire previously omitted.
describe('message ledger (gate)', () => {
  it('operator reads an issue ledger with delivery fields; reads never consume', async () => {
    let t = 1_000 // fake clock: 'second' must strictly postdate 'first'
    const { gate, svc } = await harness({ now: () => new Date(t).toISOString() })
    await svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: asIssueId(SENDER_ISSUE.id), sessionId: asSessionId('sX') },
      {
        to: { kind: 'issue', id: ISSUE.id },
        body: 'first',
      },
    )
    t = 2_000
    await svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'second' },
    )
    const rows = (await gate.dispatch(OPERATOR, undefined, 'ledger', {
      issueId: ISSUE.id,
    })) as Record<string, unknown>[]
    expect(rows).toHaveLength(2)
    // Newest first.
    expect(rows.map((r) => r.body)).toEqual(['second', 'first'])
    expect(rows[1]).toMatchObject({
      from: 'issue:#212',
      to: 'issue:#228',
      deliveryStatus: 'stored',
    })
    // Ledger fields present on the wire.
    expect(rows[0]).toHaveProperty('deliveredAt')
    expect(rows[0]).toHaveProperty('clampedFrom')
    expect(rows[0]).toHaveProperty('hop')
    // A second read sees the SAME statuses — the ledger never consumes.
    const again = (await gate.dispatch(OPERATOR, undefined, 'ledger', {
      issueId: ISSUE.id,
    })) as Record<string, unknown>[]
    expect(again.map((r) => r.status)).toEqual(rows.map((r) => r.status))
  })

  it('a session ledger sees sent, addressed and delivered-to rows', async () => {
    const sessions = [
      {
        sessionId: asSessionId('s1'),
        cwd: '/wt/a',
        agentKind: 'claude-code',
        status: 'live',
        busy: false,
        issueId: ISSUE.id,
      } as unknown as SessionMeta,
    ]
    const { gate, svc } = await harness({ sessions })
    await svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'session', id: 's1' }, body: 'to the session' },
    )
    await svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: asIssueId(ISSUE.id), sessionId: asSessionId('s1') },
      { to: { kind: 'issue', id: SENDER_ISSUE.id }, body: 'from the session' },
    )
    const rows = (await gate.dispatch(OPERATOR, undefined, 'ledger', {
      sessionId: asSessionId('s1'),
    })) as Record<string, unknown>[]
    expect(rows.map((r) => r.body).sort()).toEqual(['from the session', 'to the session'])
  })

  // EDITED BY POD-728 — see the `mail.ledger` contract in
  // packages/commands/src/mail/contracts.ts. The ledger stops being an
  // "operator surface" because `operator` stops being one person (readiness
  // §3.2): a member reads their own traffic, admin grade reads across users.
  it('gives an agent only its OWN traffic — never another principal’s', async () => {
    const { gate, svc } = await harness()
    // A row PARENT is a party to (it sent it) and a row it is not.
    await svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: asIssueId(SENDER_ISSUE.id), sessionId: asSessionId('sParent') },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'mine' },
    )
    await svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'not mine' },
    )
    const rows = (await gate.dispatch(PARENT, undefined, 'ledger', {
      issueId: ISSUE.id,
    })) as { body: string }[]
    expect(rows.map((r) => r.body)).toEqual(['mine'])
    // Admin grade sees both, on the SAME query — the counterfactual that proves
    // the member's list was filtered rather than merely empty.
    const all = (await gate.dispatch(OPERATOR, undefined, 'ledger', {
      issueId: ISSUE.id,
    })) as { body: string }[]
    expect(all.map((r) => r.body).sort()).toEqual(['mine', 'not mine'])
  })
})

describe('mail status — sender-queryable lifecycle (#834 [POD-834 §04d])', () => {
  it('the SENDER (an agent) can pull the lifecycle of a message it sent', async () => {
    // Unlike the operator-only ledger, an agent may query its OWN send — this is
    // how a sender learns delivered/read/dead_letter after a sync send at queued.
    const { gate, svc } = await harness()
    const r = await svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: asIssueId(SENDER_ISSUE.id), sessionId: asSessionId('sParent') },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'status me' },
    )
    const wire = (await gate.dispatch(PARENT, undefined, 'status', {
      id: r.message.id,
    })) as Record<string, unknown>
    expect(wire).toMatchObject({ id: r.message.id, deliveryStatus: 'stored' })
    // The legacy word is gone from the wire (POD-4787): one status, not two.
    expect(wire).not.toHaveProperty('status')
    // The lifecycle timestamps are on the wire (all null until they transition).
    expect(wire).toHaveProperty('deliveredAt')
    expect(wire).toHaveProperty('readAt')
    expect(wire).toHaveProperty('deadLetteredAt')
  })

  it('refuses a message the caller neither sent nor received', async () => {
    const { gate, svc } = await harness()
    // A message between two OTHER principals (operator → a foreign issue box).
    const r = await svc.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'x' },
    )
    await expect(gate.dispatch(PARENT, undefined, 'status', { id: r.message.id })).rejects.toThrow(
      /neither sent nor received/,
    )
  })
})

describe('mail dismiss — recipient-only clear', () => {
  it('marks recipient mail read and removes it from the unread queue', async () => {
    const { gate, svc, store } = await harness()
    const sent = await svc.send(
      messageTestWriter(),
      { kind: 'agent', issueId: asIssueId(SENDER_ISSUE.id), sessionId: asSessionId('sParent') },
      { to: { kind: 'issue', id: ISSUE.id }, body: 'dismiss me' },
    )
    const recipient: Capability = {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: asIssueId(ISSUE.id) },
      actorSessionId: asSessionId('sRecipient'),
      onBehalfOf: firstAdminMemberId(),
    }
    const wire = (await gate.dispatch(recipient, undefined, 'dismiss', {
      id: sent.message.id,
    })) as Record<string, unknown>
    expect(wire).toMatchObject({
      id: sent.message.id,
      deliveryStatus: 'confirmed',
      readAt: expect.any(String),
    })
    expect(await store.messages.countPending({ kind: 'issue', id: ISSUE.id })).toBe(0)
    await expect(
      gate.dispatch(PARENT, undefined, 'dismiss', { id: sent.message.id }),
    ).rejects.toThrow(/only the recipient/)
  })
})
