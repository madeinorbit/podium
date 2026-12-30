// @vitest-environment happy-dom
/** The session's park warning arrives through its real effect relation (POD-8018). */
import { act, fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { mountOnEmptyDevice } from '@/test-support/empty-device'
import { SessionCommandStatusStrip } from './SessionCommandStatusStrip'

vi.mock(
  '@/app/store-worklist-pool',
  async () => (await import('@/test-support/empty-device')).emptyDevicePoolHooks,
)
vi.mock('@podium/client-core/react', async (original) =>
  (await import('@/test-support/empty-device')).emptyDeviceCoreHooks(
    await original<typeof import('@podium/client-core/react')>(),
  ),
)

const SESSION = 'parked-session'
const MESSAGE =
  "build-box could not end the session's process: its end was not confirmed. It may still be running there. Resume the session and end it again, or end the process on the machine."

describe('the session command strip', () => {
  it('shows the ended park’s text and sends Dismiss, with no Cancel or worktree action', async () => {
    const mounted = await mountOnEmptyDevice(<SessionCommandStatusStrip sessionId={SESSION} />, {
      world: (server) => {
        const now = new Date().toISOString()
        server.put('session', SESSION, {
          sessionId: SESSION,
          title: 'Parked session',
          status: 'hibernated',
          cwd: '/r',
          agentKind: 'shell',
          createdAt: now,
          finalActivityAt: now,
        })
        server.put('effect', 'eff_park', {
          id: 'eff_park',
          kind: 'session.park',
          target: { kind: 'session', id: SESSION },
          machineId: 'm1',
          input: { sessionId: SESSION },
          cancelRequested: false,
          effect: { status: 'failed', error: { code: 'failed', message: MESSAGE } },
          createdBy: null,
          createdAt: now,
          updatedAt: now,
          revision: 1,
        })
      },
    })
    const strip = await screen.findByTestId('command-status-strip')
    expect(strip.textContent).toContain("End the session's process")
    expect(strip.textContent).toContain(MESSAGE)
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove worktree' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(mounted.commands.dismissEffect).toHaveBeenCalledWith('eff_park')
  })

  it('shows a conversation failure when a move was started on another device', async () => {
    const message =
      "Podium couldn't find the saved conversation on Cloud, so the session stayed there."
    const mounted = await mountOnEmptyDevice(<SessionCommandStatusStrip sessionId={SESSION} />, {
      world: (server) => {
        const now = new Date().toISOString()
        server.put('session', SESSION, {
          sessionId: SESSION,
          title: 'Moving session',
          status: 'live',
          cwd: '/r',
          agentKind: 'claude-code',
          createdAt: now,
          finalActivityAt: now,
        })
        server.put('effect', 'eff_move', {
          id: 'eff_move',
          kind: 'session.handoff',
          target: { kind: 'session', id: SESSION },
          input: { machineId: 'laptop' },
          cancelRequested: false,
          effect: { status: 'failed', error: { code: 'export-missing-transcript', message } },
          createdBy: null,
          createdAt: now,
          updatedAt: now,
          revision: 1,
        })
      },
    })
    expect((await screen.findByRole('alert')).textContent).toBe(message)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(mounted.commands.dismissEffect).toHaveBeenCalledWith('eff_move')
    act(() =>
      mounted.pool.apply({
        type: 'update',
        rows: [{ kind: 'effect', id: 'eff_move', value: undefined }],
      }),
    )
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
  })

  it('shows nothing for a parked session without a trouble record', async () => {
    const mounted = await mountOnEmptyDevice(<SessionCommandStatusStrip sessionId={SESSION} />)
    await mounted.untilIdle()
    expect(screen.queryByTestId('command-status-strip')).toBeNull()
  })
})
