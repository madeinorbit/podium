import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import type { SessionView } from '@podium/client-core/session-values'
import {
  matchesQuestionInteraction,
  pendingAskFromState,
  sessionCardModel,
  sessionTerminalOutlook,
} from '@podium/client-core/values'
import { readPageIssue } from '@podium/client-graph/issue-page'
import { LOADING } from '@podium/client-graph/loading'
import { isGone } from '@podium/client-graph/lookup'
import { useRouter } from 'expo-router'
import { StyleSheet, Text, View } from 'react-native'
import { issueObserver } from '../client/issue-observer'
import { useMobilePool } from '../client/mobile-pool'
import type { MobileTrpc } from '../client/trpc'
import { useSessionContextQuestion } from '../client/use-session-context'
import { usePendingQuestion } from '../hooks/usePendingQuestion'
import { menuAnswer, useAnswerSession } from '../lib/answer-session'
import { sessionHref } from '../lib/session-route'
import { color, font, radius, sans, space } from '../theme/theme'
import { AskQuestionCard } from './AskQuestionCard'
import { OpenTerminalContext } from './open-terminal'
import { PressableScale } from './PressableScale'
import { SessionCard } from './SessionCard'

/**
 * A needs-you card that can be answered without leaving the Inbox: when the
 * agent is blocked on an AskUserQuestion, the options render inline.
 */
const NeedsYouCard = issueObserver(function NeedsYouCard({
  session,
  issue,
  now,
}: {
  session: SessionView
  issue: IssueViewModel | undefined
  now: number
}) {
  const router = useRouter()
  const answerSession = useAnswerSession()
  const continueSession = useCommands<MobileTrpc>().sessions.continueSession
  const needsQuestion = session.agentState?.phase === 'needs_user'
  // The driver reports the menu and the id required to answer it (POD-9065).
  // Include that id in the revision (POD-9056) so we refetch when the stored
  // question arrives after the state change and the server replaces the row.
  const question = useSessionContextQuestion(session.sessionId)
  const fromTranscript = usePendingQuestion(
    session.sessionId,
    needsQuestion,
    `${session.agentState?.since ?? ''}|${question?.id ?? ''}`,
  )
  // Claude Code writes an AskUserQuestion into its transcript only once the call
  // RESOLVES, so for the whole time the agent is actually waiting the fetch above
  // finds nothing — and this card, the one surface built for answering from the
  // phone, had nothing to draw (POD-1273). The hook channel announced the whole
  // interview when the dialog opened; take it from state whenever the transcript
  // is still silent. A daemon too old to carry `need.interview` yields nothing
  // here and the fetch stays the only source, exactly as before.
  const fromState = pendingAskFromState(
    session.agentState?.need,
    session.status,
    session.agentState?.phase,
    fromTranscript !== null,
    question,
  )
  const pending = fromTranscript ?? fromState?.item ?? null
  const retryable = session.agentState?.phase === 'errored' && session.agentState.error?.retryable
  const base = sessionCardModel(session, issue, now)
  // The inline question card repeats the summary verbatim — drop the quote then.
  const model = pending ? { ...base, summary: null } : base

  return (
    <ObservedSessionCard
      model={model}
      issue={issue}
      session={session}
      agentColor={session.agentColor}
      onPress={() => router.push(sessionHref(session.sessionId, '/work'))}
    >
      {pending ? (
        <View style={styles.inlineQuestion}>
          <OpenTerminalContext.Provider
            value={
              sessionTerminalOutlook(session) !== 'none'
                ? () => router.push(`/session/${encodeURIComponent(session.sessionId)}/terminal`)
                : undefined
            }
          >
            <AskQuestionCard
              key={question?.id}
              item={pending}
              live
              interactionId={question?.id}
              awaitingMenu={question === undefined}
              onAnswer={async (answer) => {
                if ('reply' in answer) throw new Error('This question requires a session chat.')
                if (
                  question &&
                  (answer.interactionId !== question.id ||
                    !answer.question ||
                    !matchesQuestionInteraction(question, answer.question))
                )
                  throw new Error('The question changed; wait for the current menu.')
                // A `session.answer` record (POD-6415).
                const sent = await answerSession(session.sessionId, menuAnswer(answer))
                if (!sent.ok) throw new Error(sent.reason ?? 'answer not delivered')
              }}
            />
          </OpenTerminalContext.Provider>
        </View>
      ) : null}
      {retryable ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Continue after error"
          onPress={() => void continueSession(session.sessionId)}
          style={styles.continueBtn}
        >
          <Text style={styles.continueText}>Continue</Text>
        </PressableScale>
      ) : null}
    </ObservedSessionCard>
  )
})

export const InboxSessionRow = issueObserver(function InboxSessionRow({
  id,
  needsYou = false,
  onLongPress,
}: {
  id: string
  needsYou?: boolean
  onLongPress?: (issueId: string) => void
}) {
  const pool = useMobilePool()
  const router = useRouter()
  if (!pool) return null
  // LOADING suspends under issueObserver; a Gone session leaves the list
  // instead of drawing a card of blank fields.
  const lookup = pool.model('session', id)
  if (lookup === LOADING) throw LOADING
  if (isGone(lookup)) return null
  const session = lookup as unknown as SessionView
  const issue = session.issueId ? readPageIssue(pool, session.issueId) : undefined
  if (issue === LOADING) throw LOADING
  if (needsYou) return <NeedsYouCard session={session} issue={issue} now={0} />
  return (
    <ObservedSessionCard
      model={sessionCardModel(session, issue)}
      issue={issue}
      session={session}
      agentColor={session.agentColor}
      onPress={() => router.push(sessionHref(session.sessionId, '/work'))}
      onLongPress={issue && onLongPress ? () => onLongPress(issue.id) : undefined}
    />
  )
})
const ObservedSessionCard = issueObserver(SessionCard)

const styles = StyleSheet.create({
  inlineQuestion: {
    marginTop: space.xs,
  },
  continueBtn: {
    marginTop: space.xs,
    backgroundColor: color.accent,
    borderRadius: radius.md,
    alignItems: 'center',
    paddingVertical: space.sm + 3,
  },
  continueText: {
    ...sans(700),
    color: color.onAccent,
    fontSize: font.small,
  },
})
