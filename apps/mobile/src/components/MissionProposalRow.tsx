import { pendingLabel, successLabel } from '@podium/client-graph/mission-proposals'
import { settled } from '@podium/client-graph/mission-view'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import { observer } from 'mobx-react-lite'
import { useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { color, font, sans, space } from '../theme/theme'
import { ActionSheet } from './ActionSheet'
import { deckColor } from './deck-colors'
import { Icon } from './Icon'
import { MoreHorizontal } from './icons'
import type { MissionProposalRowProps } from './mission-proposal-row.types'
import { PressableScale } from './PressableScale'

export const MissionProposalRow = observer(function MissionProposalRow({
  task,
  first,
  submissions,
  onSubmit,
  onPress,
}: MissionProposalRowProps) {
  const [menu, setMenu] = useState(false)
  const facts = settled(() => ({
    title: task.row.title,
    ref: task.row.displayRef,
    author: task.proposalAuthor,
  }))
  const status = submissions.byId.get(task.id)
  if (facts === LOADING) return <View accessibilityLabel="Loading proposal" />
  const busy = status?.phase === 'pending' || status?.phase === 'success'
  return (
    <>
      <View style={[styles.line, !first && styles.separated]}>
        <PressableScale
          testID="deck-proposal"
          accessibilityRole="button"
          accessibilityLabel={`Proposal ${facts.ref} ${facts.title}`}
          accessibilityState={{ busy: status?.phase === 'pending' }}
          aria-busy={status?.phase === 'pending'}
          haptic={false}
          onPress={onPress}
          onLongPress={() => setMenu(true)}
          scaleTo={1}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <View style={styles.ring} />
          <View style={styles.body}>
            <Text style={styles.title}>{facts.title}</Text>
            <Text
              style={styles.author}
            >{`${facts.ref}${facts.author ? ` · by ${facts.author}` : ''}`}</Text>
          </View>
        </PressableScale>
        {/* The hold is a shortcut; nothing on the row says it is there. */}
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={`Actions for ${facts.ref}`}
          haptic={false}
          onPress={() => setMenu(true)}
          style={({ pressed }) => [styles.more, pressed && styles.dimmed]}
        >
          <Icon as={MoreHorizontal} size={20} color={color.textDim} />
        </PressableScale>
      </View>
      {status ? (
        <Text
          role={status.phase === 'error' ? 'alert' : 'status'}
          style={[styles.receipt, status.phase === 'error' && styles.error]}
        >
          {status.phase === 'success'
            ? successLabel[status.action]
            : status.phase === 'pending'
              ? pendingLabel[status.action]
              : status.error}
        </Text>
      ) : null}
      <ActionSheet
        visible={menu}
        title={facts.title}
        onClose={() => setMenu(false)}
        actions={[
          { label: 'Start', disabled: busy, onPress: () => onSubmit('start') },
          { label: 'Add to backlog', disabled: busy, onPress: () => onSubmit('backlog') },
          { label: 'Open details', onPress },
          {
            label: 'Dismiss',
            destructive: true,
            disabled: busy,
            onPress: () => onSubmit('dismiss'),
          },
        ]}
      />
    </>
  )
})

const styles = StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'flex-start' },
  // The task rows' columns: a 20px glyph gutter 16px in, then the title.
  row: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'flex-start',
    minHeight: 44,
    gap: space.md,
    paddingLeft: space.lg,
    paddingVertical: space.sm,
  },
  pressed: { backgroundColor: color.tertiaryFill },
  dimmed: { opacity: 0.5 },
  more: { width: 48, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  separated: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.hairline },
  ring: {
    width: 12,
    height: 12,
    marginTop: 4,
    marginHorizontal: 4,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: deckColor.proposal,
  },
  title: { ...sans(400), color: color.text, fontSize: font.small, lineHeight: 20 },
  body: { flex: 1, minWidth: 0, gap: space.xs },
  author: { ...sans(400), color: color.textDim, fontSize: font.tiny, lineHeight: 18 },
  receipt: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
    paddingLeft: 48,
    paddingRight: space.lg,
    paddingBottom: space.sm,
  },
  error: { color: color.dangerText },
})
