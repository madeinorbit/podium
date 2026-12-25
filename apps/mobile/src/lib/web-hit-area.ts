import { type Insets, Platform } from 'react-native'

/**
 * react-native-web ignores `hitSlop`, so a 28px header button was 28px to a
 * thumb (POD-9238). A control that asks for slop is marked instead, and one rule
 * in the page's shell style (scripts/patch-web-html.ts) grows its touch area to
 * 44px without moving anything. The area is the control's own `::before`, under
 * its children, so nested buttons keep their taps.
 *
 * Slop given only up and down (a chip in a line of text) grows only that way.
 */
export function webHitArea(
  hitSlop: number | Insets | null | undefined,
): { dataSet: { hit: 'all' | 'y' } } | null {
  if (Platform.OS !== 'web' || !hitSlop) return null
  const sideways =
    typeof hitSlop === 'number' || Math.max(hitSlop.left ?? 0, hitSlop.right ?? 0) >= 6
  return { dataSet: { hit: sideways ? 'all' : 'y' } }
}
