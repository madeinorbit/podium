import { expect, it, vi } from 'vitest'
import { createAuthClient } from './auth'
import { cookieCredentials } from './storage'
import { eraseGoneWorkspace } from './workspace-erasure'

const A = JSON.stringify(['ws-a', 'member'])
const B = JSON.stringify(['ws-b', 'member'])

it.each([
  'deleted',
  'not-found',
] as const)('erases only the held workspace namespace after %s', async (reason) => {
  const replicas = new Set([A, B])
  const transcripts = new Set([A, B])
  const workspaces = vi.fn(async () => [{ id: 'ws-b' }])
  expect(
    await eraseGoneWorkspace({
      reason,
      principal: A,
      workspaces,
      erase: async (principal) => {
        replicas.delete(principal)
        transcripts.delete(principal)
      },
    }),
  ).toBe(true)
  expect([...replicas]).toEqual([B])
  expect([...transcripts]).toEqual([B])
  expect(workspaces).toHaveBeenCalledTimes(reason === 'deleted' ? 0 : 1)
})

it('a 404 for a workspace still in the account list erases nothing', async () => {
  const erase = vi.fn(async () => {})
  expect(
    await eraseGoneWorkspace({
      reason: 'not-found',
      principal: A,
      workspaces: async () => [{ id: 'ws-a' }],
      erase,
    }),
  ).toBe(false)
  expect(erase).not.toHaveBeenCalled()
})

it.each([
  undefined,
  null,
  {},
  [{ slug: 'a' }],
  [{ id: '' }],
])('an unavailable or malformed account list (%j) erases nothing', async (rows) => {
  const erase = vi.fn(async () => {})
  expect(
    await eraseGoneWorkspace({
      reason: 'not-found',
      principal: A,
      workspaces: async () => rows,
      erase,
    }),
  ).toBe(false)
  expect(erase).not.toHaveBeenCalled()
})

it('a failed account check or a profile switch erases nothing', async () => {
  const erase = vi.fn(async () => {})
  const args = { reason: 'not-found' as const, principal: A, erase }
  expect(
    await eraseGoneWorkspace({
      ...args,
      workspaces: async () => {
        throw new Error('offline')
      },
    }),
  ).toBe(false)
  expect(
    await eraseGoneWorkspace({ ...args, workspaces: async () => [], isCurrent: () => false }),
  ).toBe(false)
  expect(erase).not.toHaveBeenCalled()
})

it('a workspace never held on this device cannot erase a namespace', async () => {
  const erase = vi.fn(async () => {})
  const workspaces = vi.fn(async () => [])
  expect(
    await eraseGoneWorkspace({ reason: 'not-found', principal: undefined, workspaces, erase }),
  ).toBe(false)
  expect(workspaces).not.toHaveBeenCalled()
  expect(erase).not.toHaveBeenCalled()
})

it('a live 404 never expires the member before confirmation, including self-hosted', async () => {
  const fetcher = vi.fn(async () =>
    Response.json({ error: 'workspace_not_found' }, { status: 404 }),
  )
  const auth = createAuthClient({ credentials: cookieCredentials, fetch: fetcher })
  expect(await auth.checkLiveAuth('https://podium.example', null, 'ws-a')).toMatchObject({
    kind: 'unreachable',
  })
})

it('account confirmation is unbound, authenticated and uncached', async () => {
  const request = vi.fn(async () => Response.json([{ id: 'ws-b' }]))
  const auth = createAuthClient({ credentials: cookieCredentials, fetch: request })
  expect(await auth.accountWorkspaces('https://podium.example', null)).toEqual([{ id: 'ws-b' }])
  const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe('https://podium.example/platform/workspaces')
  expect(init).toMatchObject({ credentials: 'include', cache: 'no-store' })
  expect([...new Headers(init.headers).keys()]).toEqual([])
})
