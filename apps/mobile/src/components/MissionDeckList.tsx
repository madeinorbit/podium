import { Children, type ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { color, gutter, radius, space } from '../theme/theme'

export function MissionDeckList({ children }: { children: ReactNode }) {
  return (
    <ScrollView
      testID="mission-deck"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
    >
      {children}
    </ScrollView>
  )
}

export function DeckContent({ children }: { children: ReactNode }) {
  return <View style={styles.main}>{children}</View>
}

export function DeckGroup({
  children,
  header,
  heading,
  testID,
}: {
  children: ReactNode
  header?: ReactNode
  /** A heading row above the card (the phase); on iOS a native List row. */
  heading?: ReactNode
  testID: string
}) {
  return (
    <View style={styles.main}>
      {heading ?? header}
      <View testID={testID} style={styles.group}>
        {children}
      </View>
    </View>
  )
}

export function DeckRow({ children }: { children: ReactNode }) {
  return children
}

export function DeckTasks({ children }: { children: ReactNode; ids: readonly string[] }) {
  return children
}

export function DeckProposals({
  children,
  ids,
  header,
}: {
  children: ReactNode
  ids: readonly string[]
  header?: ReactNode
}) {
  if (!ids.length && !header) return null
  const rows = Children.count(children) > 0
  return (
    <View style={styles.main}>
      {header}
      <View testID="deck-proposals" style={rows ? styles.proposals : undefined}>
        {children}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: gutter, paddingTop: 12, paddingBottom: 48, gap: space.lg },
  main: { gap: space.sm },
  group: {
    backgroundColor: color.groupedCard,
    borderRadius: radius.card,
    paddingVertical: space.xs,
    overflow: 'hidden',
  },
  proposals: {
    borderRadius: radius.card,
    backgroundColor: color.groupedCard,
    overflow: 'hidden',
  },
})
