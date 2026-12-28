import { useChatSends, useCommands } from '@podium/client-core/react'
import type { IssueViewModel, IssueWithBodies } from '@podium/client-core/replica'
import type { SessionView } from '@podium/client-core/session-values'
import { issueRepoName } from '@podium/client-core/values'
import { issueActivity } from '@podium/client-graph/issue-activity'
import { LOADING } from '@podium/client-graph/loading'
import { sandboxes } from '@podium/client-graph/sandbox-view'
import { issueWrites } from '@podium/commands/issues-synced'
import {
  type IssueCloseReason,
  type IssueId,
  IssueType,
  issueStatusMenuEntries,
  issueStatusValueOf,
  parseIssueStatusValue,
  type SessionId,
} from '@podium/model'
import { isFinished } from '@podium/model/browser'
import { issueDisplayRef } from '@podium/protocol'
import * as Clipboard from 'expo-clipboard'
import { useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { useTrpc } from '../client/hooks'
import { issueObserver as observer } from '../client/issue-observer'
import { IssueOpening, useIssueOpening } from '../client/issue-opening'
import { useMobileMemberRoster } from '../client/member-roster'
import { useMobilePool } from '../client/mobile-pool'
import { useScreenReadFocus } from '../client/screen-read-focus'
import { useMobileShell } from '../client/shell'
import type { MobileTrpc } from '../client/trpc'
import { useIssueCloseGuard } from '../client/use-issue-close'
import {
  resolveEdgeFromPool,
  useHasIssueMates,
  useIssueModel,
  useIssueReading,
  useIssueTargets,
} from '../client/use-issue-model'
import { useSessionContextBooting as useBooting } from '../client/use-session-context'
import { ActionSheet } from '../components/ActionSheet'
import { BodyPending } from '../components/BodyPending'
import { IssueCommandStatus } from '../components/CommandStatusStrip'
import { failureText } from '../components/compose/failure-text'
import { Icon } from '../components/Icon'
import { IssueCloseSheet } from '../components/IssueCloseSheet'
import { IssueQuestionCard } from '../components/IssueQuestionCard'
import { IssueTargetSheet } from '../components/IssueTargetSheet'
import {
  AlarmClock,
  Archive,
  ArchiveRestore,
  Copy,
  Flag,
  GitBranch,
  Link2,
  MessageSquare,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Replace,
  RotateCcw,
  SquareTerminal,
  Trash2,
  UserPlus,
  X,
} from '../components/icons'
import { BootstrapCrossfade, DetailSkeleton } from '../components/LaunchPlaceholders'
import { PressableScale } from '../components/PressableScale'
import { ProblemPage } from '../components/ProblemPage'
import { PendingSandboxes, useSandboxMenu } from '../components/SandboxControls'
import { Screen, type ScreenAction, type ScreenMenuEntry } from '../components/Screen'
import { PriorityGlyph, StageGlyph } from '../components/StageGlyph'
import { ErrorNote, ReferenceGroup } from '../components/task-detail/chrome'
import { DetailContent, DetailList } from '../components/task-detail/DetailList'
import { WEB } from '../components/task-detail/detail-metrics'
import { FailedStart, failedStart } from '../components/task-detail/FailedStart'
import { GitReviewSection } from '../components/task-detail/GitReviewSection'
import { IssueAgentPanel } from '../components/task-detail/IssueAgentPanel'
import { IssueBanners } from '../components/task-detail/IssueBanners'
import {
  IssueBrief,
  IssueDescriptionPreview,
  IssueTitle,
  LongFormFields,
} from '../components/task-detail/IssueBody'
import { IssueCost } from '../components/task-detail/IssueCost'
import {
  PhoneMail,
  PhoneProperties,
  PhoneTimeline,
} from '../components/task-detail/IssueModelSections'
import { PropertyBar } from '../components/task-detail/IssueProperties'
import { IssueSharedSection } from '../components/task-detail/IssueSharedSection'
import { IssueStartAction } from '../components/task-detail/IssueStartAction'
import { IssueSubIssuesSection } from '../components/task-detail/IssueSubIssues'
import { PromptSheet } from '../components/task-detail/PromptSheet'
import { ProposalDecision } from '../components/task-detail/ProposalDecision'
import { TaskOfferSummary } from '../components/task-detail/TaskOfferSummary'
import { ArtifactStrip, FoldedSection } from '../components/task-detail/TaskOverview'
import { TaskSessions } from '../components/task-detail/TaskSessions'
import { SNOOZE_CHOICES, sentenceCaseEntries } from '../components/task-detail/web-task-menu'
import { EmptyState } from '../components/ui'
import { useCollapsed } from '../hooks/useCollapsed'
import { useKeyboardLift } from '../hooks/useKeyboardHeight'
import { TASK_DETAILS_FOLD_KEY } from '../lib/fold-keys'
import { issueCommands, issueProcs, type RunMutation } from '../lib/issue-detail'
import {
  issueShellHref,
  launchAgentHref,
  sessionHref,
  sessionShellHref,
} from '../lib/session-route'
import { DELETE_TASK_TITLE, deleteTaskSubtitle } from '../lib/task-delete'
import { useRootScreenRouter } from '../navigation/use-root-screen-router'
import { color, space } from '../theme/theme'

/** Native task detail composition. Data and commands come from the shared page view.
 * Title/state, agents and actions lead; activity follows the task's reference content.
 */
export function IssueScreen(props: { dismiss?: boolean }) {
  return (
    <IssueOpening>
      <IssueScreenBody {...props} />
    </IssueOpening>
  )
}

const IssueScreenBody = observer(function IssueScreenBody({
  dismiss = false,
}: {
  dismiss?: boolean
}) {
  const params = useLocalSearchParams<{ issueId: IssueId | string[] }>()
  const issueId = decodeURIComponent(
    Array.isArray(params.issueId) ? params.issueId[0] : (params.issueId ?? ''),
  )
  const router = useRootScreenRouter()
  const issue = useIssueModel(issueId)
  const reading = useIssueReading(issueId)
  useScreenReadFocus(issue?.id)
  const booting = useBooting()

  /**
   * Back, with somewhere to go [POD-402, the trap in POD-358].
   *
   * A bare `router.back()` is fine when you arrived by tapping a row and empty
   * when you did not — reload the app on a task URL, or open one from a
   * notification, and there is no history behind this screen. The chevron then
   * did nothing at all, which on a standalone PWA (no browser back, no browser
   * chrome) leaves the task view with no exit.
   */
  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back()
    else router.replace('/issues')
  }, [router])

  // POD-541: "Task not found" is a claim about existence, made only for the
  // lookup's Gone answer (a server's verdict) once booted. A task the device does not
  // hold yet loads under the skeleton; offline it says this phone has not
  // loaded it, never that it was deleted (the desktop's three answers).
  const certainAbsence = issue === undefined && reading === 'gone' && !booting
  const unavailableOffline = issue === undefined && reading === 'offline' && !booting
  const resolved = issue !== undefined || certainAbsence || unavailableOffline

  return issue ? (
    <IssueContent issue={issue} onBack={goBack} dismiss={dismiss} />
  ) : (
    <Screen
      grouped
      underHeader
      title="Task"
      onBack={goBack}
      backAs={dismiss ? 'text' : 'chevron'}
      backLabel={dismiss ? 'Done' : undefined}
    >
      <BootstrapCrossfade resolved={resolved} placeholder={<DetailSkeleton />}>
        {certainAbsence ? (
          WEB ? (
            <ProblemPage
              title="Task not found"
              detail="It may have been deleted, or you do not have access to it."
              primary={{ label: 'Go to Tasks', onPress: () => router.replace('/issues') }}
            />
          ) : (
            <EmptyState title="Task not found." fill />
          )
        ) : unavailableOffline && WEB ? (
          <ProblemPage
            title="Not available offline"
            detail="This phone has not loaded this task yet. It opens once the connection is back."
            primary={{ label: 'Go to Tasks', onPress: () => router.replace('/issues') }}
          />
        ) : unavailableOffline ? (
          <EmptyState
            title="Not available offline"
            body="This phone has not loaded this task yet. It opens once the connection is back."
            fill
          />
        ) : null}
      </BootstrapCrossfade>
    </Screen>
  )
})

/** Which single-level sheet the page is showing. One at a time, by construction
 *  — a sheet raised over a sheet is the nested-modal case react-native-web does
 *  not handle, and this union makes it unrepresentable. */
type OpenSheet =
  | null
  | { kind: 'stage' }
  | { kind: 'priority' }
  | { kind: 'type' }
  | { kind: 'parent' }
  | { kind: 'relation-type' }
  | { kind: 'relation-target'; type: (typeof RELATION_TYPES)[number] }
  | { kind: 'supersede' }
  | { kind: 'duplicate' }
  | { kind: 'snooze' }
  | { kind: 'comment' }
  | { kind: 'confirm-merge' }
  | { kind: 'confirm-delete' }
  | { kind: 'confirm-archive' }
  /** Carries the ending being recorded — the guard is raised BY a close, so it
   *  has to remember which one it is guarding (POD-1129). */
  | { kind: 'confirm-close'; reason: IssueCloseReason }
  | { kind: 'child-status'; child: IssueViewModel }
  | { kind: 'confirm-child-close'; child: IssueViewModel; reason: IssueCloseReason }
  | { kind: 'flag' }
  | { kind: 'add-child' }

/** The relation kinds the phone offers. `supersedes` and `duplicates` are
 *  deliberately absent: parentage has its own row and supersede/duplicate are
 *  lifecycle acts on the overflow menu, so offering them here would let the same
 *  fact be stated two ways. */
const _EMPTY_ISSUES: IssueViewModel[] = []
const EMPTY_SESSIONS: SessionView[] = []
const EMPTY_TARGET_IDS: string[] = []

const RELATION_TYPES = ['blocked-by', 'related', 'discovered-from'] as const
const RELATION_LABEL: Readonly<Record<(typeof RELATION_TYPES)[number], string>> = {
  'blocked-by': 'Blocked by',
  related: 'Related to',
  'discovered-from': 'Discovered from',
}
const capitalized = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)

const IssueContent = observer(function IssueContent({
  issue,
  onBack,
  dismiss,
}: {
  issue: IssueWithBodies
  onBack: () => void
  dismiss: boolean
}) {
  const router = useRootScreenRouter()
  const trpc = useTrpc()
  // The picked action set doubles as the page's IssueWriteActions — every
  // field is identity-stable, so this subscription never re-renders the page.
  const actions = useCommands<MobileTrpc>()
  const conversationSends = useChatSends()

  const hasCloseBlockers = useIssueCloseGuard()
  const sendChat = conversationSends.sendChat
  const pool = useMobilePool()
  // The task page owns the roster's demand while shown: on a shared instance
  // it names the assignee and other members' sessions (POD-6297).
  const roster = useMobileMemberRoster()
  const views = useIssueOpening()
  const detail = views?.row(issue.id)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Field edits, closes and pins report their failure on the shell's banner
  // too. The same failure is said once: the banner has it, the band lets go.
  const failure = useRef<string | null>(null)
  const shellMessage = useMobileShell().error?.message
  useEffect(() => {
    if (WEB && error !== null && shellMessage !== undefined && shellMessage === failure.current)
      setError(null)
  }, [error, shellMessage])
  const [sheet, setSheet] = useState<OpenSheet>(null)
  const targetPickerOpen =
    sheet?.kind === 'parent' ||
    sheet?.kind === 'relation-target' ||
    sheet?.kind === 'supersede' ||
    sheet?.kind === 'duplicate'
  const [targetQuery, setTargetQuery] = useState('')
  const [targetLimit, setTargetLimit] = useState(14)
  const targets = useIssueTargets(issue, targetPickerOpen, targetQuery, targetLimit + 1)
  const mates = targets?.slice(0, targetLimit) ?? EMPTY_TARGET_IDS
  useEffect(() => {
    if (!targetPickerOpen) {
      setTargetQuery('')
      setTargetLimit(14)
    }
  }, [targetPickerOpen])
  const searchTargets = (query: string) => {
    setTargetQuery(query)
    setTargetLimit(14)
  }
  const moreTargets = () => {
    if (targets && targets.length > targetLimit) setTargetLimit((limit) => limit + 14)
  }
  // The menu is built before it opens (iOS hands it to UIKit up front).
  const hasMates = useHasIssueMates(issue, true)
  const [detailsOpen, detailsCollapsed] = useDetailsFold()
  const keyboardLift = useKeyboardLift()
  // The ••• menu's hooks run before any record read below: the issue observer
  // catches LOADING inside this render, so a hook after a read that can throw
  // would change the hook count between renders. The menu is cached by its key.
  const sandbox = useSandboxMenu({ issueId: issue.id })
  const menuRun = useRef<Parameters<typeof issueMenuEntries>[1]['current']>(null as never)
  const menuCache = useRef<{ key: string; actions: readonly ScreenAction[] } | null>(null)

  /** Run a mutation, surfacing any thrown error verbatim as an inline note. */
  const run: RunMutation = async (fn) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      failure.current = e instanceof Error ? e.message : String(e)
      setError(WEB ? failureText(e) : e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const commands = issueCommands({
    trpc,
    issue,
    hasCloseBlockers,
    run,
    actions: {
      updateIssue: actions.issues.update,
      setPinned: actions.preferences.setPinned,
      deleteIssue: actions.issues.delete,
      closeIssue: actions.issues.close,
      deferIssue: actions.issues.defer,
      undeferIssue: actions.issues.undefer,
      setIssueLabels: actions.issues.setLabels,
      restoreIssue: actions.issues.restore,
      startIssueSession: actions.sessions.startIssueSession,
      issueAction: actions.sessions.issueAction,
    },
    pool,
    // Only reached when the shared derivation found something to say; a clean
    // close never gets this far (POD-1129).
    requestClose: (reason) => setSheet({ kind: 'confirm-close', reason }),
  })
  // Merging stops the task's sessions, so the phone asks before it, not after.
  const propertyCommands: typeof commands = WEB
    ? {
        ...commands,
        gitAction: (kind) =>
          kind === 'merge' ? setSheet({ kind: 'confirm-merge' }) : commands.gitAction(kind),
      }
    : commands
  const appendLocalComment = (body: string) => {
    if (pool) issueActivity(pool, issue.id).appendComment(body)
  }

  // Seats and bodies load independently: an unanswered roster must not hide
  // the task's text or its offline availability.
  const rawSessions = detail?.phoneSessions ?? EMPTY_SESSIONS
  const rawActive = detail?.dockActiveSessions ?? EMPTY_SESSIONS
  const rawMembers = detail?.memberSessions ?? EMPTY_SESSIONS
  const seatsLoading = [rawSessions, rawActive, rawMembers].find(
    (value) => typeof value === 'symbol',
  )
  const sessions = typeof rawSessions === 'symbol' ? EMPTY_SESSIONS : rawSessions
  const agents = sessions.filter((session) => session.agentKind !== 'shell')
  const parentEdge = resolveEdgeFromPool(pool, issue.parentId)
  const parent = parentEdge.render === 'issue' ? parentEdge.resolution.value : undefined
  const openIssue = (id: string) => router.push(`/issue/${encodeURIComponent(id)}`)
  const openSession = (id: SessionId) =>
    router.push(sessionHref(id, `/issue/${encodeURIComponent(issue.id)}`))
  const askingSession = sessions.find((s) => s.sessionId === issue.asked?.by) ?? sessions[0]
  // The shared page view orders open seats as desktop does: wanting attention
  // (an open offer), then the coordinator, then most recent. Its first seat
  // leads the page; a task with none open falls back to its roster.
  const active = typeof rawActive === 'symbol' ? EMPTY_SESSIONS : rawActive
  // Archived seats leave the open lists; the shared member roster keeps them,
  // so a finished task still shows (and opens) the session that did it.
  const members = typeof rawMembers === 'symbol' ? EMPTY_SESSIONS : rawMembers
  // iOS keeps its page as it is.
  const failed = WEB && !isFinished(issue) && !issue.deletedAt ? failedStart(members) : undefined
  const seats =
    active.length > 0
      ? active
      : agents.length > 0
        ? agents
        : members.filter((session) => session.agentKind !== 'shell')
  const lead = seats[0]
  const brief = issue.brief
  const panel = issue.panel

  // The ••• menu, built once per change of the facts that gate its entries.
  // Its actions reach the current commands through a ref, so an unrelated
  // render neither rebuilds the list nor re-sends the native bar items.
  // From the inspector sheet, launch replaces it: a sheet stacked on a sheet
  // leaves the chat two screens down, where the stack freezes it blank.
  const launch = () =>
    dismiss ? router.replace(launchAgentHref(issue.id)) : router.push(launchAgentHref(issue.id))
  // The task's worktree, else the folder its open agent works in (a task run in
  // the repository checkout has no worktree of its own).
  const shellHref = issue.worktreePath
    ? issueShellHref(issue.id)
    : active[0]?.cwd
      ? sessionShellHref(active[0].sessionId)
      : null
  const openShell = () => {
    // From the inspector sheet the root router closes the sheet first.
    if (shellHref) router.push(shellHref)
  }
  menuRun.current = { commands, onBack, launch, openShell }
  const menuKey = JSON.stringify({
    live: !issue.deletedAt,
    noAgents: !seatsLoading && agents.length === 0,
    pinned: issue.pinned === true,
    archived: issue.archived === true,
    finished: isFinished(issue),
    hasMates,
    snoozed: issue.deferred === true,
    branch: issue.branch ?? null,
    hasShell: shellHref !== null,
    sandbox: sandbox.item && [
      issue.machineId,
      sandbox.item.label,
      sandbox.item.hint,
      sandbox.item.disabled,
    ],
  })
  const menuTitle = issueDisplayRef(issue)
  const menuCacheKey = `${menuKey}\u0000${menuTitle}`
  if (menuCache.current?.key !== menuCacheKey) {
    const entries = issueMenuEntries(JSON.parse(menuKey) as IssueMenuFacts, menuRun, setSheet)
    const items = WEB ? sentenceCaseEntries(entries) : entries
    if (sandbox.item && !issue.deletedAt) items.unshift(sandbox.item)
    menuCache.current = {
      key: menuCacheKey,
      actions: [{ label: 'More actions', icon: MoreHorizontal, items, menuTitle }],
    }
  }
  const menuBarActions = menuCache.current.actions

  /**
   * Dismiss THIS sheet, and only if it is still the one showing.
   *
   * Not `() => setSheet(null)`. The sheet primitive fires `onClose` when its
   * close ANIMATION finishes, not when the dismissal starts, and two of these
   * flows open a second sheet from the first one's action (pick a relation type
   * then a target; choose Archive then confirm). A blanket clear therefore
   * arrives ~250ms late and closes the sheet that just opened. Keying the clear
   * on the kind makes the stale callback a no-op.
   */
  const closeIf = (kind: NonNullable<OpenSheet>['kind']) => () =>
    setSheet((cur) => (cur?.kind === kind ? null : cur))
  const resolveEdge = (id: string | undefined | null) => resolveEdgeFromPool(pool, id)

  const proposed = WEB && issue.stage === 'proposed' && !issue.deletedAt
  // What waits on the operator: the page's banners, the open question and the
  // offer. The phone web leads with them; iOS keeps them below its session list.
  const decision = (
    <>
      <IssueBanners
        issue={issue}
        busy={busy}
        commands={commands}
        onRestored={onBack}
        {...(WEB ? { resolveEdge, onOpenIssue: openIssue } : {})}
      />
      {proposed ? (
        <ProposalDecision
          issueId={issue.id}
          busy={busy}
          run={run}
          onStart={launch}
          onDismissed={onBack}
        />
      ) : null}
      {issue.needsHuman ? (
        <View style={styles.question}>
          <IssueQuestionCard
            issue={issue}
            onAnswer={
              askingSession
                ? async (answer) => {
                    // A chat send like any other (POD-4762): waits for the
                    // server, wakes a parked session first.
                    await sendChat({
                      sessionId: askingSession.sessionId,
                      text: answer,
                      wake: true,
                    })
                  }
                : undefined
            }
            onOpenSession={askingSession ? () => openSession(askingSession.sessionId) : undefined}
            // The card awaits its resolver; the command is fire-and-forget
            // through the page's runner, which already owns the busy/error pair.
            onResolve={async () => commands.resolveNeedsHuman()}
          />
        </View>
      ) : null}

      <TaskOfferSummary
        issue={issue}
        lead={lead}
        onOpenSession={openSession}
        onComment={(text) => commands.postComment(text, appendLocalComment)}
      />
    </>
  )
  // An empty group would still take the list's gap.
  const decisionOpen =
    proposed ||
    issue.needsHuman ||
    !!issue.deletedAt ||
    !!issue.supersededBy ||
    !!issue.duplicateOf ||
    !!issue.suggestedStage ||
    !!lead?.offer ||
    issue.activityNotes === LOADING ||
    !!issue.activityNotes?.trim()

  const repoName = issueRepoName(issue)
  const breadcrumb = parent
    ? `${repoName} › ${issueDisplayRef(parent)}${parent.archived ? ' · archived' : ''}`
    : repoName

  return (
    <Screen
      grouped
      // Content scrolls under the transparent bar (POD-2387); the ScrollView
      // insets itself below it.
      underHeader
      title={issueDisplayRef(issue)}
      refreshing={detail?.refreshing ?? false}
      // The desktop header's breadcrumb, at phone width: repo, then the parent's
      // ref when there is one. A nested task whose only mention of its parent
      // was inside a collapsed fold read as top-level work — the same confusion
      // the board's nesting exists to remove.
      subtitle={breadcrumb}
      onBack={onBack}
      backAs={dismiss ? 'text' : 'chevron'}
      backLabel={dismiss ? 'Done' : undefined}
      actions={menuBarActions}
    >
      {/* The keyboard contract the chat screens carry: inline editors (title,
          description, sub-task) stay above the keyboard. The lift is the
          keyboard's own overlap (see useKeyboardHeight). The sheets stay
          outside: they are modal layers and place themselves. */}
      <View style={[styles.flex, { paddingBottom: keyboardLift }]} testID="issue-keyboard-avoider">
        <DetailList>
          <DetailContent>
            <View style={styles.header} testID="issue-detail-header">
              <IssueTitle issue={issue} busy={busy} commands={commands} />
              {sandbox.panel}
              <PendingSandboxes issueId={issue.id} />
              <PropertyBar
                issue={issue}
                statusOnly
                onStage={() => setSheet({ kind: 'stage' })}
                onPriority={() => setSheet({ kind: 'priority' })}
                onType={() => setSheet({ kind: 'type' })}
                onSelect={{
                  status: commands.selectStatus,
                  priority: (priority) => commands.update({ priority }),
                  type: (type) => commands.update({ type }),
                }}
              />
              <IssueSharedSection
                issue={issue}
                roster={roster}
                busy={busy}
                onReassign={(assignee) => commands.update({ assignee })}
              />
              <IssueCommandStatus issueId={issue.id} />
            </View>
          </DetailContent>
          {WEB && decisionOpen ? <DetailContent>{decision}</DetailContent> : null}
          {seatsLoading ? (
            <BodyPending label="Agents and sessions" unavailable={detail?.sessionsUnavailable} />
          ) : (
            <TaskSessions issue={issue} sessions={active} onOpenSession={openSession} />
          )}
          <IssueSubIssuesSection
            key={issue.id}
            issue={issue}
            busy={busy}
            commands={commands}
            onOpen={openIssue}
            onStatus={(child) => setSheet({ kind: 'child-status', child })}
            onAdd={() => setSheet({ kind: 'add-child' })}
          />
          {failed ? (
            <DetailContent>
              <FailedStart
                session={failed}
                onOpenSession={openSession}
                reasonShown={!!pool && !!sandboxes(pool).at(failed.machineId)}
              />
            </DetailContent>
          ) : null}
          {!seatsLoading && !proposed ? <IssueStartAction issue={issue} onStart={launch} /> : null}
          {WEB ? null : <IssueCost issueId={issue.id} />}
          <DetailContent bleed>
            {WEB ? null : decision}
            <PhoneMail issue={issue} />
            <ReferenceGroup>
              <IssueDescriptionPreview issue={issue} busy={busy} commands={commands} />
              {issue.acceptance?.trim() ? (
                <LongFormFields issue={issue} busy={busy} commands={commands} />
              ) : null}
              {brief === LOADING || brief?.trim() ? <IssueBrief issue={issue} /> : null}
              {panel === LOADING ? (
                <BodyPending
                  label="Artifacts and deferred items"
                  unavailable={issue.panelUnavailable}
                />
              ) : panel?.artifacts?.length ? (
                <FoldedSection label="Artifacts" count={String(panel.artifacts.length)}>
                  <ArtifactStrip issue={issue}>
                    <IssueAgentPanel issue={issue} only="artifacts" />
                  </ArtifactStrip>
                </FoldedSection>
              ) : null}
              {panel !== LOADING && panel?.deferred?.length ? (
                <FoldedSection label="Deferred" count={String(panel.deferred.length)}>
                  <IssueAgentPanel issue={issue} only="deferred" />
                </FoldedSection>
              ) : null}
              {issue.worktreePath ? (
                <FoldedSection label="Changes">
                  <GitReviewSection
                    root={issue.worktreePath}
                    headless
                    {...(issue.machineId === undefined ? {} : { machineId: issue.machineId })}
                  />
                </FoldedSection>
              ) : null}
              <PhoneProperties
                issue={issue}
                busy={busy}
                commands={propertyCommands}
                open={detailsOpen}
                onToggle={detailsCollapsed}
                onOpenSession={openSession}
                onOpenIssue={openIssue}
                onPickParent={() => setSheet({ kind: 'parent' })}
                onAddRelation={() => setSheet({ kind: 'relation-type' })}
                onPriority={() => setSheet({ kind: 'priority' })}
                onType={() => setSheet({ kind: 'type' })}
              />
              <FoldedSection label="Activity" testID="issue-activity-fold">
                <PhoneTimeline
                  issue={issue}
                  busy={busy}
                  commands={commands}
                  {...(WEB ? { onComment: () => setSheet({ kind: 'comment' }) } : {})}
                />
              </FoldedSection>
            </ReferenceGroup>
            {WEB ? <IssueCost issueId={issue.id} /> : null}
          </DetailContent>
        </DetailList>

        {/* Pinned to the bottom, not placed where the failing control was. A
          rebase fired from the Details fold at the bottom of a long page would
          otherwise report its error a full screen above the thumb that asked
          for it. */}
        {error ? (
          <View style={styles.errorBand}>
            {WEB ? (
              <>
                <View style={styles.errorText}>
                  <ErrorNote message={error} />
                </View>
                <PressableScale
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss"
                  onPress={() => setError(null)}
                  style={styles.errorDismiss}
                >
                  <Icon as={X} size={18} color={color.dangerText} />
                </PressableScale>
              </>
            ) : (
              <ErrorNote message={error} />
            )}
          </View>
        ) : null}
      </View>

      <PromptSheet
        visible={sheet?.kind === 'add-child'}
        title="Add sub-task"
        placeholder="Sub-task title"
        confirmLabel="Add"
        onConfirm={(title) => {
          if (title.trim()) commands.createSubIssue(title.trim())
        }}
        {...(WEB
          ? {
              required: true,
              submit: (title: string) =>
                issueProcs(trpc).issues.create.mutate({
                  repoPath: issue.repoPath,
                  title,
                  parentId: issue.id,
                  startNow: false,
                }),
            }
          : {})}
        onClose={closeIf('add-child')}
      />

      <PromptSheet
        visible={sheet?.kind === 'comment'}
        title="Comment"
        hint="Posted on this task. @mention an agent to reach it."
        placeholder="Comment, or @mention an agent…"
        confirmLabel="Post"
        required
        onConfirm={() => {}}
        submit={async (body) => {
          await issueWrites(trpc).addComment.mutate({ id: issue.id, body })
          appendLocalComment(body)
        }}
        onClose={closeIf('comment')}
      />

      <ActionSheet
        visible={sheet?.kind === 'snooze'}
        title="Snooze"
        actions={SNOOZE_CHOICES.map((choice) => ({
          label: choice.label,
          onPress: () => commands.defer(choice.until(Date.now())),
        }))}
        onClose={closeIf('snooze')}
      />

      <ActionSheet
        visible={sheet?.kind === 'confirm-merge'}
        title={`Merge into ${issue.parentBranch}?`}
        subtitle="Fast-forward only. The sessions on this task stop."
        actions={[{ label: 'Merge', onPress: () => commands.gitAction('merge') }]}
        onClose={closeIf('confirm-merge')}
      />

      <ActionSheet
        visible={sheet?.kind === 'stage'}
        title="Status"
        // ONE list, the desktop's (POD-1074): the open lanes, then the endings
        // named as states — Done, Cancelled, Duplicate — each carrying its own
        // hint. The glyph rides every row, exactly as it does in the desktop's
        // status menu: the statuses are a shape language before they are words,
        // and a picker that drops the shape teaches a different vocabulary from
        // the board the operator just came from.
        actions={issueStatusMenuEntries().map((entry) => ({
          label: entry.label,
          ...(entry.hint ? { hint: entry.hint } : {}),
          icon: <StageGlyph stage={entry.status} size={15} ground={color.surface} />,
          selected: entry.value === issueStatusValueOf(issue),
          onPress: () => commands.selectStatus(entry.value),
        }))}
        onClose={closeIf('stage')}
      />

      <ActionSheet
        visible={sheet?.kind === 'priority'}
        title="Priority"
        actions={[0, 1, 2, 3, 4].map((p) => ({
          label: `P${p}`,
          icon: <PriorityGlyph priority={p} size={15} />,
          selected: issue.priority === p,
          onPress: () => commands.update({ priority: p }),
        }))}
        onClose={closeIf('priority')}
      />

      <ActionSheet
        visible={sheet?.kind === 'type'}
        title="Type"
        actions={IssueType.options.map((t) => ({
          label: WEB ? capitalized(t) : t,
          selected: issue.type === t,
          onPress: () => commands.update({ type: t }),
        }))}
        onClose={closeIf('type')}
      />

      <IssueTargetSheet
        visible={sheet?.kind === 'parent'}
        loading={targets === null}
        title="Parent"
        subtitle={
          targets?.length === 0 && !targetQuery
            ? 'No other task in this repo to nest under.'
            : undefined
        }
        ids={mates}
        query={targetQuery}
        onQueryChange={searchTargets}
        onEndReached={moreTargets}
        onPick={(target) => commands.setParent(target.id)}
        onClose={closeIf('parent')}
      />

      <ActionSheet
        visible={sheet?.kind === 'relation-type'}
        title="Add relation"
        actions={RELATION_TYPES.map((type) => ({
          label: WEB ? RELATION_LABEL[type] : type,
          onPress: () => setSheet({ kind: 'relation-target', type }),
        }))}
        onClose={closeIf('relation-type')}
      />

      <IssueTargetSheet
        visible={sheet?.kind === 'relation-target'}
        loading={targets === null}
        title={
          sheet?.kind === 'relation-target' ? (WEB ? RELATION_LABEL[sheet.type] : sheet.type) : ''
        }
        ids={mates}
        query={targetQuery}
        onQueryChange={searchTargets}
        onEndReached={moreTargets}
        onPick={(target) => {
          if (sheet?.kind === 'relation-target') commands.addRelation(sheet.type, target.id)
        }}
        onClose={closeIf('relation-target')}
      />

      <IssueTargetSheet
        visible={sheet?.kind === 'supersede'}
        loading={targets === null}
        title="Supersede with"
        subtitle="This task is closed as replaced by the one you pick."
        ids={mates}
        query={targetQuery}
        onQueryChange={searchTargets}
        onEndReached={moreTargets}
        onPick={(target) => commands.supersedeWith(target.id)}
        onClose={closeIf('supersede')}
      />

      {WEB ? (
        <IssueTargetSheet
          visible={sheet?.kind === 'duplicate'}
          loading={targets === null}
          title="Duplicate of"
          subtitle="This task is closed as a copy of the one you pick."
          ids={mates}
          query={targetQuery}
          onQueryChange={searchTargets}
          onEndReached={moreTargets}
          onPick={(target) => commands.duplicateOf(target.id)}
          onClose={closeIf('duplicate')}
        />
      ) : null}

      <ActionSheet
        visible={sheet?.kind === 'child-status'}
        title={sheet?.kind === 'child-status' ? `${issueDisplayRef(sheet.child)} status` : 'Status'}
        actions={
          sheet?.kind === 'child-status'
            ? issueStatusMenuEntries().map((entry) => ({
                label: entry.label,
                ...(entry.hint ? { hint: entry.hint } : {}),
                icon: <StageGlyph stage={entry.status} size={15} ground={color.surface} />,
                selected: entry.value === issueStatusValueOf(sheet.child),
                onPress: () => selectChildStatus(sheet.child, entry.value),
              }))
            : []
        }
        onClose={closeIf('child-status')}
      />

      <ActionSheet
        visible={sheet?.kind === 'confirm-delete'}
        title={DELETE_TASK_TITLE}
        subtitle={deleteTaskSubtitle(sessions.length)}
        actions={[
          {
            label: 'Delete',
            destructive: true,
            onPress: () => commands.deleteIssue(onBack),
          },
        ]}
        onClose={closeIf('confirm-delete')}
      />

      <ActionSheet
        visible={sheet?.kind === 'confirm-archive'}
        title="Archive this open task?"
        subtitle="It leaves active views, but it is not closed and its sessions are not retired."
        actions={[{ label: 'Archive', onPress: commands.toggleArchived }]}
        onClose={closeIf('confirm-archive')}
      />

      {/* Not an `ActionSheet` with a subtitle: what a close would cost is a LIST
          — a count of retired decisions, a count of dirty files, each with its
          own consequence — and a two-line subtitle can hold none of it. */}
      <IssueCloseSheet
        issue={sheet?.kind === 'confirm-child-close' ? sheet.child : issue}
        reason={
          sheet?.kind === 'confirm-close' || sheet?.kind === 'confirm-child-close'
            ? sheet.reason
            : null
        }
        busy={busy}
        onConfirm={(reason) => {
          if (sheet?.kind === 'confirm-child-close') {
            void run(() => actions.issues.close(sheet.child.id, reason))
            setSheet(null)
            return
          }
          commands.closeNow(reason)
        }}
        onClose={() =>
          setSheet((current) =>
            current?.kind === 'confirm-close' || current?.kind === 'confirm-child-close'
              ? null
              : current,
          )
        }
      />

      <PromptSheet
        visible={sheet?.kind === 'flag'}
        title="Flag for human"
        hint="What should the operator decide? Optional."
        placeholder="Question…"
        confirmLabel="Flag"
        onConfirm={(q) => commands.flagForHuman(q || undefined)}
        {...(WEB
          ? {
              submit: (question: string) =>
                issueProcs(trpc).issues.setNeedsHuman.mutate({
                  id: issue.id,
                  ...(question ? { question } : {}),
                }),
            }
          : {})}
        onClose={closeIf('flag')}
      />
    </Screen>
  )

  function selectChildStatus(child: IssueViewModel, value: string): void {
    const intent = parseIssueStatusValue(value)
    if (!intent) return
    if (intent.kind === 'stage') {
      void run(() => actions.issues.update(child.id, { stage: intent.stage }))
      return
    }
    if (hasCloseBlockers(child.id)) {
      setSheet({ kind: 'confirm-child-close', child, reason: intent.reason })
      return
    }
    void run(() => actions.issues.close(child.id, intent.reason))
  }
})

interface IssueMenuFacts {
  snoozed: boolean
  branch: string | null
  live: boolean
  noAgents: boolean
  pinned: boolean
  archived: boolean
  finished: boolean
  hasMates: boolean
  /** There is a folder to open the shell in. */
  hasShell: boolean
}

/**
 * The overflow menu. Every entry is gated on DATA PRESENCE or on the task's own
 * lifecycle, exactly as the desktop's declarative menu config gates them; the
 * two acts that cannot be undone by a second tap raise a confirm sheet first.
 * This is UX gating only — the Authority re-authorizes at apply, and a denied
 * write surfaces through the same error note every command uses.
 */
function issueMenuEntries(
  facts: IssueMenuFacts,
  run: {
    readonly current: {
      commands: ReturnType<typeof issueCommands>
      onBack: () => void
      launch: () => void
      openShell: () => void
    }
  },
  setSheet: (sheet: OpenSheet) => void,
): ScreenMenuEntry[] {
  const commands = () => run.current.commands
  if (!facts.live) {
    return [
      {
        label: 'Restore Task',
        icon: RotateCcw,
        onPress: () => commands().restoreIssue(run.current.onBack),
      },
    ]
  }
  return [
    {
      items: [
        // No "Add an agent" once one is running (2026-08-27 device review): a
        // second agent launches from the mission's deck or its 3-dots menu.
        ...(facts.noAgents
          ? [
              {
                label: 'Start an Agent…',
                hint: 'Choose agent, model, effort and machine',
                icon: UserPlus,
                onPress: () => run.current.launch(),
              },
            ]
          : []),
        // With a folder, the shell the desktop dock shows. A stopped task has
        // none until its worktree is cut again, which starting a shell does.
        facts.hasShell
          ? {
              label: 'Open Shell',
              icon: SquareTerminal,
              onPress: () => run.current.openShell(),
            }
          : { label: 'Add a Shell', icon: SquareTerminal, onPress: () => commands().addShell() },
        { label: 'Add sub-task', icon: Plus, onPress: () => setSheet({ kind: 'add-child' }) },
        ...(WEB
          ? [
              {
                label: 'Add a comment…',
                icon: MessageSquare,
                onPress: () => setSheet({ kind: 'comment' }),
              },
            ]
          : []),
      ],
    },
    {
      items: [
        {
          label: facts.pinned ? 'Unpin' : 'Pin',
          icon: facts.pinned ? PinOff : Pin,
          onPress: () => commands().togglePinned(),
        },
        {
          label: facts.archived ? 'Unarchive Task' : 'Archive Task',
          icon: facts.archived ? ArchiveRestore : Archive,
          onPress: () => {
            // Archiving something still OPEN is the case that surprises people.
            if (!facts.archived && !facts.finished) {
              setSheet({ kind: 'confirm-archive' })
              return
            }
            commands().toggleArchived()
          },
        },
        ...(WEB
          ? [
              facts.snoozed
                ? { label: 'Unsnooze', icon: AlarmClock, onPress: () => commands().undefer() }
                : {
                    label: 'Snooze…',
                    icon: AlarmClock,
                    onPress: () => setSheet({ kind: 'snooze' }),
                  },
            ]
          : []),
        { label: 'Flag for Human…', icon: Flag, onPress: () => setSheet({ kind: 'flag' }) },
        ...(facts.hasMates
          ? [
              {
                label: 'Supersede With…',
                hint: 'Pick the task that replaces this one',
                icon: Replace,
                onPress: () => setSheet({ kind: 'supersede' }),
              },
              ...(WEB
                ? [
                    {
                      label: 'Duplicate of…',
                      hint: 'Close it as a copy of another task',
                      icon: Copy,
                      onPress: () => setSheet({ kind: 'duplicate' }),
                    },
                  ]
                : []),
            ]
          : []),
      ],
    },
    ...(WEB ? [{ items: linkEntries(facts.branch) }] : []),
    {
      items: [
        {
          label: 'Delete…',
          icon: Trash2,
          destructive: true,
          onPress: () => setSheet({ kind: 'confirm-delete' }),
        },
      ],
    },
  ]
}

/** The page's address and branch, for pasting elsewhere (phone web). */
function linkEntries(branch: string | null): ScreenMenuEntry[] {
  return [
    {
      label: 'Copy link',
      icon: Link2,
      onPress: () => {
        const { origin, pathname } = window.location
        void Clipboard.setStringAsync(`${origin}${pathname.replace('/inspect/', '/issue/')}`)
      },
    },
    ...(branch
      ? [
          {
            label: 'Copy branch name',
            icon: GitBranch,
            onPress: () => void Clipboard.setStringAsync(branch),
          },
        ]
      : []),
  ]
}

/** The Details fold, remembered per principal in the replica's ui-state — the
 *  same store and key namespace the sidebar's folds use, so the phone and the
 *  desktop read as one product. Closed by default: it is the reference half of
 *  the page, and the activity feed should not start below a screenful of it. */
function useDetailsFold(): [boolean, () => void] {
  const [collapsed, toggle] = useCollapsed(TASK_DETAILS_FOLD_KEY, true)
  return [!collapsed, toggle]
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  content: {
    paddingHorizontal: space.lg,
    paddingTop: space.lg,
    paddingBottom: space.xxl,
    gap: space.xl,
  },
  header: {
    gap: space.sm,
  },
  question: {},
  errorText: { flex: 1, minWidth: 0 },
  errorDismiss: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  errorBand: {
    ...(WEB
      ? { flexDirection: 'row' as const, alignItems: 'center' as const, paddingLeft: 20 }
      : { paddingHorizontal: space.lg, paddingVertical: space.sm }),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
    backgroundColor: color.dangerSoft,
  },
})
