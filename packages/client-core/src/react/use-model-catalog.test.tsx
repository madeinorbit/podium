// @vitest-environment happy-dom
import {
  asMachineId,
  asUserId,
  type MachineAccessWire,
  type MachineModelCatalog,
} from '@podium/model'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Replica } from '../replica'

let activeReplica: Replica
vi.mock('./provider', async () => {
  const { fixtureRuntimeHooks } = await import('@podium/client-core/test-support/command-hooks')
  return {
    ...fixtureRuntimeHooks(() => ({
      get replica() {
        return activeReplica
      },
    })),
  }
})
const { useModelCatalogState } = await import('./use-model-catalog')
const machineId = asMachineId('machine')
const otherId = asMachineId('other')
function Probe({ id = machineId, cloud }: { id?: typeof machineId; cloud?: boolean }) {
  const state = useModelCatalogState(id, cloud ? 'codex' : undefined)
  return (
    <div>
      <span>{state.status}</span>
      <span>{state.catalog.codex?.map((model) => model.label).join(', ')}</span>
    </div>
  )
}
function AnyMachineProbe() {
  const { catalog, status } = useModelCatalogState()
  const labels = (kind: string) => catalog[kind]?.map((model) => model.label).join(', ')
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="codex">{labels('codex')}</span>
      <span data-testid="claude">{labels('claude-code')}</span>
    </div>
  )
}
function replica({ hosted = false } = {}) {
  let rows: MachineAccessWire[] = []
  const listeners = new Set<() => void>()
  let cursor: number | null = null
  const api = {
    rows: () => rows,
    getCursor: () => cursor,
    subscribeRows: (_kind: string, listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as Replica
  return {
    api,
    listeners,
    publish(
      id: typeof machineId,
      snapshot?: MachineModelCatalog,
      use = 'granted',
      extra: Partial<MachineAccessWire> = {},
    ) {
      cursor = 1
      rows = [
        ...rows.filter((row) => row.machineId !== id),
        {
          userId: asUserId('person'),
          use,
          machineId: id,
          hostsServer: !hosted && id === machineId,
          ...extra,
          ...(snapshot ? { machineModels: snapshot } : {}),
        } as MachineAccessWire,
      ]
      for (const listener of listeners) listener()
    },
  }
}
function saved(id: typeof machineId, label: string): MachineModelCatalog {
  return { machineId: id, byAgent: { codex: [{ value: label, label }] }, fetchedAt: 1 }
}

describe('saved model lists in the client store', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('uses the newest granted report for a cloud agent before its sandbox exists', () => {
    const f = replica()
    activeReplica = f.api
    f.publish(machineId, saved(machineId, 'Old'))
    f.publish(otherId, { ...saved(otherId, 'New'), fetchedAt: 2 })
    render(<Probe cloud />)
    expect(screen.getByText('New')).toBeTruthy()
    act(() => f.publish(otherId, { ...saved(otherId, 'Denied'), fetchedAt: 3 }, 'denied'))
    expect(screen.getByText('Old')).toBeTruthy()
  })

  it('without a chosen machine, reads the machine that hosts the server', () => {
    const f = replica()
    activeReplica = f.api
    f.publish(machineId, saved(machineId, 'Host'))
    f.publish(otherId, { ...saved(otherId, 'Other'), fetchedAt: 2 })
    render(<AnyMachineProbe />)
    expect(screen.getByTestId('codex').textContent).toBe('Host')
  })

  it('without a chosen machine on hosted Podium, offers what my machines reported', () => {
    const f = replica({ hosted: true })
    activeReplica = f.api
    f.publish(machineId, {
      machineId,
      byAgent: {
        codex: [{ value: 'old', label: 'Old' }],
        'claude-code': [{ value: 'opus', label: 'Opus' }],
      },
      fetchedAt: 1,
    })
    // The newer report has no Claude models: the older machine still supplies them.
    f.publish(otherId, {
      machineId: otherId,
      byAgent: { codex: [{ value: 'new', label: 'New' }], 'claude-code': [] },
      fetchedAt: 2,
    })
    // Neither a sandbox image nor somebody else's machine outranks my own.
    const sandbox = asMachineId('sandbox')
    f.publish(sandbox, { ...saved(sandbox, 'Sandbox'), fetchedAt: 3 }, 'granted', { sandbox: true })
    const denied = asMachineId('denied')
    f.publish(denied, { ...saved(denied, 'Denied'), fetchedAt: 4 }, 'denied')

    render(<AnyMachineProbe />)
    expect(screen.getByTestId('status').textContent).toBe('ready')
    expect(screen.getByTestId('codex').textContent).toBe('New')
    expect(screen.getByTestId('claude').textContent).toBe('Opus')

    act(() => f.publish(otherId, { ...saved(otherId, 'Newest'), fetchedAt: 5 }))
    expect(screen.getByTestId('codex').textContent).toBe('Newest')
  })

  it('without a chosen machine on hosted Podium, is unavailable until one reports', () => {
    const f = replica({ hosted: true })
    activeReplica = f.api
    f.publish(machineId)
    render(<AnyMachineProbe />)
    expect(screen.getByTestId('status').textContent).toBe('unavailable')
  })

  it('updates mounted pickers when a model report reaches sync, with no request or timer', async () => {
    const f = replica()
    activeReplica = f.api
    f.publish(machineId, saved(machineId, 'Saved'))
    const requests = vi.spyOn(globalThis, 'fetch')
    const view = render(<Probe />)
    expect(screen.getByText('ready')).toBeTruthy()
    expect(screen.getByText('Saved')).toBeTruthy()
    await act(async () => {
      f.publish(machineId, saved(machineId, 'Changed'))
    })
    expect(screen.getByText('Changed')).toBeTruthy()
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(48 * 60 * 60_000)
    })
    expect(screen.getByText('ready')).toBeTruthy()
    expect(requests).not.toHaveBeenCalled()
    requests.mockRestore()
    view.unmount()
    expect(f.listeners.size).toBe(0)
  })

  it('an unchanged report stays ready regardless of age or machine link state', () => {
    const f = replica()
    activeReplica = f.api
    f.publish(machineId, saved(machineId, 'Old but current'))
    vi.setSystemTime(new Date('2026-12-10T00:00:00Z'))
    render(<Probe />)
    expect(screen.getByText('ready')).toBeTruthy()
    expect(screen.getByText('Old but current')).toBeTruthy()
  })

  it('reads each machine separately and replaces the scope on account change', async () => {
    const f = replica()
    activeReplica = f.api
    f.publish(machineId, saved(machineId, 'First'))
    f.publish(otherId, saved(otherId, 'Other'))
    const view = render(<Probe />)
    expect(screen.getByText('First')).toBeTruthy()
    view.rerender(<Probe id={otherId} />)
    expect(screen.getByText('Other')).toBeTruthy()
    const second = replica()
    activeReplica = second.api
    second.publish(otherId, saved(otherId, 'New account'))
    view.rerender(<Probe id={otherId} />)
    expect(screen.getByText('New account')).toBeTruthy()
    expect(f.listeners.size).toBe(0)
  })

  it('shows loading before sync and unavailable for a machine that never reported', async () => {
    const f = replica()
    activeReplica = f.api
    render(<Probe />)
    expect(screen.getByText('loading')).toBeTruthy()
    await act(async () => {
      f.publish(machineId)
    })
    expect(screen.getByText('unavailable')).toBeTruthy()
  })

  it('an empty reported list is ready and replaces the previous list', async () => {
    const f = replica()
    activeReplica = f.api
    f.publish(machineId, saved(machineId, 'Old'))
    render(<Probe />)
    await act(async () => {
      f.publish(machineId, { machineId, byAgent: { codex: [] }, fetchedAt: 2 })
    })
    expect(screen.getByText('ready')).toBeTruthy()
    expect(screen.queryByText('Old')).toBeNull()
  })
})
