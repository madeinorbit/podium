/** POD-9075: the chat route and the deck route of one mission share one screen,
 * so a large mission's task models are derived once, and the screen closes only
 * when the last route showing that mission unmounts. */

import { MissionScreen } from '@podium/client-graph/mission-screen'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => [],
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}))
vi.mock('./ServerProfileGate', () => ({ useOptionalServerProfile: () => null }))

import { markFirstRoute } from './first-route'
import { useMissionOpening } from './hooks'
import { MobileClientProvider } from './MobileClientProvider'

class SilentSocket {
  readyState = 0
  send(): void {}
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

beforeEach(() => {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = SilentSocket
  window.history.replaceState({}, '', '/?demo=1')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
})

const opened: Record<string, MissionScreen | null> = {}

function Route({ name }: { name: string }) {
  const { screen: mission } = useMissionOpening('demo-issue-auth')
  opened[name] = mission
  return <span data-testid={name}>{mission ? 'open' : 'pending'}</span>
}

function Routes({ chat, deck }: { chat: boolean; deck: boolean }) {
  return (
    <MobileClientProvider>
      {chat ? <Route name="chat" /> : null}
      {deck ? <Route name="deck" /> : null}
    </MobileClientProvider>
  )
}

async function settleTimers() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
}

describe('useMissionOpening', () => {
  it('shares one screen between the routes of a mission and closes it after the last', async () => {
    const close = vi.spyOn(MissionScreen.prototype, 'close')
    const view = render(<Routes chat deck={false} />)
    await act(async () => {
      markFirstRoute()
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByTestId('chat').textContent).toBe('open'), {
      timeout: 15_000,
    })
    view.rerender(<Routes chat deck />)
    await waitFor(() => expect(screen.getByTestId('deck').textContent).toBe('open'))
    expect(opened.deck).toBe(opened.chat)

    // Leaving the deck keeps the chat's screen open.
    view.rerender(<Routes chat deck={false} />)
    await settleTimers()
    expect(close).not.toHaveBeenCalled()

    view.rerender(<Routes chat={false} deck={false} />)
    await settleTimers()
    expect(close).toHaveBeenCalledTimes(1)
  })
})
