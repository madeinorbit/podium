import type { SessionView } from '@podium/client-core/session-values'
import type { SessionId } from '@podium/model'
import { StyleSheet, View } from 'react-native'
import { alpha } from '../../theme/mix'
import { color, font, leading, radius, sans, space } from '../../theme/theme'
import { failureText } from '../compose/failure-text'
import { PressableScale } from '../PressableScale'
import { DetailText as Text } from './DetailText'

/** The task's newest session, when its start failed. A newer start, or one that
 *  ran and ended later, answers none. */
export function failedStart(sessions: readonly SessionView[]): SessionView | undefined {
  let last: SessionView | undefined
  for (const session of sessions)
    if (!last || Date.parse(session.createdAt) > Date.parse(last.createdAt)) last = session
  return last?.status === 'exited' && last.spawnFailure ? last : undefined
}

/**
 * Why the last start came to nothing. The server records such a start as an
 * ended session, so the shell's banner says nothing and the lists of active
 * sessions leave it out: without this the task goes back to "Start with agent"
 * as if nobody had pressed it.
 */
export function FailedStart({
  session,
  onOpenSession,
  reasonShown,
}: {
  session: SessionView
  reasonShown?: boolean
  onOpenSession: (id: SessionId) => void
}) {
  return (
    <View accessibilityRole="alert" style={!reasonShown && styles.band} testID="issue-failed-start">
      {!reasonShown && (
        <>
          <Text style={styles.title}>
            {session.agentKind === 'shell' ? 'The shell did not open' : 'The agent did not start'}
          </Text>
          <Text style={styles.why}>{failureText(session.spawnFailure)}</Text>
        </>
      )}
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel="Open the failed session"
        onPress={() => onOpenSession(session.sessionId)}
        style={({ pressed }) => [styles.action, pressed && styles.pressed]}
      >
        <Text style={styles.actionText}>Open session</Text>
      </PressableScale>
    </View>
  )
}

const styles = StyleSheet.create({
  band: {
    gap: space.xs,
    padding: space.lg,
    paddingBottom: space.xs,
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: alpha(color.danger, 0.4),
    backgroundColor: color.dangerSoft,
  },
  title: { ...sans(600), color: color.text, fontSize: font.small },
  // A reason may carry a branch or a path with nowhere to break.
  why: {
    ...sans(400),
    color: color.body,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
    overflowWrap: 'anywhere',
  } as object,
  action: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  pressed: { opacity: 0.55 },
  actionText: { ...sans(600), color: color.accentTint, fontSize: font.small },
})
