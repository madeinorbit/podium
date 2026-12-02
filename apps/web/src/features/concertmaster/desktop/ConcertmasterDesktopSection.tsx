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
  type PointerEvent,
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
import { DesktopKeyboard } from './DesktopKeyboard'
import { DesktopVideo } from './DesktopVideo'
import { desktopVideoUrl } from './desktop-video-url'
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
        desktopVideoUrl(hub.url, sessionId),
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
  const videoUrl = view.videoUrl
  const { canvasRef, painted } = useFrameCanvas(videoUrl ? undefined : view.frame)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const pointers = useRef(new Map<number, { clientX: number; clientY: number }>())
  const gesture = useRef(false)
  const wheelRemainder = useRef({ x: 0, y: 0 })
  const [actualSize, setActualSize] = useState(false)
  const phase = view.phase
  const state = view.state
  const takenOver = view.takenOver
  const inputAvailable = view.inputAvailable
  const mediaConnection = useCallback((live: boolean) => view.mediaConnection(live), [view])
  useEffect(() => {
    if (!inputAvailable) {
      pointers.current.clear()
      gesture.current = false
    }
  }, [inputAvailable])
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

  useEffect(() => {
    const release = () => {
      pointers.current.clear()
      gesture.current = false
      view.releaseInputs()
    }
    const hidden = () => {
      if (document.hidden) release()
    }
    window.addEventListener('blur', release)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener('blur', release)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [view])

  // React's delegated wheel listener is passive. Prevent page scrolling only
  // over the controlled desktop, with a non-passive listener on that surface.
  // biome-ignore lint/correctness/useExhaustiveDependencies: phase and enlargement replace the surface DOM node
  useEffect(() => {
    const surface = surfaceRef.current
    const prevent = (event: globalThis.WheelEvent) => {
      if (view.inputAvailable) event.preventDefault()
    }
    surface?.addEventListener('wheel', prevent, { passive: false })
    return () => surface?.removeEventListener('wheel', prevent)
  }, [view, expanded, phase])

  const point = useCallback(
    (event: { clientX: number; clientY: number }) => {
      const surface = surfaceRef.current
      if (!surface) return undefined
      const rect = surface.getBoundingClientRect()
      return screenPoint(
        {
          left: rect.left + surface.clientLeft,
          top: rect.top + surface.clientTop,
          width: surface.clientWidth,
          height: surface.clientHeight,
        },
        event.clientX,
        event.clientY,
        size,
      )
    },
    [size],
  )
  const send = useCallback((event: DesktopInputEvent) => view.input(event), [view])
  const lastMove = useRef(0)
  const touchCenter = () => {
    const values = [...pointers.current.values()]
    return {
      clientX: values.reduce((n, p) => n + p.clientX, 0) / values.length,
      clientY: values.reduce((n, p) => n + p.clientY, 0) / values.length,
    }
  }
  const onPointerMove = (event: PointerEvent) => {
    if (!inputAvailable) return
    if (pointers.current.size >= 2 && pointers.current.has(event.pointerId)) {
      const before = touchCenter()
      pointers.current.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY })
      const after = touchCenter()
      const dx = before.clientX - after.clientX,
        dy = before.clientY - after.clientY
      if (actualSize && viewportRef.current) {
        viewportRef.current.scrollLeft += dx
        viewportRef.current.scrollTop += dy
      } else {
        const at = point(after)
        wheelRemainder.current.x += dx
        wheelRemainder.current.y += dy
        const x = Math.max(-3, Math.min(3, Math.trunc(wheelRemainder.current.x / 12)))
        const y = Math.max(-3, Math.min(3, Math.trunc(wheelRemainder.current.y / 12)))
        wheelRemainder.current.x -= x * 12
        wheelRemainder.current.y -= y * 12
        if (at && (x || y)) send({ type: 'wheel', ...at, dx: x, dy: y })
      }
      return
    }
    if (gesture.current) return
    if (pointers.current.has(event.pointerId))
      pointers.current.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY })
    const now = performance.now()
    if (now - lastMove.current < 16) return
    lastMove.current = now
    const at = point(event)
    if (at) send({ type: 'move', ...at })
  }
  const onPointerButton = (event: PointerEvent, down: boolean) => {
    if (!inputAvailable || (event.target as Element).closest('button')) return
    event.preventDefault()
    if (down) {
      surfaceRef.current?.focus({ preventScroll: true })
      event.currentTarget.setPointerCapture?.(event.pointerId)
      pointers.current.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY })
      if (pointers.current.size > 1) {
        gesture.current = true
        wheelRemainder.current = { x: 0, y: 0 }
        view.releaseInputs()
        return
      }
    } else {
      pointers.current.delete(event.pointerId)
      if (gesture.current) {
        if (pointers.current.size === 0) gesture.current = false
        return
      }
    }
    const at = point(event)
    if (at) send({ type: 'button', ...at, button: xButton(event.button), down })
  }
  const onWheel = (event: WheelEvent) => {
    if (!inputAvailable) return
    const at = point(event)
    if (!at) return
    const notch = (delta: number) =>
      delta === 0 ? 0 : Math.max(-5, Math.min(5, Math.round(delta / 60) || Math.sign(delta)))
    send({ type: 'wheel', ...at, dx: notch(event.deltaX), dy: notch(event.deltaY) })
  }
  const onKey = (event: KeyboardEvent, down: boolean) => {
    if (!inputAvailable) return
    if ((event.target as Element).closest('button')) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat && !down) return
    send({ type: 'key', key: event.key, down })
  }

  const busy = view.busy
  const live = phase === 'live'
  // The picture may be out of date: say so rather than look live (POD-7702).
  const stale =
    live && (!view.controlLive || view.reconnecting || (videoUrl !== undefined && !view.videoLive))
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
        : view.standardStream || state?.streaming === 'pictures'
          ? 'Live · standard stream'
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
    <div className="flex flex-wrap items-center gap-2 text-[11.5px] [@media(pointer:coarse)]:[&_button]:min-h-10">
      <div className="flex items-center gap-2 max-sm:basis-full">
        <StatusDot tone={tone} />
        <span className="text-text-dim" data-testid="concertmaster-desktop-status">
          {label}
        </span>
      </div>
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
        <Button size="xs" variant="ghost" onClick={() => setActualSize((value) => !value)}>
          {actualSize ? 'Fit' : '100%'}
        </Button>
      )}
      {live && view.standardStream && state?.streaming === 'video' && (
        <Button size="xs" variant="ghost" onClick={() => view.retryVideo()}>
          Retry video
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
      ref={viewportRef}
      data-testid="concertmaster-desktop-viewport"
      className="overflow-auto rounded-md"
      style={{ maxHeight: expanded ? 'calc(100dvh - 180px)' : 420 }}
    >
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
        style={{
          aspectRatio: `${size.width} / ${size.height}`,
          width: actualSize ? size.width + 2 : '100%',
          height: actualSize ? size.height + 2 : undefined,
          touchAction: takenOver ? 'none' : 'auto',
        }}
        onPointerMove={onPointerMove}
        onPointerDown={(event) => onPointerButton(event, true)}
        onPointerUp={(event) => onPointerButton(event, false)}
        onPointerCancel={() => {
          pointers.current.clear()
          gesture.current = false
          view.releaseInputs()
        }}
        onLostPointerCapture={(event) => {
          if (pointers.current.delete(event.pointerId)) view.releaseInputs()
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            view.releaseInputs()
        }}
        onContextMenu={(event) => takenOver && event.preventDefault()}
        onWheel={onWheel}
        onKeyDown={(event) => onKey(event, true)}
        onKeyUp={(event) => onKey(event, false)}
        data-testid="concertmaster-desktop-screen"
      >
        {videoUrl ? (
          <DesktopVideo
            key={videoUrl}
            url={videoUrl}
            onConnectionChange={mediaConnection}
            onFallback={() => view.selectStandardStream()}
          />
        ) : (
          <canvas ref={canvasRef} className="block size-full" />
        )}
        {!videoUrl && !painted && (
          <div className="absolute inset-0 grid place-items-center text-[12px] text-white/70">
            {stale ? 'Reconnecting…' : 'Waiting for the first frame…'}
          </div>
        )}
        {!videoUrl && painted && stale && (
          <div
            className="pointer-events-none absolute inset-x-0 top-0 bg-black/60 px-2 py-1 text-[11px] text-white/85"
            data-testid="concertmaster-desktop-stale"
          >
            Reconnecting. This picture may be out of date.
          </div>
        )}
        {!videoUrl && !takenOver && view.frame?.cursor && (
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
    </div>
  )
  const keyboard = takenOver && (
    <DesktopKeyboard
      onText={(text) => send({ type: 'text', text })}
      onKey={(key) => {
        send({ type: 'key', key, down: true })
        send({ type: 'key', key, down: false })
      }}
    />
  )
  const takenOverNote = takenOver && (
    <p className="text-[11.5px] text-text-dim">
      Your clicks and keys go to the desktop; the agent waits. Two fingers{' '}
      {actualSize ? 'pan the view' : 'scroll'}.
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
          {keyboard}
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
            className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/70 p-2 sm:p-6"
            data-testid="concertmaster-desktop-overlay"
          >
            <div
              className="flex w-full flex-col gap-2 rounded-lg border border-hairline-soft bg-background p-3 shadow-xl"
              style={{
                maxWidth: `min(1280px, calc((100dvh - 180px) * ${size.width / size.height}))`,
              }}
            >
              {controls}
              {screen}
              {takenOverNote}
              {keyboard}
            </div>
          </div>,
          document.body,
        )}
    </section>
  )
})
