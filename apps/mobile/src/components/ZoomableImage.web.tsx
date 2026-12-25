import { createElement, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { type ImageSourcePropType, StyleSheet, Text, View } from 'react-native'
import { useReduceMotion } from '../hooks/useReduceMotion'
import { color, font, leading, sans, space } from '../theme/theme'
import { DOUBLE_TAP_ZOOM, fitSize, isZoomed, maxZoomFor, type Size } from './image-zoom'

export * from './image-zoom'

/** Two taps this close in time and place are one double tap. */
const TAP_MS = 300
const TAP_PX = 30
/** A finger that travels further than this is a drag, not a tap. */
const TAP_TRAVEL = 10
/** How far a pinch may pass a limit before the picture springs back. */
const OVER = 1.25

interface View2D {
  scale: number
  /** The picture's centre, from the box's centre. */
  x: number
  y: number
}
const FIT: View2D = { scale: 1, x: 0, y: 0 }

const clamp = (value: number, limit: number) => Math.min(limit, Math.max(-limit, value))

/** Keeps the picture over the box: no gap opens at an edge it could cover. */
export function settle(view: View2D, fitted: Size, box: Size, maxZoom: number): View2D {
  const scale = Math.min(maxZoom, Math.max(1, view.scale))
  return {
    scale,
    x: clamp(view.x, Math.max(0, (fitted.width * scale - box.width) / 2)),
    y: clamp(view.y, Math.max(0, (fitted.height * scale - box.height) / 2)),
  }
}

/** Zooms so the point under the fingers (from the box's centre) stays there. */
export function zoomAbout(view: View2D, scale: number, point: { x: number; y: number }): View2D {
  const ratio = scale / view.scale
  return {
    scale,
    x: point.x - (point.x - view.x) * ratio,
    y: point.y - (point.y - view.y) * ratio,
  }
}

/**
 * A full-screen image in the browser: pinch, double tap to zoom in at the tap
 * and again back to fit, drag while zoomed. react-native-web's scroll view has
 * no zoom, so the native view's gestures did nothing here.
 *
 * At fit one finger is left to the page, for the pager and the pull to close
 * around it; `onZoomChange` tells the owner to hold those still.
 */
export function ZoomableImage({
  source,
  label,
  onZoomChange,
  onError,
}: {
  source: ImageSourcePropType
  label: string
  onZoomChange?: (zoomed: boolean) => void
  onError?: () => void
}) {
  const uri = (source as { uri?: string } | null)?.uri ?? ''
  const reduceMotion = useReduceMotion()
  const frame = useRef<HTMLDivElement | null>(null)
  const picture = useRef<HTMLImageElement | null>(null)
  const [box, setBox] = useState<Size | null>(null)
  const [natural, setNatural] = useState<Size | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [zoomed, setZoomed] = useState(false)
  const view = useRef<View2D>(FIT)
  const fitted = box ? fitSize(natural, box) : null
  const limits = useRef({ box, fitted, maxZoom: 4 })
  limits.current = {
    box,
    fitted,
    maxZoom: fitted ? maxZoomFor(natural, fitted, globalThis.devicePixelRatio || 1) : 4,
  }
  const report = useRef(onZoomChange)
  report.current = onZoomChange
  const wasZoomed = useRef(false)

  const paint = useCallback(
    (next: View2D, glide: boolean) => {
      view.current = next
      const element = picture.current
      if (element) {
        element.style.transition = glide && !reduceMotion ? 'transform 200ms ease-out' : 'none'
        element.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`
      }
      const now = isZoomed(next.scale)
      if (now === wasZoomed.current) return
      wasZoomed.current = now
      setZoomed(now)
      report.current?.(now)
    },
    [reduceMotion],
  )
  const rest = useCallback(
    (next: View2D) => {
      const { box, fitted, maxZoom } = limits.current
      paint(box && fitted ? settle(next, fitted, box, maxZoom) : FIT, true)
    },
    [paint],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: another picture starts at fit
  useEffect(() => {
    setState('loading')
    setNatural(null)
    paint(FIT, false)
  }, [uri])

  useLayoutEffect(() => {
    const element = frame.current
    if (!element) return
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element
      if (width > 0 && height > 0)
        setBox((now) => (now?.width === width && now.height === height ? now : { width, height }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      measure()
      // A turned phone has other edges.
      rest(view.current)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [rest])

  useEffect(() => {
    const element = frame.current
    if (!element) return
    const at = (clientX: number, clientY: number) => {
      const bounds = element.getBoundingClientRect()
      return {
        x: clientX - bounds.left - bounds.width / 2,
        y: clientY - bounds.top - bounds.height / 2,
      }
    }
    const toggle = (point: { x: number; y: number }) =>
      rest(isZoomed(view.current.scale) ? FIT : zoomAbout(view.current, DOUBLE_TAP_ZOOM, point))
    const middle = (touches: TouchList) => {
      const [a, b] = [touches[0] as Touch, touches[1] as Touch]
      return {
        point: at((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2),
        spread: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
      }
    }
    let pinch: { from: View2D; spread: number; point: { x: number; y: number } } | null = null
    let drag: { from: View2D; x: number; y: number } | null = null
    let travel = 0
    let lastTap: { at: number; x: number; y: number } | null = null
    let lastTouchAt = 0

    const start = (event: TouchEvent) => {
      lastTouchAt = Date.now()
      if (event.touches.length === 2) {
        const { point, spread } = middle(event.touches)
        pinch = { from: view.current, spread, point }
        drag = null
        travel = TAP_TRAVEL + 1
      } else if (event.touches.length === 1) {
        const touch = event.touches[0] as Touch
        drag = { from: view.current, x: touch.clientX, y: touch.clientY }
        travel = 0
      }
    }
    const move = (event: TouchEvent) => {
      if (pinch && event.touches.length === 2) {
        event.preventDefault()
        const { point, spread } = middle(event.touches)
        const wanted = pinch.from.scale * (spread / pinch.spread)
        const scale = Math.min(limits.current.maxZoom * OVER, Math.max(1 / OVER, wanted))
        const about = zoomAbout(pinch.from, scale, pinch.point)
        paint(
          {
            scale,
            x: about.x + point.x - pinch.point.x,
            y: about.y + point.y - pinch.point.y,
          },
          false,
        )
        return
      }
      if (!drag || event.touches.length !== 1) return
      const touch = event.touches[0] as Touch
      const dx = touch.clientX - drag.x
      const dy = touch.clientY - drag.y
      travel = Math.max(travel, Math.hypot(dx, dy))
      if (!isZoomed(view.current.scale)) return
      event.preventDefault()
      const { box, fitted, maxZoom } = limits.current
      const next = { scale: drag.from.scale, x: drag.from.x + dx, y: drag.from.y + dy }
      paint(box && fitted ? settle(next, fitted, box, maxZoom) : next, false)
    }
    const end = (event: TouchEvent) => {
      lastTouchAt = Date.now()
      if (pinch) {
        pinch = null
        rest(view.current)
        const left = event.touches[0]
        drag = left ? { from: view.current, x: left.clientX, y: left.clientY } : null
        return
      }
      if (!drag || travel > TAP_TRAVEL || event.touches.length > 0) return
      const tap = { at: Date.now(), x: drag.x, y: drag.y }
      drag = null
      if (
        lastTap &&
        tap.at - lastTap.at < TAP_MS &&
        Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < TAP_PX
      ) {
        lastTap = null
        // Keeps the browser from zooming the page on the same two taps.
        event.preventDefault()
        toggle(at(tap.x, tap.y))
      } else lastTap = tap
    }

    // A mouse or trackpad: double click, drag, and pinch (a wheel with Ctrl).
    let held: { from: View2D; x: number; y: number } | null = null
    const doubleClick = (event: MouseEvent) => {
      if (Date.now() - lastTouchAt > 1_000) toggle(at(event.clientX, event.clientY))
    }
    const mouseDown = (event: MouseEvent) => {
      if (Date.now() - lastTouchAt < 1_000 || !isZoomed(view.current.scale)) return
      event.preventDefault()
      held = { from: view.current, x: event.clientX, y: event.clientY }
    }
    const mouseMove = (event: MouseEvent) => {
      if (!held) return
      const { box, fitted, maxZoom } = limits.current
      if (!box || !fitted) return
      const next = {
        scale: held.from.scale,
        x: held.from.x + event.clientX - held.x,
        y: held.from.y + event.clientY - held.y,
      }
      paint(settle(next, fitted, box, maxZoom), false)
    }
    const mouseUp = () => {
      held = null
    }
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      const { box, fitted, maxZoom } = limits.current
      if (!box || !fitted) return
      const scale = view.current.scale * Math.exp(-event.deltaY / 200)
      const next = zoomAbout(view.current, scale, at(event.clientX, event.clientY))
      paint(settle(next, fitted, box, maxZoom), false)
    }

    element.addEventListener('touchstart', start, { passive: true })
    element.addEventListener('touchmove', move, { passive: false })
    element.addEventListener('touchend', end, { passive: false })
    element.addEventListener('touchcancel', end, { passive: false })
    element.addEventListener('dblclick', doubleClick)
    element.addEventListener('mousedown', mouseDown)
    element.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('mousemove', mouseMove)
    window.addEventListener('mouseup', mouseUp)
    return () => {
      element.removeEventListener('touchstart', start)
      element.removeEventListener('touchmove', move)
      element.removeEventListener('touchend', end)
      element.removeEventListener('touchcancel', end)
      element.removeEventListener('dblclick', doubleClick)
      element.removeEventListener('mousedown', mouseDown)
      element.removeEventListener('wheel', wheel)
      window.removeEventListener('mousemove', mouseMove)
      window.removeEventListener('mouseup', mouseUp)
    }
  }, [paint, rest])

  return (
    <View style={styles.fill} testID="artifact-zoom">
      <div
        ref={frame}
        data-testid="artifact-zoom-frame"
        style={{
          position: 'absolute',
          inset: 0,
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          // At fit one finger scrolls what is around; never the browser's own zoom.
          touchAction: zoomed ? 'none' : 'pan-x pan-y',
          cursor: zoomed ? 'grab' : 'zoom-in',
        }}
      >
        {state !== 'failed' && uri
          ? createElement('img', {
              ref: picture,
              src: uri,
              alt: label,
              draggable: false,
              onLoad: (event: { currentTarget: HTMLImageElement }) => {
                const { naturalWidth: width, naturalHeight: height } = event.currentTarget
                if (width > 0 && height > 0) setNatural({ width, height })
                setState('ready')
              },
              onError: () => {
                setState('failed')
                onError?.()
              },
              style: {
                flexShrink: 0,
                width: fitted ? fitted.width : '100%',
                height: fitted ? fitted.height : '100%',
                objectFit: 'contain',
                opacity: state === 'ready' ? 1 : 0,
              },
            })
          : null}
      </div>
      {state === 'ready' ? null : (
        <View pointerEvents="none" style={styles.status}>
          <Text accessibilityLiveRegion="polite" style={styles.statusText}>
            {state === 'loading' ? 'Loading…' : 'This image could not be loaded.'}
          </Text>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1, alignSelf: 'stretch' },
  status: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    padding: space.xl,
  },
  statusText: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small),
    textAlign: 'center',
  },
})
