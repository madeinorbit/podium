import { cleanup, fireEvent, render } from '@testing-library/react'
import { Image } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'
import {
  ServerProfileContext,
  type ServerProfileContextValue,
} from '../client/server-profile-context'
import { RichMarkdown } from './RichMarkdown'

vi.mock('./RefChip', () => ({ RefChip: () => null }))
vi.mock('../lib/podium-link', () => ({ followPodiumLink: vi.fn() }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function server(httpOrigin: string, runtimeKey: string): ServerProfileContextValue {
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
    runtimeKey,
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

function Markdown({
  text,
  origin = 'https://podium.example',
  runtimeKey = origin,
}: {
  text: string
  origin?: string
  runtimeKey?: string
}) {
  return (
    <ServerProfileContext.Provider value={server(origin, runtimeKey)}>
      <RichMarkdown text={text} />
    </ServerProfileContext.Provider>
  )
}

it('does not render an off-origin Image until the reader taps to load it', () => {
  const sizeProbe = vi.spyOn(Image, 'getSize')
  const url = 'https://attacker.example/p?reader=synthetic'
  const view = render(<Markdown text={`![screenshot](${url})`} />)
  expect(view.container.querySelector('img')).toBeNull()
  expect(sizeProbe).not.toHaveBeenCalled()
  fireEvent.click(view.getByRole('link', { name: 'Load image from attacker.example: screenshot' }))
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe(url)
})

it('automatically renders an image from the active server origin', () => {
  const url = 'https://podium.example/files/screenshot.png'
  const view = render(<Markdown text={`![screenshot](${url})`} />)
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe(url)
})

it.each([
  'https://PODIUM.example:443/files/screenshot.png',
  'https://podium.example/files/screenshot.png?version=2#preview',
])('compares canonical origins for %s', (url) => {
  const view = render(<Markdown text={`![screenshot](${url})`} />)
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe(new URL(url).href)
})

it.each([
  'http://podium.example/files/screenshot.png',
  'https://podium.example:444/files/screenshot.png',
  'https://podium.example.attacker.example/screenshot.png',
  'https://podium.example@attacker.example/screenshot.png',
  'https://other.example/screenshot.png',
])('requires consent for a different origin: %s', (url) => {
  const view = render(<Markdown text={`![screenshot](${url})`} />)
  expect(view.container.querySelector('img')).toBeNull()
  view.getByRole('link', { name: `Load image from ${new URL(url).host}: screenshot` })
})

it('loads only the image that was tapped, including repeated URLs', () => {
  const url = 'https://attacker.example/screenshot.png'
  const view = render(<Markdown text={`![first](${url})\n\n![second](${url})`} />)
  fireEvent.click(view.getByRole('link', { name: 'Load image from attacker.example: first' }))
  expect(view.container.querySelectorAll('img')).toHaveLength(1)
  view.getByRole('link', { name: 'Load image from attacker.example: second' })
})

it('requires new consent when the image URL changes', () => {
  const view = render(<Markdown text="![screenshot](https://attacker.example/first.png)" />)
  fireEvent.click(view.getByRole('link', { name: 'Load image from attacker.example: screenshot' }))
  expect(view.container.querySelector('img')).not.toBeNull()
  view.rerender(<Markdown text="![screenshot](https://attacker.example/second.png)" />)
  expect(view.container.querySelector('img')).toBeNull()
  view.getByRole('link', { name: 'Load image from attacker.example: screenshot' })
})

it('rechecks automatic trust when the active server changes', () => {
  const text = '![screenshot](https://podium.example/screenshot.png)'
  const view = render(<Markdown text={text} />)
  expect(view.container.querySelector('img')).not.toBeNull()
  view.rerender(<Markdown text={text} origin="https://other.example" />)
  expect(view.container.querySelector('img')).toBeNull()
  view.getByRole('link', { name: 'Load image from podium.example: screenshot' })
})

it('does not carry consent into another server runtime', () => {
  const text = '![screenshot](https://attacker.example/screenshot.png)'
  const view = render(<Markdown text={text} runtimeKey="first-account" />)
  fireEvent.click(view.getByRole('link', { name: 'Load image from attacker.example: screenshot' }))
  expect(view.container.querySelector('img')).not.toBeNull()
  view.rerender(<Markdown text={text} runtimeKey="second-account" />)
  expect(view.container.querySelector('img')).toBeNull()
})

it('does not carry consent into another active origin', () => {
  const text = '![screenshot](https://attacker.example/screenshot.png)'
  const view = render(<Markdown text={text} runtimeKey="same-runtime" />)
  fireEvent.click(view.getByRole('link', { name: 'Load image from attacker.example: screenshot' }))
  view.rerender(<Markdown text={text} origin="https://other.example" runtimeKey="same-runtime" />)
  expect(view.container.querySelector('img')).toBeNull()
})

it.each([
  'data:image/png;base64,AA==',
  'javascript:alert%281%29',
  'file:///tmp/screenshot.png',
  'mailto:person@example.com',
  'tel:+1234',
])('never mounts an Image for a non-HTTP(S) URL: %s', (url) => {
  const view = render(<Markdown text={`![screenshot](${url})`} />)
  expect(view.container.querySelector('img')).toBeNull()
  expect(view.queryByRole('link', { name: /Load image from/ })).toBeNull()
})

it('keeps images inside prose as explicit text links', () => {
  const view = render(
    <Markdown text="See ![chart](https://attacker.example/chart.png) for the details." />,
  )
  expect(view.container.querySelector('img')).toBeNull()
  expect(view.getByRole('link', { name: 'chart' }).textContent).toBe('[image: chart]')
})
