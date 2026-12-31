// @vitest-environment happy-dom
import { LOADING } from '@podium/client-graph/loading'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { asUserId, pinRowId } from '@podium/model'
import { screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConfirmProvider } from '@/lib/hooks/use-confirm'
import { mountOnEmptyDevice } from '@/test-support/empty-device'
import {
  closedValue,
  ISSUE,
  issueValue,
} from '../../../../../packages/client-graph/src/test-support/device.test.fixture'
import { realStartSteps } from '../../../../../packages/client-graph/src/test-support/empty-device.test.fixture'
import { PoolWorkSections } from './pool-sidebar'

vi.mock(
  '@/app/store-worklist-pool',
  async () => (await import('@/test-support/empty-device')).emptyDevicePoolHooks,
)
vi.mock('@podium/client-core/react', async (original) =>
  (await import('@/test-support/empty-device')).emptyDeviceCoreHooks(await original()),
)
vi.mock('@/components/NotSavedMark', () => ({ NotSavedMark: () => null }))
// Archive commands are outside this progress-paint boundary.
vi.mock('./use-pool-unified-work', async (original) => {
  const actual = await original<typeof import('./use-pool-unified-work')>()
  return {
    ...actual,
    usePoolUnifiedWork: (...args: Parameters<typeof actual.usePoolUnifiedWork>) => ({
      ...actual.usePoolUnifiedWork(...args),
      subscribeArchiveChanges: () => () => {},
      archiveBatchPending: () => false,
    }),
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

function Worklist() {
  const scroll = useRef<HTMLDivElement>(null)
  return (
    <div ref={scroll}>
      <PoolWorkSections scrollRef={scroll} />
    </div>
  )
}

it('keeps a ready row visible while complete progress is pending, then draws its count', async () => {
  localStorage.clear()
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 320, 800),
  )
  const mounted = await mountOnEmptyDevice(
    <ConfirmProvider>
      <Worklist />
    </ConfirmProvider>,
    {
      offline: true,
      policy: { steps: realStartSteps().filter(({ step }) => step !== 'stubs') },
      world(server) {
        server.put('repo', 'repo-1', { id: 'repo-1', name: 'synthetic', prefix: 'TEST' })
        server.put(
          ISSUE,
          'root',
          issueValue('root', {
            title: 'Ready with pending history',
            stage: 'in_progress',
            audience: 'human',
          }),
        )
        server.put(
          ISSUE,
          'remaining',
          issueValue('remaining', { parentId: 'root', stage: 'backlog' }),
        )
        server.put(
          ISSUE,
          'done',
          closedValue('done', { parentId: 'root', updatedAt: '2025-02-01T00:00:00Z' }),
        )
        const userId = asUserId('u-ada')
        server.put('pin', pinRowId(userId, 'issue', 'root'), {
          userId,
          kind: 'issue',
          entityId: 'root',
          pinnedAt: '2025-02-01T00:00:00Z',
        })
      },
    },
  )
  const value = worklistView(mounted.pool).row(mounted.pool.issueObject('root'))
  expect(value.ready).toBe('ready')
  expect(value.progress).toBe(LOADING)
  const row = screen.getByTestId('unified-issue-row')
  expect(row.textContent).toContain('Ready with pending history')
  expect(row.textContent).not.toContain('1/2')
  expect(mounted.pool.tables.issue.has('done')).toBe(false)

  mounted.online()
  await mounted.hold({ collection: 'issueProjection.stubs', part: 'stub' })

  expect(value.progress).toEqual({ total: 2, done: 1, working: 0, waiting: 0, todo: 1 })
  expect(screen.getByTestId('unified-issue-row')).toBe(row)
  expect(row.textContent).toContain('1/2')
  expect(mounted.requested().some((request) => request.collection === 'issueProjection.tree')).toBe(
    false,
  )
})
