import type { TransformOptions } from 'node:stream'
import { constants, createGzip, createZstdCompress } from 'node:zlib'

export type ContentCoding = 'zstd' | 'gzip' | 'identity'
export interface SyncContentEncoder {
  transform(): TransformStream<Uint8Array, Uint8Array> | null
}

/** Invalid weights refuse that token; duplicate tokens use the strictest weight. */
export function negotiateContentCoding(header: string | null): ContentCoding | 'not-acceptable' {
  if (header === null) return 'zstd'
  const weights = new Map<string, number>()
  for (const item of header.split(',')) {
    const [name, ...params] = item.trim().toLowerCase().split(';')
    const token = name?.trim()
    if (!token || !/^[!#$%&'*+.^_`|~a-z0-9-]+$/.test(token)) continue
    let q = 1
    if (params.length) {
      const match =
        params.length === 1 && /^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/.exec(params[0]!)
      q = match ? Number(match[1]) : 0
    }
    weights.set(token, Math.min(weights.get(token) ?? 1, q))
  }
  // Unlisted identity is a fallback, not a preference over offered compression.
  const identity = weights.get('identity') ?? (weights.get('*') === 0 ? 0 : -1)
  let selected: ContentCoding | 'not-acceptable' = 'not-acceptable'
  let best = 0
  for (const coding of ['zstd', 'gzip', 'identity'] as const) {
    const q = coding === 'identity' ? identity : (weights.get(coding) ?? weights.get('*') ?? 0)
    if (q > best) {
      selected = coding
      best = q
    }
  }
  return selected === 'not-acceptable' && identity === -1 ? 'identity' : selected
}

/**
 * Uncompressed bytes the codec may hold queued ahead of its output (POD-7153).
 * The codec works off the JS thread, one queued operation after another; a
 * producer that waited for each write and each flush to finish paid every
 * hop's latency in turn, and building stood still while the codec ran.
 */
export const ENCODER_QUEUE_BYTES = 1024 * 1024

/**
 * Every write is one record batch and ends with an incremental codec flush.
 * Both are queued in order and not awaited, so the next batch is built while
 * the codec works; a write that leaves more than {@link ENCODER_QUEUE_BYTES}
 * queued waits for the codec to drain.
 */
export function createContentEncoder(
  coding: ContentCoding,
): TransformStream<Uint8Array, Uint8Array> | null {
  if (coding === 'identity') return null
  // The codecs are streams and take a stream's options; zlib's types list only
  // the codec's own.
  const queue: Pick<TransformOptions, 'writableHighWaterMark'> = {
    writableHighWaterMark: ENCODER_QUEUE_BYTES,
  }
  const compressor =
    coding === 'zstd'
      ? createZstdCompress({
          params: {
            [constants.ZSTD_c_compressionLevel]: 3,
            [constants.ZSTD_c_windowLog]: 23,
          },
          ...queue,
        })
      : createGzip({ level: 4, ...queue })
  const flushKind = coding === 'zstd' ? constants.ZSTD_e_flush : constants.Z_SYNC_FLUSH
  let failure: Error | undefined
  const operation = (run: (done: (error?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => {
        compressor.off('error', failed)
        reject(error)
      }
      compressor.once('error', failed)
      run((error) => {
        compressor.off('error', failed)
        if (error) reject(error)
        else resolve()
      })
    })
  const drained = () =>
    new Promise<void>((resolve, reject) => {
      const done = () => {
        compressor.off('error', failed)
        resolve()
      }
      const failed = (error: Error) => {
        compressor.off('drain', done)
        reject(error)
      }
      compressor.once('drain', done)
      compressor.once('error', failed)
    })
  /** The stream takes no more output: it was cancelled, or its readable side closed. */
  let finished = false
  const transformer = {
    start(controller: { enqueue(chunk: Uint8Array): void; error(reason: unknown): void }) {
      // POD-7986: these listeners run from the codec's own callbacks, where nothing
      // catches a throw: in the sync worker it ends the thread and every transfer on it.
      // An abort that lands while the codec flushes closes the readable side, and the
      // codec can still emit output after that, so a refused enqueue stops the codec.
      compressor.on('data', (chunk: Buffer) => {
        if (finished) return
        try {
          controller.enqueue(new Uint8Array(chunk))
        } catch (error) {
          finished = true
          compressor.destroy(error instanceof Error ? error : new Error(String(error)))
        }
      })
      compressor.on('error', (error) => {
        failure ??= error
        if (!finished) controller.error(error)
      })
    },
    async transform(chunk: Uint8Array) {
      if (failure) throw failure
      const room = compressor.write(chunk)
      compressor.flush(flushKind)
      if (!room) await drained()
    },
    flush() {
      return operation((done) => {
        compressor.once('end', done)
        compressor.end()
      })
    },
    cancel(reason: unknown) {
      finished = true
      compressor.destroy(reason instanceof Error ? reason : new Error(String(reason)))
    },
  }
  // Bun supports cancellation here; DOM typings omit this extension. A named
  // structural value preserves the runtime hook without an excess-property cast.
  return new TransformStream<Uint8Array, Uint8Array>(
    transformer,
    { highWaterMark: 1 },
    { highWaterMark: 0 },
  )
}

export function syncResponseHeaders(coding: ContentCoding): Headers {
  const headers = new Headers({
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    Vary: 'Accept-Encoding',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (coding !== 'identity') headers.set('Content-Encoding', coding)
  return headers
}
