import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import { color, font, radius, sans } from '../../theme/theme'
import { PressableScale } from '../PressableScale'
import type { ComposeSheetHeaderProps } from './ComposeStartButton'

/**
 * The phone web's two acts, both in words: iOS hides Save to Backlog behind a
 * hold on its one round button, which nobody finds in a browser.
 */
export function ComposeActions(props: ComposeSheetHeaderProps & { startLabel: string }) {
  return (
    <View style={styles.row}>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel="Save to backlog"
        accessibilityState={{ disabled: !props.canSave }}
        disabled={!props.canSave}
        onPress={props.onSave}
        style={({ pressed }) => [
          styles.action,
          styles.quiet,
          !props.canSave && styles.off,
          pressed && styles.quietPressed,
        ]}
      >
        <Text style={[styles.label, !props.canSave && styles.labelOff]}>Save to backlog</Text>
      </PressableScale>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={props.startLabel}
        accessibilityState={{ disabled: !props.canStart, busy: props.busy }}
        aria-busy={props.busy}
        disabled={!props.canStart}
        onPress={props.onStart}
        style={({ pressed }) => [
          styles.action,
          styles.start,
          !props.canStart && !props.busy && styles.startOff,
          pressed && styles.startPressed,
        ]}
      >
        {props.busy ? (
          <ActivityIndicator size="small" color={color.onAccent} />
        ) : (
          <Text style={[styles.label, props.canStart ? styles.startLabel : styles.labelOff]}>
            {props.startLabel}
          </Text>
        )}
      </PressableScale>
    </View>
  )
}

const styles = StyleSheet.create({
  row: { marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 8 },
  action: {
    minHeight: 44,
    borderRadius: radius.control,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quiet: { backgroundColor: color.surface },
  quietPressed: { backgroundColor: color.surfacePressed },
  off: { backgroundColor: 'transparent' },
  start: { minWidth: 72, paddingHorizontal: 16, backgroundColor: color.accent },
  startOff: { backgroundColor: color.quaternaryFill },
  startPressed: { opacity: 0.8 },
  label: { ...sans(600), color: color.text, fontSize: font.small },
  startLabel: { color: color.onAccent },
  labelOff: { color: color.textFaint },
})
