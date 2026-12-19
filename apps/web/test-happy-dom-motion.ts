/**
 * Happy DOM's Web Animations implementation rejects an animation's `finished` promise with an
 * AbortError when it is canceled. Motion cancels animations when React unmounts a surface, so a
 * green DOM test can still leave unhandled rejections behind it. Removing the WAAPI surface lets
 * Motion use its requestAnimationFrame path: the same timing and completion callbacks, no
 * rejected promise on cancel.
 */
if (typeof Element !== 'undefined' && 'animate' in Element.prototype) {
  delete (Element.prototype as { animate?: unknown }).animate
}
