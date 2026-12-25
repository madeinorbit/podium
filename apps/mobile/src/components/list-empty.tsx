import { StyleSheet, Text, View } from 'react-native'
import { color, font, leading, radius, sans, space } from '../theme/theme'
import { PressableScale } from './PressableScale'

/** What a list says when it has nothing to show, and the one way on from there. */
export function ListEmpty({
  title,
  body,
  action,
}: {
  title: string
  body?: string
  action?: { label: string; onPress: () => void }
}) {
  return (
    <View style={styles.empty}>
      <Text accessibilityLiveRegion="polite" style={styles.title}>
        {title}
      </Text>
      {body ? <Text style={styles.body}>{body}</Text> : null}
      {action ? (
        <PressableScale
          accessibilityRole="button"
          onPress={action.onPress}
          style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
        >
          <Text style={styles.actionLabel}>{action.label}</Text>
        </PressableScale>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  empty: {
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.xl,
    paddingVertical: space.xxl * 1.5,
  },
  title: { ...sans(600), color: color.body, fontSize: font.body },
  body: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
    textAlign: 'center',
  },
  action: {
    minHeight: 44,
    marginTop: space.sm,
    paddingHorizontal: space.lg,
    justifyContent: 'center',
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.borderStrong,
    backgroundColor: color.surface,
  },
  actionPressed: { backgroundColor: color.surfacePressed },
  actionLabel: { ...sans(600), color: color.text, fontSize: font.small },
})
