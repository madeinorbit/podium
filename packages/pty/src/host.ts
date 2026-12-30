import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import { promisify } from 'node:util'
import { createLogger } from '@podium/logger'
import type { Geometry } from '@podium/model'
import { stateDir } from '@podium/runtime/config'
import {
  assertUnixSocketPath,
  durableInstanceComponent,
  instanceSocketRuntimeDir,
  resolveInstanceId,
} from '@podium/runtime/instance'
import { resolveScopeBudget } from '@podium/runtime/scope'
import { unixSocketPathFits } from '@podium/runtime/unix-socket'
import type { PtyProcess } from './backends/types.js'
import { HOST_UNAVAILABLE, resolveHostBin } from './host-bin.js'
import { connectWindowsHost } from './host-windows-transport.js'
import { createStatusObserver, type StatusRecord } from './osc-status.js'
import {
  applySessionsSliceBudget,
  canScopeMaster,
  type DurableSpawnOptions,
  daemonTool,
  execCreate,
  liveEnv,
  type PipeSecret,
  type SystemctlRunner,
  scopeEnv,
  scopeReclaimArgvs,
  scopeUnitName,
  stopSessionScope,
  systemdScopeArgv,
  userRuntimeDir,
} from './scope.js'
import { type AgentPicture, type DurableAttachment, wrapPty } from './session.js'

const log = createLogger('pty:host')

/**
 * podium-host-backed durable sessions (SPEC-6). The host is our own process: it
 * owns the child and its pty, keeps a byte-sequenced ring of output, grants one
 * writer lease, applies resizes itself and answers with the kernel's size, and
 * reports the child's real exit status. It is the only durable backend on Linux
 * macOS and Windows (POD-4986): the Rust host is the one spawned, and a C host an older
 * daemon started is still adopted through this same protocol until it exits.
 */

// ---- wire protocol -----------------------------------------------------------

export const HOST_PROTO_VERSION = 1

export const HostFrame = {
  HELLO: 0x01,
  WRITE: 0x02,
  RESIZE: 0x03,
  SIZE: 0x04,
  STATUS: 0x05,
  SIGNAL: 0x06,
  DETACH: 0x07,
  KILL: 0x08,
  REPLAY: 0x09,
  STEAL: 0x0a,
  /** Ask a screen host for pictures (POD-4909); see {@link HostConnection.requestPicture}. */
  PICTURE: 0x0b,
  WELCOME: 0x81,
  DATA: 0x82,
  GAP: 0x83,
  RESIZED: 0x84,
  SIZE_REPLY: 0x85,
  STATUS_REPLY: 0x86,
  WRITTEN: 0x87,
  EXITED: 0x88,
  LEASE_LOST: 0x89,
  REPLAYING: 0x8a,
  REPLAYED: 0x8b,
  STOLEN: 0x8c,
  /** A picture of the screen in the output stream: u64 seq, u8 reason, u16 cols, u16 rows, bytes. */
  PICTURE_DATA: 0x8d,
  ERR: 0x8f,
} as const

/** Why a host sent a picture: it answers a request or follows a resize, or it bounds the tail. */
export const HostPictureReason = { RESET: 0, CUT: 1 } as const

/** WELCOME's trailing features byte (the Rust host; the C host sends none). */
export const HostFeature = { SCREEN: 1, STATUS: 2 } as const

/**
 * ERR codes. INPUT_FULL comes only from the Rust host (POD-4791): it caps the
 * input queue toward a child that is not reading and refuses a WRITE past it,
 * where the C host queues without limit. An ERR that refuses a WRITE may carry
 * that write's u32 id after the message (the Rust host always sends it).
 */
export const HostErr = {
  NOT_WRITER: 1,
  NO_PTY: 2,
  BAD_FRAME: 3,
  EXITED: 4,
  INPUT_FULL: 5,
  UNSUPPORTED_SIGNAL: 7,
} as const

/** `fromSeq` meaning "from the tail: replay nothing". */
export const HOST_TAIL = 0xffff_ffff_ffff_ffffn

/**
 * The most input one WRITE frame carries. The host closes the connection on any
 * client frame over 1 MiB (proto.rs MAX_FRAME), so a longer write goes out in
 * pieces (POD-9253: a message with a large screenshot is one line over that).
 */
export const HOST_WRITE_CHUNK = 512 * 1024

/**
 * How much of a write that needs pieces may be on its way to the program at
 * once. Below the host's input queue (proto.rs MAX_INPUT_QUEUE, 16 MiB), so
 * the host never refuses a piece in the middle and leaves half a line behind.
 */
export const HOST_WRITE_WINDOW = 4 * 1024 * 1024

export function encodeHostFrame(type: number, payload: Uint8Array = new Uint8Array(0)): Buffer {
  const out = Buffer.alloc(5 + payload.byteLength)
  out.writeUInt32BE(payload.byteLength + 1, 0)
  out[4] = type
  out.set(payload, 5)
  return out
}

export function encodeHello(mode: 'writer' | 'reader', fromSeq: bigint): Buffer {
  const p = Buffer.alloc(2 + 1 + 8)
  p.writeUInt16BE(HOST_PROTO_VERSION, 0)
  p[2] = mode === 'writer' ? 1 : 2
  p.writeBigUInt64BE(fromSeq, 3)
  return encodeHostFrame(HostFrame.HELLO, p)
}

/** Incremental frame decoder: feed bytes in any chunking, get whole frames. */
export function createHostFrameDecoder(): (
  chunk: Uint8Array,
) => Array<{ type: number; payload: Buffer }> {
  let acc = Buffer.alloc(0)
  return (chunk) => {
    acc = acc.length ? Buffer.concat([acc, chunk]) : Buffer.from(chunk)
    const frames: Array<{ type: number; payload: Buffer }> = []
    for (;;) {
      if (acc.length < 5) break
      const len = acc.readUInt32BE(0)
      if (acc.length < 4 + len) break
      frames.push({ type: acc[4] as number, payload: acc.subarray(5, 4 + len) })
      acc = acc.subarray(4 + len)
    }
    return frames
  }
}

export interface HostWelcome {
  version: number
  hostPid: number
  childPid: number
  hasPty: boolean
  cols: number
  rows: number
  seqLow: bigint
  seqHigh: bigint
  lease: boolean
  /** WELCOME's trailing features byte; 0 when absent (the C host). */
  features: number
  /** The host keeps the screen and answers PICTURE (features bit 0). */
  screen: boolean
}

/**
 * What a connection's output stream carries, in order: DATA, and (from a
 * screen host, once asked) pictures. A picture's `bytes`, written to a fresh
 * terminal of `cols` x `rows`, leave it as the output before `seq` did; the
 * DATA before it ends at `seq` and the DATA after it goes on from there.
 * `reset` answers a request or follows a resize; `cut` bounds the tail.
 */
export type HostItem =
  | { kind: 'data'; seq: bigint; data: Buffer }
  | {
      kind: 'picture'
      seq: bigint
      reason: 'reset' | 'cut'
      cols: number
      rows: number
      bytes: Buffer
    }

export interface HostStatus {
  alive: boolean
  exitCode: number
  signal: number
  seqLow: bigint
  seqHigh: bigint
  writers: number
  readers: number
}

export interface HostResized {
  cols: number
  rows: number
  changed: boolean
}

export class HostError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(`podium-host: ${message} (err ${code})`)
  }
}

/**
 * THE REFUSED WRITER LEASE (POD-4434): the host granted no writer lease
 * because another writer is attached, and the attach refused rather than
 * reading along silently. Carries the durable label so the daemon's
 * reattachFailed/spawnError names the session, and the holder census the host
 * reported (writers/readers) so the message names what holds it.
 */
export class WriterLeaseRefusedError extends Error {
  readonly label: string
  readonly writers: number
  readonly readers: number
  constructor(label: string, writers: number, readers: number) {
    super(
      `podium-host refused the writer lease for '${label}' ` +
        `(writers=${writers}, readers=${readers}): another writer is attached — ` +
        `refusing rather than reading silently; steal it deliberately with stealWriter`,
    )
    this.name = 'WriterLeaseRefusedError'
    this.label = label
    this.writers = writers
    this.readers = readers
  }
}

type Pending = {
  kind: 'resize' | 'size' | 'status' | 'steal'
  resolve: (v: unknown) => void
  reject: (e: Error) => void
}
type PendingWrite = {
  id: number
  size: number
  resolve: (bytes: number) => void
  reject: (e: Error) => void
}
type PendingReplay = {
  resolve: (r: { from: bigint; bytes: number }) => void
  reject: (e: Error) => void
}

/**
 * One connection to a host: framing, request/response correlation and events.
 * Requests of one kind are answered in order; WRITTEN carries its own id; an
 * ERR answers the oldest request that could still fail.
 */
export class HostConnection {
  readonly welcome: Promise<HostWelcome>
  private readonly sock: Duplex
  private readonly decode = createHostFrameDecoder()
  private readonly pending: Pending[] = []
  private readonly pendingWrites: PendingWrite[] = []
  /** Pieces of a long write, and what was written after it, not yet sent. */
  private readonly outbox: { frame: Buffer; size: number }[] = []
  /** Input bytes sent that the host has not reported written to the program. */
  private inFlight = 0
  private readonly pendingReplays: PendingReplay[] = []
  private replaying: { from: bigint; bytes: number } | undefined
  private nextWriteId = 1
  private welcomed: HostWelcome | undefined
  private resolveWelcome!: (w: HostWelcome) => void
  private rejectWelcome!: (e: Error) => void
  private readonly dataCbs = new Set<(seq: bigint, data: Buffer) => void>()
  private readonly itemCbs = new Set<(item: HostItem) => void>()
  private readonly gapCbs = new Set<(seqLow: bigint) => void>()
  private readonly exitCbs = new Set<(code: number, signal: number) => void>()
  private readonly closeCbs = new Set<(err?: Error) => void>()
  private readonly errCbs = new Set<(err: HostError) => void>()
  private readonly leaseLostCbs = new Set<() => void>()
  private readonly sizeCbs = new Set<(size: Geometry) => void>()
  private closed = false
  /**
   * Whether this connection holds the writer lease (POD-4888): WELCOME's grant
   * or an answered steal set it; LEASE_LOST and the connection closing clear it.
   */
  private leaseHeld = false
  /**
   * THE KERNEL'S SIZE, AS THE HOST LAST STATED IT (POD-4723, design rev 3).
   *
   * Written by WELCOME (when the host has a pty) and by RESIZED, and by
   * nothing else: both frames carry the size the host read back from the
   * kernel after its own TIOCSWINSZ. It lives on the connection, so it dies
   * with it — a size can never outlive the terminal it describes. Every write
   * fires {@link onSize}.
   */
  kernelSize: Geometry | undefined
  /** The seq of the byte AFTER the last DATA byte received: the resume point. */
  lastSeq: bigint | undefined
  exited: { code: number; signal: number } | undefined

  constructor(socketPath: string, mode: 'writer' | 'reader', fromSeq: bigint) {
    this.welcome = new Promise<HostWelcome>((resolve, reject) => {
      this.resolveWelcome = resolve
      this.rejectWelcome = reject
    })
    // Node queues writes issued before 'connect', so HELLO is always first.
    this.sock = hostConnectionStream(socketPath)
    this.sock.write(encodeHello(mode, fromSeq))
    this.sock.on('data', (chunk: Buffer) => {
      for (const f of this.decode(chunk)) this.onFrame(f.type, f.payload)
    })
    this.sock.on('error', (err) => this.finish(err))
    this.sock.on('close', () => this.finish())
  }

  get isOpen(): boolean {
    return !this.closed
  }

  private finish(err?: Error): void {
    if (this.closed) return
    this.closed = true
    const e = err ?? new Error('podium-host connection closed')
    if (!this.welcomed) this.rejectWelcome(e)
    for (const p of this.pending.splice(0)) p.reject(e)
    this.outbox.length = 0
    for (const w of this.pendingWrites.splice(0)) w.reject(e)
    for (const r of this.pendingReplays.splice(0)) r.reject(e)
    for (const cb of [...this.closeCbs]) cb(err)
  }

  private onFrame(type: number, p: Buffer): void {
    switch (type) {
      case HostFrame.WELCOME: {
        const w: HostWelcome = {
          version: p.readUInt16BE(0),
          hostPid: p.readUInt32BE(2),
          childPid: p.readUInt32BE(6),
          hasPty: p[10] === 1,
          cols: p.readUInt16BE(11),
          rows: p.readUInt16BE(13),
          seqLow: p.readBigUInt64BE(15),
          seqHigh: p.readBigUInt64BE(23),
          lease: p[31] === 1,
          features: p.length > 32 ? (p[32] as number) : 0,
          screen: p.length > 32 && ((p[32] as number) & HostFeature.SCREEN) !== 0,
        }
        this.welcomed = w
        this.leaseHeld = w.lease
        this.resolveWelcome(w)
        if (w.hasPty) this.setSize(w.cols, w.rows)
        return
      }
      case HostFrame.DATA: {
        const seq = p.readBigUInt64BE(0)
        const data = p.subarray(8)
        // A replay re-sends old bytes with their ORIGINAL seqs: lastSeq is a
        // max, so the resume point never moves backwards.
        const end = seq + BigInt(data.length)
        if (this.lastSeq === undefined || end > this.lastSeq) this.lastSeq = end
        if (this.replaying) this.replaying.bytes += data.length
        for (const cb of [...this.dataCbs]) cb(seq, data)
        this.emitItem({ kind: 'data', seq, data })
        return
      }
      case HostFrame.PICTURE_DATA: {
        const seq = p.readBigUInt64BE(0)
        // The DATA before it already reached seq; a max, as for DATA.
        if (this.lastSeq === undefined || seq > this.lastSeq) this.lastSeq = seq
        this.emitItem({
          kind: 'picture',
          seq,
          // A picture is the whole state whatever the reason; one this client
          // does not know is treated as the safer of the two.
          reason: p[8] === HostPictureReason.CUT ? 'cut' : 'reset',
          cols: p.readUInt16BE(9),
          rows: p.readUInt16BE(11),
          bytes: p.subarray(13),
        })
        return
      }
      case HostFrame.REPLAYING:
        this.replaying = { from: p.readBigUInt64BE(0), bytes: 0 }
        return
      case HostFrame.REPLAYED: {
        const done = this.replaying ?? { from: 0n, bytes: 0 }
        this.replaying = undefined
        this.pendingReplays.shift()?.resolve(done)
        return
      }
      case HostFrame.GAP: {
        const low = p.readBigUInt64BE(0)
        for (const cb of [...this.gapCbs]) cb(low)
        return
      }
      case HostFrame.RESIZED: {
        const cols = p.readUInt16BE(0)
        const rows = p.readUInt16BE(2)
        this.setSize(cols, rows)
        this.answer('resize', { cols, rows, changed: p[4] === 1 })
        return
      }
      case HostFrame.SIZE_REPLY:
        this.answer('size', { cols: p.readUInt16BE(0), rows: p.readUInt16BE(2) })
        return
      case HostFrame.STATUS_REPLY:
        this.answer('status', {
          alive: p[0] === 1,
          exitCode: p.readInt32BE(1),
          signal: p[5] as number,
          seqLow: p.readBigUInt64BE(6),
          seqHigh: p.readBigUInt64BE(14),
          writers: p[22] as number,
          readers: p[23] as number,
        })
        return
      case HostFrame.WRITTEN: {
        const id = p.readUInt32BE(0)
        const bytes = p.readUInt32BE(4)
        this.takeWrite(this.pendingWrites.findIndex((w) => w.id === id))?.resolve(bytes)
        return
      }
      case HostFrame.EXITED: {
        const code = p.readInt32BE(0)
        const signal = p[4] as number
        this.exited = { code, signal }
        for (const cb of [...this.exitCbs]) cb(code, signal)
        return
      }
      case HostFrame.STOLEN:
        this.leaseHeld = true
        this.answer('steal', undefined)
        return
      case HostFrame.LEASE_LOST:
        this.leaseHeld = false
        for (const cb of [...this.leaseLostCbs]) cb()
        return
      case HostFrame.ERR: {
        const code = p.readUInt16BE(0)
        const n = p.readUInt32BE(2)
        const err = new HostError(code, p.subarray(6, 6 + n).toString('utf8'))
        // SIGNAL has no request id or response slot. Its Windows diagnostic
        // must never reject a concurrent resize, status or accepted write.
        if (code === HostErr.UNSUPPORTED_SIGNAL) {
          for (const cb of [...this.errCbs]) cb(err)
          return
        }
        // A refused WRITE names itself: reject exactly that write. Without the
        // id, an ERR is matched to the oldest pending request, which is wrong
        // when writes the host accepted are still pending (queued, WRITTEN not
        // yet sent) or a resize is outstanding.
        if (p.length >= 6 + n + 4) {
          const id = p.readUInt32BE(6 + n)
          const refused = this.takeWrite(this.pendingWrites.findIndex((w) => w.id === id))
          if (refused) {
            refused.reject(err)
            return
          }
        }
        const req = this.pending.shift()
        if (req) req.reject(err)
        else if (this.pendingWrites.length) this.takeWrite(0)?.reject(err)
        else for (const cb of [...this.errCbs]) cb(err)
        return
      }
      default:
        return // anything newer: ignored
    }
  }

  private emitItem(item: HostItem): void {
    for (const cb of [...this.itemCbs]) cb(item)
  }

  private setSize(cols: number, rows: number): void {
    const size = { cols, rows }
    this.kernelSize = size
    for (const cb of [...this.sizeCbs]) cb(size)
  }

  private answer(kind: Pending['kind'], value: unknown): void {
    const i = this.pending.findIndex((p) => p.kind === kind)
    if (i >= 0) (this.pending.splice(i, 1)[0] as Pending).resolve(value)
  }

  private request<T>(kind: Pending['kind'], frame: Buffer): Promise<T> {
    if (this.closed) return Promise.reject(new Error('podium-host connection closed'))
    return new Promise<T>((resolve, reject) => {
      this.pending.push({ kind, resolve: resolve as (v: unknown) => void, reject })
      this.sock.write(frame)
    })
  }

  /** Raw frame out (tests; DETACH/KILL/SIGNAL below use it too). */
  send(type: number, payload?: Uint8Array): void {
    if (this.closed) return
    this.sock.write(encodeHostFrame(type, payload))
  }

  /**
   * Input for the program, in order. Resolves with the bytes written once the
   * program's input took them all. Input longer than one frame may carry goes
   * out in pieces, paced by the host's answers; what is written meanwhile
   * waits behind it.
   */
  write(data: Uint8Array): Promise<number> {
    if (this.closed) return Promise.reject(new Error('podium-host connection closed'))
    if (data.byteLength <= HOST_WRITE_CHUNK) return this.writePiece(data, this.outbox.length > 0)
    const pieces: Promise<number>[] = []
    for (let at = 0; at < data.byteLength; at += HOST_WRITE_CHUNK) {
      pieces.push(this.writePiece(data.subarray(at, at + HOST_WRITE_CHUNK), true))
    }
    return Promise.all(pieces).then(
      (written) => written.reduce((sum, bytes) => sum + bytes, 0),
      (err: unknown) => {
        // Only part of it reached the program, and nothing can take that back:
        // the next input would run into the torn piece. End the connection, so
        // its owner learns the channel is broken.
        if (err instanceof HostError && err.code === HostErr.INPUT_FULL) this.sock.destroy(err)
        throw err
      },
    )
  }

  private writePiece(data: Uint8Array, paced: boolean): Promise<number> {
    const id = this.nextWriteId++
    const p = Buffer.alloc(4 + data.byteLength)
    p.writeUInt32BE(id, 0)
    p.set(data, 4)
    const frame = encodeHostFrame(HostFrame.WRITE, p)
    return new Promise<number>((resolve, reject) => {
      this.pendingWrites.push({ id, size: data.byteLength, resolve, reject })
      if (paced) {
        this.outbox.push({ frame, size: data.byteLength })
        this.sendPaced()
        return
      }
      this.inFlight += data.byteLength
      this.sock.write(frame)
    })
  }

  private sendPaced(): void {
    for (let next = this.outbox[0]; next; next = this.outbox[0]) {
      if (this.inFlight > 0 && this.inFlight + next.size > HOST_WRITE_WINDOW) return
      this.outbox.shift()
      this.inFlight += next.size
      this.sock.write(next.frame)
    }
  }

  /** The answered write at `index`, off the books; room for the next pieces. */
  private takeWrite(index: number): PendingWrite | undefined {
    const write = index >= 0 ? this.pendingWrites.splice(index, 1)[0] : undefined
    if (write) {
      this.inFlight -= write.size
      this.sendPaced()
    }
    return write
  }

  resize(cols: number, rows: number): Promise<HostResized> {
    const p = Buffer.alloc(4)
    p.writeUInt16BE(cols, 0)
    p.writeUInt16BE(rows, 2)
    return this.request<HostResized>('resize', encodeHostFrame(HostFrame.RESIZE, p))
  }

  size(): Promise<Geometry> {
    return this.request<Geometry>('size', encodeHostFrame(HostFrame.SIZE))
  }

  status(): Promise<HostStatus> {
    return this.request<HostStatus>('status', encodeHostFrame(HostFrame.STATUS))
  }

  /**
   * Ask the host to re-send the last `tailBytes` of its ring on this connection
   * (SPEC-6 REPLAY). The bytes arrive as ordinary DATA with their original seqs,
   * so `onData` listeners see them like live output; the child is not touched.
   * Resolves with where the replay started and how many bytes it carried.
   */
  replay(tailBytes: number): Promise<{ from: bigint; bytes: number }> {
    if (this.closed) return Promise.reject(new Error('podium-host connection closed'))
    const p = Buffer.alloc(4)
    p.writeUInt32BE(Math.max(0, Math.min(0xffff_ffff, Math.floor(tailBytes))), 0)
    return new Promise((resolve, reject) => {
      this.pendingReplays.push({ resolve, reject })
      this.sock.write(encodeHostFrame(HostFrame.REPLAY, p))
    })
  }

  /** The host's WELCOME announced the screen: it answers {@link requestPicture}. */
  get keepsScreen(): boolean {
    return this.welcomed?.screen === true
  }

  /** Historical REPLAY bytes are for rendering. They cannot change current
   * status. Older hosts have no retained status even if they keep a screen. */
  get carriesStatus(): boolean {
    return !this.replaying && ((this.welcomed?.features ?? 0) & HostFeature.STATUS) !== 0
  }

  /**
   * Ask for pictures (POD-4909). Sent only to a host whose WELCOME announced
   * the screen — never to the C host, which would close the connection on an
   * unknown frame — so it returns false until the WELCOME is in, or when the
   * host keeps no screen. The answer is not a reply: a `reset` picture arrives
   * through {@link onItem} in its place in the stream, and from then on this
   * connection also gets a reset after every resize and cuts that bound the
   * tail.
   */
  requestPicture(): boolean {
    if (this.closed || !this.welcomed?.screen) return false
    this.sock.write(encodeHostFrame(HostFrame.PICTURE))
    return true
  }

  /**
   * Deliberate takeover (POD-4434): revoke the current writer's lease and take
   * it on this connection. The daemon sends this only on an explicit operator
   * action — never as a retry — so a second writer is always a decision. The
   * revoked holder hears LEASE_LOST on its own connection at the same moment.
   */
  steal(): Promise<void> {
    return this.request<void>('steal', encodeHostFrame(HostFrame.STEAL))
  }

  /**
   * Fired on every WELCOME (with a pty) and RESIZED: the kernel's size, as the
   * host read it back. A same-size RESIZED fires too; a listener that only
   * cares about changes compares for itself.
   */
  onSize(cb: (size: Geometry) => void): () => void {
    this.sizeCbs.add(cb)
    return () => this.sizeCbs.delete(cb)
  }

  /** Whether this connection holds the writer lease right now. */
  get holdsLease(): boolean {
    return this.leaseHeld && !this.closed
  }

  /** Fired when this connection held the lease and someone stole it. */
  onLeaseLost(cb: () => void): () => void {
    this.leaseLostCbs.add(cb)
    return () => this.leaseLostCbs.delete(cb)
  }

  signal(signo: number): void {
    this.send(HostFrame.SIGNAL, Uint8Array.of(signo))
  }

  kill(): void {
    this.send(HostFrame.KILL)
  }

  /** Orderly close: DETACH, then end the socket. */
  detach(): void {
    if (this.closed) return
    // A line half sent would spoil the next one: hand over the rest first.
    for (const next of this.outbox.splice(0)) this.sock.write(next.frame)
    this.send(HostFrame.DETACH)
    this.sock.end()
    // The host closes its end after the DETACH; do not wait for it.
    setTimeout(() => this.sock.destroy(), 500).unref?.()
  }

  destroy(): void {
    this.sock.destroy()
  }

  onData(cb: (seq: bigint, data: Buffer) => void): () => void {
    this.dataCbs.add(cb)
    return () => this.dataCbs.delete(cb)
  }
  /**
   * Every DATA frame and every picture, in stream order and synchronously
   * with {@link onData} (a DATA frame reaches both).
   */
  onItem(cb: (item: HostItem) => void): () => void {
    this.itemCbs.add(cb)
    return () => this.itemCbs.delete(cb)
  }
  onGap(cb: (seqLow: bigint) => void): () => void {
    this.gapCbs.add(cb)
    return () => this.gapCbs.delete(cb)
  }
  onExit(cb: (code: number, signal: number) => void): () => void {
    this.exitCbs.add(cb)
    return () => this.exitCbs.delete(cb)
  }
  onClose(cb: (err?: Error) => void): () => void {
    this.closeCbs.add(cb)
    return () => this.closeCbs.delete(cb)
  }
  onError(cb: (err: HostError) => void): () => void {
    this.errCbs.add(cb)
    return () => this.errCbs.delete(cb)
  }
}

export function connectHost(
  socketPath: string,
  opts: { mode?: 'writer' | 'reader'; fromSeq?: bigint } = {},
): HostConnection {
  return new HostConnection(socketPath, opts.mode ?? 'writer', opts.fromSeq ?? HOST_TAIL)
}

// ---- socket directory --------------------------------------------------------

/**
 * Where a label's host socket lives: `<root>/hosts/<instance>/<label>.sock`, root
 * being the user runtime dir when there is one (tmpfs, per-login) else the state
 * dir. `PODIUM_HOST_SOCKET_DIR` overrides the root for tests and odd hosts. A path
 * that is too long for the platform moves alone ({@link shortHostSocketDir}).
 *
 * `<instance>` is the instance's BOUNDED component (`durableInstanceComponent`,
 * at most 17 bytes), not the raw id (POD-4986). A 32-character id with the
 * 61-byte label it mints would put the socket at 120 bytes under
 * `/run/user/<uid>`, past Linux's 107 usable `sun_path` bytes, so every spawn
 * on such an instance was refused; abduco's short `/tmp/pd-<key>` root was the
 * only thing that let it run. An id of 17 bytes or less is its own component,
 * so its directory does not move.
 */
export function hostSocketDir(env: NodeJS.ProcessEnv = process.env): string {
  return hostSocketDirFor(durableInstanceComponent(resolveInstanceId(env)), env)
}

function hostSocketDirFor(segment: string, env: NodeJS.ProcessEnv): string {
  if (env.PODIUM_HOST_SOCKET_DIR) return join(env.PODIUM_HOST_SOCKET_DIR, segment)
  return join(userRuntimeDir() ?? stateDir(), 'hosts', segment)
}

/**
 * Where a socket goes whose path would be too long below {@link hostSocketDir} (POD-9269): a
 * named instance's state directory is that deep on every Mac, and on a Linux machine without
 * /run/user/<uid>. `/tmp/pd-<key>/hosts`, the key naming the user, the instance and its state
 * directory.
 *
 * ONE SOCKET AT A TIME, not the instance: a socket that fits stays where every daemon before
 * this put it, so a running session is found where it was.
 */
function shortHostSocketDir(env: NodeJS.ProcessEnv): string {
  return join(instanceSocketRuntimeDir(resolveInstanceId(env), stateDir()), 'hosts')
}

/**
 * Whether `dir`, below /tmp, is this user's alone. Its name can be worked out by any user of the
 * machine, who could make it first and answer as a session's host.
 */
function isPrivateShortDir(dir: string): boolean {
  const uid = process.getuid?.()
  return [dirname(dir), dir].every((path) => {
    const st = lstatSync(path, { throwIfNoEntry: false })
    return st?.isDirectory() === true && st.uid === uid && (st.mode & 0o077) === 0
  })
}

/** Make the directory a new socket is bound in. */
function prepareHostSocketDir(dir: string, env: NodeJS.ProcessEnv): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32' || dir !== shortHostSocketDir(env)) return
  if (!isPrivateShortDir(dir))
    throw new Error(`podium-host's socket directory ${dir} is not a private directory of this user`)
}

/**
 * Every directory a label's socket may be found in: the current root and the
 * alternate one, each also under the raw instance id where that differs from
 * the bounded component — a host an older daemon started for an 18- or
 * 19-character id bound there, and is adopted from there until it exits. Then
 * the short directory, when it is this user's alone.
 */
function hostSocketDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const instance = resolveInstanceId(env)
  const segments = [durableInstanceComponent(instance), instance]
  const dirs = segments.map((segment) => hostSocketDirFor(segment, env))
  if (!env.PODIUM_HOST_SOCKET_DIR && userRuntimeDir()) {
    for (const segment of segments) dirs.push(join(stateDir(), 'hosts', segment))
  }
  if (!env.PODIUM_HOST_SOCKET_DIR && process.platform !== 'win32') {
    const short = shortHostSocketDir(env)
    if (isPrivateShortDir(short)) dirs.push(short)
  }
  return dirs.filter((d, i) => dirs.indexOf(d) === i)
}

/** A protected inventory marker names a bounded, instance-scoped Windows pipe. */
export function hostEndpointForMarker(
  marker: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return marker
  const digest = createHash('sha256').update(marker.toLowerCase()).digest('hex')
  return `\\\\.\\pipe\\podium-host-${digest}`
}

/** The marker a new host for `label` binds at; on Windows it names a pipe. */
function hostSocketMarker(
  label: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const marker = join(hostSocketDir(env), `${label}.sock`)
  if (env.PODIUM_HOST_SOCKET_DIR || platform === 'win32' || unixSocketPathFits(marker, platform))
    return marker
  return join(shortHostSocketDir(env), `${label}.sock`)
}

/** Where a new host for `label` is bound. One that runs may be elsewhere: {@link liveHostSocket}. */
export function hostSocketPath(
  label: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return hostEndpointForMarker(hostSocketMarker(label, env, platform), platform)
}

/** Whether a host's socket file for `label` exists in any of its directories, live or not. */
export function hostSocketExists(label: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return hostSocketDirs(env).some((dir) =>
    existsSync(hostEndpointForMarker(join(dir, `${label}.sock`))),
  )
}

/** Windows authenticates the exact pipe handle in its native bridge. */
function hostConnectionStream(path: string): Duplex {
  return process.platform === 'win32' ? connectWindowsHost(path) : createConnection(path)
}

/** Connect probe: does anything answer at this path? */
export function probeHostSocket(path: string): Promise<'live' | 'refused' | 'missing'> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' && !existsSync(path)) {
      resolve('missing')
      return
    }
    const s = hostConnectionStream(path)
    const done = (r: 'live' | 'refused' | 'missing'): void => {
      s.destroy()
      resolve(r)
    }
    s.once('connect', () => done('live'))
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ENOENT' ? 'missing' : 'refused'))
  })
}

const HOST_SOCKET_WAIT_MS = 5000
const HOST_SOCKET_POLL_MS = 10

/** Wait until the label's host accepts a connection; returns the socket path. */
export async function waitForHostSocket(
  label: string,
  env: NodeJS.ProcessEnv = liveEnv(),
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? HOST_SOCKET_WAIT_MS
  const pollMs = options.pollMs ?? HOST_SOCKET_POLL_MS
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await liveHostSocket(label, env)
    if (found) return found
    if (Date.now() >= deadline) break
    await new Promise<void>((r) =>
      setTimeout(r, Math.min(pollMs, Math.max(1, deadline - Date.now()))),
    )
  }
  throw new Error(
    `podium-host session ${label} did not publish a live socket within ${timeoutMs}ms`,
  )
}

/** The path of a live host for `label` in any of its directories, else undefined. */
export async function liveHostSocket(
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  for (const dir of hostSocketDirs(env)) {
    const path = hostEndpointForMarker(join(dir, `${label}.sock`))
    if ((await probeHostSocket(path)) === 'live') return path
  }
  return undefined
}

/**
 * Whether a live host owns this label AND its child is still running. Connects
 * and asks STATUS — never `stat` alone: a lingering host after the child's exit
 * owns the name but is not a session.
 */
export async function hostHasSession(
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const path = await liveHostSocket(label, env)
  if (!path) return false
  return hostSocketAlive(path)
}

async function hostSocketAlive(path: string): Promise<boolean> {
  return (await hostProgramState(path)) === 'running'
}

/**
 * What the host at `path` says about its program: `exited` only when its
 * STATUS says so (it is lingering), `unknown` when it could not be asked.
 * Callers that end a host on this answer act on `exited` alone: a host that
 * failed to answer may still be running a session.
 */
async function hostProgramState(path: string): Promise<'running' | 'exited' | 'unknown'> {
  const c = connectHost(path, { mode: 'reader' })
  try {
    await c.welcome
    return (await c.status()).alive ? 'running' : 'exited'
  } catch {
    return 'unknown'
  } finally {
    c.destroy()
  }
}

/**
 * What the program under `label` wrote, as far back as the host's ring reaches, read beside
 * whoever drives it: a reader connection, so the writer lease stays where it is. `undefined` when
 * no host answers, or it did not hand the whole ring over within `timeoutMs`.
 */
export async function readHostOutput(
  label: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5000,
): Promise<Buffer | undefined> {
  const path = await liveHostSocket(label, env)
  if (!path) return undefined
  const c = connectHost(path, { mode: 'reader', fromSeq: 0n })
  const chunks: Buffer[] = []
  let end = 0n
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Buffer | undefined>((resolve, reject) => {
      let until: bigint | undefined
      const check = (): void => {
        if (until !== undefined && end >= until) resolve(Buffer.concat(chunks))
      }
      timer = setTimeout(() => resolve(undefined), timeoutMs)
      c.onData((seq, data) => {
        chunks.push(Buffer.from(data))
        end = seq + BigInt(data.length)
        check()
      })
      c.onClose(() => resolve(undefined))
      c.welcome.then((welcome) => {
        until = welcome.seqHigh
        check()
      }, reject)
    })
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    c.destroy()
  }
}

/**
 * How long a spawn waits for a lingering host it told to end to give up the
 * label: the host's kill linger (1 s) plus its grace for a client that is not
 * reading (2 s), with margin.
 */
const EXITED_HOST_RELEASE_MS = 5000

/**
 * End a host whose program has exited and wait until its socket stops
 * answering, so a new create can bind the label. The lingering host held only
 * the finished program's output; a spawn under the label is the owner starting
 * something new.
 */
async function releaseExitedHost(
  label: string,
  path: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  log.info('the label is held by a host whose program has exited — ending it to start anew', {
    label,
    path,
  })
  await killHostSession(label, execFileAsync, env)
  const deadline = Date.now() + EXITED_HOST_RELEASE_MS
  while ((await probeHostSocket(path)) === 'live') {
    if (Date.now() >= deadline) {
      throw new Error(
        `podium-host session ${label}: its program has exited, but the host still holds the label ${EXITED_HOST_RELEASE_MS}ms after it was told to end`,
      )
    }
    await new Promise<void>((r) => setTimeout(r, HOST_SOCKET_POLL_MS))
  }
}

/**
 * Every durable label a live host on this machine is still RUNNING: readdir plus
 * one connect probe per socket. A socket nobody answers is unlinked; a host whose
 * child exited (lingering) is excluded.
 */
export async function listLiveHostLabels(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const labels = new Set<string>()
  for (const dir of hostSocketDirs(env)) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.sock') || name.startsWith('.')) continue
      const marker = join(dir, name)
      const path = hostEndpointForMarker(marker)
      const probe = await probeHostSocket(path)
      if (probe === 'refused' || (process.platform === 'win32' && probe === 'missing')) {
        try {
          unlinkSync(marker)
        } catch {
          // raced with the host's own unlink
        }
        continue
      }
      if (probe !== 'live') continue
      if (await hostSocketAlive(path)) labels.add(name.slice(0, -'.sock'.length))
    }
  }
  return [...labels]
}

/**
 * End the session: a writer HELLO followed by KILL (SIGTERM, SIGKILL after 5 s,
 * EXITED, host exits). When the lease is held by someone else the host itself is
 * signalled instead — SIGTERM, which the host turns into the same KILL sequence
 * and escalates on its own. The systemd scope is swept in parallel.
 */
export async function killHostSession(
  label: string,
  run: SystemctlRunner = execFileAsync,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const scope = stopSessionScope(label, run)
  const path = await liveHostSocket(label, env)
  if (path) {
    const c = connectHost(path, { mode: 'writer' })
    try {
      const w = await c.welcome
      if (w.lease || process.platform === 'win32') {
        if (!w.lease) await c.steal()
        c.kill()
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 7000)
          c.onExit(() => {
            clearTimeout(t)
            resolve()
          })
          c.onClose(() => {
            clearTimeout(t)
            resolve()
          })
        })
      } else {
        try {
          process.kill(w.hostPid, 'SIGTERM')
        } catch {
          /* already gone */
        }
      }
    } catch {
      // the host went away under us
    } finally {
      c.destroy()
    }
  }
  await scope
}

const execFileAsync = promisify(execFile)

/** Free a stale scope squatting this label's unit name, guarded on no live host. */
async function reclaimStaleHostScope(
  label: string,
  env: NodeJS.ProcessEnv,
  run: SystemctlRunner = execFileAsync,
): Promise<void> {
  if (await liveHostSocket(label, env)) return
  for (const args of scopeReclaimArgvs(scopeUnitName(label))) {
    try {
      // The daemon's own env: `env` may be the agent's, whose PATH need not
      // hold systemctl (see daemonTool).
      await run('systemctl', args, { timeout: 8000, env: scopeEnv(liveEnv()) })
    } catch {
      // best-effort
    }
  }
}

// ---- DurableAttachment over a host connection ------------------------------------

export interface HostAttachOptions {
  label: string
  /** Existing socket path; resolved from the label when absent. */
  socketPath?: string
  /**
   * Resume point: the seq after the last DATA byte the caller saw (a reconnect
   * replays exactly what was missed), `0n` for everything the ring holds (the
   * attach right after a create), or `'tail'` for new output only.
   */
  fromSeq?: bigint | 'tail'
  /**
   * Refuse when the host grants no writer lease (POD-4434): detach and throw
   * {@link WriterLeaseRefusedError} instead of holding a silent reader. The
   * daemon passes this on every headed attach and spawn-adopt; headless
   * engines leave it off and judge the lease themselves (POD-4433).
   */
  requireLease?: boolean
  env?: Record<string, string>
}

/**
 * An {@link DurableAttachment} over the host, plus what only this backend can say:
 * `ready` resolves with the WELCOME (child pid, kernel size, seq range, lease),
 * `connection` is the wire for callers that need STATUS or the resume seq.
 */
export interface HostDurableAttachment extends DurableAttachment {
  readonly ready: Promise<HostWelcome>
  readonly attachedAtTail: boolean
  /** The current observed OSC title on subscription, then each change. */
  onTitle(cb: (title: string) => void): () => void
  /** See {@link DurableAttachment.onStatus} for how to reconcile a new attachment. */
  onStatus(cb: (record: StatusRecord) => void): () => void
  onPicture(cb: (picture: AgentPicture) => void): () => void
  keepsScreen(): boolean
  requestPicture(): boolean
  readonly connection: HostConnection
  /**
   * Replay the last `tailBytes` of the host's ring through `onFrame` — what a
   * viewer needs after a joint server+daemon restart, when the server's log is
   * empty and this daemon knows no seq. Nothing reaches the program (no signal,
   * no resize).
   */
  replay(tailBytes: number): Promise<void>
}

/**
 * Attach to a host as the writer. The connection is wrapped as a
 * `PtyProcess`-shaped view and handed to {@link wrapPty}, so frame/title/exit
 * plumbing is the one every attachment uses. `resize()` is acknowledged, and `size()`/`onSize` carry the size
 * the KERNEL reports (WELCOME, RESIZED); the attach announces nothing to the program; `pid` is
 * the child's; `onExit` carries the real status; DATA arrives with sequence
 * numbers so a reconnect replays what was missed instead of asking for a repaint.
 */
export function attachHostAgent(opts: HostAttachOptions): HostDurableAttachment {
  const env = { ...process.env, ...opts.env } as NodeJS.ProcessEnv
  const socketPath = opts.socketPath ?? hostSocketPath(opts.label, env)
  const from = opts.fromSeq === undefined || opts.fromSeq === 'tail' ? HOST_TAIL : opts.fromSeq
  const conn = connectHost(socketPath, { mode: 'writer', fromSeq: from })

  let childPid = 0
  let dataCb: ((bytes: Uint8Array) => void) | undefined
  let exitCb: ((e: { exitCode: number; signal?: number }) => void) | undefined
  let disposed = false
  const pictureCbs = new Set<(picture: AgentPicture) => void>()
  const status = createStatusObserver()
  conn.onGap(status.gap)

  // ONE ORDERED READ (POD-4912): DATA goes through the PtyProcess view to
  // `wrapPty`'s frame fan-out, pictures to their own subscribers, both from
  // this one callback — so the host's order is the order everyone sees.
  conn.onItem((item) => {
    if (disposed) return
    if (conn.carriesStatus) {
      status.feed(item.kind === 'data' ? item.data : item.bytes, item.kind === 'picture')
    }
    if (item.kind === 'data') {
      dataCb?.(item.data)
      return
    }
    const picture: AgentPicture = {
      reason: item.reason,
      cols: item.cols,
      rows: item.rows,
      bytes: item.bytes,
    }
    for (const cb of [...pictureCbs]) cb(picture)
  })
  conn.onExit((code, signal) => {
    status.exit()
    exitCb?.({ exitCode: code, ...(signal ? { signal } : {}) })
  })
  conn.onClose((err) => {
    // A connection lost while the child is alive is not an exit; the daemon's
    // reattach path resumes from `connection.lastSeq`. Only surface the drop.
    if (err && !disposed) log.warn('podium-host connection dropped', { label: opts.label, err })
  })
  conn.onError((err) =>
    log.warn('podium-host refused a request', { label: opts.label, err: err.message }),
  )
  // Someone stole the lease out from under this attachment: say so once, by
  // label, so the next swallowed write is never a mystery. The host keeps
  // delivering DATA (reading is allowed); only writes stop landing.
  let leaseLost = false
  let warnedLeaselessWrite = false
  // One warning per stretch of refused input, not one per keystroke.
  let warnedInputFull = false
  conn.onLeaseLost(() => {
    leaseLost = true
    log.warn('podium-host revoked our writer lease — another writer stole it', {
      label: opts.label,
    })
  })

  const ready = conn.welcome.then(async (w) => {
    childPid = w.childPid
    if (!w.lease) {
      if (opts.requireLease) {
        // REFUSE, never read silently: drop the connection and name the label
        // and the holder census, so the daemon's reattachFailed/spawnError
        // names the session instead of leaving a live-looking dead writer.
        const status = await conn.status().catch(() => undefined)
        conn.detach()
        throw new WriterLeaseRefusedError(opts.label, status?.writers ?? 1, status?.readers ?? 0)
      }
      log.warn('podium-host granted no writer lease — another writer is attached', {
        label: opts.label,
      })
    }
    return w
  })
  ready.catch(() => {})

  const proc: PtyProcess = {
    get pid() {
      return childPid
    },
    onData(cb) {
      dataCb = cb
    },
    onExit(cb) {
      exitCb = cb
    },
    write(data) {
      conn.write(data).then(
        () => {
          warnedInputFull = false
        },
        (err) => {
          // The Rust host refuses input once its queue toward the program is
          // full: the program has stopped reading. Say so once, by label; the
          // input is dropped, since queueing more would not reach it either.
          if (err instanceof HostError && err.code === HostErr.INPUT_FULL) {
            if (!warnedInputFull) {
              warnedInputFull = true
              log.warn('podium-host dropped input: the program is not reading its input', {
                label: opts.label,
              })
            }
            return
          }
          // A write that lands nowhere must never be silent once the lease is
          // known gone: after a steal this attachment still reads, so without
          // this the session looks live and swallows input. Logged once — the
          // lease never comes back without a reattach.
          if (leaseLost && !warnedLeaselessWrite) {
            warnedLeaselessWrite = true
            log.warn(
              'podium-host dropped input: this attachment no longer holds the writer lease',
              {
                label: opts.label,
                err: err instanceof Error ? err.message : String(err),
              },
            )
          }
        },
      )
    },
    // Unused: the attachment's own `resize` below answers the caller instead.
    resize() {},
    kill() {
      conn.detach()
    },
  }

  const base = wrapPty(proc)
  // WELCOME and the child's first DATA can share a read, before spawn's
  // caller can install its title observer. Keep the current observed title
  // and give it to each subscriber, even if the shell never changes it again.
  let title: string | undefined
  base.onTitle((value) => {
    title = value
  })

  return {
    ...base,
    ready,
    connection: conn,
    onStatus: (cb) => (disposed ? () => {} : status.subscribe(cb)),
    onTitle(cb) {
      if (disposed) return () => {}
      const off = base.onTitle(cb)
      if (title !== undefined) cb(title)
      return off
    },
    /**
     * THE ASK (POD-4723, design rev 3). A FIFO request: it resolves once the
     * host has applied it — the kernel's answer arrives as a size event, not
     * here — and rejects with the host's ERR (not the writer, no pty, exited)
     * or a closed connection, for the caller to log. The ask itself moves
     * nothing on this side.
     */
    resize(cols, rows) {
      if (disposed) return Promise.resolve()
      return conn.resize(cols, rows).then(() => undefined)
    },
    size: () => conn.kernelSize,
    onSize: (cb) => conn.onSize(cb),
    holdsWriterLease: () => !disposed && conn.holdsLease,
    // A steal revokes the lease; a connection that drops (not one this side
    // detached) releases it to whoever attaches next. Both end this
    // attachment's claim to be the only writer (POD-4888).
    onLeaseLost(cb) {
      const offLost = conn.onLeaseLost(cb)
      const offClose = conn.onClose(() => {
        if (!disposed) cb()
      })
      return () => {
        offLost()
        offClose()
      }
    },
    attachedAtTail: from === HOST_TAIL,
    onPicture: (cb) => {
      if (disposed) return () => {}
      pictureCbs.add(cb)
      return () => pictureCbs.delete(cb)
    },
    keepsScreen: () => conn.keepsScreen,
    requestPicture: () => !disposed && conn.requestPicture(),
    async replay(tailBytes) {
      if (disposed) return
      await ready
      await conn.replay(tailBytes)
    },
    get pid() {
      return childPid
    },
    dispose() {
      if (disposed) return
      disposed = true
      title = undefined
      status.dispose()
      pictureCbs.clear()
      base.dispose() // calls proc.kill → DETACH
    },
  }
}

// ---- spawn -------------------------------------------------------------------

export interface HostCreateCommand {
  socketPath: string
  /** Windows inventory marker, created and removed by its detached host. */
  pidfile?: string
  cwd: string
  cmd: string
  args?: string[]
  cols?: number
  rows?: number
  /** Pipes instead of a pty: the headless-engine mode (POD-4433). */
  noPty?: boolean
  /** Enable host replies to OSC 7501 queries on a pty. */
  agentStatus?: boolean
  /** How long the host keeps its ring after the child exits (`--linger-secs`). */
  lingerSecs?: number
  /** Ring capacity in bytes (`--ring-bytes`). */
  ringBytes?: number
  /** The variable naming the inherited pipe the host fills from its stdin (`--pipe-env`). */
  pipeEnv?: string
}

/**
 * How long a host keeps what its child said once the child is gone (POD-4614).
 *
 * The binary's defaults (a 4 MiB ring, 30 s of linger) suit a long-lived
 * engine, whose exit a live daemon always sees. A ONE-SHOT turn is different:
 * its whole result IS the output, and the daemon that started it may be
 * restarting when the child exits. The ring is then the only record of the
 * turn, so a turn host asks to keep it — sized for the whole stream and held
 * until the daemon collects it (or the server acknowledges and the host is
 * killed).
 */
export interface HostRetention {
  lingerSecs?: number
  ringBytes?: number
}

/**
 * The `podium-host create` argv, pure so the engine lane pins it hermetically.
 * `--no-pty` and `--cols/--rows` are exclusive — the binary refuses the mix,
 * and failing here names the caller rather than the child's stderr.
 */
export function hostCreateArgs(opts: HostCreateCommand): string[] {
  const retention = [
    ...(opts.pidfile !== undefined ? ['--pidfile', opts.pidfile] : []),
    ...(opts.ringBytes !== undefined ? ['--ring-bytes', String(opts.ringBytes)] : []),
    ...(opts.lingerSecs !== undefined ? ['--linger-secs', String(opts.lingerSecs)] : []),
    ...(opts.pipeEnv !== undefined ? ['--pipe-env', opts.pipeEnv] : []),
  ]
  const tail = [...retention, '--cwd', opts.cwd, '--', opts.cmd, ...(opts.args ?? [])]
  if (opts.noPty) {
    if (opts.cols !== undefined || opts.rows !== undefined) {
      throw new Error('podium-host --no-pty and --cols/--rows are exclusive')
    }
    return ['create', '--socket', opts.socketPath, '--no-pty', ...tail]
  }
  if (opts.cols === undefined || opts.rows === undefined) {
    throw new Error('podium-host create needs --cols/--rows (or --no-pty for a headless engine)')
  }
  return [
    'create',
    '--socket',
    opts.socketPath,
    '--cols',
    String(opts.cols),
    '--rows',
    String(opts.rows),
    ...(opts.agentStatus ? ['--agent-status'] : []),
    ...tail,
  ]
}

/**
 * Create a host running the agent, then attach as the writer. A live host under
 * the label is ADOPTED; a create that finds one already running (exit 3) adopts
 * it too; on Linux the host is launched in its own transient systemd scope
 * ({@link systemdScopeArgv}), so it outlives a redeploy. A host whose program
 * has exited (lingering) is never adopted: it is ended, and the label gets a
 * new program (POD-7060).
 *
 * With `noPty` the child gets pipes instead of a pty and stdout+stderr merge
 * into the same sequence-numbered ring; resize/size answer ERR NO_PTY. The
 * label/scope/journal discipline is identical — that sameness is what lets a
 * daemon restart re-adopt a headless engine (POD-4433).
 */
export async function spawnHostAgent(
  opts: DurableSpawnOptions & HostRetention,
): Promise<HostDurableAttachment> {
  const bin = resolveHostBin()
  if (!bin) throw new Error(HOST_UNAVAILABLE)
  const childEnv: Record<string, string> = {
    ...scopeEnv(liveEnv()),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    ...opts.env,
  }
  for (const key of opts.stripEnv ?? []) delete childEnv[key]
  const marker = hostSocketMarker(opts.label, childEnv)
  const socketPath = hostEndpointForMarker(marker)
  assertUnixSocketPath(socketPath, resolveInstanceId(childEnv), 'a podium-host session socket')
  prepareHostSocketDir(dirname(marker), childEnv)

  const adopt = async (path: string): Promise<HostDurableAttachment> => {
    log.info('durable label already owned by a live host — adopting it', {
      label: opts.label,
      path,
    })
    // A spawn that adopts while another writer holds the lease is the update-
    // overlap symptom (two daemons, one host): refuse loudly when the caller
    // asked for the lease rather than attaching a silent reader. The refusal
    // throws out of `ready`, after detaching — see `requireLease`.
    const s = attachHostAgent({
      label: opts.label,
      socketPath: path,
      fromSeq: 'tail',
      ...(opts.requireLease ? { requireLease: true as const } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    })
    await s.ready
    return Object.assign(s, { adopted: true })
  }
  const live = await liveHostSocket(opts.label, childEnv)
  const liveState = live ? await hostProgramState(live) : undefined
  if (live && liveState === 'running') return adopt(live)
  // A host whose program has exited still holds the label while it lingers,
  // and a create would exit 3 against it (POD-7060).
  if (live && liveState === 'exited') await releaseExitedHost(opts.label, live, childEnv)
  // The pipe's variable is the host's to set: one the caller also passed
  // would name a descriptor the program does not have.
  const pipe = opts.pipe ? checkedPipe(opts.pipe) : undefined
  if (pipe) delete childEnv[pipe.variable]

  // A missing cwd makes posix_spawn fail with ENOENT naming the EXECUTABLE
  // (podium-host, systemd-run), which reads as a missing binary. Name the
  // directory instead, before either create is tried (POD-6942).
  const cwd = opts.cwd ?? process.cwd()
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`working directory does not exist: ${cwd}`)
  }
  const createArgs = hostCreateArgs({
    socketPath,
    ...(process.platform === 'win32' ? { pidfile: marker } : {}),
    cwd,
    cmd: opts.cmd,
    ...(opts.args ? { args: opts.args } : {}),
    ...(opts.cols !== undefined ? { cols: opts.cols } : {}),
    ...(opts.rows !== undefined ? { rows: opts.rows } : {}),
    ...(opts.noPty ? { noPty: true as const } : {}),
    ...(opts.agentStatus ? { agentStatus: true } : {}),
    ...(opts.lingerSecs !== undefined ? { lingerSecs: opts.lingerSecs } : {}),
    ...(opts.ringBytes !== undefined ? { ringBytes: opts.ringBytes } : {}),
    ...(pipe ? { pipeEnv: pipe.variable } : {}),
  })
  const execOpts = { cwd, env: childEnv } as const
  const stdin = pipe?.contents
  const attachCreated = async (): Promise<HostDurableAttachment> => {
    const path = await waitForHostSocket(opts.label, childEnv)
    // From seq 0: the child's first bytes are in the ring already; nothing is missed.
    const s = attachHostAgent({
      label: opts.label,
      socketPath: path,
      fromSeq: 0n,
      ...(opts.env ? { env: opts.env } : {}),
    })
    await s.ready
    return s
  }
  // A create that failed because another spawn bound the label first adopts
  // that winner. A host whose program has already exited is not one: binding
  // it would report a start whose program is gone, so the create's own error
  // stands.
  const adoptRaceWinner = async (): Promise<HostDurableAttachment | undefined> => {
    const raced = await liveHostSocket(opts.label, childEnv)
    if (!raced || (await hostProgramState(raced)) === 'exited') return undefined
    return adopt(raced)
  }

  if (await canScopeMaster()) {
    await reclaimStaleHostScope(opts.label, childEnv)
    let createdInScope = false
    try {
      await execCreate(
        daemonTool('systemd-run'),
        systemdScopeArgv(scopeUnitName(opts.label), [bin, ...createArgs], {
          budget: resolveScopeBudget(opts.scopeRole ?? 'session'),
        }),
        execOpts,
        stdin,
      )
      createdInScope = true
      void applySessionsSliceBudget()
    } catch (err) {
      const raced = await adoptRaceWinner()
      if (raced) return raced
      log.warn('systemd scope unavailable; session will NOT survive a podium restart', {
        label: opts.label,
        err,
      })
    }
    if (createdInScope) return attachCreated()
  } else if (process.platform === 'linux' && !process.env.PODIUM_NO_SCOPE && !scopeWarned) {
    scopeWarned = true
    log.warn(
      'no systemd user manager reachable (XDG_RUNTIME_DIR/linger missing?); durable sessions ' +
        'will NOT survive a podium restart — run `loginctl enable-linger <user>`',
    )
  }
  try {
    await execCreate(bin, createArgs, execOpts, stdin)
  } catch (err) {
    const raced = await adoptRaceWinner()
    if (!raced) throw err
    return raced
  }
  return attachCreated()
}

let scopeWarned = false

/** A secret the host cannot hand over on a pipe, refused before anything starts (POD-7378). */
export class PipeSecretRefusedError extends Error {
  override readonly name = 'PipeSecretRefusedError'
}

const PIPE_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/
/** The host's own cap (`PIPE_ENV_MAX` in unix.rs). */
const PIPE_MAX_BYTES = 16 * 1024

/**
 * The pipe a spawn asked for, refused here with a readable reason when the
 * host would refuse it anyway, or worse, start the program without it.
 */
export function checkedPipe(
  pipe: PipeSecret,
  platform: NodeJS.Platform = process.platform,
): PipeSecret {
  if (platform === 'win32') {
    throw new PipeSecretRefusedError(
      `A credential cannot be handed over on a pipe on Windows (${pipe.variable}).`,
    )
  }
  if (!PIPE_VARIABLE.test(pipe.variable)) {
    throw new PipeSecretRefusedError(`${pipe.variable} is not a variable name.`)
  }
  if (pipe.contents.trim() === '') {
    throw new PipeSecretRefusedError(
      `The credential for ${pipe.variable} is empty, so the program was not started: given an empty credential it could fall back to a login stored on this machine.`,
    )
  }
  if (Buffer.byteLength(pipe.contents, 'utf8') > PIPE_MAX_BYTES) {
    throw new PipeSecretRefusedError(
      `The credential for ${pipe.variable} is longer than ${PIPE_MAX_BYTES} bytes.`,
    )
  }
  return pipe
}
