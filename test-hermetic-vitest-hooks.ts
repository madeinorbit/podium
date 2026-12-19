import { afterEach, beforeEach, expect } from 'vitest'
import { assertHermeticStateDir } from './test-hermetic-state-guard'

beforeEach(() => assertHermeticStateDir())
afterEach(() => assertHermeticStateDir())

// Web components use the real working-mark runtime in a DOM emulator, which
// cannot encode canvas pixels. Load its raster seam through this existing setup
// entry point; keep other lanes and the shared setup-file contract unchanged.
if (expect.getState().testPath?.replaceAll('\\', '/').includes('/apps/web/')) {
  const { installCanvasPngHooks } = await import('./apps/web/test/canvas-png')
  installCanvasPngHooks()
  // Happy DOM's Web Animations `cancel()` rejects the animation's `finished` promise with an
  // AbortError; Motion cancels animations on unmount, which Vitest then reports as unhandled
  // rejections after otherwise green DOM tests. Removing the WAAPI surface lets Motion take
  // its frame-loop path, with the same timing and completion callbacks and no rejected promise.
  if (typeof Element !== 'undefined' && 'animate' in Element.prototype) {
    delete (Element.prototype as { animate?: unknown }).animate
  }
}
