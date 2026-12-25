import { expect, it } from 'vitest'
import { applyDefaultFont } from './default-font'
import { sans } from './theme'

// A stand-in sheet: happy-dom does not recompute a page after a rule's style is
// edited. The phone tour's `fallbackFont` audit covers the real browsers.
const rule = (selectorText: string, fontFamily: string) => ({ selectorText, style: { fontFamily } })
const STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'

it('puts our face first in the component resets and leaves a chosen family alone', () => {
  const text = rule('.css-146c3p1', STACK)
  const named = rule('.r-fdjqy7', STACK)
  const nested = rule('.css-1jxf684', 'inherit')
  const sheets = [{ cssRules: [text, named, nested] }] as unknown as CSSStyleSheet[]
  expect(applyDefaultFont(sheets)).toBe(1)
  expect(text.style.fontFamily).toBe(`${sans(400).fontFamily}, ${STACK}`)
  expect(named.style.fontFamily).toBe(STACK)
  expect(nested.style.fontFamily).toBe('inherit')
  expect(applyDefaultFont(sheets)).toBe(0)
})
