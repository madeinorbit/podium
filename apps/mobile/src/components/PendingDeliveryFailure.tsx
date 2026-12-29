import { dismissNoticeHint, retractMessageHint } from '@podium/client-core/conversation'
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { color, sans } from '../theme/theme'
import { pendingFailure, retractLine } from './pending-delivery'
import type { PendingTurn } from './TranscriptList'

/** The iOS app writes these like Messages does; the web app in plain sentences. */
const IOS_WORDS = {
  unknown: 'Not Confirmed',
  failed: 'Not Delivered',
  retry: 'Not Delivered — Tap to retry',
  review: 'Not Confirmed — Tap to review before sending again',
}
const WEB_WORDS = {
  unknown: 'Not confirmed',
  failed: 'Not delivered',
  retry: 'Not delivered. Tap to retry',
  review: 'Not confirmed. Tap to review before sending again',
}

/** Presentation only: retries retain the conversation controller's distinction
 * between a local retry and restoring a server notice to the composer. */
export function PendingDeliveryFailure({
  turn,
  onRetry,
  onSendAgain,
  onDiscard,
  onRetract,
}: {
  turn: PendingTurn
  onRetry?: (turn: PendingTurn) => void
  onSendAgain?: (turn: PendingTurn) => void
  onDiscard?: (turn: PendingTurn) => void
  onRetract?: (id: string) => void
}) {
  const unknown = turn.delivery === 'unknown'
  const action =
    turn.notice !== undefined ? onSendAgain : turn.retryable !== false ? onRetry : undefined
  const words = Platform.OS === 'web' ? WEB_WORDS : IOS_WORDS
  const label = unknown ? words.unknown : action ? words.retry : words.failed
  return (
    <View style={styles.failure}>
      {action ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={unknown ? words.review : label}
          accessibilityHint={
            turn.notice !== undefined
              ? 'Opens this message in the composer. Review it before sending.'
              : 'Retries this unsent message.'
          }
          onPress={() => action(turn)}
          style={styles.action}
        >
          <Text style={styles.label}>{label}</Text>
        </Pressable>
      ) : (
        <Text style={styles.label}>{label}</Text>
      )}
      {!unknown ? <Text style={styles.reason}>{pendingFailure(turn)}</Text> : null}
      {unknown ? (
        <Text style={styles.reason}>
          {action
            ? 'It may already have arrived. Tap to review before sending again.'
            : 'It may already have arrived.'}
        </Text>
      ) : null}
      {turn.retract && <Text style={styles.reason}>{retractLine(turn)}</Text>}
      {turn.retractError && (
        <Text style={styles.reason}>couldn’t retract — {turn.retractError}</Text>
      )}
      <View style={styles.actions}>
        {turn.retractable && onRetract ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Retract this message"
            accessibilityHint={retractMessageHint}
            onPress={() => onRetract(turn.id)}
            style={styles.action}
          >
            <Text style={styles.reason}>Retract</Text>
          </Pressable>
        ) : null}
        {onDiscard ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              turn.notice !== undefined ? 'Dismiss' : 'Discard this unsent message'
            }
            accessibilityHint={turn.notice !== undefined ? dismissNoticeHint : undefined}
            onPress={() => onDiscard(turn)}
            style={styles.action}
          >
            <Text style={styles.reason}>{turn.notice !== undefined ? 'Dismiss' : 'Discard'}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  failure: { alignItems: 'flex-end', gap: 4, maxWidth: '88%' },
  actions: { flexDirection: 'row', gap: 20 },
  action: { minHeight: 44, justifyContent: 'center' },
  label: { ...sans(400), color: color.dangerText, fontSize: 13, textAlign: 'right' },
  reason: { ...sans(400), color: color.textDim, fontSize: 12, textAlign: 'right' },
})
