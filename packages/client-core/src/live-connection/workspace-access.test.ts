import { afterEach, expect, it, vi } from 'vitest'
import { HttpDeltaSource, SyncCancelledError } from '../sync-stream'
import { WorkspaceAccess } from './workspace-access'
import { workspaceNotice, workspaceRefusalOf } from './workspace-close'

afterEach(() => vi.useRealTimers())

it('asks for close details, checks once a minute, then resumes after a lift', async () => {
  vi.useFakeTimers()
  const access = new WorkspaceAccess()
  const show = vi.fn()
  const resume = vi.fn()
  const check = vi
    .fn()
    .mockImplementationOnce(async () => {
      await access.observe(
        Promise.resolve(
          Response.json(
            {
              error: 'workspace_suspended',
              reason: 'abuse',
              message: 'Contact the team.',
            },
            { status: 403 },
          ),
        ),
      )
      return { kind: 'unreachable' }
    })
    .mockResolvedValueOnce({ kind: 'unreachable' })
    .mockResolvedValue({ kind: 'valid' })
  const stop = access.watch({ check, show, resume, settings: async () => undefined })
  access.closed('suspended')
  access.closed('suspended')
  await vi.advanceTimersByTimeAsync(59_999)
  expect(check).toHaveBeenCalledOnce()
  expect(workspaceNotice(show.mock.lastCall?.[0].refusal)).toMatchObject({
    detail: 'Podium suspended this workspace. Please contact support.',
    message: 'Contact the team.',
  })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(check).toHaveBeenCalledTimes(2)
  expect(resume).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(check).toHaveBeenCalledTimes(3)
  expect(resume).toHaveBeenCalledOnce()
  stop()
})

it('deletion wins over pending suspension checks and stops retries', async () => {
  vi.useFakeTimers()
  const access = new WorkspaceAccess()
  const show = vi.fn()
  const check = vi.fn().mockResolvedValue({ kind: 'valid' })
  const resume = vi.fn()
  const stop = access.watch({ check, show, resume, settings: async () => 'https://example.com' })
  access.closed('suspended')
  access.closed('deleted')
  access.closed('suspended')
  await vi.advanceTimersByTimeAsync(600_000)
  expect(check).toHaveBeenCalledOnce()
  expect(show).toHaveBeenLastCalledWith({ refusal: { kind: 'deleted' } })
  expect(resume).not.toHaveBeenCalled()
  stop()
})

it('ignores a plan refusal and an answer from a previous profile', async () => {
  expect(workspaceRefusalOf(403, { code: 'plan_limit_reached' })).toBeUndefined()
  expect(workspaceRefusalOf(410, { error: 'workspace_suspended' })).toBeUndefined()
  const access = new WorkspaceAccess()
  const show = vi.fn()
  const options = { show, check: vi.fn(), resume: vi.fn(), settings: vi.fn() }
  const stop = access.watch(options)
  const late = access.observe(
    Promise.resolve(Response.json({ error: 'workspace_deleted' }, { status: 410 })),
  )
  stop()
  const next = access.watch(options)
  await late
  expect(show).not.toHaveBeenCalled()
  next()
})

it('cleans up on 410 or 4410 and confirms a missing workspace before leaving it', async () => {
  const access = new WorkspaceAccess()
  const erase = vi.fn(async () => false)
  const show = vi.fn()
  const resume = vi.fn()
  const options = { erase, show, check: vi.fn(), resume, settings: vi.fn() }
  let stop = access.watch(options)
  await access.observe(
    Promise.resolve(Response.json({ error: 'workspace_not_found' }, { status: 404 })),
  )
  expect(erase).toHaveBeenCalledWith('not-found', expect.any(Function))
  expect(show).not.toHaveBeenCalled()
  erase.mockResolvedValue(true)
  await access.observe(
    Promise.resolve(Response.json({ error: 'workspace_not_found' }, { status: 404 })),
  )
  expect(show).not.toHaveBeenCalled()
  expect(resume).toHaveBeenCalledOnce()
  await access.observe(
    Promise.resolve(Response.json({ error: 'workspace_not_found' }, { status: 404 })),
  )
  expect(resume).toHaveBeenCalledOnce()
  expect(erase).toHaveBeenCalledTimes(2)
  stop()
  stop = access.watch(options)
  await access.observe(
    Promise.resolve(Response.json({ error: 'workspace_deleted' }, { status: 410 })),
  )
  expect(erase).toHaveBeenLastCalledWith('deleted', expect.any(Function))
  stop()
  stop = access.watch(options)
  access.closed('deleted')
  expect(erase).toHaveBeenLastCalledWith('deleted', expect.any(Function))
  stop()
})

it('a late missing-workspace check cannot erase a switched profile or repeat a conclusive deletion', async () => {
  for (const ending of ['switch', 'delete'] as const) {
    const access = new WorkspaceAccess()
    const erased: string[] = []
    let confirm!: () => void
    const confirmation = new Promise<void>((resolve) => {
      confirm = resolve
    })
    const erase = vi.fn(async (reason: string, current: () => boolean) => {
      if (reason === 'not-found') await confirmation
      if (!current()) return false
      erased.push(reason)
      return true
    })
    const stop = access.watch({
      erase,
      show: vi.fn(),
      check: vi.fn(),
      settings: vi.fn(),
      resume: vi.fn(),
    })
    const pending = access.observe(
      Promise.resolve(Response.json({ error: 'workspace_not_found' }, { status: 404 })),
    )
    await vi.waitFor(() => expect(erase).toHaveBeenCalledOnce())
    if (ending === 'switch') stop()
    else access.closed('deleted')
    confirm()
    await pending
    expect(erased).toEqual(ending === 'switch' ? [] : ['deleted'])
    stop()
  }
})

it.each([
  [403, 'workspace_suspended'],
  [410, 'workspace_deleted'],
] as const)('cancels sync without expiring the account on %s', async (status, error) => {
  const delta = new HttpDeltaSource({
    origin: 'https://example.test',
    streamingFetch: {
      fetch: async () => Response.json({ error }, { status }),
      credentials: 'include',
    },
  })
  await expect(
    delta.changesRange({ feedId: 'feed-1', epoch: 'epoch-1', seq: 5 }),
  ).rejects.toBeInstanceOf(SyncCancelledError)
})
