import { useSyncExternalStore } from 'react'
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { closeWebAlert, currentWebAlert, showWebAlert, subscribeWebAlerts } from '../lib/web-alert'
import { color, elevation, font, leading, radius, sans, space } from '../theme/theme'
import { ActivityModal } from './ActivityModal'
import { PressableScale } from './PressableScale'

// Before any screen can ask. See ../lib/web-alert for why this exists.
Alert.alert = showWebAlert

/** Longer than this and two buttons no longer fit side by side at 320px. */
const SIDE_BY_SIDE = 14

/** The one open alert, over every route and every sheet. */
export function WebAlertHost() {
  const alert = useSyncExternalStore(subscribeWebAlerts, currentWebAlert, currentWebAlert)
  if (!alert) return null
  const dismiss = alert.dismiss ? () => closeWebAlert(alert.id, alert.dismiss) : undefined
  const row =
    alert.buttons.length === 2 &&
    alert.buttons.every((button) => (button.text ?? '').length <= SIDE_BY_SIDE)
  // Stacked, the way out goes last, under the thumb and away from the danger.
  const buttons = row
    ? alert.buttons
    : [...alert.buttons].sort((a, b) => Number(a.style === 'cancel') - Number(b.style === 'cancel'))
  return (
    <ActivityModal
      key={alert.id}
      visible
      transparent
      animationType="none"
      accessibilityLabel={alert.title}
      // A dialog with no way out but its buttons still answers Back and Escape:
      // by staying.
      onRequestClose={() => dismiss?.()}
    >
      <Pressable
        accessible={false}
        aria-hidden
        tabIndex={-1}
        style={styles.backdrop}
        onPress={dismiss}
      />
      <View style={styles.center} pointerEvents="box-none">
        <View style={styles.card} testID="web-alert">
          <ScrollView style={styles.scroll} contentContainerStyle={styles.copy}>
            <Text accessibilityRole="header" style={styles.title}>
              {alert.title}
            </Text>
            {alert.message ? <Text style={styles.message}>{alert.message}</Text> : null}
          </ScrollView>
          <View style={[styles.buttons, row && styles.row]}>
            {buttons.map((button) => (
              <PressableScale
                key={button.text}
                accessibilityRole="button"
                onPress={() => closeWebAlert(alert.id, () => button.onPress?.())}
                style={({ pressed }) => [
                  styles.button,
                  row && styles.half,
                  button.style === 'destructive' && styles.destructive,
                  pressed && styles.pressed,
                ]}
              >
                <Text
                  style={[styles.label, button.style === 'destructive' && styles.destructiveLabel]}
                >
                  {button.text ?? 'OK'}
                </Text>
              </PressableScale>
            ))}
          </View>
        </View>
      </View>
    </ActivityModal>
  )
}

const styles = StyleSheet.create({
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0, 0, 0, 0.55)' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.xl },
  card: {
    ...elevation.raised,
    width: '100%',
    maxWidth: 340,
    maxHeight: '100%',
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.borderStrong,
    backgroundColor: color.surface,
  },
  scroll: { flexGrow: 0, flexShrink: 1 },
  copy: { padding: 20, paddingBottom: space.lg, gap: space.sm },
  title: { ...sans(600), fontSize: font.body, lineHeight: leading(font.body), color: color.text },
  message: {
    ...sans(400),
    fontSize: font.small,
    lineHeight: leading(font.small),
    color: color.textDim,
  },
  buttons: { gap: space.sm, padding: space.md, paddingTop: 0 },
  row: { flexDirection: 'row' },
  half: { flex: 1 },
  button: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space.md,
    borderRadius: radius.md,
    backgroundColor: color.tertiaryFill,
  },
  destructive: { backgroundColor: color.dangerSoft },
  pressed: { opacity: 0.75 },
  label: { ...sans(600), fontSize: font.small, color: color.text, textAlign: 'center' },
  destructiveLabel: { color: color.dangerText },
})
