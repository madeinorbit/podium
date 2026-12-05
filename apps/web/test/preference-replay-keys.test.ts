import { createRoutedUiState, UI_STATE_KEYS } from '@podium/client-core/ui-state'
import { describe, expect, it, vi } from 'vitest'
import { preferenceReplayKeys } from './preference-replay-keys'

describe('operator preference replay keys', () => {
  it('skips a retired sidebar key and reads the supported preference beside it', () => {
    const values: Record<string, unknown> = { 'sidebar.collapsed': true, dockTab: 'git' }
    const write = vi.fn(() => {
      throw new Error('Replay cannot write preferences')
    })
    const subscribe = () => () => {}
    const ui = createRoutedUiState({
      local: { get: () => null, set: write, subscribe },
      replicated: {
        get: (key) => values[key],
        set: write,
        clear: write,
        subscribe,
      },
    })

    const keys = preferenceReplayKeys(values)
    expect(keys).toEqual([UI_STATE_KEYS.dockTab])
    expect(keys.map((key) => ui.get(key))).toEqual(['git'])
    expect(write).not.toHaveBeenCalled()
  })

  it('keeps named sidebar section preferences in the replay', () => {
    expect(preferenceReplayKeys({ 'sidebar.section.closed': true })).toEqual([
      'podium:sidebar:closed',
    ])
  })
})
