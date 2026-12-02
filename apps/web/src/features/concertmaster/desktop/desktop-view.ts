/**
 * THE DESKTOP SECTION'S VIEW MODEL (POD-7526).
 *
 * One per opening of the section. It holds the `session.desktop` topic while
 * open (the daemon samples the screen only while someone holds it), keeps the
 * newest state and picture, and sends the person's actions: start, stop, take
 * over, hand back, and their input while they have taken over.
 *
 * THE PICTURE IS FETCHED, NOT PUSHED (POD-7702). The topic says which picture
 * is newest; this fetches it (`desktop.frame`), one request at a time, always
 * for the newest, so a slow link shows fewer pictures instead of a backlog. The
 * topic stays a few hundred bytes, so ownership and state never wait behind
 * pixels.
 *
 * NEWEST STATE WINS (POD-7702). An action's answer and the topic travel
 * separately; each carries the daemon's `revision`, and a report older than the
 * one shown is ignored, so a late topic value cannot undo a takeover the person
 * just saw succeed.
 *
 * THE LARGE VIEW FOLLOWS THIS SCREEN'S TAKE OVER AND HAND BACK (POD-7724).
 * A take over the machine confirms opens the enlarged view; a hand back closes
 * it the moment the person asks. Only this screen's own clicks move it: a take
 * over or hand back from another device changes who has control, never the
 * size of the view someone is looking at here. A refused or failed take over
 * opens nothing, so the large view never opens on a screen the person does not
 * control.
 *
 * Input is batched: events queue, and one request at a time carries what has
 * queued, with consecutive pointer moves folded into the last one, so a fast
 * mouse never builds a backlog behind a slow link.
 */

import type { SocketHub, TopicState } from '@podium/client-core/socket-transport'
import type {
  DesktopAction,
  DesktopActionResult,
  DesktopFrameInfo,
  DesktopFramePicture,
  DesktopInputEvent,
  DesktopState,
  DesktopTopicPayload,
} from '@podium/protocol'
import { action, observable, observableRef } from 'mobx'

export type DesktopFrame = DesktopFramePicture

export type DesktopAct = (action: DesktopAction) => Promise<DesktopActionResult>

/** Fetch the newest picture of the screen; null while there is none. */
export type DesktopFetchFrame = () => Promise<DesktopFramePicture | null>

/** What the section shows. `loading`: no word from the machine yet. */
export type DesktopPhase = 'loading' | 'stopped' | 'starting' | 'live' | 'unavailable' | 'failed'

/** Most input events in one request (the server's cap is 64). */
const BATCH_MAX = 48
/** A failed picture fetch is tried again after this long. */
export const FRAME_RETRY_MS = 1_000

/** Whether `next` may replace `shown`: not an older report of the same desktop. */
export function isNewerState(shown: DesktopState | undefined, next: DesktopState): boolean {
  if (shown?.revision === undefined || next.revision === undefined) return true
  return next.revision >= shown.revision
}

export class DesktopView {
  @observableRef accessor state: DesktopState | undefined = undefined
  /** The picture shown, with the newest pointer. */
  @observableRef accessor frame: DesktopFrame | undefined = undefined
  /** The action in flight from a button ('start', 'stop', 'takeover'…), for its spinner. */
  @observable accessor busy: string | undefined = undefined
  @observable accessor error: string | undefined = undefined
  /**
   * The picture may be out of date: the connection to the server was lost, or
   * the newest picture could not be fetched. Shown, so a frozen screen never
   * looks live.
   */
  @observable accessor reconnecting = false
  @observable accessor controlLive = false
  /** The screen is shown in the large overlay. Only while live. */
  @observable accessor enlarged = false
  @observable accessor videoLive = false
  @observable accessor standardStream = false
  private release?: () => void
  private readonly queue: DesktopInputEvent[] = []
  private sending = false
  private releasePending = false
  private pictureLease?: ReturnType<typeof setInterval>
  private inputTouched = false
  /** The newest picture the topic named. */
  private wanted: DesktopFrameInfo | undefined
  private fetching = false
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  /** Bumped by open and close, so a fetch from an earlier opening is dropped. */
  private opening = 0

  constructor(
    private readonly hub: Pick<SocketHub, 'subscribeTopic'>,
    private readonly act: DesktopAct,
    readonly sessionId: string,
    private readonly fetchFrame: DesktopFetchFrame = async () => null,
    private readonly videoEndpoint?: string,
  ) {}

  get phase(): DesktopPhase {
    return this.state?.state ?? 'loading'
  }

  get takenOver(): boolean {
    return this.state?.takenOver === true
  }

  get videoUrl(): string | undefined {
    return this.state?.streaming === 'video' && !this.standardStream
      ? this.videoEndpoint
      : undefined
  }

  get inputAvailable(): boolean {
    return (
      this.takenOver &&
      this.phase === 'live' &&
      this.controlLive &&
      !this.reconnecting &&
      (!this.videoUrl || this.videoLive)
    )
  }

  @action mediaConnection(live: boolean): void {
    this.videoLive = live
    if (!live) this.releaseInputs()
  }

  @action selectStandardStream(): void {
    this.releaseInputs()
    this.standardStream = true
    this.videoLive = false
    this.watchPictures()
    void this.pull()
  }

  @action retryVideo(): void {
    this.releaseInputs()
    this.standardStream = false
    clearInterval(this.pictureLease)
    this.pictureLease = undefined
    this.frame = undefined
    this.videoLive = false
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
      this.reconnecting = !this.controlLive
    }
  }

  open(): void {
    if (this.release) return
    this.opening += 1
    this.release = this.hub.subscribeTopic('session.desktop', this.sessionId, {
      onState: (state) => this.apply(state),
    })
    this.watchPictures()
  }

  private watchPictures(): void {
    if (
      !this.standardStream ||
      !this.videoEndpoint ||
      !this.release ||
      this.pictureLease !== undefined
    )
      return
    const refresh = () => {
      if (this.state?.streaming === 'video' && this.phase === 'live' && this.controlLive)
        void this.act({ kind: 'watch-pictures' }).catch(() => {})
    }
    refresh()
    this.pictureLease = setInterval(refresh, 3000)
  }

  @action close(): void {
    this.releaseInputs()
    this.release?.()
    this.release = undefined
    this.controlLive = false
    clearInterval(this.pictureLease)
    this.pictureLease = undefined
    this.opening += 1
    this.queue.length = 0
    this.wanted = undefined
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  @action private apply(state: TopicState<DesktopTopicPayload>): void {
    if (state.status === 'unknown') {
      this.controlLive = false
      // The connection was declared lost: what is shown may be stale.
      if (this.state) this.reconnecting = true
      this.queue.length = 0
      return
    }
    if (state.status !== 'value') {
      if (state.status === 'closed') {
        this.controlLive = false
        this.state = { state: 'unavailable', reason: `The desktop is ${state.reason}.` }
        this.clearPicture()
        this.reconnecting = false
      }
      return
    }
    const { frame, ...desktop } = state.value
    this.controlLive = true
    if (!this.fetchFailed()) this.reconnecting = false
    if (!isNewerState(this.state, desktop)) return
    this.state = desktop
    if (!this.takenOver) this.queue.length = 0
    if (desktop.state !== 'live' || !frame) {
      if (desktop.state !== 'live') this.clearPicture()
      return
    }
    this.wanted = frame
    if (this.videoUrl) return
    if (this.frame?.seq === frame.seq) {
      if (frame.cursor && !sameCursor(frame.cursor, this.frame.cursor)) {
        this.frame = { ...this.frame, cursor: frame.cursor }
      }
      return
    }
    void this.pull()
  }

  /** Not live: no picture, and nothing to show enlarged. */
  private clearPicture(): void {
    this.frame = undefined
    this.wanted = undefined
    this.enlarged = false
    this.videoLive = false
    this.queue.length = 0
  }

  /** The person's Enlarge, Shrink, Escape or "Bring it back here". */
  @action enlarge(open: boolean): void {
    this.enlarged = open && this.phase === 'live'
  }

  private fetchFailed(): boolean {
    return this.retryTimer !== undefined
  }

  /**
   * Fetch the newest picture until the one shown is the one the topic named.
   * Numbers are compared for equality only: they start again with a new daemon.
   */
  private async pull(): Promise<void> {
    if (this.videoUrl || this.fetching || this.retryTimer !== undefined) return
    const opening = this.opening
    this.fetching = true
    try {
      while (
        !this.videoUrl &&
        this.opening === opening &&
        this.wanted &&
        this.wanted.seq !== this.frame?.seq
      ) {
        const asked = this.wanted.seq
        const picture = await this.fetchFrame()
        if (this.opening !== opening) return
        if (!picture) break
        this.show(picture)
        // The server answered its newest. Unless the topic named another since,
        // asking again would get the same: the next topic value asks anew.
        if (picture.seq !== asked && this.wanted?.seq === asked) break
      }
      this.settleFetch(false)
    } catch {
      if (this.opening === opening) this.settleFetch(true)
    } finally {
      this.fetching = false
    }
  }

  @action private show(picture: DesktopFramePicture): void {
    if (this.state?.state !== 'live' || this.videoUrl) return
    const cursor = this.wanted?.seq === picture.seq ? this.wanted.cursor : picture.cursor
    this.frame = { ...picture, ...(cursor ? { cursor } : {}) }
  }

  @action private settleFetch(failed: boolean): void {
    if (!failed) {
      this.reconnecting = !this.controlLive
      return
    }
    this.reconnecting = true
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.pull()
    }, FRAME_RETRY_MS)
  }

  @action private settle(
    result: DesktopActionResult | undefined,
    error?: string,
    kind?: 'start' | 'stop' | 'takeover' | 'handback',
  ): void {
    this.busy = undefined
    if (result && isNewerState(this.state, result.desktop)) {
      this.state = result.desktop
      if (!this.takenOver) this.queue.length = 0
      if (result.desktop.state !== 'live') this.clearPicture()
    }
    this.error = error ?? (result && !result.ok ? result.error : undefined)
    // A take over opens the large view once the machine confirms the person
    // has control; in the same change, so the enlarged screen gets the keys.
    if (kind === 'takeover' && result?.ok && this.takenOver && this.phase === 'live') {
      this.enlarged = true
    }
  }

  /** A button's action: one at a time; its answer is the new state. */
  async run(kind: 'start' | 'stop' | 'takeover' | 'handback'): Promise<void> {
    if (this.busy) return
    this.begin(kind)
    const desktopAction: DesktopAction =
      kind === 'takeover'
        ? { kind: 'takeover', on: true }
        : kind === 'handback'
          ? { kind: 'takeover', on: false }
          : { kind }
    try {
      this.settle(await this.act(desktopAction), undefined, kind)
    } catch (error) {
      this.settle(undefined, error instanceof Error ? error.message : String(error))
    }
  }

  @action private begin(kind: string): void {
    this.busy = kind
    this.error = undefined
    // Hand back closes the large view at once, whatever the machine answers.
    if (kind === 'handback' || kind === 'stop') {
      this.queue.length = 0
      this.releasePending = false
      this.inputTouched = false
    }
    if (kind === 'handback') this.enlarged = false
  }

  /** Clear unsent input and release held keys/buttons after the current batch. */
  releaseInputs(): void {
    this.queue.length = 0
    if (!this.takenOver || !this.release || !this.inputTouched) return
    this.inputTouched = false
    this.releasePending = true
    void this.flush()
  }

  /** The person's input while they have taken over. */
  input(event: DesktopInputEvent): void {
    if (!this.inputAvailable || this.busy === 'handback' || this.busy === 'stop') return
    if (this.queue.length >= 192) {
      this.releaseInputs()
      return
    }
    if ((event.type === 'key' || event.type === 'button') && event.down) this.inputTouched = true
    const last = this.queue[this.queue.length - 1]
    if (event.type === 'move' && last?.type === 'move') this.queue[this.queue.length - 1] = event
    else this.queue.push(event)
    void this.flush()
  }

  private async flush(): Promise<void> {
    if (this.sending) return
    this.sending = true
    try {
      while ((this.queue.length > 0 || this.releasePending) && this.release) {
        if (this.releasePending) {
          this.releasePending = false
          try {
            await this.act({ kind: 'release-input' })
          } catch {
            /* the daemon also releases on disconnect */
          }
          continue
        }
        if (!this.inputAvailable) {
          this.queue.length = 0
          break
        }
        const events = this.queue.splice(0, BATCH_MAX)
        try {
          const result = await this.act({ kind: 'input', events })
          if (!result.ok) this.settle(result)
        } catch (error) {
          this.settle(undefined, error instanceof Error ? error.message : String(error))
          this.queue.length = 0
        }
      }
    } finally {
      this.sending = false
    }
  }
}

const sameCursor = (
  a: { x: number; y: number } | undefined,
  b: { x: number; y: number } | undefined,
): boolean => a?.x === b?.x && a?.y === b?.y

/** Screen pixels for a point on an element that shows the whole screen scaled. */
export function screenPoint(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
  screen: { width: number; height: number },
): { x: number; y: number } {
  const x = Math.floor(((clientX - rect.left) / Math.max(1, rect.width)) * screen.width)
  const y = Math.floor(((clientY - rect.top) / Math.max(1, rect.height)) * screen.height)
  return {
    x: Math.min(screen.width - 1, Math.max(0, x)),
    y: Math.min(screen.height - 1, Math.max(0, y)),
  }
}
