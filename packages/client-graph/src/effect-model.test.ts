/**
 * EFFECT RECORDS IN THE POOL (POD-6397): the replica's `effects` rows arrive
 * through the REAL feed (`createRowSource`), become one shared `EffectModel`
 * each, and a session reaches its Stop through `session.interrupt`.
 */

import type { ReplicaAddressedBatch, ReplicaKind } from '@podium/client-core/replica'
import { autorun } from 'mobx'
import { expect, it, vi } from 'vitest'
import { EMPTY_PENDING } from '../../../tests/worklist/shared/src/row-source'
import { pendingApprovals } from './approval-effects'
import { createWorklistPool } from './create'
import { liveFixture, reportAgents } from './live-fixture'
import { requireHere } from './lookup'
import type { EffectModel, IssueModel, SessionModel } from './models'
import { fixedLocals } from './shared/locals-source'
import { createRowSource, type RowSourceReplica } from './shared/row-source'

const stamp = '2026-11-05T12:00:00.000Z'
const later = '2026-11-05T12:00:05.000Z'

const session = {
  sessionId: 'seat',
  cwd: '/synthetic',
  title: 'Working session',
  status: 'live',
  archived: false,
  agentKind: 'claude-code',
  activityAt: stamp,
  createdAt: stamp,
  agentState: { phase: 'working', since: stamp, nativeSubagentCount: 0, turnStartedAt: stamp },
}

const issueRow = {
  id: 'task',
  seq: 1,
  title: 'Task',
  stage: 'in_progress',
  repoPath: '/synthetic',
  createdAt: stamp,
  updatedAt: stamp,
}

const effect = (
  id: string,
  status: string,
  options: {
    kind?: string
    createdAt?: string
    target?: { kind: string; id: string }
    stage?: string
  } = {},
) => ({
  id,
  kind: options.kind ?? 'session.interrupt',
  target: options.target ?? { kind: 'session', id: 'seat' },
  input: { turn: stamp },
  cancelRequested: false,
  effect: { status, attempts: 1, ...(options.stage ? { stage: options.stage } : {}) },
  createdBy: 'operator',
  createdAt: options.createdAt ?? stamp,
  updatedAt: options.createdAt ?? stamp,
  revision: 1,
})

function fixture(effects: readonly Readonly<Record<string, unknown>>[]) {
  const rows = new Map<ReplicaKind, Map<string, Readonly<Record<string, unknown>>>>([
    ['sessions', new Map([['seat', session]])],
    ['issueProjections', new Map([['task', issueRow]])],
    ['effects', new Map(effects.map((row) => [row.id as string, row]))],
  ])
  const listeners = new Set<(batch: ReplicaAddressedBatch) => void>()
  const addressed = (batch: ReplicaAddressedBatch) => {
    for (const listener of listeners) listener(batch)
  }
  const replica: RowSourceReplica = {
    rows: vi.fn((kind: ReplicaKind) => [...(rows.get(kind)?.values() ?? [])]),
    row: (kind, id) => rows.get(kind)?.get(id),
    subscribeAddressedBatch(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const feed = createRowSource({ principal: { userId: 'operator' } }, replica, {
    pending: EMPTY_PENDING,
  })
  const handle = createWorklistPool(
    feed.source,
    fixedLocals({ selectedIssueId: null, coarseNow: Date.parse(stamp) }).source,
  )
  reportAgents(handle.pool, undefined, replica as never, ['seat'])
  return {
    pool: handle.pool,
    publish(id: string, value: Readonly<Record<string, unknown>> | undefined) {
      if (value) rows.get('effects')!.set(id, value)
      else rows.get('effects')!.delete(id)
      addressed({ type: 'update', rows: [{ kind: 'effects', id }] })
      feed.flush()
    },
    publishSession(patch: Partial<typeof session>) {
      rows.get('sessions')!.set('seat', { ...session, ...patch })
      addressed({ type: 'update', rows: [{ kind: 'sessions', id: 'seat' }] })
      feed.flush()
    },
    dispose() {
      handle.dispose()
      feed.dispose()
    },
  }
}

it('an effect row is one shared model with its status read leniently', () => {
  const f = fixture([effect('eff_a', 'running', { stage: 'interrupting' })])
  try {
    const model = requireHere(f.pool.model('effect', 'eff_a')) as EffectModel
    expect(model.kind).toBe('session.interrupt')
    expect(model.status).toBe('running')
    expect(model.stage).toBe('interrupting')
    expect(model.inFlight).toBe(true)
    expect(f.pool.model('effect', 'eff_a')).toBe(model)
    f.publish('eff_a', effect('eff_a', 'from-a-newer-server'))
    expect(model.status).toBe('unknown')
  } finally {
    f.dispose()
  }
})

it("session.interrupt is the session's latest Stop and follows its status", () => {
  const f = fixture([
    effect('eff_old', 'succeeded'),
    effect('eff_other_kind', 'running', { kind: 'issue.merge', createdAt: later }),
    effect('eff_elsewhere', 'running', {
      target: { kind: 'session', id: 'other' },
      createdAt: later,
    }),
  ])
  try {
    const seat = requireHere(f.pool.model('session', 'seat')) as SessionModel
    expect(seat.interrupt?.id).toBe('eff_old')
    expect(seat.turnStartedAt).toBe(stamp)

    const seen: (string | undefined)[] = []
    const stop = autorun(() => seen.push(seat.interrupt?.status))
    f.publish('eff_new', effect('eff_new', 'running', { createdAt: later }))
    expect(seat.interrupt?.id).toBe('eff_new')
    f.publish('eff_new', effect('eff_new', 'failed', { createdAt: later }))
    expect(seat.interrupt?.unsuccessful).toBe(true)
    f.publish('eff_new', undefined)
    expect(seat.interrupt?.id).toBe('eff_old')
    stop()
    expect(seen).toEqual(['succeeded', 'running', 'failed', 'succeeded'])
  } finally {
    f.dispose()
  }
})

it('interrupting while the Stop is on its way; stuck only while its turn still runs', () => {
  const f = fixture([effect('eff_stop', 'running', { stage: 'interrupting' })])
  try {
    const seat = requireHere(f.pool.model('session', 'seat')) as SessionModel
    expect(seat.interrupting).toBe(true)
    expect(seat.interruptStuck).toBe(false)
    f.publish('eff_stop', {
      ...effect('eff_stop', 'failed'),
      effect: { status: 'failed', attempts: 1, error: { code: 'deadline', message: 'too slow' } },
    })
    expect(seat.interrupting).toBe(false)
    // The turn it named (the fixture's `stamp`) still runs: offer Kill.
    expect(seat.interruptStuck).toBe(true)
    expect(seat.interrupt?.error?.message).toBe('too slow')
    // A cancel is the person's own choice: nothing to offer.
    f.publish('eff_stop', effect('eff_stop', 'cancelled'))
    expect(seat.interruptStuck).toBe(false)
  } finally {
    f.dispose()
  }
})

it.each([
  { agentState: { ...session.agentState, phase: 'idle', since: later } },
  { agentState: { ...session.agentState, since: later } },
  { activityAt: later },
  { agentState: { ...session.agentState, turnStartedAt: later } },
  { status: 'exited' },
])('a Stop outcome clears on a newer observation: %j', (patch) => {
  const f = fixture([effect('eff_stop', 'failed')])
  try {
    const seat = f.pool.sessionObject('seat')
    expect(seat.interruptStuck).toBe(true)
    f.publishSession(patch)
    expect(seat.interruptStuck).toBe(false)
    // History stays available without resurfacing in the header.
    expect(seat.interrupt?.status).toBe('failed')
    expect(seat.commandStatuses).toEqual([])
  } finally {
    f.dispose()
  }
})

it('fresh output clears a failed Stop in the same working turn, including after disconnect', () => {
  const f = fixture([effect('eff_stop', 'failed')])
  const live = liveFixture(f.pool)
  try {
    const seat = f.pool.sessionObject('seat')
    expect(seat.interruptStuck).toBe(true)
    live.sessionActivity('seat', {
      busy: true,
      active: true,
      lastInputAt: null,
      lastOutputAt: later,
      activityAt: later,
    })
    expect(seat.turnStartedAt).toBe(stamp)
    expect(seat.interruptStuck).toBe(false)
    live.lost(Date.parse(later) + 1_000)
    expect(seat.interruptStuck).toBe(false)
    f.publishSession({ activityAt: later, agentState: { ...session.agentState, phase: 'unknown' } })
    expect(seat.interruptStuck).toBe(false)
    f.publishSession({ activityAt: later, agentState: session.agentState })
    // Only work AFTER the outcome clears it. A new failed attempt still shows.
    f.publish('eff_retry', effect('eff_retry', 'failed', { createdAt: '2026-11-05T12:00:10.000Z' }))
    expect(seat.interruptStuck).toBe(true)
    f.publish(
      'eff_retry',
      effect('eff_retry', 'succeeded', { createdAt: '2026-11-05T12:00:10.000Z' }),
    )
    expect(seat.interruptStuck).toBe(false)
  } finally {
    f.dispose()
  }
})

it("an issue's own work is its latest issue action record, pending while it runs (POD-6526)", () => {
  const onTask = { target: { kind: 'issue', id: 'task' } }
  const f = fixture([
    effect('eff_begin', 'succeeded', { ...onTask, kind: 'issue.begin' }),
    // Not issue work: the issue's git actions and another issue's stop.
    effect('eff_merge', 'running', { ...onTask, kind: 'issue.merge', createdAt: later }),
    effect('eff_other', 'running', {
      target: { kind: 'issue', id: 'other' },
      kind: 'issue.stop',
      createdAt: later,
    }),
  ])
  try {
    const task = requireHere(f.pool.model('issue', 'task')) as IssueModel
    expect(task.workAction?.id).toBe('eff_begin')
    expect(task.workPending).toBeUndefined()

    const seen: (string | undefined)[] = []
    const stop = autorun(() => seen.push(task.workPending))
    f.publish(
      'eff_assist',
      effect('eff_assist', 'pending', { ...onTask, kind: 'issue.assistant', createdAt: later }),
    )
    expect(task.workPending).toBe('issue.assistant')
    f.publish(
      'eff_assist',
      effect('eff_assist', 'running', { ...onTask, kind: 'issue.assistant', createdAt: later }),
    )
    f.publish(
      'eff_assist',
      effect('eff_assist', 'failed', { ...onTask, kind: 'issue.assistant', createdAt: later }),
    )
    expect(task.workPending).toBeUndefined()
    expect(task.workAction?.unsuccessful).toBe(true)
    stop()
    // One redraw per answer change: pending and running are the same answer.
    expect(seen).toEqual([undefined, 'issue.assistant', undefined])
  } finally {
    f.dispose()
  }
})

it("a move is the session's latest session.handoff record, naming its machine while it runs (POD-6422)", () => {
  const move = (id: string, status: string, createdAt = stamp) => ({
    ...effect(id, status, { kind: 'session.handoff', createdAt }),
    input: { machineId: 'laptop' },
  })
  const previous = move('eff_before', 'failed')
  const message = 'Podium could not find the saved conversation.'
  const f = fixture([
    {
      ...previous,
      effect: { ...previous.effect, error: { code: 'export-missing-transcript', message } },
    },
  ])
  try {
    const seat = requireHere(f.pool.model('session', 'seat')) as SessionModel
    expect(seat.handoff?.id).toBe('eff_before')
    expect(seat.handoffFailure).toEqual({ id: 'eff_before', message })
    // An ended move names nothing: the session stays where it is.
    expect(seat.handingOffTo).toBeUndefined()

    const seen: (string | undefined)[] = []
    const stop = autorun(() => seen.push(seat.handingOffTo))
    f.publish('eff_move', move('eff_move', 'pending', later))
    expect(seat.handoff?.id).toBe('eff_move')
    expect(seat.handingOffTo).toBe('laptop')
    expect(seat.handoffFailure).toBeUndefined()
    f.publish('eff_move', move('eff_move', 'running', later))
    f.publish('eff_move', move('eff_move', 'succeeded', later))
    expect(seat.handingOffTo).toBeUndefined()
    stop()
    // Pending and running are one answer: one redraw for each change.
    expect(seen).toEqual([undefined, 'laptop', undefined])
  } finally {
    f.dispose()
  }
})

/** An agent's approval request (POD-6674), as the feed carries it. */
const approval = (
  id: string,
  options: {
    createdAt?: string
    createdBy?: string
    decision?: 'approve' | 'deny' | null
    status?: string
    deciders?: string[]
  } = {},
) => ({
  ...(options.deciders === undefined ? {} : { deciders: options.deciders }),
  id,
  kind: 'approval',
  target: { kind: 'issue', id: 'task' },
  input: { op: { kind: 'update' }, machineId: 'host', sessionId: 'seat', issueId: 'task' },
  cancelRequested: false,
  decision: options.decision === undefined ? null : options.decision,
  effect: { status: options.status ?? 'pending', attempts: 0, stage: 'awaiting-approval' },
  createdBy: options.createdBy ?? 'operator',
  createdAt: options.createdAt ?? stamp,
  updatedAt: options.createdAt ?? stamp,
  revision: 1,
})

it('lists the approvals waiting for the viewer, oldest first, and drops one once decided', () => {
  const f = fixture([
    approval('apr_later', { createdAt: later }),
    approval('apr_first'),
    // Asked of somebody else: the viewer may read the task, not decide it.
    approval('apr_theirs', { createdBy: 'someone-else' }),
    approval('apr_decided', { decision: 'deny', status: 'cancelled' }),
    // Routed to the admins (its owner may not run it): not the viewer's.
    approval('apr_admins', { deciders: ['an-admin'] }),
    // Another member's request their owner may not run, routed to the viewer as an admin.
    approval('apr_routed', { createdBy: 'someone-else', deciders: ['operator'], createdAt: later }),
    effect('eff_stop', 'pending'),
  ])
  try {
    const ids = () => pendingApprovals(f.pool).map((model) => model.id)
    expect(ids()).toEqual(['apr_first', 'apr_later', 'apr_routed'])
    const first = requireHere(f.pool.model('effect', 'apr_first')) as EffectModel
    expect(first.approvalRequest).toEqual({
      op: { kind: 'update' },
      machineId: 'host',
      sessionId: 'seat',
      issueId: 'task',
    })
    const seen: string[][] = []
    const stop = autorun(() => seen.push(ids()))
    f.publish('apr_first', approval('apr_first', { decision: 'approve' }))
    expect(ids()).toEqual(['apr_later', 'apr_routed'])
    stop()
    expect(seen).toEqual([
      ['apr_first', 'apr_later', 'apr_routed'],
      ['apr_later', 'apr_routed'],
    ])
  } finally {
    f.dispose()
  }
})

it('a start refused for its credential names the refusal by its code, never by its sentence', () => {
  const refusedLaunch = (code: string, message: string) => ({
    ...effect('eff_launch', 'failed', { kind: 'session.launch' }),
    effect: { status: 'failed', attempts: 1, error: { code, message } },
  })
  const f = fixture([
    refusedLaunch(
      'credential:needs-attention',
      'This credential needs attention before it can be used. Renew it or pick another.',
    ),
  ])
  try {
    const seat = requireHere(f.pool.model('session', 'seat')) as SessionModel
    expect(seat.launch?.id).toBe('eff_launch')
    expect(seat.launchRefusal).toBe('needs-attention')
    // Reworded sentence, same code: the same refusal.
    f.publish('eff_launch', refusedLaunch('credential:needs-attention', 'Reworded entirely.'))
    expect(seat.launchRefusal).toBe('needs-attention')
    // The sentence of a refusal under another code: not a credential refusal.
    f.publish(
      'eff_launch',
      refusedLaunch(
        'refused',
        'This credential needs attention before it can be used. Renew it or pick another.',
      ),
    )
    expect(seat.launchRefusal).toBeUndefined()
    // An unknown refusal code from a newer server is not guessed at.
    f.publish('eff_launch', refusedLaunch('credential:from-the-future', 'Something.'))
    expect(seat.launchRefusal).toBeUndefined()
  } finally {
    f.dispose()
  }
})

it('a queued "Remove worktree" is on the issue at once, pending, before the server named its machine (POD-8015)', () => {
  const f = fixture([])
  try {
    const task = requireHere(f.pool.model('issue', 'task')) as IssueModel
    expect(task.commandStatuses).toEqual([])
    // The queued create paints the record from its input: no `machineId` until the server's.
    f.publish(
      'eff_free',
      effect('eff_free', 'pending', {
        kind: 'worktree.free',
        target: { kind: 'issue', id: 'task' },
      }),
    )
    const [record] = task.commandStatuses
    expect(record?.id).toBe('eff_free')
    expect(record?.statusText).toMatchObject({
      title: 'Remove worktree',
      line: 'Waiting for the machine',
      tone: 'waiting',
    })
    expect(task.commandStatus('worktree.free')?.inFlight).toBe(true)
  } finally {
    f.dispose()
  }
})

it('a save may be cancelled while it waits; once its machine has it, only "Stop waiting" while the machine is offline (POD-8060)', () => {
  const f = fixture([effect('eff_save', 'pending', { kind: 'file.write' })])
  try {
    const save = requireHere(f.pool.model('effect', 'eff_save')) as EffectModel
    expect(save.canCancel).toBe(true)
    expect(save.cancelLabel).toBe('Cancel')
    expect(save.statusText).toMatchObject({ title: 'Save file' })
    // Handed over: the machine has it. Its state is not known here, so nothing is offered: the
    // server refuses a cancel while the machine is online.
    f.publish('eff_save', effect('eff_save', 'running', { kind: 'file.write' }))
    expect(save.canCancel).toBe(false)
    expect(save.cancelLabel).toBe('Stop waiting')
    f.publish('eff_save', effect('eff_save', 'succeeded', { kind: 'file.write' }))
    expect(save.canCancel).toBe(false)
    expect(save.cancelLabel).toBe('Cancel')
  } finally {
    f.dispose()
  }
})
