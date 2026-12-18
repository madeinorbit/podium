/**
 * One image is shown once (POD-9064): a stored tag, the attachment a person sent through Podium,
 * and the upload path the record names are one picture.
 */
import type { TranscriptImage, TranscriptTag } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { chatImageBox, chatImageFacts, chatImageUrls, planItemImages } from './chat-images'

const UPLOAD_ID = '0b5f8f62-7a43-4a55-9c3f-0c1d7f2e9a10'
const UPLOAD_PATH = `/home/person/.podium/uploads/session-1/${UPLOAD_ID}.png`
const image = (n: number, extra: Partial<TranscriptImage> = {}): TranscriptImage => ({
  sha256: String(n).repeat(64).slice(0, 64),
  bytes: 1000 * n,
  mediaType: 'image/png',
  width: 800,
  height: 600,
  kept: 'whole',
  ...extra,
})
const attachment = { id: UPLOAD_ID, filename: 'cat.png', kind: 'image' as const }

describe('planItemImages', () => {
  it('an attached image and its record, named by the upload path, appear once', () => {
    const tags: TranscriptTag[] = [
      { kind: 'image', label: `${UPLOAD_ID}.png`, path: UPLOAD_PATH, image: image(1) },
    ]
    const plan = planItemImages({ tags, paths: [], attachments: [attachment] })
    expect(plan.stored).toEqual([{ key: image(1).sha256, image: image(1), label: 'cat.png' }])
    expect(plan.attachments).toEqual([])
    expect(plan.tags).toEqual([])
  })

  it("Claude's inline image and its companion path and attachment appear once", () => {
    // The prompt's inline block (no path) and the companion record's path and label, folded.
    const tags: TranscriptTag[] = [
      { kind: 'image', image: image(2) },
      { kind: 'image', label: `${UPLOAD_ID}.png` },
    ]
    const plan = planItemImages({ tags, paths: [UPLOAD_PATH], attachments: [attachment] })
    expect(plan.stored.map((s) => s.label)).toEqual(['cat.png'])
    expect(plan.paths).toEqual([])
    expect(plan.attachments).toEqual([])
    expect(plan.tags).toEqual([])
  })

  it('two records of the same bytes appear once (by hash)', () => {
    const tags: TranscriptTag[] = [
      { kind: 'image', label: 'a.png', image: image(3) },
      { kind: 'image', label: 'b.png', image: image(3) },
    ]
    expect(planItemImages({ tags, paths: [], attachments: [] }).stored).toHaveLength(1)
  })

  it('a missing file says "image not available" once, with its label', () => {
    const gone: TranscriptTag = {
      kind: 'image',
      label: 'shot.png',
      path: '/w/shot.png',
      unavailable: true,
    }
    const plan = planItemImages({ tags: [gone, gone], paths: [], attachments: [] })
    expect(plan.unavailable).toEqual([{ key: '/w/shot.png', label: 'shot.png' }])
    expect(plan.stored).toEqual([])
  })

  it('a missing upload whose stored copy the issue holds shows that copy, not a notice', () => {
    const gone: TranscriptTag = {
      kind: 'image',
      label: `${UPLOAD_ID}.png`,
      path: UPLOAD_PATH,
      unavailable: true,
    }
    const plan = planItemImages({ tags: [gone], paths: [], attachments: [attachment] })
    expect(plan.unavailable).toEqual([])
    expect(plan.attachments).toEqual([attachment])
  })

  it('leaves files and other images as they were', () => {
    const plan = planItemImages({
      tags: [{ kind: 'file', label: 'notes.pdf' }],
      paths: ['/w/other.png'],
      attachments: [],
    })
    expect(plan.paths).toEqual(['/w/other.png'])
    expect(plan.stored).toEqual([])
  })
})

describe('stored image facts', () => {
  it('reserves a box with the image aspect, never larger than the image', () => {
    expect(chatImageBox({ width: 800, height: 1200 }, 220, 140)).toEqual({ width: 93, height: 140 })
    expect(chatImageBox({ width: 1200, height: 800 }, 220, 140)).toEqual({
      width: 210,
      height: 140,
    })
    expect(chatImageBox({ width: 40, height: 30 }, 220, 140)).toEqual({ width: 40, height: 30 })
  })

  it('says the true size of an image of which only the preview is kept', () => {
    expect(chatImageFacts(image(1, { bytes: 23_456_789, kept: 'preview' }))).toMatchObject({
      size: '23 MB',
      previewOnly: 'Only the preview was kept: the image is 23 MB',
    })
    expect(chatImageFacts(image(1)).previewOnly).toBeUndefined()
  })

  it('reads preview and image from the api role', () => {
    expect(chatImageUrls('https://podium.test/', 'session-1', image(1))).toEqual({
      preview: `https://podium.test/files/chat-body/session-1/${image(1).sha256}/preview`,
      full: `https://podium.test/files/chat-body/session-1/${image(1).sha256}`,
    })
  })
})
