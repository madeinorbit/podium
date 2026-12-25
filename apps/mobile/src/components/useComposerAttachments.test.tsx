import { useClientRuntime } from '@podium/client-core/react'
import { asSessionId } from '@podium/model'
import { act, cleanup, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithMobileStore } from '../client/test-support'
import type { PickedFile } from '../lib/composer-media'
import { openNativePicker } from '../lib/composer-picker-errors'
import {
  type ComposerAttachmentsApi,
  heldChipsOf,
  useComposerAttachments,
} from './useComposerAttachments'

afterEach(cleanup)

const picked = (name: string): PickedFile => ({
  name,
  mimeType: 'image/png',
  previewUri: `file:///${name}`,
  dataBase64: `bytes:${name}`,
})

describe('composer attachment session boundary', () => {
  it('holds New Task uploads without creating a session and keeps chat uploads unchanged', async () => {
    const uploadImage = vi.fn(async (_input: Record<string, unknown>) => ({
      path: '',
      attachment: {
        id: 'held-new-task',
        filename: 'one.png',
        mediaType: 'image/png',
        kind: 'image' as const,
      },
    }))
    let compose: ComposerAttachmentsApi | undefined
    let chat: ComposerAttachmentsApi | undefined
    function Harness() {
      compose = useComposerAttachments(asSessionId('coldstart-compose'), { destination: 'issue' })
      chat = useComposerAttachments(asSessionId('chat-session'))
      return null
    }
    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })
    act(() => compose?.fromSource(async () => [picked('one.png')]))
    await waitFor(() => expect(compose?.attachments[0]?.state).toBe('ready'))
    act(() => chat?.accept([picked('chat.png')]))
    await waitFor(() => expect(chat?.attachments[0]?.state).toBe('ready'))
    expect(uploadImage.mock.calls[0]?.[0]).toEqual({
      sessionId: 'coldstart-compose',
      filename: 'one.png',
      mimeType: 'image/png',
      dataBase64: 'bytes:one.png',
      pending: true,
    })
    expect(uploadImage.mock.calls[1]?.[0]).toEqual({
      sessionId: 'chat-session',
      filename: 'chat.png',
      mimeType: 'image/png',
      dataBase64: 'bytes:chat.png',
      // Asked for in a chat too: its start may still be on the way to the server.
      pending: true,
    })
    expect(compose?.ready()[0]?.ref?.id).toBe('held-new-task')
  })

  it('keeps a server refusal on the failed attachment chip', async () => {
    const uploadImage = vi.fn(async () => ({
      refusal: { reason: 'busy', detail: 'The session is still starting.' },
    }))
    let api: ComposerAttachmentsApi | undefined
    function Harness() {
      api = useComposerAttachments(asSessionId('session:attachments'))
      return null
    }
    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })
    act(() => api?.accept([picked('one.png')]))
    await waitFor(() => expect(api?.attachments[0]?.state).toBe('failed'))
    expect(api?.attachments[0]?.error).toBe('The session is still starting.')
    expect(api?.attachments[0]?.path).toBeUndefined()
  })

  it('readies an upload the server holds as its ref, with no path to put in the text (POD-2148)', async () => {
    const ref = { id: 'up-1', filename: 'one.png', mediaType: 'image/png', kind: 'image' as const }
    const uploadImage = vi.fn(async () => ({ path: '', attachment: ref }))
    let api: ComposerAttachmentsApi | undefined
    function Harness() {
      api = useComposerAttachments(asSessionId('session:attachments'))
      return null
    }
    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })
    act(() => api?.accept([picked('one.png')]))
    await waitFor(() => expect(api?.attachments[0]?.state).toBe('ready'))
    expect(api?.ready()).toEqual([{ ref, previewUri: 'file:///one.png', name: 'one.png' }])
  })

  /** A chat that can be left and opened again within one signed-in app. */
  function chatApp(uploadImage: ReturnType<typeof vi.fn>, id = 'session:left') {
    const app: {
      api?: ComposerAttachmentsApi
      show?: (open: boolean) => void
      runtime?: ReturnType<typeof useClientRuntime>
    } = {}
    function Chat() {
      app.api = useComposerAttachments(asSessionId(id))
      return null
    }
    function App() {
      const [open, setOpen] = useState(true)
      app.show = setOpen
      app.runtime = useClientRuntime()
      return open ? <Chat /> : null
    }
    return {
      app,
      mount: () =>
        renderWithMobileStore(<App />, {
          api: { sessions: { uploadImage: { mutate: uploadImage } } },
        }),
      held: () => [...heldChipsOf(app.runtime as object).keys()],
    }
  }

  it("keeps a chat's files when the person leaves it and comes back (web)", async () => {
    let finish: ((answer: { path: string }) => void) | undefined
    const uploadImage = vi.fn(
      () =>
        new Promise<{ path: string }>((resolve) => {
          finish = resolve
        }),
    )
    const { app, mount } = chatApp(uploadImage)
    await mount()
    act(() => app.api?.accept([picked('one.png')]))
    await waitFor(() => expect(uploadImage).toHaveBeenCalledOnce())
    act(() => app.show?.(false))
    // The upload ends while another screen is up.
    await act(async () => finish?.({ path: '/uploads/one.png' }))
    act(() => app.show?.(true))
    expect(app.api?.ready()).toEqual([
      { path: '/uploads/one.png', previewUri: 'file:///one.png', name: 'one.png' },
    ])
  })

  it('leaves nothing behind for a chat that holds no files (web)', async () => {
    const { app, mount, held } = chatApp(vi.fn(async () => ({ path: '/uploads/one.png' })))
    await mount()
    act(() => app.show?.(false))
    expect(held()).toEqual([])
    act(() => app.show?.(true))
    act(() => app.api?.accept([picked('one.png')]))
    await waitFor(() => expect(app.api?.attachments[0]?.state).toBe('ready'))
    act(() => app.show?.(false))
    expect(held()).toEqual(['session:left'])
    act(() => app.show?.(true))
    // Sent: the composer clears its chips.
    act(() => app.api?.clear())
    act(() => app.show?.(false))
    expect(held()).toEqual([])
  })

  it("never shows one person's files to the next one signed in (web)", async () => {
    const upload = vi.fn(async () => ({ path: '/uploads/one.png' }))
    const first = chatApp(upload)
    const page = await first.mount()
    act(() => first.app.api?.accept([picked('one.png')]))
    await waitFor(() => expect(first.app.api?.attachments).toHaveLength(1))
    // Signing out retires the runtime; the next person gets another.
    page.unmount()
    const next = chatApp(upload)
    await next.mount()
    expect(next.app.runtime).not.toBe(first.app.runtime)
    expect(next.app.api?.attachments).toEqual([])
    expect(next.held()).toEqual(['session:left'])
  })

  it('uploads a refused file again on request (web)', async () => {
    const uploadImage = vi
      .fn()
      .mockRejectedValueOnce(new Error('The connection dropped.'))
      .mockResolvedValueOnce({ path: '/uploads/one.png' })
    let api: ComposerAttachmentsApi | undefined
    function Harness() {
      api = useComposerAttachments(asSessionId('session:retry'))
      return null
    }
    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })
    act(() => api?.accept([picked('one.png')]))
    await waitFor(() => expect(api?.attachments[0]?.state).toBe('failed'))
    const id = api?.attachments[0]?.id ?? ''
    expect(api?.retry?.has(id)).toBe(true)
    act(() => api?.retry?.run(id))
    await waitFor(() => expect(api?.attachments[0]?.state).toBe('ready'))
    expect(api?.attachments[0]?.error).toBeUndefined()
    expect(api?.retry?.has(id)).toBe(false)
  })

  it('shares one target and serializes uploads across overlapping picker batches', async () => {
    let release: ((sessionId: ReturnType<typeof asSessionId>) => void) | undefined
    let releaseFirstUpload: (() => void) | undefined
    let activeUploads = 0
    let peakUploads = 0
    const prepareSession = vi.fn(
      () =>
        new Promise<ReturnType<typeof asSessionId>>((resolve) => {
          release = resolve
        }),
    )
    const uploadImage = vi.fn(async ({ filename }: { filename: string }) => {
      activeUploads += 1
      peakUploads = Math.max(peakUploads, activeUploads)
      if (filename === 'one.png') {
        await new Promise<void>((resolve) => {
          releaseFirstUpload = resolve
        })
      }
      activeUploads -= 1
      return { path: `/uploads/${filename}` }
    })
    let api: ComposerAttachmentsApi | undefined

    function Harness() {
      api = useComposerAttachments(undefined, { prepareSession })
      return null
    }

    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })

    act(() => {
      api?.accept([picked('one.png')])
      api?.accept([picked('two.png')])
    })
    await waitFor(() => expect(prepareSession).toHaveBeenCalledTimes(1))
    expect(uploadImage).not.toHaveBeenCalled()

    await act(async () => release?.(asSessionId('session:attachments')))
    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1))
    expect(uploadImage.mock.calls[0]?.[0].filename).toBe('one.png')
    expect(peakUploads).toBe(1)

    await act(async () => releaseFirstUpload?.())
    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(2))
    expect(uploadImage.mock.calls.map(([input]) => input.filename)).toEqual(['one.png', 'two.png'])
    expect(prepareSession).toHaveBeenCalledTimes(1)
    expect(peakUploads).toBe(1)
  })

  it('serializes picker reads through the preceding batch upload', async () => {
    let releaseFirstRead: (() => void) | undefined
    let releaseFirstUpload: (() => void) | undefined
    let batch = 0
    let activeReads = 0
    let peakReads = 0
    const pickMedia = vi.fn(async () => {
      const current = ++batch
      activeReads += 1
      peakReads = Math.max(peakReads, activeReads)
      if (current === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstRead = resolve
        })
      }
      activeReads -= 1
      return [picked(`${current}.png`)]
    })
    const uploadImage = vi.fn(async ({ filename }: { filename: string }) => {
      if (filename === '1.png') {
        await new Promise<void>((resolve) => {
          releaseFirstUpload = resolve
        })
      }
      return { path: `/uploads/${filename}` }
    })
    let api: ComposerAttachmentsApi | undefined

    function Harness() {
      api = useComposerAttachments(asSessionId('session:existing'), { pickMedia })
      return null
    }

    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })

    act(() => {
      api?.pick?.()
      api?.pick?.()
    })
    await waitFor(() => expect(pickMedia).toHaveBeenCalledTimes(1))
    expect(peakReads).toBe(1)

    await act(async () => releaseFirstRead?.())
    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1))
    // The second filesystem/base64 read stays behind the first retained upload.
    expect(pickMedia).toHaveBeenCalledTimes(1)

    await act(async () => releaseFirstUpload?.())
    await waitFor(() => expect(pickMedia).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(2))
    expect(peakReads).toBe(1)
  })

  it('opens the browser dialog inside the tap while an earlier upload still runs', async () => {
    // A browser opens a file dialog only during the tap. Opened later, from the queue, it never
    // appeared and never answered, so every later attachment waited behind it.
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    const choose = async (name: string) => {
      const input = [...document.querySelectorAll('input[type=file]')].at(-1) as HTMLInputElement
      Object.defineProperty(input, 'files', {
        value: [new File([name], name, { type: 'text/plain' })],
      })
      await act(async () => {
        input.dispatchEvent(new Event('change'))
      })
    }
    let releaseFirstUpload: (() => void) | undefined
    const uploadImage = vi.fn(async ({ filename }: { filename: string }) => {
      if (filename === '1.txt')
        await new Promise<void>((resolve) => {
          releaseFirstUpload = resolve
        })
      return { path: `/uploads/${filename}` }
    })
    let api: ComposerAttachmentsApi | undefined
    function Harness() {
      api = useComposerAttachments(asSessionId('session:existing'))
      return null
    }
    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })
    try {
      act(() => api?.pick?.())
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
      await choose('1.txt')
      await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1))

      act(() => api?.pick?.())
      expect(click).toHaveBeenCalledTimes(2)
      await choose('2.txt')
      // Its bytes still wait for the first upload.
      expect(uploadImage).toHaveBeenCalledTimes(1)
      await act(async () => releaseFirstUpload?.())
      await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(2))
      await waitFor(() =>
        expect(api?.attachments.map((file) => file.state)).toEqual(['ready', 'ready']),
      )
    } finally {
      click.mockRestore()
    }
  })

  it('keeps native picker cancellation empty and surfaces denial without creating a session', async () => {
    const launch = vi
      .fn<() => Promise<{ cancelled: boolean; value: PickedFile[] }>>()
      .mockResolvedValueOnce({ cancelled: true, value: [] })
      .mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'ERR_DENIED' }))
    const pickMedia = vi.fn(async () => (await openNativePicker('Photos', launch)) ?? [])
    const prepareSession = vi.fn(async () => asSessionId('should-not-exist'))
    const uploadImage = vi.fn(async () => ({ path: '/should-not-upload' }))
    let api: ComposerAttachmentsApi | undefined

    function Harness() {
      api = useComposerAttachments(undefined, { prepareSession, pickMedia })
      return null
    }

    await renderWithMobileStore(<Harness />, {
      api: { sessions: { uploadImage: { mutate: uploadImage } } },
    })

    act(() => api?.pick?.())
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1))
    await act(async () => {
      await pickMedia.mock.results[0]?.value
    })
    expect(api?.attachments).toEqual([])
    expect(prepareSession).not.toHaveBeenCalled()
    expect(uploadImage).not.toHaveBeenCalled()

    act(() => api?.pick?.())
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(api?.attachments[0]?.state).toBe('failed'))
    expect(api?.attachments[0]).toMatchObject({
      state: 'failed',
      error: 'Photos access was denied. Allow access in Settings, then try again.',
    })
    expect(prepareSession).not.toHaveBeenCalled()
    expect(uploadImage).not.toHaveBeenCalled()
  })
})
