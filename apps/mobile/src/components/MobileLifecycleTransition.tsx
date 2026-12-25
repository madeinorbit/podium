/**
 * WHAT THE SESSION IS ON ITS WAY TO, OR WHY THE SERVER REFUSED IT (ADR 12 D5 E1, POD-6399): the
 * phone's copy of the desktop's `LifecycleTransitionBar`, from the same `sessionTransition`. A
 * refused stop offers to end anyway; a refused resume or hibernate, to try again. A resume saved
 * for an offline machine waits without a time-out note (POD-7680). Its own file so a harness can
 * render it without the conversation screen.
 */
import type { SessionView } from '@podium/client-core/session-values'
import { type SessionTransition, sessionTransitionLabel } from '@podium/client-core/values'
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { color, font, leading, sans, space } from '../theme/theme'

export function MobileLifecycleTransition({
  sessionId,
  transition,
  onEndAnyway,
  onResume,
  onHibernate,
}: {
  sessionId: SessionView['sessionId']
  transition: SessionTransition
  onEndAnyway(sessionId: SessionView['sessionId']): void
  onResume(sessionId: SessionView['sessionId']): void
  onHibernate(sessionId: SessionView['sessionId']): void
}) {
  const failed = transition.kind === 'refused' || transition.kind === 'resume-timeout'
  const retry =
    transition.kind === 'resume-timeout'
      ? transition.retryable
        ? { label: 'Try again', run: () => onResume(sessionId) }
        : undefined
      : transition.kind !== 'refused'
        ? undefined
        : transition.desired === 'stopped'
          ? { label: 'End anyway', run: () => onEndAnyway(sessionId) }
          : transition.desired === 'running'
            ? { label: 'Try again', run: () => onResume(sessionId) }
            : { label: 'Try again', run: () => onHibernate(sessionId) }
  return (
    <View
      style={failed ? lifecycleBarStyles.offlineBanner : lifecycleBarStyles.transitionBanner}
      testID={failed ? 'lifecycle-refused' : 'lifecycle-transition'}
      accessibilityRole={failed ? 'alert' : 'text'}
      accessibilityLiveRegion="polite"
    >
      <Text style={failed ? lifecycleBarStyles.offlineText : lifecycleBarStyles.transitionText}>
        {sessionTransitionLabel(transition)}
      </Text>
      {retry ? (
        <Pressable
          onPress={retry.run}
          accessibilityRole="button"
          testID="lifecycle-retry"
          hitSlop={8}
          style={lifecycleBarStyles.target}
        >
          <Text style={lifecycleBarStyles.transitionAction}>{retry.label}</Text>
        </Pressable>
      ) : null}
    </View>
  )
}

export const lifecycleBarStyles = StyleSheet.create({
  /**
   * THE OFFLINE-MACHINE BANNER (this issue) — the phone's copy of the
   * desktop's `transcript-offline-banner` (POD-4830): the same
   * "machine '<name>' is offline — showing last known transcript" copy from
   * the same live-terminal predicate and the same live presence, cleared on
   * reattach. Danger tone, bar chrome like the lifecycle banner above it.
   */
  /** The session on its way somewhere (POD-6399): the bar chrome, neutral. */
  transitionBanner: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    backgroundColor: color.bar,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.hairlineBar,
    paddingHorizontal: space.md,
    paddingVertical: space.xs + 1,
  },
  transitionText: {
    ...sans(500),
    flex: 1,
    color: color.textDim,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny, 'prose'),
  },
  transitionAction: {
    ...sans(600),
    color: color.dangerText,
    fontSize: font.tiny,
  },
  /** A banner's action. The web has no hit slop on a bare Pressable. */
  target:
    Platform.OS === 'web'
      ? { minHeight: 44, justifyContent: 'center', paddingHorizontal: space.sm }
      : {},
  offlineBanner: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    ...(Platform.OS === 'web' ? { gap: space.sm } : null),
    backgroundColor: color.dangerSoft,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.danger,
    paddingHorizontal: space.md,
    paddingVertical: space.xs + 1,
  },
  offlineText: {
    ...sans(500),
    flex: 1,
    color: color.dangerText,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny, 'prose'),
  },
})
