/** The arithmetic of a zoomable image, shared by the native and the web view. */

export interface Size {
  width: number
  height: number
}

/** Scales this close to fit count as fit: UIKit settles a zoom-out a hair off 1. */
const AT_FIT = 1.01
/** Where a double tap zooms to, as a multiple of fit. */
export const DOUBLE_TAP_ZOOM = 2.5

/** Whether a scroll view's zoom scale is past fit (scale 1 is fit). */
export function isZoomed(scale: number | undefined): boolean {
  return (scale ?? 1) > AT_FIT
}

/** The largest size with the image's aspect ratio that fits the box, small
 *  images scaled up like Photos does. Unknown sizes fall back to the box. */
export function fitSize(natural: Size | null, box: Size): Size {
  if (!natural || natural.width <= 0 || natural.height <= 0) return box
  const scale = Math.min(box.width / natural.width, box.height / natural.height)
  return { width: natural.width * scale, height: natural.height * scale }
}

/** The deepest zoom: at least 4×, and far enough to reach the image's own
 *  pixels at twice their size, capped at 8×. */
export function maxZoomFor(natural: Size | null, fitted: Size, pixelRatio: number): number {
  if (!natural || fitted.width <= 0) return 4
  const toPixels = natural.width / pixelRatio / fitted.width
  return Math.min(8, Math.max(4, toPixels * 2))
}

/** The size a load event names. The phone web app's images name none: their event is the browser's. */
export function loadedSize(event: { nativeEvent: { source?: Partial<Size> | null } }): Size | null {
  const { width, height } = event.nativeEvent.source ?? {}
  return width && height && width > 0 && height > 0 ? { width, height } : null
}

/** The insets that centre fitted content in the box (UIKit's centerContent). */
export function fitInsets(fitted: Size, box: Size) {
  const x = Math.max(0, (box.width - fitted.width) / 2)
  const y = Math.max(0, (box.height - fitted.height) / 2)
  return { top: y, bottom: y, left: x, right: x }
}

/** The content rect a double tap zooms into: `scale`× fit, centred on the tap
 *  (in unzoomed content points). UIScrollView clamps it to the content. */
export function zoomRectAt(point: { x: number; y: number }, box: Size, scale: number) {
  const width = box.width / scale
  const height = box.height / scale
  return { x: point.x - width / 2, y: point.y - height / 2, width, height }
}
