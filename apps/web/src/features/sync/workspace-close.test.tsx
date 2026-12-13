// @vitest-environment happy-dom
import { WORKSPACE_CONNECTION_LIMIT_COPY } from '@podium/client-core/live-connection'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { connectionSeverity, describeHealth } from '@/features/machines/ConnectionIndicator'
import { SyncConnectionSection } from './SyncConnectionSection'

vi.mock('@/app/header-data', () => ({ usePoolHeaderConnection: () => null }))
afterEach(cleanup)

it('shows the shared limit sentence in the existing web and desktop connection section', () => {
  render(
    <SyncConnectionSection health={{ state: 'offline', since: 0, reason: 'connection-limit' }} />,
  )
  expect(screen.getByTestId('sync-connection-line').textContent).toContain(
    WORKSPACE_CONNECTION_LIMIT_COPY,
  )
  expect(screen.getByRole('region', { name: 'Connection' })).toBeTruthy()
})

it('a workspace move has the normal connecting state and no failure copy', () => {
  const health = { state: 'connecting' as const, since: 0, reason: 'redial-now' as const }
  expect(connectionSeverity(health)).toBe('ok')
  expect(describeHealth(health, 0).headline).toBe('Connecting')
})

it('a rate-limit close (4431) reads as connecting, with no failure copy (POD-8459)', () => {
  const health = { state: 'connecting' as const, since: 0, reason: 'rate-limited' as const }
  expect(connectionSeverity(health)).toBe('ok')
  expect(describeHealth(health, 0).headline).toBe('Connecting')
  render(<SyncConnectionSection health={health} />)
  expect(screen.getByTestId('sync-connection-line').textContent).not.toContain(
    WORKSPACE_CONNECTION_LIMIT_COPY,
  )
})
