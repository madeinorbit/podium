import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { color, font, gutter, radius, sans } from '../../theme/theme'
import { PressableScale } from '../PressableScale'
import { SectionHeading } from './chrome'
import { DetailText as Text } from './DetailText'

export function DetailList({ children }: { children: ReactNode }) {
  return (
    <ScrollView
      testID="issue-detail-list"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      {children}
    </ScrollView>
  )
}

/** `bleed` is the iOS native List's header inset opt-out; this ScrollView has none. */
export function DetailContent({ children }: { children: ReactNode; bleed?: boolean }) {
  return <View style={styles.reference}>{children}</View>
}

export function DetailGroup({
  label,
  count,
  children,
  testID,
}: {
  label: string
  count?: string
  children: ReactNode
  testID?: string
}) {
  return (
    <View testID={testID}>
      <SectionHeading label={label} count={count} />
      <View style={styles.group}>{children}</View>
    </View>
  )
}

export function DetailActionRow({
  label,
  onPress,
  primary = false,
  disabled = false,
}: {
  label: string
  onPress: () => void
  primary?: boolean
  disabled?: boolean
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.action, primary && styles.primary, pressed && styles.pressed]}
    >
      <Text style={[styles.actionText, primary && styles.primaryText]}>{label}</Text>
    </PressableScale>
  )
}

/** The page's one primary action: a single tinted row, no section label. */
export function DetailPrimaryRow({
  label,
  onPress,
  testID,
}: {
  label: string
  systemImage?: string
  onPress: () => void
  testID?: string
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [styles.group, styles.primaryRow, pressed && styles.pressed]}
    >
      <Text style={[styles.actionText, styles.primaryText]}>{label}</Text>
    </PressableScale>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: gutter, paddingTop: 12, paddingBottom: 48, gap: 24 },
  reference: { gap: 16 },
  group: { backgroundColor: color.groupedCard, borderRadius: radius.card, overflow: 'hidden' },
  action: { minHeight: 44, paddingHorizontal: 16, paddingVertical: 12, justifyContent: 'center' },
  primary: { backgroundColor: color.accent },
  primaryRow: {
    minHeight: 44,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.accent,
  },
  actionText: { ...sans(400), fontSize: font.body, color: color.accentTint },
  primaryText: { ...sans(600), color: color.onAccent },
  pressed: { opacity: 0.65 },
})
