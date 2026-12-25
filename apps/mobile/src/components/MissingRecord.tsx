import { StyleSheet, Text, View } from 'react-native'
import { color, font, leading, radius, sans, space } from '../theme/theme'
import { PressableScale } from './PressableScale'

/** A page whose record is not there: what happened, and somewhere to go. */
export function MissingRecord({
  title,
  body,
  action,
}: {
  title: string
  body: string
  action?: { label: string; onPress: () => void }
}) {
  return (
    <View style={styles.page}>
      <Text style={styles.title} accessibilityRole="header">
        {title}
      </Text>
      <Text style={styles.body}>{body}</Text>
      {action ? (
        <PressableScale
          accessibilityRole="button"
          onPress={action.onPress}
          style={({ pressed }) => [styles.action, pressed && styles.pressed]}
        >
          <Text style={styles.actionText}>{action.label}</Text>
        </PressableScale>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  page: {
    flex: 1,
    minHeight: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    paddingHorizontal: space.xxl,
    paddingBottom: space.xxl * 2,
  },
  title: { ...sans(600), color: color.text, fontSize: font.heading, textAlign: 'center' },
  body: {
    ...sans(400),
    maxWidth: 320,
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
    textAlign: 'center',
  },
  action: {
    minHeight: 44,
    marginTop: space.md,
    justifyContent: 'center',
    paddingHorizontal: space.lg,
    borderRadius: radius.control,
    backgroundColor: color.surface,
  },
  pressed: { backgroundColor: color.surfacePressed },
  actionText: { ...sans(600), color: color.text, fontSize: font.small },
})
