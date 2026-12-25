import type { SessionView } from '@podium/client-core/session-values'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: vi.fn() }))

const { FailedStart, failedStart } = await import('./FailedStart')
afterEach(cleanup)

const session = (sessionId: string, minute: number, extra: Partial<SessionView> = {}) =>
  ({
    sessionId,
    agentKind: 'claude-code',
    status: 'exited',
    createdAt: `2026-12-25T12:0${minute}:00.000Z`,
    ...extra,
  }) as SessionView
const failure = { exitCode: -1, spawnFailure: 'The parent branch gone is not on host' }

it('is the newest session, and only when its start failed', () => {
  const failed = session('failed', 2, failure)
  expect(failedStart([])).toBeUndefined()
  expect(failedStart([failed, session('older', 1)])).toBe(failed)
  // Started again since: the old failure is history.
  expect(failedStart([failed, session('again', 3, { status: 'starting' })])).toBeUndefined()
  // It ran and ended: nothing failed to start.
  expect(failedStart([session('ran', 4, { exitCode: 0 }), failed])).toBeUndefined()
})

it('says why, and opens the session', () => {
  const open = vi.fn()
  render(<FailedStart session={session('failed', 2, failure)} onOpenSession={open} />)
  expect(screen.getByRole('alert').textContent).toContain('The agent did not start')
  expect(screen.getByText('The parent branch gone is not on host.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Open the failed session' }))
  expect(open).toHaveBeenCalledWith('failed')
})
