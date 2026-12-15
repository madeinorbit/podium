import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  ServerProfileContext,
  type ServerProfileContextValue,
} from '../client/server-profile-context'
import { RichMarkdown } from './RichMarkdown'

vi.mock('./RefChip', () => ({ RefChip: () => null }))
vi.mock('../lib/podium-link', () => ({ followPodiumLink: vi.fn() }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }))

afterEach(cleanup)

function server(httpOrigin: string): ServerProfileContextValue {
  const profile: ServerProfileContextValue['profile'] = {
    id: 'test-server',
    name: 'Test server',
    httpOrigin,
    mode: 'open',
    transport: 'trusted-https',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  return {
    profile,
    profiles: [profile],
    config: { httpOrigin, wsClientUrl: 'wss://podium.example/client', override: false },
    bearer: null,
    activation: 'verified',
    runtimeKey: httpOrigin,
    isEphemeralOverride: false,
    beginAddServer: vi.fn(),
    switchProfile: vi.fn(),
    renameProfile: vi.fn(),
    removeProfile: vi.fn(),
    updateCredential: vi.fn(),
    recordUser: vi.fn(),
    revalidateOfflineProfile: vi.fn(),
  }
}

function Markdown({ text, origin = 'https://podium.example' }: { text: string; origin?: string }) {
  return (
    <ServerProfileContext.Provider value={server(origin)}>
      <RichMarkdown text={text} />
    </ServerProfileContext.Provider>
  )
}

it('does not render an off-origin Image until the reader taps to load it', () => {
  const url = 'https://attacker.example/p?reader=synthetic'
  const view = render(<Markdown text={`![screenshot](${url})`} />)
  expect(view.container.querySelector('img')).toBeNull()
  fireEvent.click(view.getByRole('link', { name: 'Load image from attacker.example: screenshot' }))
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe(url)
})

it('automatically renders an image from the active server origin', () => {
  const url = 'https://podium.example/files/screenshot.png'
  const view = render(<Markdown text={`![screenshot](${url})`} />)
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe(url)
})
