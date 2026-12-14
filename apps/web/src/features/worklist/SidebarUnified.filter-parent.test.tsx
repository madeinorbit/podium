import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider } from '@podium/client-core/react'
import { asUserId } from '@podium/model/browser'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { attachWorklistPool } from '@/app/store-worklist-pool'
import { ConfirmProvider } from '@/lib/hooks/use-confirm'
import { createSidebarFixture } from '../../../test/sidebar-fixture'
import { SidebarUnified } from './SidebarUnified'

vi.mock('@/features/mobile-handoff/MobilePromoCard', () => ({ MobilePromoCard: () => null }))

afterEach(cleanup)

it('reveals a large in-progress parent by title, ref and number inside a collapsed project', async () => {
  localStorage.clear()
  const fixture = createSidebarFixture(1001, Date.now(), true, 'parent-reader')
  for (let i = 0; i < 1000; i += 1) {
    fixture.patch('issueProjection', `synthetic-${i}`, {
      parentId: 'synthetic-1000',
      audience: 'agent',
    })
    fixture.patch('session', `synthetic-session-${i}`, { archived: true, status: 'exited' })
  }
  render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('parent-reader'))}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={fixture.api}
      createReplicaFn={() => fixture.replica}
      networkEnabled={false}
      onFatalError={(message) => {
        throw new Error(message)
      }}
      attachRuntime={(owner) =>
        attachWorklistPool(owner, (error) => {
          throw error
        })
      }
    >
      <ConfirmProvider>
        <SidebarUnified />
      </ConfirmProvider>
    </StoreProvider>,
  )
  await screen.findByText('Only responsive target')
  fireEvent.click(screen.getByTestId('project-group-label'))
  await waitFor(() => expect(screen.queryByText('Only responsive target')).toBeNull())

  const field = screen.getByTestId('work-search-input')
  for (const query of ['Only responsive target', 'SYN-2000', '2000']) {
    fireEvent.change(field, { target: { value: query } })
    await waitFor(() => expect(screen.getByTestId('work-search-count').textContent).toBe('1/1'))
    await screen.findByText('Only responsive target')
    expect(screen.getByTestId('project-group').getAttribute('data-collapsed')).toBe('false')
  }

  fireEvent.click(screen.getByTestId('work-search-clear'))
  await waitFor(() => expect(screen.queryByText('Only responsive target')).toBeNull())
  expect(screen.getByTestId('project-group').getAttribute('data-collapsed')).toBe('true')
}, 15000)
