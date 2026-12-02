import { describe, expect, it, vi } from 'vitest'
import { PDF_CAP, PDF_WRITE_CHUNK, type PdfCacheFile, writePdfCache } from './pdf-cache'

function cache() {
  const writes: Uint8Array[] = []
  const append = vi.fn(async (bytes: Uint8Array): Promise<void> => {
    writes.push(bytes.slice())
  })
  const file: PdfCacheFile = {
    uri: 'file:///cache/unique.pdf',
    create: vi.fn(),
    append,
    delete: vi.fn(),
  }
  return { file, append, writes }
}

function response(chunks: Uint8Array[], headers?: HeadersInit) {
  const cancel = vi.fn()
  return {
    response: new Response(
      new ReadableStream({
        pull(controller) {
          const next = chunks.shift()
          if (next) controller.enqueue(next)
          else controller.close()
        },
        cancel,
      }),
      { headers },
    ),
    cancel,
  }
}

describe('PDF cache preparation', () => {
  it('preserves bytes and yields after every bounded write, even for one large fetch chunk', async () => {
    const bytes = Uint8Array.from({ length: PDF_WRITE_CHUNK * 3 + 17 }, (_, i) => i % 251)
    const { file, writes } = cache()
    const pauses: number[] = []
    const yieldToUI = async () => {
      pauses.push(writes.length)
    }
    await writePdfCache(response([bytes]).response, file, new AbortController().signal, yieldToUI)
    expect(writes.map((part) => part.byteLength)).toEqual([
      PDF_WRITE_CHUNK,
      PDF_WRITE_CHUNK,
      PDF_WRITE_CHUNK,
      17,
    ])
    const assembled = new Uint8Array(bytes.length)
    writes.forEach((part, i) => {
      assembled.set(part, i * PDF_WRITE_CHUNK)
    })
    expect(assembled).toEqual(bytes)
    expect(pauses).toEqual([1, 2, 3, 4])
    expect(file.create).toHaveBeenCalledWith({ overwrite: false })
    expect(file.delete).not.toHaveBeenCalled()
  })

  it('lets a timer run between writes using the production yield', async () => {
    const { file, append } = cache()
    let inputHandled = false
    setTimeout(() => {
      inputHandled = true
    }, 0)
    append.mockImplementationOnce(async () => {
      expect(inputHandled).toBe(false)
    })
    append.mockImplementationOnce(async () => {
      expect(inputHandled).toBe(true)
    })
    await writePdfCache(
      response([new Uint8Array(PDF_WRITE_CHUNK * 2)]).response,
      file,
      new AbortController().signal,
    )
    expect(append).toHaveBeenCalledTimes(2)
  })

  it('rejects a declared oversize response before creating a file', async () => {
    const { file } = cache()
    const source = response([new Uint8Array(1)], { 'content-length': String(PDF_CAP + 1) })
    await expect(
      writePdfCache(source.response, file, new AbortController().signal),
    ).rejects.toThrow('over 40 MB')
    expect(file.create).not.toHaveBeenCalled()
    expect(source.cancel).toHaveBeenCalledOnce()
  })

  it.each<HeadersInit | undefined>([
    undefined,
    { 'content-length': '1' },
    { 'content-encoding': 'gzip' },
  ])('enforces actual bytes without trusting headers: %j', async (headers) => {
    const { file, append } = cache()
    const source = response([new Uint8Array(1), new Uint8Array(PDF_CAP)], headers)
    await expect(
      writePdfCache(source.response, file, new AbortController().signal, async () => {}),
    ).rejects.toThrow('over 40 MB')
    expect(append).toHaveBeenCalledTimes(1)
    expect(file.delete).toHaveBeenCalledOnce()
  })

  it('accepts the exact cap without retaining a second document-sized buffer', async () => {
    const { file, append } = cache()
    // Do not retain copies in this cap-boundary check.
    append.mockImplementation(async () => {})
    await writePdfCache(
      response([new Uint8Array(PDF_CAP)]).response,
      file,
      new AbortController().signal,
      async () => {},
    )
    expect(append).toHaveBeenCalledTimes(PDF_CAP / PDF_WRITE_CHUNK)
    expect(file.delete).not.toHaveBeenCalled()
  })

  it('cancels a rapid file switch between slices and removes its partial cache', async () => {
    const { file, append } = cache()
    const controller = new AbortController()
    const source = response([new Uint8Array(PDF_WRITE_CHUNK * 3), new Uint8Array(1)])
    await expect(
      writePdfCache(source.response, file, controller.signal, async () => controller.abort()),
    ).rejects.toThrow('cancelled')
    expect(append).toHaveBeenCalledOnce()
    expect(file.delete).toHaveBeenCalledOnce()
    expect(source.cancel).toHaveBeenCalledOnce()
  })

  it('unblocks a pending read when its owner closes', async () => {
    const { file } = cache()
    const controller = new AbortController()
    const cancel = vi.fn()
    const source = new Response(new ReadableStream({ cancel }))
    const pending = writePdfCache(source, file, controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow('cancelled')
    expect(cancel).toHaveBeenCalledOnce()
    expect(file.delete).toHaveBeenCalledOnce()
  })

  it('does no file work when already cancelled, including React Native signals without throwIfAborted', async () => {
    const { file } = cache()
    const controller = new AbortController()
    controller.abort()
    Object.defineProperty(controller.signal, 'throwIfAborted', { value: undefined })
    await expect(writePdfCache(response([]).response, file, controller.signal)).rejects.toThrow(
      'cancelled',
    )
    expect(file.create).not.toHaveBeenCalled()
  })

  it('deletes partial output on native append failure', async () => {
    const { file, append } = cache()
    append.mockRejectedValue(new Error('disk failure'))
    await expect(
      writePdfCache(
        response([new Uint8Array(1)]).response,
        file,
        new AbortController().signal,
        async () => {},
      ),
    ).rejects.toThrow('disk failure')
    expect(file.delete).toHaveBeenCalledOnce()
  })

  it('waits for native write settlement before publishing or writing the next slice', async () => {
    const { file, append } = cache()
    let release!: () => void
    const nativeWrite = new Promise<void>((resolve) => {
      release = resolve
    })
    append.mockReturnValueOnce(nativeWrite)
    let ready = false
    const pending = writePdfCache(
      response([new Uint8Array(PDF_WRITE_CHUNK * 2)]).response,
      file,
      new AbortController().signal,
      async () => {},
    ).then(() => {
      ready = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(append).toHaveBeenCalledOnce()
    expect(ready).toBe(false)
    release()
    await pending
    expect(append).toHaveBeenCalledTimes(2)
    expect(ready).toBe(true)
  })

  it('discards a cancelled in-flight native write without scheduling another slice', async () => {
    const { file, append } = cache()
    const controller = new AbortController()
    let release!: () => void
    append.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    const pending = writePdfCache(
      response([new Uint8Array(PDF_WRITE_CHUNK * 2)]).response,
      file,
      controller.signal,
      async () => {},
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    release()
    await expect(pending).rejects.toThrow('cancelled')
    expect(append).toHaveBeenCalledOnce()
    expect(file.delete).toHaveBeenCalledOnce()
  })

  it('refuses an unbounded one-shot fallback', async () => {
    const { file } = cache()
    const arrayBuffer = vi.fn()
    const source = { body: null, headers: new Headers(), arrayBuffer } as unknown as Response
    await expect(writePdfCache(source, file, new AbortController().signal)).rejects.toThrow(
      'safely prepare',
    )
    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(file.create).not.toHaveBeenCalled()
  })
})
