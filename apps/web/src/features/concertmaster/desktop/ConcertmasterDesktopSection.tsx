/**
 * A CONCERTMASTER'S DESKTOP, LIVE (POD-7526).
 *
 * The section the Concertmaster tab shows for a session's desktop: the screen
 * as its agent sees it, refreshed as it changes, and a "Take over" mode in
 * which the person's own pointer and keys go to the desktop (the agent's are
 * refused meanwhile). Every state says what it is: not started, starting,
 * live, unavailable on this machine (with the reason), failed.
 *
 * Mounted by the dock's Concertmaster tab, under the dock's own "Desktop"
 * heading (this draws the body only); it reaches the socket hub and the request
 * client itself.
 */

import { useRequestClient, useSocketHub } from '@podium/client-core/react'
import type { MobxPool } from '@podium/client-graph/pool'
import type { SessionId } from '@podium/model/browser'
import type { DesktopInputEvent, SyncSubmitTransport } from '@podium/protocol'
import { observer } from 'mobx-react-lite'
import {
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent,
} from 'react'
import type { Trpc } from '@/app/trpc'
import { Button } from '@/components/ui/button'
import { type DesktopFrame, DesktopView, screenPoint } from './desktop-view'

export interface ConcertmasterDesktopSectionProps {
  /** The pool and sync transport the dock's sections share; the desktop needs
   *  neither today (its screen is a topic, its actions `desktop.act`), and takes
   *  them so every dock section mounts alike. */
  readonly pool: MobxPool
  readonly transport: SyncSubmitTransport
  /** The Concertmaster session whose desktop this shows. */
  readonly sessionId: SessionId
}

const DEFAULT_SIZE = { width: 1280, height: 800 }

/** The PNG of a frame as an image the canvas can draw. */
async function decodeFrame(frame: DesktopFrame): Promise<ImageBitmap> {
  const binary = atob(frame.png)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
}

/** Draws each new frame; decodes one at a time and skips to the newest. */
function useFrameCanvas(frame: DesktopFrame | undefined) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const latest = useRef<DesktopFrame | undefined>(undefined)
  const drawn = useRef<number | undefined>(undefined)
  const decoding = useRef(false)
  const [painted, setPainted] = useState(false)

  const pump = useCallback(async () => {
    if (decoding.current) return
    decoding.current = true
    try {
      while (latest.current && latest.current.seq !== drawn.current) {
        const next = latest.current
        const bitmap = await decodeFrame(next)
        const canvas = canvasRef.current
        if (canvas) {
          if (canvas.width !== next.width) canvas.width = next.width
          if (canvas.height !== next.height) canvas.height = next.height
          canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
          setPainted(true)
        }
        bitmap.close()
        drawn.current = next.seq
      }
    } catch {
      // A frame that does not decode is skipped; the next one replaces it.
    } finally {
      decoding.current = false
    }
  }, [])

  useEffect(() => {
    latest.current = frame
    if (!frame) {
      drawn.current = undefined
      setPainted(false)
      return
    }
    void pump()
  }, [frame, pump])

  return { canvasRef, painted }
}

/** The X button for a browser mouse button (0 left, 1 middle, 2 right). */
const xButton = (button: number): number => (button === 1 ? 2 : button === 2 ? 3 : 1)

const StatusDot = ({ tone }: { tone: 'live' | 'busy' | 'idle' | 'bad' }): JSX.Element => (
  <span
    aria-hidden
    className={
      tone === 'live'
        ? 'size-1.5 rounded-full bg-emerald-500'
        : tone === 'busy'
          ? 'size-1.5 animate-pulse rounded-full bg-amber-500'
          : tone === 'bad'
            ? 'size-1.5 rounded-full bg-destructive'
            : 'size-1.5 rounded-full bg-text-faint'
    }
  />
)

export const ConcertmasterDesktopSection = observer(function ConcertmasterDesktopSection({
  sessionId,
}: ConcertmasterDesktopSectionProps): JSX.Element {
  const hub = useSocketHub()
  const trpc = useRequestClient<Trpc>()
  const view = useMemo(
    () =>
      new DesktopView(
        hub,
        async (action) => await trpc.desktop.act.mutate({ sessionId, action }),
        sessionId,
      ),
    [hub, trpc, sessionId],
  )
  useEffect(() => {
    view.open()
    return () => view.close()
  }, [view])

  const { canvasRef, painted } = useFrameCanvas(view.frame)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const phase = view.phase
  const state = view.state
  const takenOver = view.takenOver
  const size =
    view.frame ??
    (state?.width && state.height ? { width: state.width, height: state.height } : DEFAULT_SIZE)

  // Take over puts the keyboard on the screen.
  useEffect(() => {
    if (takenOver) surfaceRef.current?.focus()
  }, [takenOver])

  const point = useCallback(
    (event: { clientX: number; clientY: number }) => {
      const rect = surfaceRef.current?.getBoundingClientRect()
      return rect ? screenPoint(rect, event.clientX, event.clientY, size) : undefined
    },
    [size],
  )
  const send = useCallback((event: DesktopInputEvent) => view.input(event), [view])
  const lastMove = useRef(0)
  const onMouseMove = (event: MouseEvent) => {
    if (!takenOver) return
    const now = performance.now()
    if (now - lastMove.current < 33) return
    lastMove.current = now
    const at = point(event)
    if (at) send({ type: 'move', ...at })
  }
  const onMouseButton = (event: MouseEvent, down: boolean) => {
    if (!takenOver) return
    event.preventDefault()
    if (down) surfaceRef.current?.focus()
    const at = point(event)
    if (at) send({ type: 'button', ...at, button: xButton(event.button), down })
  }
  const onWheel = (event: WheelEvent) => {
    if (!takenOver) return
    const at = point(event)
    if (!at) return
    const notch = (delta: number) =>
      delta === 0 ? 0 : Math.max(-5, Math.min(5, Math.round(delta / 60) || Math.sign(delta)))
    send({ type: 'wheel', ...at, dx: notch(event.deltaX), dy: notch(event.deltaY) })
  }
  const onKey = (event: KeyboardEvent, down: boolean) => {
    if (!takenOver) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat && !down) return
    send({ type: 'key', key: event.key, down })
  }

  const busy = view.busy
  const live = phase === 'live'
  const tone =
    phase === 'live'
      ? 'live'
      : phase === 'starting' || busy === 'start'
        ? 'busy'
        : phase === 'failed' || phase === 'unavailable'
          ? 'bad'
          : 'idle'
  const label =
    phase === 'live'
      ? takenOver
        ? 'You have control'
        : 'Live'
      : phase === 'starting' || busy === 'start'
        ? 'Starting…'
        : phase === 'unavailable'
          ? 'Not available on this machine'
          : phase === 'failed'
            ? 'Stopped with an error'
            : phase === 'loading'
              ? 'Connecting…'
              : 'Not started'

  return (
    <section className="flex flex-col gap-2" data-testid="concertmaster-desktop" data-phase={phase}>
      <div className="flex items-center gap-2 text-[11.5px]">
        <StatusDot tone={tone} />
        <span className="text-text-dim" data-testid="concertmaster-desktop-status">
          {label}
        </span>
        <span className="flex-1" />
        {live && !takenOver && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== undefined}
            onClick={() => void view.run('takeover')}
            data-testid="concertmaster-desktop-takeover"
          >
            Take over
          </Button>
        )}
        {live && takenOver && (
          <Button
            size="xs"
            disabled={busy !== undefined}
            onClick={() => void view.run('handback')}
            data-testid="concertmaster-desktop-handback"
          >
            Hand back
          </Button>
        )}
        {live && (
          <Button
            size="xs"
            variant="ghost"
            disabled={busy !== undefined}
            onClick={() => void view.run('stop')}
            data-testid="concertmaster-desktop-stop"
          >
            Stop
          </Button>
        )}
      </div>

      {live ? (
        <div
          ref={surfaceRef}
          role="application"
          aria-label={takenOver ? 'Desktop: your keys and clicks go to it' : 'Desktop, live view'}
          tabIndex={takenOver ? 0 : -1}
          className={`relative overflow-hidden rounded-md border bg-[#2b3340] outline-none ${
            takenOver
              ? 'cursor-default border-primary ring-2 ring-primary/40'
              : 'border-hairline-soft'
          }`}
          style={{ aspectRatio: `${size.width} / ${size.height}` }}
          onMouseMove={onMouseMove}
          onMouseDown={(event) => onMouseButton(event, true)}
          onMouseUp={(event) => onMouseButton(event, false)}
          onContextMenu={(event) => takenOver && event.preventDefault()}
          onWheel={onWheel}
          onKeyDown={(event) => onKey(event, true)}
          onKeyUp={(event) => onKey(event, false)}
          data-testid="concertmaster-desktop-screen"
        >
          <canvas ref={canvasRef} className="block size-full" />
          {!painted && (
            <div className="absolute inset-0 grid place-items-center text-[12px] text-white/70">
              Waiting for the first frame…
            </div>
          )}
          {!takenOver && view.frame?.cursor && (
            <svg
              viewBox="0 0 12 18"
              className="pointer-events-none absolute h-[18px] w-3 drop-shadow"
              style={{
                left: `${(view.frame.cursor.x / size.width) * 100}%`,
                top: `${(view.frame.cursor.y / size.height) * 100}%`,
              }}
            >
              <title>Agent pointer</title>
              <path
                d="M0 0 L0 14 L4 10 L7 17 L9 16 L6 9 L11 9 Z"
                fill="white"
                stroke="black"
                strokeWidth="1"
              />
            </svg>
          )}
        </div>
      ) : (
        <div
          className="flex flex-col items-start gap-2 rounded-md border border-dashed border-hairline-soft px-3 py-3 text-[12px] leading-[1.5] text-muted-foreground"
          data-testid="concertmaster-desktop-empty"
        >
          {phase === 'unavailable' ? (
            <p>{state?.reason ?? 'This machine cannot run a desktop.'}</p>
          ) : phase === 'failed' ? (
            <>
              <p>{state?.reason ?? 'The desktop stopped.'}</p>
              <Button
                size="xs"
                variant="outline"
                disabled={busy !== undefined}
                onClick={() => void view.run('start')}
              >
                Start again
              </Button>
            </>
          ) : phase === 'starting' || busy === 'start' ? (
            <p>Starting the desktop…</p>
          ) : phase === 'loading' ? (
            <p>Connecting to the session's machine…</p>
          ) : (
            <>
              <p>
                No desktop yet. It starts when the agent needs a screen (a browser, an app), or
                start it now to watch and work on it together.
              </p>
              <Button
                size="xs"
                variant="outline"
                disabled={busy !== undefined}
                onClick={() => void view.run('start')}
                data-testid="concertmaster-desktop-start"
              >
                Start desktop
              </Button>
            </>
          )}
        </div>
      )}

      {takenOver && (
        <p className="text-[11.5px] text-text-dim">
          Your clicks and keys go to the desktop; the agent waits until you hand it back.
        </p>
      )}
      {view.error && (
        <p className="text-[11.5px] text-destructive" role="alert">
          {view.error}
        </p>
      )}
    </section>
  )
})
