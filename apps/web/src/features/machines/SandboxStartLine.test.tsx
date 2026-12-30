import { powerLabel, type StartSession, startLine } from '@podium/client-graph/sandbox-view'
import { asMachineId, asUserId, type CloudMachineWire } from '@podium/model/browser'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useClock } from '@/lib/clock-hooks'
import { SandboxStartLine } from './SandboxStartLine'

vi.mock('@/lib/clock-hooks', () => ({ useClock: vi.fn(() => Date.parse('2026-01-01T10:00:12Z')) }))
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

it('counts a first start from its creation, never a start that continues a conversation', () => {
  const awake = { ...cloud, powerObserved: 'awake' as const }
  const first = startLine(awake, true, session)
  expect(first?.since).toBe(session.createdAt)
  expect(startLine(awake, true, { ...session, resumable: true })).toEqual({ ...first, since: null })
})

it('keeps the wake clock when OpenCode starts without a resume reference', () => {
  const old: StartSession = { ...session, agentKind: 'opencode', createdAt: '2026-01-01T09:51:43Z' }
  const waking = {
    ...cloud,
    powerObserved: 'waking' as const,
    savedAt: '2026-01-01T09:57:00Z',
    observedAt: '2026-01-01T10:00:10Z',
  }
  vi.mocked(useClock).mockReturnValueOnce(Date.parse(waking.observedAt))
  const { rerender } = render(<SandboxStartLine line={startLine(waking, false, old)} />)
  expect(screen.getByText('0s')).toBeTruthy()
  const awake = { ...waking, powerObserved: 'awake' as const }
  rerender(<SandboxStartLine line={startLine(awake, true, old)} />)
  expect(screen.getByRole('status').textContent).toBe('Starting OpenCode')
  expect(screen.getByText('2s')).toBeTruthy()
  expect(startLine(awake, true, session)?.since).toBe(session.createdAt)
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

it('offers sleep, move and cancellation while the sandbox waits without failing', () => {
  const putToSleep = vi.fn()
  const cancel = vi.fn()
  const waiting = {
    ...cloud,
    capacityWait: { kind: 'create', reason: 'limit', awake: 2, limit: 2 },
  } as const
  render(
    <SandboxStartLine
      line={startLine(waiting, false, session)}
      putToSleep={putToSleep}
      cancel={cancel}
      instead={<button type="button">Run on a machine instead</button>}
    />,
  )
  expect(powerLabel(waiting, false)).toBe('Waiting')
  expect(screen.getByRole('status').textContent).toBe('Waiting for a free sandbox (2 of 2 awake)')
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Run on a machine instead' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Put one to sleep' }))
  expect(putToSleep).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(cancel).toHaveBeenCalledOnce()
  expect(
    startLine(
      { ...cloud, powerObserved: 'asleep', capacityWait: { kind: 'wake', reason: 'provider' } },
      false,
    )?.label,
  ).toBe('Waiting for a free sandbox')
})

it('keeps a full host queued without suggesting that sleep will free disk', () => {
  const waiting = { ...cloud, capacityWait: { kind: 'create', reason: 'provider' } } as const
  render(
    <SandboxStartLine
      line={startLine(waiting, false, session)}
      putToSleep={vi.fn()}
      instead={<button type="button">Run on a machine instead</button>}
    />,
  )
  expect(screen.getByRole('status').textContent).toBe('No room for another sandbox right now')
  for (const kind of ['create', 'wake'] as const) {
    const line = startLine(
      { ...cloud, provider: 'cloudkin', capacityWait: { kind, reason: 'provider' } },
      false,
      session,
    )
    expect(line?.label).toBe(
      'Podium’s sandbox servers are full. We’ll retry automatically unless you cancel.',
    )
    expect(line?.offerSleep).toBe(kind === 'wake')
  }
  expect(screen.queryByRole('button', { name: 'Put one to sleep' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Run on a machine instead' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
})
