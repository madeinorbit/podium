import type { IssueViewModel } from '@podium/client-core/replica'
import { useState } from 'react'
import { Platform, StyleSheet, Text, View } from 'react-native'
import { color, font, leading, monoLabel, radius, sans, space } from '../theme/theme'
import { PressableScale } from './PressableScale'

const WEB = Platform.OS === 'web'

/** The task-owned human question, actionable without a global decision queue. */
export function IssueQuestionCard({
  issue,
  onAnswer,
  onOpenSession,
  onResolve,
}: {
  issue: IssueViewModel
  onAnswer?: (answer: string) => Promise<void>
  onOpenSession?: () => void
  onResolve: () => Promise<void>
}) {
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)
  /** The question already answered from here, and what was said. It stays up
   *  until the agent takes the answer, so the card says it went out. */
  const [answered, setAnswered] = useState<{ question: string; answer: string } | null>(null)
  const options = issue.asked?.options ?? []
  const question = issue.asked?.question?.trim() || 'This task is waiting for human input.'
  const sent = WEB && answered?.question === question ? answered.answer : null

  const commit = async (action: () => Promise<void>) => {
    setSending(true)
    setFailed(false)
    try {
      await action()
      return true
    } catch {
      setFailed(true)
      return false
    } finally {
      setSending(false)
    }
  }

  return (
    <View style={styles.card} testID="issue-question-card">
      <View style={styles.headingRow}>
        <Text style={WEB ? styles.labelWeb : styles.label}>
          {WEB ? 'Decision needed' : 'DECISION NEEDED'}
        </Text>
        {sending ? <Text style={styles.meta}>{WEB ? 'Sending…' : 'sending…'}</Text> : null}
        {failed ? (
          <Text style={styles.error} accessibilityRole="alert">
            {WEB ? 'Not sent. Try again.' : 'not sent — try again'}
          </Text>
        ) : null}
      </View>
      <Text style={styles.question}>{question}</Text>
      {sent ? (
        <Text style={styles.sent} accessibilityLiveRegion="polite">
          You answered: {sent}
        </Text>
      ) : options.length > 0 && onAnswer ? (
        <View style={styles.options}>
          {options.map((option) => (
            <PressableScale
              key={option}
              accessibilityRole="button"
              accessibilityLabel={option}
              disabled={sending}
              onPress={() =>
                void commit(() => onAnswer(option)).then((ok) => {
                  if (ok) setAnswered({ question, answer: option })
                })
              }
              style={({ pressed }) => [
                styles.option,
                sending && styles.muted,
                WEB && pressed && styles.pressed,
              ]}
            >
              <Text style={styles.optionText}>{option}</Text>
            </PressableScale>
          ))}
        </View>
      ) : null}
      <View style={styles.actions}>
        {onOpenSession ? (
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Answer in session"
            disabled={sending}
            onPress={onOpenSession}
            style={({ pressed }) => [
              styles.primary,
              WEB && styles.actionWeb,
              WEB && pressed && styles.pressed,
            ]}
          >
            <Text style={styles.primaryText}>Answer in session</Text>
          </PressableScale>
        ) : null}
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Mark question resolved"
          disabled={sending}
          onPress={() => void commit(onResolve)}
          style={({ pressed }) => [
            styles.resolve,
            WEB && styles.resolveWeb,
            WEB && styles.actionWeb,
            WEB && pressed && styles.pressed,
          ]}
        >
          <Text style={[styles.resolveText, WEB && styles.resolveTextWeb]}>Mark resolved</Text>
        </PressableScale>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    // The page's own gutter on the web; iOS insets it inside its bleed row.
    marginHorizontal: WEB ? 0 : space.lg,
    marginTop: WEB ? 0 : space.md,
    borderWidth: 1,
    borderColor: color.needsYouBorder,
    borderRadius: WEB ? radius.card : radius.md,
    backgroundColor: color.needsYouSoft,
    padding: WEB ? space.lg : space.md,
    gap: WEB ? space.md : space.sm,
  },
  headingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  label: {
    ...monoLabel(),
    color: color.needsYouText,
  },
  labelWeb: { ...sans(600), color: color.needsYouText, fontSize: font.tiny },
  sent: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
  },
  actionWeb: { minHeight: 44, flexGrow: 1, alignItems: 'center', borderRadius: radius.control },
  resolveWeb: { paddingHorizontal: space.md, backgroundColor: color.tertiaryFill },
  resolveTextWeb: { ...sans(600), color: color.text, fontSize: font.small },
  pressed: { opacity: 0.7 },
  meta: {
    ...sans(400),
    marginLeft: 'auto',
    color: color.textDim,
    fontSize: font.tiny,
  },
  error: {
    ...sans(400),
    marginLeft: 'auto',
    color: color.dangerText,
    fontSize: font.tiny,
  },
  question: {
    ...sans(600),
    color: color.text,
    fontSize: font.body,
    lineHeight: leading(font.body, 'prose'),
  },
  options: {
    gap: space.sm,
  },
  option: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: color.borderStrong,
    borderRadius: radius.md,
    backgroundColor: color.elevated,
    paddingHorizontal: space.md,
    justifyContent: 'center',
  },
  optionText: {
    ...sans(500),
    color: color.body,
    fontSize: font.small,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
  },
  // Quiet accent, matching the chat ask band's primary option (2026-08-28
  // device feedback retired the filled bisque chip): a bisque keyline and
  // tinted label over a soft wash keep it the card's clear next step without
  // a solid yellow slab inside an already accent-washed card.
  primary: {
    minHeight: 40,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: color.accentBorder,
    backgroundColor: color.accentSoft,
    paddingHorizontal: space.md,
    justifyContent: 'center',
  },
  primaryText: {
    ...sans(600),
    color: color.accentTint,
    fontSize: font.small,
  },
  resolve: {
    minHeight: 40,
    paddingHorizontal: space.xs,
    justifyContent: 'center',
  },
  resolveText: {
    ...sans(500),
    color: color.textDim,
    fontSize: font.tiny,
  },
  muted: {
    opacity: 0.5,
  },
})
