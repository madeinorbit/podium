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
 * client itself. `ConcertmasterDesktopBody` draws a given view, for tests and
 * the layout harness.
 *
 * Take over opens the large view and Hand back closes it (POD-7724); the view
 * model decides, see `DesktopView`.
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
import { createPortal } from 'react-dom'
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

/**
 * Draws each new frame; decodes one at a time and skips to the newest. The
 * last picture is kept, so a canvas mounted later (the enlarged view) shows the
 * screen at once instead of waiting for it to change.
 */
function useFrameCanvas(frame: DesktopFrame | undefined) {
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const latest = useRef<DesktopFrame | undefined>(undefined)
  const drawn = useRef<number | undefined>(undefined)
  const picture = useRef<ImageBitmap | undefined>(undefined)
  const decoding = useRef(false)
  const [painted, setPainted] = useState(false)

  const paint = useCallback(() => {
    const target = canvas.current
    const bitmap = picture.current
    if (!target || !bitmap) return
    if (target.width !== bitmap.width) target.width = bitmap.width
    if (target.height !== bitmap.height) target.height = bitmap.height
    target.getContext('2d')?.drawImage(bitmap, 0, 0)
    setPainted(true)
  }, [])

  const canvasRef = useCallback(
    (element: HTMLCanvasElement | null) => {
      canvas.current = element
      if (element) paint()
    },
    [paint],
  )

  const pump = useCallback(async () => {
    if (decoding.current) return
    decoding.current = true
    try {
      while (latest.current && latest.current.seq !== drawn.current) {
        const next = latest.current
        const bitmap = await decodeFrame(next)
        picture.current?.close()
        picture.current = bitmap
        drawn.current = next.seq
        paint()
      }
    } catch {
      // A frame that does not decode is skipped; the next one replaces it.
    } finally {
      decoding.current = false
    }
  }, [paint])

  useEffect(() => {
    latest.current = frame
    if (!frame) {
      drawn.current = undefined
      picture.current?.close()
      picture.current = undefined
      setPainted(false)
      return
    }
    void pump()
  }, [frame, pump])

  useEffect(() => () => picture.current?.close(), [])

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
        async () => await trpc.desktop.frame.mutate({ sessionId }),
      ),
    [hub, trpc, sessionId],
  )
  useEffect(() => {
    view.open()
    return () => view.close()
  }, [view])
  return <ConcertmasterDesktopBody view={view} />
})

/** The section for an opened view. */
export const ConcertmasterDesktopBody = observer(function ConcertmasterDesktopBody({
  view,
}: {
  readonly view: DesktopView
}): JSX.Element {
  const { canvasRef, painted } = useFrameCanvas(view.frame)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const phase = view.phase
  const state = view.state
  const takenOver = view.takenOver
  const size =
    view.frame ??
    (state?.width && state.height ? { width: state.width, height: state.height } : DEFAULT_SIZE)

  // Enlarged: the same screen in a large overlay, for working on it. Take over
  // opens it, Hand back closes it.
  const expanded = view.enlarged
  useEffect(() => {
    if (!expanded || takenOver) return
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') view.enlarge(false)
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [view, expanded, takenOver])

  // Take over puts the keyboard on the screen, and keeps it there when the
  // screen moves between the section and the large view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: enlarging or shrinking mounts the screen anew
  useEffect(() => {
    if (takenOver) surfaceRef.current?.focus()
  }, [takenOver, expanded])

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
  // The picture may be out of date: say so rather than look live (POD-7702).
  const stale = live && view.reconnecting
  const tone = stale
    ? 'busy'
    : phase === 'live'
      ? 'live'
      : phase === 'starting' || busy === 'start'
        ? 'busy'
        : phase === 'failed' || phase === 'unavailable'
          ? 'bad'
          : 'idle'
  const label = stale
    ? takenOver
      ? 'You have control · reconnecting…'
      : 'Reconnecting…'
    : phase === 'live'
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

  const controls = (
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
          onClick={() => view.enlarge(!expanded)}
          data-testid="concertmaster-desktop-expand"
        >
          {expanded ? 'Shrink' : 'Enlarge'}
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
  )
  const screen = (
    <div
      ref={surfaceRef}
      role="application"
      aria-label={takenOver ? 'Desktop: your keys and clicks go to it' : 'Desktop, live view'}
      tabIndex={takenOver ? 0 : -1}
      className={`relative overflow-hidden rounded-md border bg-[#2b3340] outline-none ${
        takenOver ? 'cursor-default border-primary ring-2 ring-primary/40' : 'border-hairline-soft'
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
          {stale ? 'Reconnecting…' : 'Waiting for the first frame…'}
        </div>
      )}
      {painted && stale && (
        <div
          className="pointer-events-none absolute inset-x-0 top-0 bg-black/60 px-2 py-1 text-[11px] text-white/85"
          data-testid="concertmaster-desktop-stale"
        >
          Reconnecting. This picture may be out of date.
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
  )
  const takenOverNote = takenOver && (
    <p className="text-[11.5px] text-text-dim">
      Your clicks and keys go to the desktop; the agent waits until you hand it back.
    </p>
  )

  return (
    <section className="flex flex-col gap-2" data-testid="concertmaster-desktop" data-phase={phase}>
      {live && expanded ? (
        <p className="text-[12px] leading-[1.5] text-muted-foreground">
          The desktop is shown enlarged.{' '}
          <button
            type="button"
            data-pressable
            className="text-foreground underline underline-offset-2"
            onClick={() => view.enlarge(false)}
          >
            Bring it back here
          </button>
        </p>
      ) : (
        <>
          {controls}
          {live ? (
            screen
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
          {takenOverNote}
        </>
      )}
      {view.error && (
        <p className="text-[11.5px] text-destructive" role="alert">
          {view.error}
        </p>
      )}
      {live &&
        expanded &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6"
            data-testid="concertmaster-desktop-overlay"
          >
            <div
              className="flex w-full flex-col gap-2 rounded-lg border border-hairline-soft bg-background p-3 shadow-xl"
              style={{
                maxWidth: `min(1280px, calc((100vh - 140px) * ${size.width / size.height}))`,
              }}
            >
              {controls}
              {screen}
              {takenOverNote}
            </div>
          </div>,
          document.body,
        )}
    </section>
  )
})
