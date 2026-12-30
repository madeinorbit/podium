// @vitest-environment happy-dom
import { reportAgents } from '@podium/client-graph/live-fixture'
import { fireEvent, screen } from '@testing-library/react'
import { observer } from 'mobx-react-lite'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { useWorklistPool } from '@/app/store-worklist-pool'
import { SessionCommandStatusStrip } from '@/features/terminal/SessionCommandStatusStrip'
import { mountOnEmptyDevice } from '@/test-support/empty-device'
import { InterruptNotice } from './InterruptNotice'

vi.mock(
  '@/app/store-worklist-pool',
  async () => (await import('@/test-support/empty-device')).emptyDevicePoolHooks,
)
vi.mock('@podium/client-core/react', async (original) =>
  (await import('@/test-support/empty-device')).emptyDeviceCoreHooks(
    await original<typeof import('@podium/client-core/react')>(),
  ),
)

const at = '2026-12-14T06:00:00.000Z'
const session = {
  sessionId: 'stopping-session',
  title: 'Working agent',
  status: 'live',
  cwd: '/project',
  agentKind: 'claude-code',
  createdAt: at,
  machineId: 'host',
  finalActivityAt: at,
  agentState: { phase: 'working', since: at, turnStartedAt: at, nativeSubagentCount: 0 },
}
const record = (status: string) => ({
  id: 'eff_stop',
  kind: 'session.interrupt',
  target: { kind: 'session', id: session.sessionId },
  sessionId: session.sessionId,
  input: { turn: at },
  cancelRequested: false,
  effect: { status, error: { code: 'deadline', message: 'The agent did not stop within 30 s.' } },
  createdBy: null,
  createdAt: at,
  updatedAt: at,
  revision: 1,
})

const Surface = observer(function Surface({ terminal }: { terminal: boolean }) {
  const pool = useWorklistPool()
  return (
    <div>
      <header>
        <SessionCommandStatusStrip sessionId={session.sessionId} />
      </header>
      <div data-testid="input-seat" className={terminal ? 'font-mono' : ''}>
        {pool && <InterruptNotice session={pool.sessionObject(session.sessionId)} />}
        <textarea aria-label="Message the agent" />
      </div>
    </div>
  )
})

it.each([
  false,
  true,
])('keeps one notice at the input through Stop outcomes (terminal=%s)', async (terminal) => {
  const mounted = await mountOnEmptyDevice(<Surface terminal={terminal} />, {
    world: (server) => {
      server.put('session', session.sessionId, session)
      server.put('effect', 'eff_stop', record('running'))
    },
  })
  act(() => {
    reportAgents(mounted.pool, undefined, mounted.device.facade).online('host', true)
  })
  const pending = await screen.findByRole('status')
  expect(pending.textContent).toContain('Interrupting')
  const seat = screen.getByTestId('input-seat')
  expect(seat.contains(pending)).toBe(true)
  expect(screen.queryByTestId('command-status-strip')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(mounted.commands.cancelEffect).toHaveBeenCalledWith('eff_stop')
  act(() =>
    mounted.pool.apply({
      type: 'update',
      rows: [{ kind: 'effect', id: 'eff_stop', value: record('failed') }],
    }),
  )
  const failed = screen.getByRole('alert')
  expect(failed).toBe(pending)
  expect(seat.contains(failed)).toBe(true)
  expect(screen.getAllByText('Not stopped')).toHaveLength(1)
  expect(screen.queryByTestId('command-status-strip')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(mounted.commands.dismissEffect).toHaveBeenCalledWith('eff_stop')
  act(() =>
    mounted.pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'session',
          id: session.sessionId,
          value: {
            ...session,
            finalActivityAt: '2026-12-14T06:01:00.000Z',
          },
        },
      ],
    }),
  )
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByTestId('command-status-strip')).toBeNull()
})
