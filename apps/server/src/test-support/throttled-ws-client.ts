/**
 * A RAW WEBSOCKET CLIENT THAT READS AT ITS OWN PACE, and a bootstrap world to send it, for the
 * send pump's transport tests over real Bun sockets (POD-3931) and the machine pipe's (POD-8168).
 *
 * A client that merely sleeps in its message callback still lets the runtime read the socket,
 * so the server never feels pressure. This one stops the kernel read (`net.Socket.pause()`):
 * the sender's kernel buffer fills, then Bun's own, and `drain` follows as it reads again.
 */
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import type { FeedDeltaMessage } from '@podium/protocol'
import type { SendSequenceSource } from '../gateway/ordered-client-send'

export interface Frame {
  opcode: number
  payload: Buffer
}

/**
 * A raw WebSocket client that reads only when told to. `burst(ms)` reads for
 * one burst then pauses for `gapMs`; `hold()` stops reading until `release()`.
 */
export function rawClient(
  port: number,
  throttle: { readMs: number; gapMs: number },
  options: { path?: string; bytesPerSecond?: number } = {},
) {
  const key = randomBytes(16).toString('base64')
  const socket = net.connect(port, '127.0.0.1')
  socket.setNoDelay(true)
  const frames: Frame[] = []
  const listeners = new Set<() => void>()
  let handshake = Buffer.alloc(0)
  let handshook = false
  /** Received chunks not yet consumed; concatenated only once a frame is complete. */
  let chunks: Buffer[] = []
  let pendingBytes = 0
  let fragment: { opcode: number; parts: Buffer[] } | undefined
  let held = false
  let bytesRead = 0
  let ended = false
  const endListeners = new Set<() => void>()

  const head = (n: number): Buffer | undefined => {
    if (pendingBytes < n) return undefined
    if (chunks[0]!.length >= n) return chunks[0]!.subarray(0, n)
    return Buffer.concat(chunks).subarray(0, n)
  }
  const take = (n: number): Buffer => {
    const all = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
    chunks = all.length > n ? [all.subarray(n)] : []
    pendingBytes = all.length - n
    return all.subarray(0, n)
  }
  const parse = () => {
    for (;;) {
      const h2 = head(2)
      if (!h2) return
      const fin = (h2[0]! & 0x80) !== 0
      const opcode = h2[0]! & 0x0f
      let length = h2[1]! & 0x7f
      let offset = 2
      if (length === 126) {
        const h4 = head(4)
        if (!h4) return
        length = h4.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        const h10 = head(10)
        if (!h10) return
        length = Number(h10.readBigUInt64BE(2))
        offset = 10
      }
      if (pendingBytes < offset + length) return
      const payload = take(offset + length).subarray(offset)
      if (opcode === 0 && fragment) {
        fragment.parts.push(Buffer.from(payload))
        if (fin) {
          frames.push({ opcode: fragment.opcode, payload: Buffer.concat(fragment.parts) })
          fragment = undefined
        }
      } else if (!fin) {
        fragment = { opcode, parts: [Buffer.from(payload)] }
      } else {
        frames.push({ opcode, payload: Buffer.from(payload) })
      }
      for (const listener of [...listeners]) listener()
    }
  }

  const rateTimers = new Set<ReturnType<typeof setTimeout>>()
  let gapTimer: ReturnType<typeof setTimeout> | undefined
  let burstTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleGap = () => {
    if (held || ended || options.bytesPerSecond !== undefined) return
    socket.pause()
    gapTimer = setTimeout(() => {
      if (held || ended) return
      socket.resume()
      burstTimer = setTimeout(scheduleGap, throttle.readMs)
    }, throttle.gapMs)
  }

  socket.on('connect', () => {
    socket.write(
      `GET ${options.path ?? '/client'} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    )
  })
  socket.on('data', (chunk: Buffer) => {
    bytesRead += chunk.length
    // A byte-rate reader: what it read costs it time before it reads again.
    const rate = options.bytesPerSecond
    if (rate !== undefined && handshook && !held && !ended) {
      socket.pause()
      const wait = setTimeout(
        () => {
          if (!held && !ended) socket.resume()
        },
        (chunk.length / rate) * 1000,
      )
      rateTimers.add(wait)
      wait.unref?.()
    }
    if (!handshook) {
      handshake = Buffer.concat([handshake, chunk])
      const end = handshake.indexOf('\r\n\r\n')
      if (end === -1) return
      handshook = true
      const rest = handshake.subarray(end + 4)
      if (rest.length) {
        chunks.push(rest)
        pendingBytes += rest.length
      }
      parse()
      scheduleGap()
      return
    }
    chunks.push(chunk)
    pendingBytes += chunk.length
    parse()
  })
  socket.on('close', () => {
    ended = true
    for (const timer of rateTimers) clearTimeout(timer)
    if (gapTimer) clearTimeout(gapTimer)
    if (burstTimer) clearTimeout(burstTimer)
    for (const listener of [...endListeners]) listener()
  })
  socket.on('error', () => {})

  return {
    frames,
    bytesRead: () => bytesRead,
    hold() {
      held = true
      if (gapTimer) clearTimeout(gapTimer)
      if (burstTimer) clearTimeout(burstTimer)
      socket.pause()
    },
    release() {
      held = false
      socket.resume()
      burstTimer = setTimeout(scheduleGap, throttle.readMs)
    },
    waitForFrames(count: number, timeoutMs = 60_000): Promise<void> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check)
          reject(new Error(`only ${frames.length}/${count} frames after ${timeoutMs}ms`))
        }, timeoutMs)
        const check = () => {
          if (frames.length < count) return
          clearTimeout(timer)
          listeners.delete(check)
          resolve()
        }
        listeners.add(check)
        check()
      })
    },
    closed(timeoutMs = 10_000): Promise<void> {
      if (ended) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket never closed')), timeoutMs)
        endListeners.add(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
    destroy: () => socket.destroy(),
  }
}

/** Rows of deliberately uneven size: mostly small, some hundreds of KB. */
function rowValue(row: number): unknown {
  const big = row % 37 === 0
  return {
    id: `row-${row}`,
    // Compressible but not trivially so: repeated words with varying counts.
    text: big ? `lorem ipsum ${row} `.repeat(12_000) : `row ${row} ${'x'.repeat(row % 300)}`,
  }
}

/** A bootstrap of at least `minBytes` serialized JSON, `rowsPerChunk` rows a chunk. */
export function bootstrapSource(minBytes: number, rowsPerChunk = 200) {
  const chunks: string[] = []
  let produced = 0
  let seq = 0
  let bytes = 0
  const source: SendSequenceSource = {
    next() {
      if (bytes >= minBytes && produced > 0) return undefined
      const changes = Array.from({ length: rowsPerChunk }, (_, i) => {
        seq += 1
        return {
          seq,
          entity: 'session' as const,
          entityId: `chunk-${produced}-row-${i}`,
          op: 'upsert' as const,
          value: rowValue(seq),
        }
      })
      const msg: FeedDeltaMessage = {
        type: 'feedDelta',
        feedId: 'feed',
        epoch: 'epoch',
        fromSeq: 0,
        seq: 1_000_000,
        minAvailableSeq: 0,
        changes: changes as unknown as FeedDeltaMessage['changes'],
      }
      const encoded = JSON.stringify(msg)
      bytes += encoded.length
      produced += 1
      chunks.push(`chunk-${produced - 1}-row-0`)
      return msg
    },
  }
  return { source, chunks, bytes: () => bytes, count: () => produced }
}

export function firstEntityId(frame: Frame, decode: boolean): string {
  const json = frame.payload.toString('utf8')
  // Cheap positional read; parsing 50 MB of JSON per case would dominate the run.
  const match = /"entityId":"([^"]+)"/.exec(json)
  return match?.[1] ?? '<none>'
}
