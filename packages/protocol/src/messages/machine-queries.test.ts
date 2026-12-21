/**
 * The machine query declaration and frames (POD-8022): what a declaration may not say, and the
 * bounds the frames hold.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { GitReadOp, RepoOp } from './discovery'
import {
  MACHINE_QUERY_CONTROL_TYPES,
  MACHINE_QUERY_DEFAULT_ANSWER_BYTES,
  MACHINE_QUERY_KINDS,
  MACHINE_QUERY_KINDS_BY_NAME,
  MACHINE_QUERY_MESSAGE_MAX,
  MACHINE_QUERY_REASONS,
  MachineQueryAnswerMessage,
  MachineQueryMessage,
  machineControlKind,
  machineQueryKind,
  machineQueryMessage,
  TEST_CONTROL,
  TEST_ECHO_QUERY,
} from './machine-queries'
import { DAEMON_PLANE_CLASS } from './message-class'

const base = {
  kind: 'test.declared',
  request: z.object({}),
  answer: z.object({}),
  timeoutMs: 1_000,
  askedBy: ['server'] as const,
}

describe('declaring a machine query kind', () => {
  it('fills the defaults', () => {
    expect(machineQueryKind(base)).toMatchObject({
      maxAnswerBytes: MACHINE_QUERY_DEFAULT_ANSWER_BYTES,
      secret: false,
    })
  })

  it.each([
    ['an empty name', { kind: '' }],
    ['a name over 128 characters', { kind: 'k'.repeat(129) }],
    ['an answer bound over 4 MiB', { maxAnswerBytes: 4 * 1024 * 1024 + 1 }],
    ['an answer bound of zero', { maxAnswerBytes: 0 }],
    ['a time limit over 130 s', { timeoutMs: 130_001 }],
    ['a time limit of zero', { timeoutMs: 0 }],
    ['nobody who may ask', { askedBy: [] }],
    ['a secret a member may ask', { secret: true, askedBy: ['member'] }],
  ])('refuses %s', (_name, change) => {
    expect(() => machineQueryKind({ ...base, ...change } as never)).toThrow()
  })

  it('declares dir.browse as the design says', () => {
    expect(MACHINE_QUERY_KINDS.dirBrowse).toMatchObject({
      kind: 'dir.browse',
      maxAnswerBytes: 512 * 1024,
      timeoutMs: 20_000,
      askedBy: ['member', 'server'],
      secret: false,
    })
    expect(MACHINE_QUERY_KINDS_BY_NAME.get('dir.browse')).toBe(MACHINE_QUERY_KINDS.dirBrowse)
    // The test kind is shared, but declared for production nowhere.
    expect(MACHINE_QUERY_KINDS_BY_NAME.has(TEST_ECHO_QUERY.kind)).toBe(false)
  })

  it('declares bounded inventory and model probes for both askers', () => {
    const refresh = MACHINE_QUERY_KINDS.machineRefresh
    expect(refresh.askedBy).toEqual(['member', 'server'])
    expect(refresh.timeoutMs).toBeLessThanOrEqual(130_000)
    expect(refresh.request.safeParse({ what: ['inventory'] }).success).toBe(true)
    expect(refresh.request.safeParse({ what: [] }).success).toBe(false)
    expect(refresh.request.safeParse({ what: ['other'] }).success).toBe(false)
    expect(refresh.answer.safeParse({ changed: true }).success).toBe(true)
    expect(refresh.answer.safeParse({ changed: 'true' }).success).toBe(false)
    expect(refresh.request.parse({ what: ['models'] })).toEqual({ what: ['models'] })
    expect(refresh.request.parse({ what: ['inventory', 'models'] })).toEqual({
      what: ['inventory', 'models'],
    })
  })

  it('keeps snapshot reads server-only with the existing session fields and limit', () => {
    const snapshot = MACHINE_QUERY_KINDS.sessionSnapshot
    expect(snapshot.askedBy).toEqual(['server'])
    expect(snapshot.timeoutMs).toBe(10_000)
    expect(snapshot.request.parse({ sessionId: 'snapshot-session' })).toEqual({
      sessionId: 'snapshot-session',
    })
    expect(snapshot.request.safeParse({ sessionId: '' }).success).toBe(false)
    expect(
      snapshot.answer.parse({ sessionId: 'snapshot-session', result: { reason: 'not_running' } }),
    ).toEqual({
      sessionId: 'snapshot-session',
      result: { reason: 'not_running' },
    })
    expect(
      snapshot.answer.safeParse({ sessionId: '', result: { reason: 'not_running' } }).success,
    ).toBe(false)
  })

  it('bounds the request path of dir.browse', () => {
    const request = MACHINE_QUERY_KINDS.dirBrowse.request
    expect(request.safeParse({ path: 'p'.repeat(4096) }).success).toBe(true)
    expect(request.safeParse({ path: 'p'.repeat(4097) }).success).toBe(false)
  })

  it('only accepts known file.asset types and returns canonical MIME values', () => {
    const { answer } = MACHINE_QUERY_KINDS.fileAsset
    const slice = { size: 0, dataBase64: '' }
    for (const contentType of ['application/xhtml+xml', 'image/custom', 'image/png, text/html']) {
      expect(answer.safeParse({ ...slice, contentType }).success).toBe(false)
    }
    expect(answer.parse({ ...slice, contentType: ' IMAGE/SVG+XML ; extra=bad' }).contentType).toBe(
      'image/svg+xml',
    )
  })

  it('declares file viewer kinds with ten-second limits and a four-MiB read answer', () => {
    expect(MACHINE_QUERY_KINDS.fileRead).toMatchObject({
      kind: 'file.read',
      timeoutMs: 10_000,
      maxAnswerBytes: 4 * 1024 * 1024,
      askedBy: ['member', 'server'],
    })
    expect(MACHINE_QUERY_KINDS.fileList).toMatchObject({
      kind: 'file.list',
      timeoutMs: 10_000,
      askedBy: ['member', 'server'],
    })
  })
})

describe('declaring a live control kind (POD-8123)', () => {
  it('is server-asked control, never a secret; a query is not control', () => {
    const control = machineControlKind({ ...base, kind: 'test.declared-control' })
    expect(control).toMatchObject({ control: true, askedBy: ['server'], secret: false })
    expect(machineQueryKind(base).control).toBe(false)
    expect(TEST_CONTROL.control).toBe(true)
    expect(MACHINE_QUERY_KINDS_BY_NAME.has(TEST_CONTROL.kind)).toBe(false)
  })

  it('declares desktop.act as the one production control kind, under the largest answer', () => {
    const controls = Object.values(MACHINE_QUERY_KINDS).filter((kind) => kind.control)
    expect(controls.map((kind) => kind.kind)).toEqual(['desktop.act'])
    expect(MACHINE_QUERY_KINDS.desktopAct).toMatchObject({
      timeoutMs: 25_000,
      maxAnswerBytes: 4 * 1024 * 1024,
      askedBy: ['server'],
    })
  })

  it('a control frame carries its link number; a query frame need not', () => {
    const frame = {
      type: 'machineQuery',
      id: '00000000-0000-4000-8000-000000000001',
      kind: 'desktop.act',
      request: {},
      timeoutMs: 1_000,
    }
    expect(MachineQueryMessage.parse({ ...frame, seq: 3 }).seq).toBe(3)
    expect(MachineQueryMessage.safeParse({ ...frame, seq: 0 }).success).toBe(false)
    expect(MachineQueryMessage.parse(frame).seq).toBeUndefined()
  })
})

describe('the frames', () => {
  it('has thirteen reasons', () => {
    expect(MACHINE_QUERY_REASONS).toHaveLength(13)
  })

  it('a query id is a UUID and its time limit at most 130 s', () => {
    const frame = {
      type: 'machineQuery',
      id: '6f1c2a4e-1b7d-4c55-9a3e-2d8f0b6c7e91',
      kind: 'dir.browse',
      request: {},
      timeoutMs: 20_000,
    }
    expect(MachineQueryMessage.safeParse(frame).success).toBe(true)
    expect(MachineQueryMessage.safeParse({ ...frame, id: 'q1' }).success).toBe(false)
    expect(MachineQueryMessage.safeParse({ ...frame, timeoutMs: 130_001 }).success).toBe(false)
  })

  it('an answer reason is from the closed list and its message bounded', () => {
    const frame = {
      type: 'machineQueryAnswer',
      id: '6f1c2a4e-1b7d-4c55-9a3e-2d8f0b6c7e91',
      ok: false,
      reason: 'failed',
      message: 'No such folder',
    }
    expect(MachineQueryAnswerMessage.safeParse(frame).success).toBe(true)
    expect(MachineQueryAnswerMessage.safeParse({ ...frame, reason: 'nope' }).success).toBe(false)
    expect(
      MachineQueryAnswerMessage.safeParse({
        ...frame,
        message: 'm'.repeat(MACHINE_QUERY_MESSAGE_MAX + 1),
      }).success,
    ).toBe(false)
    expect(machineQueryMessage('m'.repeat(5_000))).toHaveLength(MACHINE_QUERY_MESSAGE_MAX)
  })

  it('the query frames are never queued, and the answer has a class', () => {
    expect([...MACHINE_QUERY_CONTROL_TYPES].sort()).toEqual(['machineQuery', 'machineQueryCancel'])
    expect(DAEMON_PLANE_CLASS.machineQueryAnswer).toBeDefined()
  })
})

it('reads are machine queries; the operations that change a repository are not (POD-8067)', () => {
  const reads = new Set<string>(GitReadOp.options)
  // Kept for the daemon's own commands (`localRepoOp`); no frame carries them.
  expect(RepoOp.options.filter((op) => !reads.has(op)).sort()).toEqual([
    'branchDelete',
    'worktreeRemove',
  ])
  for (const op of RepoOp.options) {
    const request = { op, cwd: '/repo' }
    expect(MACHINE_QUERY_KINDS.gitRead.request.safeParse(request).success).toBe(reads.has(op))
  }
})
