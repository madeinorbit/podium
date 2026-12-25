import { randomUUID } from '@podium/client-core/id'
import { asIssueId, asMutationId } from '@podium/model'
import { useRef } from 'react'
import { StyleSheet, View } from 'react-native'
import type { RunMutation } from '../../lib/issue-detail'
import { useProposalPorts } from '../../lib/proposal-ports'
import { color, font, leading, radius, sans, space } from '../../theme/theme'
import { PressableScale } from '../PressableScale'
import { DetailText as Text } from './DetailText'

/**
 * A proposed task's three answers on its own page. They were on the flight
 * deck's hold menu and the screening cards only, so a proposal opened from a
 * link could be started but not declined.
 */
export function ProposalDecision({
  issueId,
  busy,
  run,
  onStart,
  onDismissed,
}: {
  issueId: string
  busy: boolean
  run: RunMutation
  onStart: () => void
  onDismissed: () => void
}) {
  const ports = useProposalPorts()
  // One identity per act, so a second try after a lost answer is the same write.
  const backlog = useRef(asMutationId(randomUUID()))
  const dismiss = useRef(asMutationId(randomUUID()))
  const id = asIssueId(issueId)
  return (
    <View style={styles.card} testID="proposal-decision">
      <Text style={styles.text}>This task was proposed. Nothing runs until you accept it.</Text>
      <PressableScale
        accessibilityRole="button"
        disabled={busy}
        onPress={onStart}
        style={({ pressed }) => [styles.button, styles.primary, (busy || pressed) && styles.dimmed]}
      >
        <Text style={[styles.label, styles.primaryLabel]}>Start with agent</Text>
      </PressableScale>
      <View style={styles.row}>
        <PressableScale
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void run(() => ports.promote({ id, mutationId: backlog.current }))}
          style={({ pressed }) => [styles.button, styles.half, (busy || pressed) && styles.dimmed]}
        >
          <Text style={styles.label}>Add to backlog</Text>
        </PressableScale>
        <PressableScale
          accessibilityRole="button"
          disabled={busy}
          onPress={() =>
            void run(async () => {
              await ports.decline({ id, mutationId: dismiss.current })
              onDismissed()
            })
          }
          style={({ pressed }) => [styles.button, styles.half, (busy || pressed) && styles.dimmed]}
        >
          <Text style={styles.label}>Dismiss</Text>
        </PressableScale>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    gap: space.sm,
    padding: space.lg,
    borderRadius: radius.card,
    backgroundColor: color.groupedCard,
  },
  text: {
    ...sans(400),
    marginBottom: space.xs,
    color: color.body,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
  },
  row: { flexDirection: 'row', gap: space.sm },
  button: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space.md,
    borderRadius: radius.control,
    backgroundColor: color.tertiaryFill,
  },
  half: { flex: 1 },
  primary: { backgroundColor: color.accent },
  dimmed: { opacity: 0.6 },
  label: { ...sans(600), color: color.text, fontSize: font.small },
  primaryLabel: { color: color.onAccent },
})
