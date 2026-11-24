/**
 * THE DESKTOP SECTION'S VIEW MODEL (POD-7526).
 *
 * One per opening of the section. It holds the `session.desktop` topic while
 * open (the daemon samples the screen only while someone holds it), keeps the
 * newest state and frame, and sends the person's actions: start, stop, take
 * over, hand back, and their input while they have taken over.
 *
 * Input is batched: events queue, and one request at a time carries what has
 * queued, with consecutive pointer moves folded into the last one, so a fast
 * mouse never builds a backlog behind a slow link.
 */

import type { SocketHub, TopicState } from '@podium/client-core/socket-transport'
import type {
  DesktopAction,
  DesktopActionResult,
  DesktopInputEvent,
  DesktopState,
  DesktopTopicPayload,
} from '@podium/protocol'
import { action, makeObservable, observable } from 'mobx'

export type DesktopFrame = NonNullable<DesktopTopicPayload['frame']>

export type DesktopAct = (action: DesktopAction) => Promise<DesktopActionResult>

/** What the section shows. `loading`: no word from the machine yet. */
export type DesktopPhase = 'loading' | 'stopped' | 'starting' | 'live' | 'unavailable' | 'failed'

/** Most input events in one request (the server's cap is 64). */
const BATCH_MAX = 48

export class DesktopView {
  state: DesktopState | undefined = undefined
  frame: DesktopFrame | undefined = undefined
  /** The action in flight from a button ('start', 'stop', 'takeover'…), for its spinner. */
  busy: string | undefined = undefined
  error: string | undefined = undefined
  private release?: () => void
  private readonly queue: DesktopInputEvent[] = []
  private sending = false

  constructor(
    private readonly hub: Pick<SocketHub, 'subscribeTopic'>,
    private readonly act: DesktopAct,
    readonly sessionId: string,
  ) {
    makeObservable<DesktopView, 'apply' | 'settle'>(this, {
      state: observable.ref,
      frame: observable.ref,
      busy: observable,
      error: observable,
      apply: action,
      settle: action,
      run: action,
    })
  }

  get phase(): DesktopPhase {
    return this.state?.state ?? 'loading'
  }

  get takenOver(): boolean {
    return this.state?.takenOver === true
  }

  open(): void {
    if (this.release) return
    this.release = this.hub.subscribeTopic('session.desktop', this.sessionId, {
      onState: (state) => this.apply(state),
    })
  }

  close(): void {
    this.release?.()
    this.release = undefined
    this.queue.length = 0
  }

  private apply(state: TopicState<DesktopTopicPayload>): void {
    if (state.status !== 'value') {
      if (state.status === 'closed') {
        this.state = { state: 'unavailable', reason: `The desktop is ${state.reason}.` }
        this.frame = undefined
      }
      return
    }
    const { frame, ...desktop } = state.value
    this.state = desktop
    if (desktop.state !== 'live') this.frame = undefined
    else if (frame && frame.seq !== this.frame?.seq) this.frame = frame
    else if (frame && this.frame && frame.cursor !== this.frame.cursor) this.frame = frame
  }

  private settle(result: DesktopActionResult | undefined, error?: string): void {
    this.busy = undefined
    if (result) {
      this.state = result.desktop
      if (result.desktop.state !== 'live') this.frame = undefined
    }
    this.error = error ?? (result && !result.ok ? result.error : undefined)
  }

  /** A button's action: one at a time; its answer is the new state. */
  async run(kind: 'start' | 'stop' | 'takeover' | 'handback'): Promise<void> {
    if (this.busy) return
    this.busy = kind
    this.error = undefined
    const desktopAction: DesktopAction =
      kind === 'takeover'
        ? { kind: 'takeover', on: true }
        : kind === 'handback'
          ? { kind: 'takeover', on: false }
          : { kind }
    try {
      this.settle(await this.act(desktopAction))
    } catch (error) {
      this.settle(undefined, error instanceof Error ? error.message : String(error))
    }
  }

  /** The person's input while they have taken over. */
  input(event: DesktopInputEvent): void {
    if (!this.takenOver) return
    const last = this.queue[this.queue.length - 1]
    if (event.type === 'move' && last?.type === 'move') this.queue[this.queue.length - 1] = event
    else this.queue.push(event)
    void this.flush()
  }

  private async flush(): Promise<void> {
    if (this.sending) return
    this.sending = true
    try {
      while (this.queue.length > 0 && this.release) {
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
