import { useRef, useState } from 'react'
import { Platform, StyleSheet, Text, TextInput, View } from 'react-native'
import { color, font, mono, radius, sans, space } from '../theme/theme'
import { Icon } from './Icon'
import { Search, X } from './icons'
import { PressableScale } from './PressableScale'

/**
 * The controls under a tab root's title, off iOS: one search field and one
 * segmented control, on one side margin, so Work, Tasks and Pulse read as the
 * same screen. iOS draws the system's own.
 */

/** Side margin of the web screens. iOS keeps its bar's own margin. */
export const GUTTER = Platform.OS === 'web' ? 20 : space.lg

export function ListSearchField({
  value,
  onChange,
  label,
}: {
  value: string
  onChange: (text: string) => void
  label: string
}) {
  const input = useRef<TextInput>(null)
  const [focused, setFocused] = useState(false)
  return (
    <View style={[styles.search, focused && styles.searchFocused]}>
      <Icon as={Search} size={17} color={color.textFaint} />
      <TextInput
        ref={input}
        accessibilityLabel={label}
        placeholder={label}
        value={value}
        onChangeText={onChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholderTextColor={color.textFaint}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        style={styles.input}
      />
      {value ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          onPress={() => {
            onChange('')
            input.current?.focus()
          }}
          style={styles.clear}
        >
          <Icon as={X} size={16} color={color.textDim} />
        </PressableScale>
      ) : null}
    </View>
  )
}

/** Two or three views of one list; the chosen one is lit. */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: readonly { value: T; label: string; count?: number }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <View accessibilityRole="tablist" accessibilityLabel={label} style={styles.segments}>
      {options.map((option) => {
        const selected = option.value === value
        return (
          <PressableScale
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            aria-selected={selected}
            onPress={() => onChange(option.value)}
            scaleTo={1}
            style={({ pressed }) => [
              styles.segment,
              selected && styles.segmentSelected,
              pressed && !selected && styles.segmentPressed,
            ]}
          >
            <Text
              style={[styles.segmentLabel, selected && styles.segmentLabelSelected]}
              numberOfLines={1}
            >
              {option.label}
              {option.count ? <Text style={styles.count}> {option.count}</Text> : null}
            </Text>
          </PressableScale>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: GUTTER,
    paddingLeft: space.md,
    minHeight: 44,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.surface,
    gap: space.sm,
  },
  searchFocused: { borderColor: color.textFaint },
  input: {
    ...sans(400),
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    color: color.text,
    // Safari zooms the page into any field set smaller than 16px.
    fontSize: font.body,
    // The field's own border lights on focus; the browser's ring would double it.
    ...(Platform.OS === 'web' ? { outlineStyle: 'none' as never } : {}),
  },
  clear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  segments: {
    flexDirection: 'row',
    marginHorizontal: GUTTER,
    padding: 3,
    borderRadius: radius.lg,
    backgroundColor: color.surface,
  },
  segment: {
    flex: 1,
    minHeight: 40,
    paddingHorizontal: space.xs,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: radius.md,
  },
  segmentSelected: { backgroundColor: color.surfacePressed },
  segmentPressed: { opacity: 0.6 },
  segmentLabel: { ...sans(400), color: color.textDim, fontSize: font.tiny },
  segmentLabelSelected: { ...sans(600), color: color.text },
  count: { ...mono(400), color: color.textFaint, fontSize: font.micro },
})
