import { expect, it, vi } from 'vitest'

vi.mock('../client/mobile-pool', () => ({ useMobilePoolProjection: () => undefined }))
vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: vi.fn() }))

const { suggestTopic } = await import('./NotificationSettings')

it('offers a long topic nobody can guess', () => {
  expect(suggestTopic()).toMatch(/^podium-[a-z2-9]{16}$/)
  expect(suggestTopic()).not.toBe(suggestTopic())
})
