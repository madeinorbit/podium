import { StyleSheet, Text, View } from 'react-native'
import { color, font, sans, tracking } from '../../theme/theme'
import { Icon } from '../Icon'
import { PressableScale } from '../PressableScale'
import type { ComposeSheetHeaderProps } from './ComposeStartButton'
import { Cancel } from './compose-symbols'

/**
 * Web/Android: a close button and the title. The acts sit at the foot of the
 * sheet, above the keyboard and in thumb reach (ComposeActions). iOS uses
 * native navigation bar items in the sibling.
 */
export function ComposeSheetHeader(props: ComposeSheetHeaderProps & { topInset?: number }) {
  return (
    <View style={[styles.bar, { paddingTop: (props.topInset ?? 0) + 6 }]}>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel="Close"
        onPress={props.onCancel}
        style={({ pressed }) => [styles.close, pressed && styles.pressed]}
      >
        <Icon as={Cancel} size={22} color={color.textDim} />
      </PressableScale>
      <Text style={styles.title} accessibilityRole="header" numberOfLines={1}>
        New task
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    minHeight: 56,
    paddingBottom: 6,
    paddingRight: 20,
    // The 44px target's own padding puts the glyph on the 20px text column.
    paddingLeft: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  close: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { backgroundColor: color.surfacePressed },
  title: {
    ...sans(600),
    flex: 1,
    fontSize: font.body,
    letterSpacing: tracking[font.body],
    color: color.text,
  },
})
