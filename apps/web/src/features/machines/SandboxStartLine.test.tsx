import { powerLabel, type StartSession, startLine } from '@podium/client-graph/sandbox-view'
import { asMachineId, asUserId, type CloudMachineWire } from '@podium/model/browser'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SandboxStartLine } from './SandboxStartLine'

vi.mock('@/lib/clock-hooks', () => ({ useClock: () => Date.parse('2026-01-01T10:00:12Z') }))
afterEach(cleanup)

const createdAt = '2026-01-01T10:00:00Z'
const cloud: CloudMachineWire = {
  machineId: asMachineId('sandbox'),
  createdByUserId: asUserId('member'),
  size: 'medium',
  purpose: 'sandbox',
  provider: null,
  madeForIssueId: null,
  createdAt,
  observedAt: createdAt,
  powerObserved: 'provisioning',
  powerDesired: 'awake',
  failureCode: null,
  failureReason: null,
  sleepAfterMinutes: 10,
}
const session: StartSession = { agentKind: 'codex', status: 'starting', createdAt }

it('keeps elapsed time across the shared steps and retires when the agent runs', () => {
  const awake = { ...cloud, powerObserved: 'awake' as const }
  const { rerender, container } = render(
    <SandboxStartLine line={startLine(cloud, false, session)} />,
  )
  expect(screen.getByRole('status').textContent).toBe('Starting sandbox')
  expect(screen.getByText('12s')).toBeTruthy()
  rerender(<SandboxStartLine line={startLine(awake, false, session)} />)
  expect(screen.getByRole('status').textContent).toBe('Connecting')
  rerender(<SandboxStartLine line={startLine(awake, true, { ...session, startWait: 'cloning' })} />)
  expect(screen.getByRole('status').textContent).toBe('Getting the code')
  rerender(<SandboxStartLine line={startLine(awake, true, { ...session, startWait: 'setup' })} />)
  expect(screen.getByRole('status').textContent).toBe('Setting up')
  rerender(<SandboxStartLine line={startLine(awake, true, session)} />)
  expect(screen.getByRole('status').textContent).toBe('Starting Codex')
  rerender(<SandboxStartLine line={startLine(awake, true, { ...session, status: 'live' })} />)
  expect(container.textContent).toBe('')
})
it('reports a wake as soon as the composer queues a message, then trusts an online daemon', () => {
  const asleep = { ...cloud, powerDesired: 'asleep' as const, powerObserved: 'asleep' as const }
  const { rerender } = render(<SandboxStartLine line={startLine(asleep, false)} />)
  expect(screen.getByRole('status').textContent).toBe('Asleep · wakes when you write')
  rerender(
    <SandboxStartLine line={startLine(asleep, false, { ...session, queuedMessageCount: 1 })} />,
  )
  expect(screen.getByRole('status').textContent).toBe('Waking')
  const interrupted = {
    ...asleep,
    powerDesired: 'awake' as const,
    powerObserved: 'sleeping' as const,
  }
  expect(startLine(interrupted, false)?.label).toBe('Waking')
  expect(powerLabel(interrupted, false)).toBe('Starting')
  expect(powerLabel(asleep, true)).toBe('Running')
})
it('replaces automatic sign-in progress with the sandbox login action when needed', () => {
  const open = vi.fn()
  const line = (startWait: 'signing-in' | 'sign-in') =>
    startLine(cloud, true, { ...session, startWait })
  const { rerender } = render(<SandboxStartLine line={line('signing-in')} />)
  expect(screen.getByText('Signing in')).toBeTruthy()
  rerender(
    <SandboxStartLine
      line={line('sign-in')}
      signIn={(label) => (
        <button type="button" onClick={open}>
          {label}
        </button>
      )}
    />,
  )
  expect(screen.queryByText('12s')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Sign in to Codex' }))
  expect(open).toHaveBeenCalledOnce()
})

it('uses the capacity fallback only when the server does not supply a reason', () => {
  const failed = { ...cloud, powerObserved: 'failed' as const, failureCode: 'limit' }
  expect(startLine(failed, false, session)?.failure).toBe('No sandbox is free right now.')
  expect(
    startLine({ ...failed, failureReason: 'Try again in ten minutes.' }, false, session)?.failure,
  ).toBe('Try again in ten minutes.')
})

it('announces the failed step with both recovery actions', () => {
  const retry = vi.fn()
  const line = startLine(
    { ...cloud, powerObserved: 'failed', failureReason: 'No capacity is available.' },
    false,
    session,
  )
  render(
    <SandboxStartLine
      line={line}
      retry={retry}
      instead={<button type="button">Run on a machine instead</button>}
    />,
  )
  expect(screen.getByRole('alert').textContent).toBe('Starting sandbox · No capacity is available.')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(retry).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Run on a machine instead' })).toBeTruthy()
})
