import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { noticeScreenLayout } from './notice-screen-layout'

vi.mock('expo-router', () => ({ router: { replace: vi.fn() } }))
vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: vi.fn() }))

afterEach(cleanup)

it.each([
  '(tabs)',
  'session/[id]',
  'index',
])('keeps %s content free of floating delivery banners', (name) => {
  const child = <div>{name} Content</div>
  const layout = noticeScreenLayout({
    children: child,
  })
  const view = render(layout)
  expect(view.getByText(`${name} Content`)).toBeTruthy()
  expect(view.queryByRole('alert')).toBeNull()
})
