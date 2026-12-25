import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import { color, font, gutter, leading, mono, radius, sans, space } from '../theme/theme'
import { PressableScale } from './PressableScale'

export interface ProblemAction {
  label: string
  onPress: () => void
}

/**
 * THE ONE PAGE that cannot show what was asked for: a crash, an unknown address,
 * a task, mission or session that is gone or not on this phone. What happened in
 * one line without a full stop, what it means in another, and always a way out.
 */
export function ProblemPage({
  title,
  detail,
  technical,
  primary,
  secondary,
  children,
}: {
  title: string
  detail: string
  /** The error's own words, small and selectable, for a report. */
  technical?: string
  primary: ProblemAction
  secondary?: ProblemAction
  children?: ReactNode
}) {
  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text accessibilityRole="header" style={styles.title}>
        {title}
      </Text>
      <Text style={styles.detail}>{detail}</Text>
      {technical ? (
        <Text selectable style={styles.technical} numberOfLines={6}>
          {technical}
        </Text>
      ) : null}
      {children}
      <View style={styles.actions}>
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={primary.label}
          onPress={primary.onPress}
          style={({ pressed }) => [styles.button, styles.primary, pressed && styles.pressed]}
        >
          <Text style={[styles.label, styles.primaryLabel]}>{primary.label}</Text>
        </PressableScale>
        {secondary ? (
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel={secondary.label}
            onPress={secondary.onPress}
            style={({ pressed }) => [styles.button, pressed && styles.pressed]}
          >
            <Text style={styles.label}>{secondary.label}</Text>
          </PressableScale>
        ) : null}
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.bg },
  content: {
    flexGrow: 1,
    justifyContent: 'center',
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
    padding: gutter,
    paddingBottom: space.xxl * 2,
    gap: space.sm,
  },
  title: {
    ...sans(600),
    fontSize: font.title,
    lineHeight: leading(font.title),
    color: color.text,
    textAlign: 'center',
  },
  detail: {
    ...sans(400),
    maxWidth: 320,
    alignSelf: 'center',
    textAlign: 'center',
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
    color: color.textDim,
  },
  technical: {
    ...mono(400),
    marginTop: space.sm,
    padding: space.md,
    borderRadius: radius.md,
    backgroundColor: color.bgSunken,
    fontSize: font.micro,
    lineHeight: 16,
    color: color.textFaint,
  },
  actions: {
    marginTop: space.lg,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: space.sm,
  },
  button: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: space.lg,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.elevated,
  },
  primary: { backgroundColor: color.accent, borderColor: color.accent },
  pressed: { opacity: 0.85 },
  label: { ...sans(600), fontSize: font.small, color: color.text },
  primaryLabel: { color: color.onAccent },
})
