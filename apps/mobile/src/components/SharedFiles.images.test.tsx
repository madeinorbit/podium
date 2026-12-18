/**
 * A STORED IMAGE ON THE PHONE (POD-9064): its box is sized from the image's width and height on
 * the first render, so the row's height is known before any byte loads and stays when the
 * preview arrives (the first visible row stays put). The lightbox gets the image itself, or the
 * preview when only that was kept. An attached and recorded image appears once.
 */
import { chatImageBox } from '@podium/client-core/values'
import { asSessionId, type TranscriptItem } from '@podium/model'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  attachments: [] as { id: string; filename: string; kind: 'image' }[],
  lightbox: [] as { visible: boolean; source: unknown }[],
}))
vi.mock('../client/chat-uploads', () => ({
  useChatUploadUrl: () => null,
  useChatItemAttachments: () => state.attachments,
}))
vi.mock('../client/mobile-pool', () => ({ useMobilePool: () => null }))
vi.mock('../client/ServerProfileGate', () => ({ useServerProfile: () => ({ bearer: null }) }))
vi.mock('./Icon', () => ({ Icon: () => null }))
vi.mock('./ImageLightbox', () => ({
  ImageLightbox: (props: { visible: boolean; source: unknown }) => {
    state.lightbox.push({ visible: props.visible, source: props.source })
    return null
  },
}))
vi.mock('./ActivityModal', () => ({ ActivityModal: () => null }))
const { SharedFiles, STORED_THUMB_MAX } = await import('./SharedFiles')
afterEach(() => {
  cleanup()
  state.attachments = []
  state.lightbox = []
})

const context = {
  sessionId: asSessionId('chat'),
  httpOrigin: 'https://example.com',
  cwd: '/synthetic',
}
const UPLOAD_ID = '0b5f8f62-7a43-4a55-9c3f-0c1d7f2e9a10'
const UPLOAD_PATH = `/home/person/.podium/uploads/chat/${UPLOAD_ID}.png`
const image = {
  sha256: 'a'.repeat(64),
  bytes: 340_000,
  mediaType: 'image/png',
  width: 800,
  height: 1200,
  kept: 'whole' as const,
}
const prompt = (tags: TranscriptItem['tags']): TranscriptItem => ({
  id: 'turn',
  role: 'user',
  text: '',
  tags,
})

it('sizes the box from the image before it loads, and keeps it after', () => {
  const view = render(
    <SharedFiles
      context={context}
      item={prompt([{ kind: 'image', label: 'shot.png', image }])}
      showHeader={false}
    />,
  )
  const box = view.getByTestId('stored-image-box')
  const expected = chatImageBox(image, STORED_THUMB_MAX.width, STORED_THUMB_MAX.height)
  const size = () => ({ width: box.style.width, height: box.style.height })
  expect(size()).toEqual({ width: `${expected.width}px`, height: `${expected.height}px` })
  const before = size()
  const preview = view.getByRole('img', { name: 'shot.png' })
  fireEvent.load(preview)
  expect(size()).toEqual(before)
  // The thumbnail is the preview; the lightbox is given the image itself.
  expect(preview.outerHTML).toContain(`${image.sha256}/preview`)
  fireEvent.click(view.getByTestId('stored-image'))
  const open = state.lightbox.filter((l) => l.visible).at(-1)
  expect(JSON.stringify(open?.source)).toContain(`/files/chat-body/chat/${image.sha256}"`)
  expect(size()).toEqual(before)
})

it('opens the preview of an image of which only the preview was kept, and says its size', () => {
  const view = render(
    <SharedFiles
      context={context}
      item={prompt([
        {
          kind: 'image',
          label: 'big.png',
          image: { ...image, bytes: 23_456_789, kept: 'preview' },
        },
      ])}
      showHeader={false}
    />,
  )
  expect(view.getByText('23 MB')).toBeTruthy()
  fireEvent.click(view.getByTestId('stored-image'))
  const open = state.lightbox.filter((l) => l.visible).at(-1)
  expect(JSON.stringify(open?.source)).toContain(`${image.sha256}/preview`)
})

it('shows an attached and recorded image once', () => {
  state.attachments = [{ id: UPLOAD_ID, filename: 'cat.png', kind: 'image' }]
  const view = render(
    <SharedFiles
      context={context}
      item={prompt([{ kind: 'image', label: `${UPLOAD_ID}.png`, path: UPLOAD_PATH, image }])}
      showHeader={false}
    />,
  )
  expect(view.getAllByTestId('stored-image')).toHaveLength(1)
  expect(view.getAllByRole('img')).toHaveLength(1)
})

it('says "image not available" once for a file that was gone', () => {
  const gone = {
    kind: 'image' as const,
    label: 'gone.png',
    path: '/w/gone.png',
    unavailable: true as const,
  }
  const view = render(
    <SharedFiles context={context} item={prompt([gone, gone])} showHeader={false} />,
  )
  expect(view.getAllByText('gone.png: image not available')).toHaveLength(1)
})
