import { describe, expect, it } from 'vitest'
import {
  COMMAND_REASONS,
  type CommandStatusInput,
  commandReasonText,
  commandStatusKinds,
  commandStatusOf,
  commandStatusText,
  defineCommandStatus,
  sessionParkStatus,
  worktreeFreeStatus,
} from './index'

const at = (iso: string) => iso.slice(11, 16)
const base: CommandStatusInput = {
  kind: 'worktree.free',
  status: 'pending',
  cancelRequested: false,
  machineName: 'runner',
  formatTime: at,
}
const text = (input: Partial<CommandStatusInput>) =>
  commandStatusText(worktreeFreeStatus, { ...base, ...input })

describe('commandStatusText (POD-8015)', () => {
  it('waiting: offline, queued, not known, with and without a latest start', () => {
    expect(text({ machineOnline: false })).toEqual({
      title: 'Remove worktree',
      line: 'Waiting for runner (offline)',
      tone: 'waiting',
    })
    expect(text({ machineOnline: true }).line).toBe('Queued on runner')
    expect(text({}).line).toBe('Waiting for runner')
    expect(text({ machineOnline: false, deadline: '2026-12-09T14:32:00.000Z' }).line).toBe(
      'Waiting for runner (offline); starts by 14:32, or not at all',
    )
    expect(text({ machineOnline: true, machineName: undefined }).line).toBe('Queued on the machine')
  })

  it('cancelling, while it waits and while it runs', () => {
    expect(text({ cancelRequested: true, machineOnline: true }).line).toBe('Cancelling…')
    expect(text({ cancelRequested: true, machineOnline: false }).line).toBe(
      'Cancelling… runner is offline',
    )
    expect(text({ status: 'running', cancelRequested: true })).toMatchObject({
      line: 'Cancelling…',
      tone: 'running',
    })
  })

  it('running, with its stage and an offline machine', () => {
    expect(text({ status: 'running', machineOnline: true })).toEqual({
      title: 'Remove worktree',
      line: 'Removing the worktree',
      tone: 'running',
    })
    expect(text({ status: 'running', stage: 'checking', machineOnline: false }).line).toBe(
      'Removing the worktree (checking); runner is offline',
    )
  })

  it('running at a declared step shows its text; an unknown step its name (POD-8017)', () => {
    const stepped = { ...worktreeFreeStatus, stages: { downloading: 'Downloading on {machine}' } }
    const at = (stage: string, machineOnline = true) =>
      commandStatusText(stepped, { ...base, status: 'running', stage, machineOnline }).line
    expect(at('downloading')).toBe('Downloading on runner')
    expect(at('downloading', false)).toBe('Downloading on runner; runner is offline')
    expect(at('verifying')).toBe('Removing the worktree (verifying)')
    // A step name that is a property of every object is no declared step.
    expect(at('toString')).toBe('Removing the worktree (toString)')
  })

  it('done: the declaration names the kept branch', () => {
    expect(text({ status: 'succeeded', result: { outcome: 'freed', branch: 'issue/x' } })).toEqual({
      title: 'Remove worktree',
      line: 'Worktree removed; branch issue/x kept',
      tone: 'success',
    })
    expect(text({ status: 'succeeded', result: { outcome: 'gone' } }).line).toBe(
      'The worktree was already gone',
    )
    expect(text({ status: 'succeeded' }).line).toBe('Done')
  })

  it('failed: a shortfall reads its declared text and lists what to act on', () => {
    const dirty = text({
      status: 'failed',
      error: { code: 'kept-dirty', message: 'stored text' },
      result: { outcome: 'kept-dirty', changes: [' M src/app.ts'] },
    })
    expect(dirty).toEqual({
      title: 'Remove worktree',
      line: `Failed: ${worktreeFreeStatus.reasons['kept-dirty']}`,
      tone: 'failure',
      detail: [' M src/app.ts'],
    })
    const many = text({
      status: 'failed',
      error: { code: 'kept-dirty', message: '' },
      result: { outcome: 'kept-dirty', changes: Array.from({ length: 25 }, (_, i) => `f${i}`) },
    })
    expect(many.detail).toHaveLength(21)
    expect(many.detail?.[20]).toBe('… and 5 more')
    expect(
      text({
        status: 'failed',
        error: { code: 'refused', message: '' },
        result: { outcome: 'refused', reason: 'primary working tree' },
      }).detail,
    ).toEqual(['primary working tree'])
  })

  it('failed: a reason any command has, a free-text reason, and none', () => {
    expect(text({ status: 'failed', error: { code: 'unknown-kind', message: 'x' } }).line).toBe(
      'Failed: runner does not know this command. Update Podium on runner, then try again.',
    )
    expect(
      text({ status: 'failed', error: { code: 'failed', message: 'session is archived' } }).line,
    ).toBe('Failed: session is archived')
    expect(text({ status: 'failed' }).line).toBe('Failed: It failed; no reason was given.')
  })

  it('cancelled, and skipped by the machine', () => {
    expect(text({ status: 'cancelled' })).toEqual({
      title: 'Remove worktree',
      line: 'Cancelled',
      tone: 'neutral',
    })
    expect(text({ status: 'cancelled', error: { code: 'skipped', message: '' } }).line).toBe(
      'Cancelled: runner skipped it: something else needed the same thing at that moment.',
    )
  })

  it('expired: too late, with and without the time', () => {
    expect(text({ status: 'expired', deadline: '2026-12-09T14:32:00.000Z' })).toEqual({
      title: 'Remove worktree',
      line: 'Too late: runner did not connect before 14:32. Nothing was done.',
      tone: 'failure',
    })
    expect(text({ status: 'expired' }).line).toBe(
      'Too late: runner did not connect in time. Nothing was done. Try again once it is online.',
    )
  })

  it('unknown, and a status this reader does not know', () => {
    expect(
      text({ status: 'unknown', error: { code: 'daemon-history-replaced', message: '' } }),
    ).toMatchObject({
      line: `Not known whether it happened: ${COMMAND_REASONS['daemon-history-replaced'].replaceAll('{machine}', 'runner')}`,
      tone: 'failure',
    })
    expect(text({ status: 'paused' }).line).toBe('Not known whether it happened.')
  })

  it('a kind with no declaration falls back to its name and the stored message', () => {
    expect(
      commandStatusText(undefined, {
        ...base,
        kind: 'session.park',
        status: 'failed',
        error: { code: 'no-such-thing', message: 'the machine said no' },
      }),
    ).toEqual({ title: 'session.park', line: 'Failed: the machine said no', tone: 'failure' })
    expect(
      commandStatusText(undefined, { ...base, kind: 'session.park', status: 'running' }).line,
    ).toBe('Running')
  })

  it('a declaration whose functions throw on a result of another shape still answers', () => {
    const strict = defineCommandStatus<{ n: number }>({
      kind: 'test.strict',
      title: 'Strict',
      running: 'Going',
      done: (r) => `${r.n.toFixed(1)}`,
      cancel: 'any-time',
      reasons: {},
    })
    expect(commandStatusText(strict, { ...base, status: 'succeeded', result: {} }).line).toBe(
      'Done',
    )
  })

  it('the registry knows worktree.free; a reason text fills the machine in', () => {
    expect(commandStatusOf('worktree.free')).toBe(worktreeFreeStatus)
    expect(commandStatusKinds()).toContain('worktree.free')
    expect(commandReasonText(undefined, 'machine-deleted')).toBe(
      'The machine was removed from the workspace before it reported back.',
    )
    expect(commandReasonText(worktreeFreeStatus, 'in-use', 'runner')).toBe(
      worktreeFreeStatus.reasons['in-use'],
    )
    expect(commandReasonText(undefined, 'free text')).toBeUndefined()
  })
})

describe('park trouble text (POD-8018)', () => {
  it.each([
    'failed',
    'unknown',
  ])('keeps the full stored %s text, including the machine and recovery step', (status) => {
    const message =
      status === 'failed'
        ? sessionParkStatus.failed!('its end was not confirmed').replace('{machine}', 'build-box')
        : sessionParkStatus.unknown!.replace('{machine}', 'build-box')
    expect(
      commandStatusText(sessionParkStatus, {
        ...base,
        kind: 'session.park',
        status,
        error: { code: status === 'failed' ? 'failed' : 'daemon-history-replaced', message },
      }),
    ).toEqual({ title: "End the session's process", line: message, tone: 'failure' })
    expect(message).toContain('It may still be running there.')
    if (status === 'failed') expect(message).toContain('Resume the session and end it again')
  })
})

describe('folder command status (POD-8061)', () => {
  it.each([
    'folder.create',
    'folder.rename',
    'repo.create',
  ])('%s shows waiting, Too late and the machine detail', (kind) => {
    const view = commandStatusOf(kind)!
    const input = { ...base, kind }
    expect(commandStatusText(view, { ...input, machineOnline: false }).line).toContain('(offline)')
    expect(commandStatusText(view, { ...input, status: 'expired' }).line).toContain('Too late')
    expect(
      commandStatusText(view, {
        ...input,
        status: 'failed',
        error: { code: 'already-exists', message: '' },
      }).line,
    ).toBe('Failed: The folder already exists')
    expect(
      commandStatusText(view, {
        ...input,
        status: 'failed',
        error: { code: 'dir-op', message: '' },
        result: { error: 'The machine refused this folder' },
      }).detail,
    ).toContain('The machine refused this folder')
    expect(view.cancel).toBe('before-start')
    expect(
      commandStatusText(view, { ...input, status: 'succeeded', result: { path: '/projects/new' } })
        .line,
    ).toBe(
      kind === 'repo.create'
        ? 'Created and registered'
        : kind === 'folder.rename'
          ? 'Renamed'
          : 'Created',
    )
  })
})
