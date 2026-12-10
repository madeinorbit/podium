// @vitest-environment happy-dom
/**
 * THE THREE THINGS WIDENING ATTACHMENTS COULD HAVE BROKEN (POD-1203).
 *
 * The hook stopped being image-only and gained a machine to aim at. Both are
 * easy to get subtly wrong in ways no screen shows: a paste of prose that the
 * composer swallows, or a chip reading `ready` over a path on the wrong disk.
 */
import { asMachineId, asSessionId, type MachineId } from '@podium/model'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReferenceState } from '../../../../../tests/worklist/diagnostics/reference-state'

type Store = ReferenceState<import('@/app/trpc').Trpc>

import { useAttachments } from './use-attachments'

const mutate = vi.fn()
const trpc = { sessions: { uploadImage: { mutate } } } as unknown as import('@/app/trpc').Trpc
const sessionId = asSessionId('scope-1')

beforeEach(() => {
  mutate.mockReset()
  mutate.mockImplementation(async (input: { filename: string; machineId?: MachineId }) => ({
    path: `/on/${input.machineId ?? 'default'}/${input.filename}`,
  }))
})

/** A DataTransferItemList happy-dom will not build for us. `kind` is the field
 *  under test, so it is the field the double has to carry honestly. */
function items(entries: { kind: string; type: string; file?: File }[]): DataTransferItemList {
  const list = entries.map((e) => ({
    kind: e.kind,
    type: e.type,
    getAsFile: () => e.file ?? null,
  }))
  return Object.assign(list, { length: list.length }) as unknown as DataTransferItemList
}

function pasteEvent(entries: Parameters<typeof items>[0]): React.ClipboardEvent {
  return {
    clipboardData: { items: items(entries) },
    preventDefault: vi.fn(),
  } as unknown as React.ClipboardEvent
}

/** A React drag event over the composer, honest about `kind` and able to
 *  report back what `dropEffect` the handler set. */
function dragEvent(entries: Parameters<typeof items>[0]): {
  event: React.DragEvent
  effect: () => string
} {
  const dataTransfer = { items: items(entries), dropEffect: 'uninitialized' }
  return {
    event: { dataTransfer, preventDefault: vi.fn() } as unknown as React.DragEvent,
    effect: () => dataTransfer.dropEffect,
  }
}

describe('useAttachments drag cursor (POD-1595 review)', () => {
  /**
   * Since the drop zone became the whole conversation, `preventDefault` on
   * dragover has to keep doing its OTHER job — stopping the browser navigating
   * away on release — for drags this hook will not accept. `dropEffect` is what
   * separates "I have claimed this event" from "you may drop here".
   */
  it('offers a copy cursor for files', () => {
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))
    const { event, effect } = dragEvent([{ kind: 'file', type: 'application/pdf' }])
    act(() => result.current.dropHandlers.onDragOver(event))
    expect(event.preventDefault).toHaveBeenCalled()
    expect(effect()).toBe('copy')
    expect(result.current.dragOver).toBe(true)
  })

  it('claims a non-file drag but refuses it, rather than promising a drop it drops', () => {
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))
    const { event, effect } = dragEvent([{ kind: 'string', type: 'text/uri-list' }])
    act(() => result.current.dropHandlers.onDragOver(event))
    // Still claimed — an unclaimed link drag released over the conversation
    // navigates the whole workspace away.
    expect(event.preventDefault).toHaveBeenCalled()
    // But the cursor tells the truth, and no drop event will follow.
    expect(effect()).toBe('none')
    expect(result.current.dragOver).toBe(false)
  })
})

describe('useAttachments', () => {
  it('refuses an image over 7.5 MiB before reading or uploading it', async () => {
    const file = new File(['image'], 'large.png', { type: 'image/png' })
    Object.defineProperty(file, 'size', { value: 7.5 * 1024 * 1024 + 1 })
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))
    await act(async () => await result.current.processFiles([file]))
    expect(result.current.attachments[0]).toMatchObject({
      state: 'failed',
      error: 'The image is too large to attach (maximum 7.5 MiB).',
    })
    expect(mutate).not.toHaveBeenCalled()
  })

  it('shows the offline refusal sentence on the chip', async () => {
    mutate.mockResolvedValueOnce({
      refusal: {
        reason: 'unsupported',
        detail: 'Test machine is offline; the image was not uploaded',
      },
    })
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))
    await act(
      async () =>
        await result.current.processFiles([new File(['image'], 'shot.png', { type: 'image/png' })]),
    )
    expect(result.current.attachments[0]).toMatchObject({
      state: 'failed',
      error: 'Test machine is offline; the image was not uploaded',
    })
    expect(result.current.ready().paths).toEqual([])
  })

  it('holds a new task’s file on the server and readies its pathless ref (POD-2148)', async () => {
    const ref = { id: 'up-1', filename: 'shot.png', mediaType: 'image/png', kind: 'image' as const }
    mutate.mockImplementationOnce(async () => ({ path: '', attachment: ref }))
    const { result } = renderHook(() => useAttachments({ sessionId, trpc, destination: 'issue' }))

    await act(async () => {
      await result.current.processFiles([new File(['PNG'], 'shot.png', { type: 'image/png' })])
    })

    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        filename: 'shot.png',
        dataBase64: 'UE5H',
        pending: true,
      }),
    )
    expect(result.current.ready()).toEqual({
      paths: [],
      legacyPaths: [],
      refs: [ref],
      tags: [{ kind: 'image', label: 'shot.png' }],
    })
  })

  it('readies an agent session’s held ref with no path to prefix (POD-2148)', async () => {
    const ref = { id: 'up-2', filename: 'shot.png', mediaType: 'image/png', kind: 'image' as const }
    mutate.mockImplementationOnce(async () => ({ path: '', attachment: ref }))
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))

    await act(async () => {
      await result.current.processFiles([new File(['PNG'], 'shot.png', { type: 'image/png' })])
    })

    expect(mutate).toHaveBeenCalledWith(expect.not.objectContaining({ pending: true }))
    expect(result.current.ready()).toMatchObject({ paths: [], legacyPaths: [], refs: [ref] })
  })

  it('takes a document, not only an image', async () => {
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))

    await act(async () => {
      await result.current.processFiles([
        new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' }),
      ])
    })

    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'spec.pdf', mimeType: 'application/pdf' }),
    )
    const [chip] = result.current.attachments
    expect(chip?.state).toBe('ready')
    // No object URL for something the browser cannot show — the strip reads that
    // as "render a document glyph", and `ready()` reads it as the tag kind.
    expect(chip?.previewUri).toBe('')
    expect(result.current.ready().tags).toEqual([{ kind: 'file', label: 'spec.pdf' }])
  })

  it('still tags an image as an image', async () => {
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))

    await act(async () => {
      await result.current.processFiles([new File(['x'], 'shot.png', { type: 'image/png' })])
    })

    expect(result.current.ready().tags).toEqual([{ kind: 'image', label: 'shot.png' }])
  })

  it('keeps a staged runtime ref out of legacy prompt paths', async () => {
    const ref = {
      id: 'staged-1',
      path: '/staged/shot.png',
      filename: 'shot.png',
      mediaType: 'image/png',
      kind: 'image' as const,
    }
    mutate.mockResolvedValueOnce({ path: ref.path, attachment: ref })
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))

    await act(async () => {
      await result.current.processFiles([new File(['x'], 'shot.png', { type: 'image/png' })])
    })

    expect(result.current.ready()).toMatchObject({
      paths: [ref.path],
      legacyPaths: [],
      refs: [ref],
    })
  })

  it("shows the driver's typed refusal on the attachment chip", async () => {
    mutate.mockResolvedValueOnce({
      refusal: { reason: 'unsupported', detail: 'Grok cannot accept file attachments yet.' },
    })
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))

    await act(async () => {
      await result.current.processFiles([new File(['x'], 'shot.png', { type: 'image/png' })])
    })

    expect(result.current.attachments[0]).toMatchObject({
      state: 'failed',
      error: 'Grok cannot accept file attachments yet.',
    })
    expect(result.current.ready().refs).toEqual([])
  })

  /* The one thing widening past mime types must NOT widen. Copied prose arrives
   * as `kind: 'string'`; if the composer intercepted that, ordinary pasting into
   * the prompt box would stop working. */
  it('lets a paste of plain text fall straight through to the field', () => {
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))
    const event = pasteEvent([{ kind: 'string', type: 'text/plain' }])

    act(() => result.current.onPaste(event))

    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
    expect(result.current.attachments).toEqual([])
  })

  it('intercepts a pasted file of any type', async () => {
    const { result } = renderHook(() => useAttachments({ sessionId, trpc }))
    const file = new File(['a,b'], 'rows.csv', { type: 'text/csv' })
    const event = pasteEvent([{ kind: 'file', type: 'text/csv', file }])

    act(() => result.current.onPaste(event))

    expect(event.preventDefault).toHaveBeenCalled()
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ filename: 'rows.csv' })),
    )
  })

  /* An uploaded path is absolute on ONE machine. The home composer's target is a
   * dropdown the operator can still change after attaching, so the bytes follow
   * it — the alternatives are throwing their attachment away or handing the
   * agent a path that does not exist where it runs. */
  it('re-uploads to the new machine when the target changes underneath an attachment', async () => {
    const { result, rerender } = renderHook(
      ({ machineId }: { machineId: MachineId }) => useAttachments({ sessionId, trpc, machineId }),
      { initialProps: { machineId: asMachineId('mac') } },
    )

    await act(async () => {
      await result.current.processFiles([new File(['x'], 'shot.png', { type: 'image/png' })])
    })
    expect(result.current.ready().paths).toEqual(['/on/mac/shot.png'])

    await act(async () => {
      rerender({ machineId: asMachineId('linux-box') })
    })

    await waitFor(() => expect(result.current.ready().paths).toEqual(['/on/linux-box/shot.png']))
    expect(mutate).toHaveBeenCalledTimes(2)
  })

  it('does not re-upload when nothing moved', async () => {
    const machineId = asMachineId('mac')
    const { result, rerender } = renderHook(() => useAttachments({ sessionId, trpc, machineId }))

    await act(async () => {
      await result.current.processFiles([new File(['x'], 'shot.png', { type: 'image/png' })])
    })
    await act(async () => {
      rerender()
    })

    expect(mutate).toHaveBeenCalledTimes(1)
  })

  /* The session chat composer names no machine, so the whole re-target arm has
   * to be inert for it — an upload there must never be repeated. */
  it('is inert for a composer that names no machine at all', async () => {
    const { result, rerender } = renderHook(() => useAttachments({ sessionId, trpc }))

    await act(async () => {
      await result.current.processFiles([new File(['x'], 'shot.png', { type: 'image/png' })])
    })
    await act(async () => {
      rerender()
    })

    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate.mock.calls[0]?.[0]).not.toHaveProperty('machineId')
  })
})
