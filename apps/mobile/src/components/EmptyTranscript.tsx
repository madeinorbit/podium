import { StyleSheet, Text, View } from 'react-native'
import Svg, { Circle } from 'react-native-svg'
import { color, font, leading, sans, space } from '../theme/theme'
import { WorkingMark } from './WorkingMark'
import { WORKING_MARK_DOTS, workingMarkRadius } from './WorkingMark.shared'

/** The working mark's dot grid at rest, drawn as SVG so device fonts cannot
 * replace the braille glyph with a missing-character box. */
function RestingMark({ size = 24 }: { size?: number }) {
  const radius = workingMarkRadius(size)
  return (
    <View
      testID="resting-mark"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg viewBox="0 0 66 100" width={Math.round(size * 0.66)} height={size}>
        {WORKING_MARK_DOTS.map(([cx, cy]) => (
          <Circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={radius} fill={color.textMicro} />
        ))}
      </Svg>
    </View>
  )
}

/** An empty idle session asks for input; an empty working session promises the
 * transcript that is already on its way; one whose messages are not here yet says why
 * (POD-9195). */
export function EmptyTranscript({
  warming,
  olderMessages,
}: {
  warming: boolean
  olderMessages?: string | null
}) {
  return (
    <View style={styles.empty} testID="transcript-empty">
      <View style={styles.emptyMark}>
        {warming ? <WorkingMark size={24} label={null} /> : <RestingMark size={24} />}
      </View>
      {olderMessages ? null : (
        <Text style={styles.emptyTitle}>{warming ? 'The agent is on it' : 'Nothing here yet'}</Text>
      )}
      <Text style={styles.emptyBody}>
        {olderMessages ??
          (warming
            ? 'Its transcript streams in here as it works.'
            : 'Send a message below — the agent’s transcript streams in here.')}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  /** Claims the feed remainder so the floating composer stays anchored. */
  empty: {
    flex: 1,
    minHeight: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    paddingHorizontal: space.xxl,
    paddingVertical: space.xxl,
  },
  /** Fixed for both moods, so changing the mark does not move the copy. */
  emptyMark: {
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: space.xs,
  },
  emptyTitle: {
    ...sans(600),
    color: color.textDim,
    fontSize: font.small,
  },
  emptyBody: {
    ...sans(400),
    maxWidth: 260,
    color: color.textFaint,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny, 'prose'),
    textAlign: 'center',
  },
})
