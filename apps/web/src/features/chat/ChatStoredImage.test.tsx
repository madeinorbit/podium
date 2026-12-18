/**
 * A STORED IMAGE IN THE CHAT (POD-9064): its box is reserved from width and height before any
 * byte loads, the preview fills that box, and the image itself loads only in the lightbox. The
 * row's box is the same in all three states: no layout shift. Preview and image come from the
 * api role, so this holds with the machine off.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const requests: string[] = []
const answers = new Map<string, (response: Response) => void>()
vi.mock('@/lib/workspace-request', () => ({
  workspaceFetch: vi.fn(
    (input: RequestInfo | URL) =>
      new Promise<Response>((resolve) => {
        requests.push(String(input))
        answers.set(String(input), resolve)
      }),
  ),
  currentWorkspaceSlug: () => undefined,
}))

const { ChatImageGallery } = await import('./ChatImageGallery')
const { ImageLightbox } = await import('./ImageLightbox')
type Preview = Parameters<typeof ImageLightbox>[0]['src']

const IMAGE = {
  sha256: 'a'.repeat(64),
  bytes: 340_000,
  mediaType: 'image/jpeg',
  width: 800,
  height: 1200,
  kept: 'whole' as const,
}
const PREVIEW_URL = `https://podium.test/files/chat-body/s1/${IMAGE.sha256}/preview`
const FULL_URL = `https://podium.test/files/chat-body/s1/${IMAGE.sha256}`

let blobs = 0
beforeEach(() => {
  requests.length = 0
  answers.clear()
  URL.createObjectURL = vi.fn(() => `blob:image-${++blobs}`)
  URL.revokeObjectURL = vi.fn()
})
afterEach(cleanup)

async function answer(url: string, body: BodyInit, init?: ResponseInit): Promise<void> {
  await act(async () => {
    answers.get(url)?.(new Response(body, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** What decides the row's height and the image's place: the tile, frame and box. */
function layout(): string {
  // The open lightbox hides the page from role queries; the tile is still laid out.
  const tile = screen.getByRole('button', { name: /Open shot\.jpg/, hidden: true })
  const frame = tile.querySelector('.chat-image-frame')
  const box = tile.querySelector('.chat-image-stored') as HTMLElement | null
  return JSON.stringify({
    tile: tile.className,
    frame: frame?.className,
    box: box?.className,
    style: box?.getAttribute('style'),
    width: box?.dataset.width,
    height: box?.dataset.height,
  })
}

it('reserves the box, shows the preview, and loads the image only in the lightbox', async () => {
  let opened: Preview = null
  render(
    <ChatImageGallery
      items={[
        {
          kind: 'image',
          src: '',
          label: 'shot.jpg',
          stored: { image: IMAGE, previewUrl: PREVIEW_URL, fullUrl: FULL_URL },
        },
      ]}
      onOpenImage={(_src, items, index) => {
        opened = { items: items ?? [], index: index ?? 0 }
      }}
    />,
  )
  // Before anything loads: the box has the image's aspect, upright.
  const before = layout()
  expect(before).toContain('--chat-image-aspect: 0.6666666666666666')
  expect(requests).toEqual([PREVIEW_URL])
  expect(screen.queryByRole('img')).toBeNull()

  await answer(PREVIEW_URL, new Blob(['webp']), { headers: { 'content-type': 'image/webp' } })
  const preview = screen.getByRole('img', { name: 'shot.jpg' })
  expect(preview.getAttribute('width')).toBe('800')
  expect(preview.getAttribute('height')).toBe('1200')
  expect(layout()).toBe(before)
  // The image itself was not asked for.
  expect(requests).toEqual([PREVIEW_URL])

  fireEvent.click(screen.getByRole('button', { name: /Open shot\.jpg/ }))
  if (!opened) throw new Error('the lightbox was not opened')
  render(<ImageLightbox src={opened} onClose={() => {}} />)
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)))
  expect(requests).toEqual([PREVIEW_URL, FULL_URL])
  await answer(FULL_URL, new Blob(['jpeg']), { headers: { 'content-type': 'image/jpeg' } })
  const viewer = document.querySelector('.media-lightbox-image') as HTMLImageElement | null
  expect(viewer?.getAttribute('src')).toMatch(/^blob:image-/)
  expect(viewer?.getAttribute('src')).not.toBe(preview.getAttribute('src'))
  // After the image itself: the row's box is still the same.
  expect(layout()).toBe(before)
})

it('says "image not available" in the same box when the image will not come', async () => {
  render(
    <ChatImageGallery
      items={[
        {
          kind: 'image',
          src: '',
          label: 'shot.jpg',
          stored: {
            image: { ...IMAGE, sha256: 'b'.repeat(64) },
            previewUrl: `${PREVIEW_URL}-lost`,
            fullUrl: FULL_URL,
          },
        },
      ]}
      onOpenImage={() => {}}
    />,
  )
  const before = layout()
  await answer(`${PREVIEW_URL}-lost`, JSON.stringify({ state: 'lost' }), { status: 410 })
  expect(screen.getByText('image not available')).toBeTruthy()
  expect(layout()).toBe(before)
})

it('shows the true size of an image of which only the preview was kept', () => {
  render(
    <ChatImageGallery
      items={[
        {
          kind: 'image',
          src: '',
          label: 'shot.jpg',
          stored: {
            image: { ...IMAGE, sha256: 'c'.repeat(64), bytes: 23_456_789, kept: 'preview' },
            previewUrl: `${PREVIEW_URL}-big`,
            fullUrl: FULL_URL,
          },
        },
      ]}
      onOpenImage={() => {}}
    />,
  )
  expect(screen.getByText('23 MB')).toBeTruthy()
})
