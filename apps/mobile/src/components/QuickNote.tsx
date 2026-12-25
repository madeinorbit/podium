import { useCallback, useEffect, useRef, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { color, elevation, font, leading, radius, sans, space } from '../theme/theme'

const SHOWN_MS = 2_000

/** One short answer to a press ("Copied"), gone again by itself. */
export function useQuickNote(): { note: string | null; show: (text: string) => void } {
  const [note, setNote] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const show = useCallback((text: string) => {
    clearTimeout(timer.current)
    setNote(text)
    timer.current = setTimeout(() => setNote(null), SHOWN_MS)
  }, [])
  return { note, show }
}

/** Floats over the screen's lower edge, `lift` above it. The live region is
 *  always there, so a screen reader announces a note the moment it lands. */
export function QuickNote({ note, lift }: { note: string | null; lift: number }) {
  return (
    <View pointerEvents="none" style={[styles.layer, { bottom: lift }]}>
      <View accessibilityLiveRegion="polite" role="status">
        {note ? (
          <View style={[styles.pill, elevation.card]} testID="quick-note">
            <Text style={styles.text}>{note}</Text>
          </View>
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  layer: { position: 'absolute', left: space.lg, right: space.lg, alignItems: 'center', zIndex: 3 },
  pill: {
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.borderStrong,
    backgroundColor: color.surfaceHigh,
  },
  text: { ...sans(600), color: color.text, fontSize: font.tiny, lineHeight: leading(font.tiny) },
})
