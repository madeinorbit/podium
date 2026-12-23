import { describe, expect, it } from 'vitest'
import { createRecoveryReadiness } from './recovery-readiness'

describe('daemon recovery readiness', () => {
  it('requires both inventory and completed binding recovery', () => {
    const states: string[] = []
    const readiness = createRecoveryReadiness(() => states.push(readiness.snapshot().state))
    const epoch = readiness.begin(0)
    expect(readiness.snapshot().reason).toBe('inventory pending')
    readiness.inventoryValuesSet()
    expect(readiness.snapshot().state).toBe('recovering')
    readiness.recovered(epoch, 0)
    expect(readiness.snapshot()).toEqual({ state: 'ready', reason: '', quarantinedBindings: 0 })
    expect(states).toEqual(['attached', 'recovering', 'recovering', 'ready'])
  })

  it('finishes recovery with diagnostic quarantine counts, independently of inventory order', () => {
    const readiness = createRecoveryReadiness(() => {})
    const epoch = readiness.begin(2)
    readiness.recovered(epoch, 2)
    expect(readiness.snapshot().reason).toBe('inventory pending')
    readiness.inventoryValuesSet()
    expect(readiness.snapshot()).toEqual({
      state: 'ready',
      reason: '',
      quarantinedBindings: 2,
    })
    readiness.quarantined(1)
    expect(readiness.snapshot()).toEqual({ state: 'ready', reason: '', quarantinedBindings: 1 })
    readiness.quarantined(0)
    expect(readiness.snapshot().state).toBe('ready')
  })

  it('reports recovery progress and real handshake retries ahead of quarantine counts', () => {
    const readiness = createRecoveryReadiness(() => {})
    const epoch = readiness.begin(2)
    readiness.inventoryValuesSet()
    expect(readiness.snapshot()).toEqual({
      state: 'recovering',
      reason: 'recovering bindings',
      quarantinedBindings: 2,
    })
    readiness.recovered(epoch, 2)
    expect(readiness.snapshot().state).toBe('ready')
    readiness.failed(epoch)
    readiness.quarantined(1)
    expect(readiness.snapshot()).toEqual({
      state: 'recovering',
      reason: 'retrying handshake',
      quarantinedBindings: 1,
    })
    readiness.recovered(epoch, 1)
    expect(readiness.snapshot()).toEqual({ state: 'ready', reason: '', quarantinedBindings: 1 })
  })

  it('ignores completion and failure from superseded recovery attempts', () => {
    const readiness = createRecoveryReadiness(() => {})
    const old = readiness.begin(0)
    const next = readiness.begin(3)
    readiness.inventoryValuesSet()
    readiness.failed(next)
    readiness.recovered(old, 0)
    expect(readiness.snapshot()).toEqual({
      state: 'recovering',
      reason: 'retrying handshake',
      quarantinedBindings: 3,
    })
    readiness.recovered(next, 0)
    readiness.failed(old)
    expect(readiness.snapshot().state).toBe('ready')
  })

  it('a new link after the first probe of this start does not wait for another (POD-8005)', () => {
    const readiness = createRecoveryReadiness(() => {})
    const first = readiness.begin(0)
    readiness.inventoryValuesSet()
    readiness.recovered(first, 0)
    expect(readiness.snapshot().state).toBe('ready')
    // The link drops and comes back: the values are saved on the machine and sent by the reports.
    const second = readiness.begin(0)
    expect(readiness.snapshot()).toEqual({
      state: 'recovering',
      reason: 'recovering bindings',
      quarantinedBindings: 0,
    })
    readiness.recovered(second, 0)
    expect(readiness.snapshot().state).toBe('ready')
  })

  it('says that new chat messages wait for the server, once recovery has nothing to say', () => {
    const readiness = createRecoveryReadiness(() => {})
    const first = readiness.begin(0)
    readiness.inventoryValuesSet()
    readiness.itemsHeld(true)
    expect(readiness.snapshot().reason).toBe('recovering bindings')
    readiness.recovered(first, 0)
    expect(readiness.snapshot()).toEqual({
      state: 'recovering',
      reason: 'new chat messages appear once the server is updated',
      quarantinedBindings: 0,
    })
    // A new link to the same old server keeps saying it.
    readiness.recovered(readiness.begin(0), 0)
    expect(readiness.snapshot().reason).toBe('new chat messages appear once the server is updated')
    readiness.itemsHeld(false)
    expect(readiness.snapshot()).toEqual({ state: 'ready', reason: '', quarantinedBindings: 0 })
  })
})
