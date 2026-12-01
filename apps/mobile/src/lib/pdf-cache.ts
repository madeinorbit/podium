/** Keep both the retained response and each JS-to-native copy bounded. */
export const PDF_CAP = 40 * 1024 * 1024
export const PDF_WRITE_CHUNK = 64 * 1024
const TOO_LARGE = 'This PDF is over 40 MB — open it on a desktop.'

export interface PdfCacheFile {
  readonly uri: string
  create(options: { overwrite: boolean }): void
  append(bytes: Uint8Array): Promise<void>
  delete(): void
}

/**
 * Expo's File.write and FileHandle.writeBytes are synchronous. The PDF module
 * writes each small chunk on its serial worker; only a bounded copy crosses JS.
 * The native fetch stream is required so a missing/false Content-Length or a
 * compressed response cannot bypass the actual-byte cap.
 */
export async function writePdfCache(
  response: Response,
  file: PdfCacheFile,
  signal: AbortSignal,
  yieldToUI = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
): Promise<void> {
  const reader = response.body?.getReader()
  const cancel = () => void reader?.cancel().catch(() => undefined)
  signal.addEventListener('abort', cancel, { once: true })
  let complete = false
  let created = false
  const checkCancelled = () => {
    // React Native's AbortSignal does not implement throwIfAborted.
    if (signal.aborted) throw new Error('PDF preparation cancelled.')
  }
  try {
    checkCancelled()
    const declared = response.headers.get('content-length')?.trim()
    if (declared && /^\d+$/.test(declared) && Number(declared) > PDF_CAP) {
      throw new Error(TOO_LARGE)
    }
    if (!reader) throw new Error('This build cannot safely prepare this PDF.')
    file.create({ overwrite: false })
    created = true
    let received = 0
    while (true) {
      checkCancelled()
      const { done, value } = await reader.read()
      checkCancelled()
      if (done) break
      if (!value) continue
      received += value.byteLength
      if (received > PDF_CAP) throw new Error(TOO_LARGE)
      for (let offset = 0; offset < value.byteLength; offset += PDF_WRITE_CHUNK) {
        checkCancelled()
        await file.append(value.subarray(offset, offset + PDF_WRITE_CHUNK))
        // A resolved Promise only yields to microtasks, starving timers/input.
        await yieldToUI()
      }
    }
    checkCancelled()
    complete = true
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!complete) {
      cancel()
      if (created) discardPdfCache(file)
    }
    reader?.releaseLock()
  }
}

/** A cache eviction or a previous cleanup is harmless. */
export function discardPdfCache(file: PdfCacheFile): void {
  try {
    file.delete()
  } catch {}
}
