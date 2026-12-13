/**
 * `podium command` and `podium issue remove-worktree` (POD-8015): what they print and the exit
 * codes they mean, over a fake server that answers `effects.wait`, `effects.list` and
 * `sync.submit` from one record.
 */
import type { IssueTrpc } from '@podium/issue-client'
import { describe, expect, it } from 'vitest'
import { runCommandCli } from './command-cli'
import { exitCodeOf, runIssueCliOutcome } from './issue-cli'

const ISSUE_ID = 'iss_one'

interface FakeRecord {
  id: string
  status: string
  error?: { code: string; message: string }
  result?: unknown
  /** The step it is at while it runs (POD-8017). */
  stage?: string
  /** The status after the next `effects.wait` with a wait. */
  next?: string
}

function fakeServer(record: FakeRecord, opts: { refuse?: string } = {}) {
  const submitted: { command: string; input: unknown }[] = []
  const waits: unknown[] = []
  const reply = () => ({
    record: {
      id: record.id,
      kind: 'worktree.free',
      target: { kind: 'issue', id: ISSUE_ID },
      machineId: 'm1',
      cancelRequested: false,
      createdAt: '2026-12-09T08:00:00.000Z',
      updatedAt: '2026-12-09T08:00:00.000Z',
      revision: 1,
      ...(record.result === undefined ? {} : { result: record.result }),
      effect: {
        status: record.status,
        ...(record.stage === undefined ? {} : { stage: record.stage }),
        ...(record.error === undefined ? {} : { error: record.error }),
      },
    },
    machineOnline: true,
    machineName: 'build-box',
  })
  const client = {
    issues: {
      get: { query: async ({ id }: { id: string }) => (id === 'POD-1' ? { id: ISSUE_ID } : null) },
    },
    effects: {
      wait: {
        query: async (input: { id: string; waitMs: number }) => {
          waits.push(input)
          if (input.id !== record.id) throw new Error('No such command, or you may not see it.')
          if (input.waitMs > 0 && record.next !== undefined) record.status = record.next
          return reply()
        },
      },
      list: { query: async () => [reply()] },
    },
    sync: {
      submit: {
        mutate: async (envelope: { command: string; input: { id: string } }) => {
          submitted.push({ command: envelope.command, input: envelope.input })
          if (opts.refuse !== undefined) {
            return { outcome: 'rejected', refusal: { kind: 'conflict', message: opts.refuse } }
          }
          if (envelope.command === 'effects.create') record.id = envelope.input.id
          return {
            outcome: 'applied',
            result: {},
            receipt: { feedId: 'f', epoch: 'e', seq: 1 },
            replayed: false,
          }
        },
      },
    },
  }
  return { client: client as unknown as IssueTrpc, submitted, waits }
}

describe('podium command show', () => {
  it.each([
    ['succeeded', { outcome: 'freed', branch: 'issue/x' }, undefined, 0, /Worktree removed/],
    [
      'failed',
      { outcome: 'kept-dirty', changes: [' M a.ts'] },
      { code: 'kept-dirty', message: 'The worktree has changes.' },
      1,
      /Failed/,
    ],
    ['cancelled', undefined, undefined, 1, /Cancelled/],
    ['expired', undefined, undefined, 1, /Too late/],
    ['unknown', undefined, undefined, 1, /Not known/],
    ['pending', undefined, undefined, 75, /Queued on build-box/],
  ] as const)('%s exits %i', async (status, result, error, code, text) => {
    const { client } = fakeServer({
      id: 'eff_1',
      status,
      ...(result === undefined ? {} : { result }),
      ...(error === undefined ? {} : { error }),
    })
    const out = await runCommandCli(['show', 'eff_1'], client)
    expect(out.exitCode).toBe(code)
    expect(out.output).toMatch(text)
  })

  it('a running command at a step its kind does not declare shows the step by its name (POD-8017)', async () => {
    const { client } = fakeServer({ id: 'eff_1', status: 'running', stage: 'checking-locks' })
    const out = await runCommandCli(['show', 'eff_1'], client)
    expect(out.exitCode).toBe(75)
    expect(out.output).toContain('Removing the worktree (checking-locks)')
  })

  it('--wait follows it until it ends', async () => {
    const { client, waits } = fakeServer({
      id: 'eff_1',
      status: 'running',
      next: 'succeeded',
      result: { outcome: 'gone' },
    })
    const out = await runCommandCli(['show', 'eff_1', '--wait=5', '--json'], client)
    expect(out.exitCode).toBe(0)
    expect(JSON.parse(out.output)).toMatchObject({ ok: true, exitCode: 0 })
    expect(waits.some((w) => (w as { waitMs: number }).waitMs > 0)).toBe(true)
  })

  it('a command still running when the wait ends exits 75', async () => {
    const { client } = fakeServer({ id: 'eff_1', status: 'running' })
    expect((await runCommandCli(['show', 'eff_1', '--wait=0'], client)).exitCode).toBe(75)
  })

  it.each([
    [['show']],
    [['show', 'eff_1', '--wait=abc']],
    [['show', 'eff_1', '--bogus']],
    [['list']],
    [['list', '--issue', 'POD-1', '--machine', 'm1']],
    [['frobnicate']],
  ])('%j is a usage error: exit 2', async (argv) => {
    const { client } = fakeServer({ id: 'eff_1', status: 'succeeded' })
    const error = await runCommandCli(argv, client).then(
      () => undefined,
      (err: unknown) => err,
    )
    expect(exitCodeOf(error)).toBe(2)
  })
})

describe('podium command cancel and list', () => {
  it('cancel exits 0 once accepted; a refusal says why and exits 1', async () => {
    const accepted = fakeServer({ id: 'eff_1', status: 'pending' })
    expect((await runCommandCli(['cancel', 'eff_1'], accepted.client)).exitCode).toBe(0)
    expect(accepted.submitted).toEqual([{ command: 'effects.cancel', input: { id: 'eff_1' } }])
    const refused = fakeServer({ id: 'eff_1', status: 'running' }, { refuse: 'It has started.' })
    const error = await runCommandCli(['cancel', 'eff_1'], refused.client).then(
      () => undefined,
      (err: unknown) => err,
    )
    expect(String(error)).toMatch(/It has started/)
    expect(exitCodeOf(error)).toBe(1)
  })

  it('lists an issue’s commands and exits 0', async () => {
    const { client } = fakeServer({
      id: 'eff_1',
      status: 'failed',
      error: { code: 'in-use', message: 'x' },
    })
    const out = await runCommandCli(['list', '--issue', 'POD-1'], client)
    expect(out.exitCode).toBe(0)
    expect(out.output).toMatch(/^eff_1 {2}Remove worktree: Failed/)
  })
})

describe('podium issue remove-worktree', () => {
  it('asks, and without --wait answers at once with how to follow it', async () => {
    const { client, submitted } = fakeServer({ id: '', status: 'pending' })
    const out = await runIssueCliOutcome(['remove-worktree', 'POD-1'], client)
    expect(out.exitCode).toBe(0)
    expect(submitted[0]).toMatchObject({
      command: 'effects.create',
      input: { kind: 'worktree.free', target: { kind: 'issue', id: ISSUE_ID }, input: {} },
    })
    expect(out.output).toMatch(/podium command show eff_/)
  })

  it('--force asks the machine to discard changes while keeping the branch', async () => {
    const { client, submitted } = fakeServer({ id: '', status: 'pending' })
    await runIssueCliOutcome(['remove-worktree', 'POD-1', '--force'], client)
    expect(submitted[0]).toMatchObject({
      input: { kind: 'worktree.free', input: { forced: true } },
    })
  })

  it('--wait exits with how it ended', async () => {
    const removed = fakeServer({
      id: '',
      status: 'running',
      next: 'succeeded',
      result: { outcome: 'freed' },
    })
    expect(
      (await runIssueCliOutcome(['remove-worktree', 'POD-1', '--wait'], removed.client)).exitCode,
    ).toBe(0)
    const kept = fakeServer({
      id: '',
      status: 'running',
      next: 'failed',
      error: { code: 'kept-dirty', message: 'kept' },
      result: { outcome: 'kept-dirty', changes: [] },
    })
    expect(
      (await runIssueCliOutcome(['remove-worktree', 'POD-1', '--wait=10'], kept.client)).exitCode,
    ).toBe(1)
  })

  it('a bad --wait is a usage error: exit 2', async () => {
    const { client } = fakeServer({ id: '', status: 'pending' })
    const error = await runIssueCliOutcome(['remove-worktree', 'POD-1', '--wait=-3'], client).then(
      () => undefined,
      (err: unknown) => err,
    )
    expect(exitCodeOf(error)).toBe(2)
  })

  it('a refusal says why and exits 1', async () => {
    const { client } = fakeServer(
      { id: '', status: 'pending' },
      { refuse: 'Only a closed issue’s worktree is removed. Close the issue first.' },
    )
    const error = await runIssueCliOutcome(['remove-worktree', 'POD-1'], client).then(
      () => undefined,
      (err: unknown) => err,
    )
    expect(String(error)).toMatch(/Close the issue first/)
    expect(exitCodeOf(error)).toBe(1)
  })
})
