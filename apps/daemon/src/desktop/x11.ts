/**
 * A SMALL X11 CLIENT, IN TYPESCRIPT (POD-7526).
 *
 * The Concertmaster's desktop is an Xvfb display. Capturing it and driving it
 * needs a few dozen X11 requests: the core protocol for images, properties,
 * window placement and the keyboard map, and the XTEST extension for synthetic
 * input. Rather than require x11vnc, xdotool or a window manager on every
 * machine (none of which the operator's machines carry), the daemon speaks the
 * protocol itself over the display's Unix socket.
 *
 * Only what the desktop uses is here. Every request is little-endian; replies
 * are matched to requests by their 16-bit sequence number; events go to one
 * listener. A request that fails answers its promise with an {@link X11Error}.
 * A request with no reply (`send`) reports errors to `onError`.
 */

import { connect, type Socket } from 'node:net'

export interface X11Screen {
  readonly root: number
  readonly width: number
  readonly height: number
  readonly rootDepth: number
  readonly rootVisual: number
  readonly whitePixel: number
  readonly blackPixel: number
}

export interface X11Format {
  readonly depth: number
  readonly bitsPerPixel: number
  readonly scanlinePad: number
}

export interface X11Setup {
  readonly resourceIdBase: number
  readonly resourceIdMask: number
  readonly minKeycode: number
  readonly maxKeycode: number
  readonly imageByteOrder: 'lsb' | 'msb'
  readonly formats: readonly X11Format[]
  readonly screens: readonly X11Screen[]
  readonly vendor: string
}

export class X11Error extends Error {
  constructor(
    readonly code: number,
    readonly opcode: number,
    readonly badValue: number,
  ) {
    super(`X11 error ${X11_ERROR_NAMES[code] ?? code} (request ${opcode}, value ${badValue})`)
  }
}

const X11_ERROR_NAMES: Record<number, string> = {
  1: 'BadRequest',
  2: 'BadValue',
  3: 'BadWindow',
  4: 'BadPixmap',
  5: 'BadAtom',
  8: 'BadMatch',
  9: 'BadDrawable',
  10: 'BadAccess',
  11: 'BadAlloc',
  16: 'BadLength',
  17: 'BadImplementation',
}

/** Core request opcodes the desktop uses. */
export const Op = {
  ChangeWindowAttributes: 2,
  GetWindowAttributes: 3,
  MapWindow: 8,
  ConfigureWindow: 12,
  GetGeometry: 14,
  InternAtom: 16,
  GetProperty: 20,
  SendEvent: 25,
  QueryPointer: 38,
  SetInputFocus: 42,
  ClearArea: 61,
  GetImage: 73,
  QueryExtension: 98,
  ChangeKeyboardMapping: 100,
  GetKeyboardMapping: 101,
} as const

/** Event codes (without the "sent" bit). */
export const Ev = {
  KeyPress: 2,
  KeyRelease: 3,
  ButtonPress: 4,
  ButtonRelease: 5,
  MotionNotify: 6,
  DestroyNotify: 17,
  UnmapNotify: 18,
  MapNotify: 19,
  MapRequest: 20,
  ConfigureNotify: 22,
  ConfigureRequest: 23,
  MappingNotify: 34,
} as const

/** Event masks. */
export const EventMask = {
  StructureNotify: 0x0002_0000,
  SubstructureNotify: 0x0008_0000,
  SubstructureRedirect: 0x0010_0000,
} as const

/** ChangeWindowAttributes value-mask bits. */
export const CW = {
  BackPixel: 0x0002,
  EventMask: 0x0800,
} as const

/** ConfigureWindow value-mask bits. */
export const ConfigMask = {
  X: 0x01,
  Y: 0x02,
  Width: 0x04,
  Height: 0x08,
  BorderWidth: 0x10,
  Sibling: 0x20,
  StackMode: 0x40,
} as const

export interface X11Reply {
  /** The reply's second byte (a request-specific value). */
  readonly data: number
  /** The whole reply: 32 bytes plus its extra data. */
  readonly bytes: Buffer
}

export interface X11Event {
  readonly code: number
  readonly sent: boolean
  readonly bytes: Buffer
}

interface Pending {
  readonly seq: number
  readonly opcode: number
  /** True for requests that answer with a reply. */
  readonly wantsReply: boolean
  resolve(reply: X11Reply): void
  reject(error: Error): void
}

/** `n` rounded up to a multiple of 4. */
export const pad4 = (n: number): number => (n + 3) & ~3

/** Parse the connection setup's success block (the bytes after the 8-byte prefix included). */
export function parseSetup(bytes: Buffer): X11Setup {
  const vendorLength = bytes.readUInt16LE(24)
  const screenCount = bytes.readUInt8(28)
  const formatCount = bytes.readUInt8(29)
  const vendor = bytes.toString('latin1', 40, 40 + vendorLength)
  let at = 40 + pad4(vendorLength)
  const formats: X11Format[] = []
  for (let i = 0; i < formatCount; i++) {
    formats.push({
      depth: bytes.readUInt8(at),
      bitsPerPixel: bytes.readUInt8(at + 1),
      scanlinePad: bytes.readUInt8(at + 2),
    })
    at += 8
  }
  const screens: X11Screen[] = []
  for (let i = 0; i < screenCount; i++) {
    screens.push({
      root: bytes.readUInt32LE(at),
      whitePixel: bytes.readUInt32LE(at + 8),
      blackPixel: bytes.readUInt32LE(at + 12),
      width: bytes.readUInt16LE(at + 20),
      height: bytes.readUInt16LE(at + 22),
      rootVisual: bytes.readUInt32LE(at + 32),
      rootDepth: bytes.readUInt8(at + 38),
    })
    const depthCount = bytes.readUInt8(at + 39)
    at += 40
    for (let d = 0; d < depthCount; d++) {
      const visuals = bytes.readUInt16LE(at + 2)
      at += 8 + visuals * 24
    }
  }
  return {
    resourceIdBase: bytes.readUInt32LE(12),
    resourceIdMask: bytes.readUInt32LE(16),
    minKeycode: bytes.readUInt8(34),
    maxKeycode: bytes.readUInt8(35),
    imageByteOrder: bytes.readUInt8(30) === 0 ? 'lsb' : 'msb',
    formats,
    screens,
    vendor,
  }
}

/** The setup request for a little-endian client with an optional auth cookie. */
export function setupRequest(auth?: { name: string; data: Buffer }): Buffer {
  const name = Buffer.from(auth?.name ?? '', 'latin1')
  const data = auth?.data ?? Buffer.alloc(0)
  const out = Buffer.alloc(12 + pad4(name.length) + pad4(data.length))
  out.writeUInt8(0x6c, 0) // 'l': little-endian
  out.writeUInt16LE(11, 2)
  out.writeUInt16LE(0, 4)
  out.writeUInt16LE(name.length, 6)
  out.writeUInt16LE(data.length, 8)
  name.copy(out, 12)
  data.copy(out, 12 + pad4(name.length))
  return out
}

/** One request: opcode, the header's data byte, and a body (padded here). */
export function encodeRequest(opcode: number, data: number, body: Buffer): Buffer {
  const length = 4 + pad4(body.length)
  const out = Buffer.alloc(length)
  out.writeUInt8(opcode, 0)
  out.writeUInt8(data & 0xff, 1)
  out.writeUInt16LE(length / 4, 2)
  body.copy(out, 4)
  return out
}

/** Little-endian body builder. */
export class Body {
  private readonly parts: Buffer[] = []
  u8(value: number): this {
    const b = Buffer.alloc(1)
    b.writeUInt8(value & 0xff)
    this.parts.push(b)
    return this
  }
  u16(value: number): this {
    const b = Buffer.alloc(2)
    b.writeUInt16LE(value & 0xffff)
    this.parts.push(b)
    return this
  }
  i16(value: number): this {
    const b = Buffer.alloc(2)
    b.writeInt16LE(value)
    this.parts.push(b)
    return this
  }
  u32(value: number): this {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(value >>> 0)
    this.parts.push(b)
    return this
  }
  skip(n: number): this {
    this.parts.push(Buffer.alloc(n))
    return this
  }
  bytes(value: Buffer): this {
    this.parts.push(value)
    return this
  }
  /** Bytes, padded to a multiple of 4. */
  padded(value: Buffer): this {
    this.parts.push(value, Buffer.alloc(pad4(value.length) - value.length))
    return this
  }
  build(): Buffer {
    return Buffer.concat(this.parts)
  }
}

/** A connection to one X display. */
export class X11Connection {
  private seq = 0
  private readonly pending: Pending[] = []
  private buffer: Buffer = Buffer.alloc(0)
  private closed = false
  private nextId = 0
  private readonly closeListeners = new Set<(error?: Error) => void>()
  onEvent: (event: X11Event) => void = () => {}
  onError: (error: X11Error) => void = () => {}

  private constructor(
    private readonly socket: Socket,
    readonly setup: X11Setup,
  ) {
    socket.on('data', (chunk: Buffer) => this.receive(chunk))
    socket.on('close', () => this.shut(new Error('X11 connection closed')))
    socket.on('error', (error) => this.shut(error))
  }

  get screen(): X11Screen {
    const first = this.setup.screens[0]
    if (!first) throw new Error('X display has no screen')
    return first
  }

  /** Connect to `/tmp/.X11-unix/X<display>` (or `socketPath`) and complete the setup. */
  static async open(options: {
    socketPath: string
    auth?: { name: string; data: Buffer }
    timeoutMs?: number
  }): Promise<X11Connection> {
    const socket = connect({ path: options.socketPath })
    const setup = await new Promise<X11Setup>((resolve, reject) => {
      let got = Buffer.alloc(0)
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('X11 setup timed out'))
      }, options.timeoutMs ?? 5_000)
      const fail = (error: Error) => {
        clearTimeout(timer)
        socket.removeAllListeners()
        socket.destroy()
        reject(error)
      }
      socket.once('error', fail)
      socket.once('connect', () => socket.write(setupRequest(options.auth)))
      const onData = (chunk: Buffer) => {
        got = Buffer.concat([got, chunk])
        if (got.length < 8) return
        const total = 8 + got.readUInt16LE(6) * 4
        if (got.length < total) return
        clearTimeout(timer)
        socket.removeListener('data', onData)
        socket.removeListener('error', fail)
        const status = got.readUInt8(0)
        if (status !== 1) {
          const reason =
            status === 0 ? got.toString('latin1', 8, 8 + got.readUInt8(1)) : 'authentication'
          socket.destroy()
          reject(new Error(`X server refused the connection: ${reason.trim()}`))
          return
        }
        const rest = got.subarray(total)
        if (rest.length > 0) socket.unshift(rest)
        resolve(parseSetup(got.subarray(0, total)))
      }
      socket.on('data', onData)
    })
    return new X11Connection(socket, setup)
  }

  /** A fresh resource id from the client's range. */
  allocId(): number {
    const { resourceIdBase, resourceIdMask } = this.setup
    const step = resourceIdMask & -resourceIdMask
    this.nextId += step
    return (resourceIdBase | (this.nextId & resourceIdMask)) >>> 0
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  get isClosed(): boolean {
    return this.closed
  }

  close(): void {
    this.socket.destroy()
    this.shut()
  }

  /** A request with no reply. Errors reach {@link onError}. */
  send(opcode: number, data: number, body: Buffer): void {
    this.write(opcode, data, body, false, undefined)
  }

  /** A request with a reply. */
  request(opcode: number, data: number, body: Buffer): Promise<X11Reply> {
    return new Promise((resolve, reject) => {
      this.write(opcode, data, body, true, { resolve, reject })
    })
  }

  /**
   * Resolve once every request sent so far has been processed, surfacing the
   * first error among them. A cheap round trip (GetInputFocus).
   */
  async sync(): Promise<void> {
    await this.request(43, 0, Buffer.alloc(0))
  }

  private write(
    opcode: number,
    data: number,
    body: Buffer,
    wantsReply: boolean,
    handlers: { resolve(reply: X11Reply): void; reject(error: Error): void } | undefined,
  ): void {
    if (this.closed) {
      handlers?.reject(new Error('X11 connection closed'))
      return
    }
    this.seq = (this.seq + 1) & 0xffff
    if (handlers || wantsReply) {
      this.pending.push({
        seq: this.seq,
        opcode,
        wantsReply,
        resolve: handlers?.resolve ?? (() => {}),
        reject: handlers?.reject ?? (() => {}),
      })
    } else {
      // Remember the opcode so an error can name it.
      this.pending.push({ seq: this.seq, opcode, wantsReply: false, resolve() {}, reject() {} })
    }
    this.socket.write(encodeRequest(opcode, data, body))
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 32) {
      const kind = this.buffer.readUInt8(0)
      let size = 32
      if (kind === 1) size = 32 + this.buffer.readUInt32LE(4) * 4
      else if ((kind & 0x7f) === 35) size = 32 + this.buffer.readUInt32LE(4) * 4
      if (this.buffer.length < size) return
      const message = this.buffer.subarray(0, size)
      this.buffer = this.buffer.subarray(size)
      if (kind === 0) this.error(message)
      else if (kind === 1) this.reply(message)
      else this.onEvent({ code: kind & 0x7f, sent: (kind & 0x80) !== 0, bytes: message })
    }
  }

  /** Drop requests the server has passed: they had no reply and no error. */
  private settleBefore(seq: number): void {
    while (this.pending.length > 0) {
      const head = this.pending[0] as Pending
      if (head.seq === seq) return
      // A sequence number wraps at 16 bits: anything "before" `seq` is done.
      const behind = ((seq - head.seq) & 0xffff) < 0x8000
      if (!behind) return
      this.pending.shift()
      if (head.wantsReply) head.reject(new Error('X11 reply missing'))
    }
  }

  private reply(message: Buffer): void {
    const seq = message.readUInt16LE(2)
    this.settleBefore(seq)
    const head = this.pending[0]
    if (head?.seq !== seq) return
    this.pending.shift()
    head.resolve({ data: message.readUInt8(1), bytes: Buffer.from(message) })
  }

  private error(message: Buffer): void {
    const seq = message.readUInt16LE(2)
    const error = new X11Error(message.readUInt8(1), message.readUInt8(10), message.readUInt32LE(4))
    this.settleBefore(seq)
    const head = this.pending[0]
    if (head?.seq === seq) {
      this.pending.shift()
      if (head.wantsReply) {
        head.reject(error)
        return
      }
    }
    this.onError(error)
  }

  private shut(error?: Error): void {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.splice(0)) {
      pending.reject(error ?? new Error('X11 connection closed'))
    }
    for (const listener of this.closeListeners) listener(error)
  }
}

// ---------------------------------------------------------------------------
// Typed requests
// ---------------------------------------------------------------------------

export async function internAtom(x: X11Connection, name: string, onlyIfExists = false) {
  const bytes = Buffer.from(name, 'latin1')
  const reply = await x.request(
    Op.InternAtom,
    onlyIfExists ? 1 : 0,
    new Body().u16(bytes.length).skip(2).padded(bytes).build(),
  )
  return reply.bytes.readUInt32LE(8)
}

export interface PropertyValue {
  readonly type: number
  readonly format: number
  readonly value: Buffer
}

export async function getProperty(
  x: X11Connection,
  window: number,
  property: number,
  longLength = 1024,
): Promise<PropertyValue | undefined> {
  const reply = await x.request(
    Op.GetProperty,
    0,
    new Body().u32(window).u32(property).u32(0).u32(0).u32(longLength).build(),
  )
  const type = reply.bytes.readUInt32LE(8)
  if (type === 0) return undefined
  const format = reply.data
  const units = reply.bytes.readUInt32LE(16)
  const length = units * (format / 8)
  return { type, format, value: reply.bytes.subarray(32, 32 + length) }
}

export function changeWindowAttributes(
  x: X11Connection,
  window: number,
  values: { backPixel?: number; eventMask?: number },
): void {
  let mask = 0
  const body = new Body()
  const list: number[] = []
  if (values.backPixel !== undefined) {
    mask |= CW.BackPixel
    list.push(values.backPixel)
  }
  if (values.eventMask !== undefined) {
    mask |= CW.EventMask
    list.push(values.eventMask)
  }
  body.u32(window).u32(mask)
  for (const value of list) body.u32(value)
  x.send(Op.ChangeWindowAttributes, 0, body.build())
}

export interface WindowAttributes {
  readonly mapState: 'unmapped' | 'unviewable' | 'viewable'
  readonly overrideRedirect: boolean
  readonly inputOnly: boolean
}

export async function getWindowAttributes(
  x: X11Connection,
  window: number,
): Promise<WindowAttributes> {
  const reply = await x.request(Op.GetWindowAttributes, 0, new Body().u32(window).build())
  const state = reply.bytes.readUInt8(26)
  return {
    mapState: state === 2 ? 'viewable' : state === 1 ? 'unviewable' : 'unmapped',
    overrideRedirect: reply.bytes.readUInt8(27) === 1,
    inputOnly: reply.bytes.readUInt16LE(12) === 2,
  }
}

export function mapWindow(x: X11Connection, window: number): void {
  x.send(Op.MapWindow, 0, new Body().u32(window).build())
}

export interface Configure {
  x?: number
  y?: number
  width?: number
  height?: number
  borderWidth?: number
  sibling?: number
  /** 0 Above, 1 Below, 2 TopIf, 3 BottomIf, 4 Opposite. */
  stackMode?: number
}

export function configureWindow(x: X11Connection, window: number, values: Configure): void {
  let mask = 0
  const list: number[] = []
  const add = (bit: number, value: number | undefined) => {
    if (value === undefined) return
    mask |= bit
    list.push(value)
  }
  add(ConfigMask.X, values.x === undefined ? undefined : values.x & 0xffff)
  add(ConfigMask.Y, values.y === undefined ? undefined : values.y & 0xffff)
  add(ConfigMask.Width, values.width)
  add(ConfigMask.Height, values.height)
  add(ConfigMask.BorderWidth, values.borderWidth)
  add(ConfigMask.Sibling, values.sibling)
  add(ConfigMask.StackMode, values.stackMode)
  const body = new Body().u32(window).u16(mask).skip(2)
  for (const value of list) body.u32(value)
  x.send(Op.ConfigureWindow, 0, body.build())
}

export interface Geometry {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly borderWidth: number
}

export async function getGeometry(x: X11Connection, drawable: number): Promise<Geometry> {
  const reply = await x.request(Op.GetGeometry, 0, new Body().u32(drawable).build())
  return {
    x: reply.bytes.readInt16LE(12),
    y: reply.bytes.readInt16LE(14),
    width: reply.bytes.readUInt16LE(16),
    height: reply.bytes.readUInt16LE(18),
    borderWidth: reply.bytes.readUInt16LE(20),
  }
}

/** Send a synthetic event (32 bytes) to `destination`. */
export function sendEvent(
  x: X11Connection,
  destination: number,
  eventMask: number,
  event: Buffer,
): void {
  x.send(Op.SendEvent, 0, new Body().u32(destination).u32(eventMask).bytes(event).build())
}

/** A synthetic ConfigureNotify, as ICCCM asks a window manager to send. */
export function configureNotify(
  window: number,
  geometry: { x: number; y: number; width: number; height: number },
): Buffer {
  const event = Buffer.alloc(32)
  event.writeUInt8(Ev.ConfigureNotify, 0)
  event.writeUInt32LE(window, 4)
  event.writeUInt32LE(window, 8)
  event.writeUInt32LE(0, 12)
  event.writeInt16LE(geometry.x, 16)
  event.writeInt16LE(geometry.y, 18)
  event.writeUInt16LE(geometry.width, 20)
  event.writeUInt16LE(geometry.height, 22)
  return event
}

export async function queryPointer(
  x: X11Connection,
  window: number,
): Promise<{ x: number; y: number }> {
  const reply = await x.request(Op.QueryPointer, 0, new Body().u32(window).build())
  return { x: reply.bytes.readInt16LE(16), y: reply.bytes.readInt16LE(18) }
}

/** Focus: revert-to PointerRoot (1); `focus` 1 means PointerRoot itself. */
export function setInputFocus(x: X11Connection, focus: number, revertTo = 1): void {
  x.send(Op.SetInputFocus, revertTo, new Body().u32(focus).u32(0).build())
}

export function clearArea(x: X11Connection, window: number): void {
  x.send(Op.ClearArea, 0, new Body().u32(window).i16(0).i16(0).u16(0).u16(0).build())
}

export interface Image {
  readonly depth: number
  readonly width: number
  readonly height: number
  /** ZPixmap rows; `stride` bytes each. */
  readonly data: Buffer
  readonly stride: number
  readonly bitsPerPixel: number
}

/** A ZPixmap of a rectangle of `drawable`. */
export async function getImage(
  x: X11Connection,
  drawable: number,
  rect: { x: number; y: number; width: number; height: number },
): Promise<Image> {
  const reply = await x.request(
    Op.GetImage,
    2,
    new Body()
      .u32(drawable)
      .i16(rect.x)
      .i16(rect.y)
      .u16(rect.width)
      .u16(rect.height)
      .u32(0xffffffff)
      .build(),
  )
  const depth = reply.data
  const format = x.setup.formats.find((f) => f.depth === depth)
  const bitsPerPixel = format?.bitsPerPixel ?? 32
  const data = reply.bytes.subarray(32)
  const stride = rect.height > 0 ? Math.floor(data.length / rect.height) : 0
  return { depth, width: rect.width, height: rect.height, data, stride, bitsPerPixel }
}

export interface Extension {
  readonly present: boolean
  readonly majorOpcode: number
  readonly firstEvent: number
}

export async function queryExtension(x: X11Connection, name: string): Promise<Extension> {
  const bytes = Buffer.from(name, 'latin1')
  const reply = await x.request(
    Op.QueryExtension,
    0,
    new Body().u16(bytes.length).skip(2).padded(bytes).build(),
  )
  return {
    present: reply.bytes.readUInt8(8) === 1,
    majorOpcode: reply.bytes.readUInt8(9),
    firstEvent: reply.bytes.readUInt8(10),
  }
}

export interface KeyboardMapping {
  readonly firstKeycode: number
  readonly keysymsPerKeycode: number
  /** keysyms[(keycode - firstKeycode) * keysymsPerKeycode + column] */
  readonly keysyms: Uint32Array
}

export async function getKeyboardMapping(x: X11Connection): Promise<KeyboardMapping> {
  const { minKeycode, maxKeycode } = x.setup
  const count = maxKeycode - minKeycode + 1
  const reply = await x.request(
    Op.GetKeyboardMapping,
    0,
    new Body().u8(minKeycode).u8(count).skip(2).build(),
  )
  const perKeycode = reply.data
  const keysyms = new Uint32Array(count * perKeycode)
  for (let i = 0; i < keysyms.length; i++) keysyms[i] = reply.bytes.readUInt32LE(32 + i * 4)
  return { firstKeycode: minKeycode, keysymsPerKeycode: perKeycode, keysyms }
}

export function changeKeyboardMapping(
  x: X11Connection,
  keycode: number,
  keysymsPerKeycode: number,
  keysyms: readonly number[],
): void {
  const body = new Body().u8(keycode).u8(keysymsPerKeycode).skip(2)
  for (const keysym of keysyms) body.u32(keysym)
  x.send(Op.ChangeKeyboardMapping, 1, body.build())
}

/** XTEST FakeInput: 2 KeyPress, 3 KeyRelease, 4 ButtonPress, 5 ButtonRelease, 6 Motion. */
export function fakeInput(
  x: X11Connection,
  xtestOpcode: number,
  event: { type: number; detail: number; root?: number; x?: number; y?: number },
): void {
  x.send(
    xtestOpcode,
    2,
    new Body()
      .u8(event.type)
      .u8(event.detail)
      .skip(2)
      .u32(0)
      .u32(event.root ?? 0)
      .skip(8)
      .i16(event.x ?? 0)
      .i16(event.y ?? 0)
      .skip(7)
      .u8(0)
      .build(),
  )
}
