import { approxUsd, COST_HEDGE, floorLabel } from '@podium/client-core/values'
import type { TaskCostModel } from '@podium/client-graph/task-cost-model'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { issueObserver as observer } from '../../client/issue-observer'
import { color, font, leading, sans } from '../../theme/theme'
import { Icon } from '../Icon'
import { ChevronDown, ChevronRight } from '../icons'
import { PressableScale } from '../PressableScale'
import { DetailText as Text } from './DetailText'

/**
 * The task's cost as one quiet line at the foot of the page. A reading that
 * failed says so in the same line, with its retry: money already spent is
 * never the reason somebody opened the task.
 */
export const CostReading = observer(function CostReading({ model }: { model: TaskCostModel }) {
  const view = model.view
  const [details, setDetails] = useState(false)
  if (view?.state === 'no-sessions') return null
  const label = view?.provisional ? 'Estimated cost so far' : 'Estimated cost'
  if (view?.state === 'costed')
    return (
      <View style={styles.block} testID="issue-cost">
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={details ? 'Hide cost details' : 'Show cost details'}
          accessibilityState={{ expanded: details }}
          aria-expanded={details}
          onPress={() => setDetails((value) => !value)}
          scaleTo={1}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <Text style={styles.label}>{label}</Text>
          <Text testID="issue-cost-value" style={styles.value}>
            {approxUsd(view.rollup.estCostUsd)}
          </Text>
          <Icon as={details ? ChevronDown : ChevronRight} size={14} color={color.textFaint} />
        </PressableScale>
        {details ? (
          <View style={styles.details}>
            {view.floor === 'partial' ? (
              <Text style={styles.detail}>
                {floorLabel(view.harnesses, view.uncostedSessionCount)}
              </Text>
            ) : null}
            <Text style={styles.detail}>{COST_HEDGE}</Text>
          </View>
        ) : null}
      </View>
    )
  return (
    <View style={[styles.block, styles.row]} testID="issue-cost">
      <Text style={styles.label}>{label}</Text>
      {view?.state === 'pending' ? (
        // Desktop holds an unfilled reading here; pending may never resolve.
        <View testID="issue-cost-unfilled" aria-hidden style={styles.unfilled} />
      ) : (
        <Text testID="issue-cost-value" selectable style={styles.value}>
          {view?.state === 'not-recorded'
            ? 'Not recorded'
            : model.failed
              ? 'Not available'
              : 'Loading…'}
        </Text>
      )}
      {model.failed ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Retry cost"
          onPress={() => void model.refresh()}
          style={({ pressed }) => [styles.retry, pressed && styles.pressed]}
        >
          <Text style={styles.retryText}>Retry</Text>
        </PressableScale>
      ) : null}
    </View>
  )
})

const styles = StyleSheet.create({
  block: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.hairline },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  label: { ...sans(400), flex: 1, fontSize: font.tiny, color: color.textDim },
  value: {
    ...sans(400),
    fontSize: font.tiny,
    color: color.textDim,
    fontVariant: ['tabular-nums'],
  },
  unfilled: {
    width: 56,
    height: 8,
    borderBottomWidth: 1,
    borderBottomColor: color.textDim,
    opacity: 0.32,
  },
  details: { gap: 4, paddingBottom: 12 },
  detail: {
    ...sans(400),
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
    color: color.textDim,
  },
  retry: { minHeight: 44, minWidth: 44, alignItems: 'flex-end', justifyContent: 'center' },
  retryText: { ...sans(600), fontSize: font.tiny, color: color.accentTint },
  pressed: { opacity: 0.6 },
})
