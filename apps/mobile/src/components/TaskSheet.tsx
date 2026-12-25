import { relativeTime } from '@podium/client-core/focus'
import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel, IssueWithBodies } from '@podium/client-core/replica'
import type { SessionView } from '@podium/client-core/session-values'
import { operationalState, sessionTitle } from '@podium/client-core/values'
import type { DetailSession } from '@podium/client-graph/issue-page'
import { type PageIssue, readPageIssue } from '@podium/client-graph/issue-page'
import { childProgressOf } from '@podium/client-graph/lookup'
import type { MobxPool } from '@podium/client-graph/pool'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import { issueWrites } from '@podium/commands/issues-synced'
import {
  type IssueCloseReason,
  type IssueId,
  type IssuePanelArtifact,
  issueStatusControlLabel,
  issueStatusMenuEntries,
  issueStatusValueOf,
  machinePathSeparator,
  parseIssueStatusValue,
} from '@podium/model'
import { isFinished } from '@podium/model/browser'
import { issueDisplayRef } from '@podium/protocol'
import { useRouter } from 'expo-router'
import { useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { useHttpOrigin, useTrpc } from '../client/hooks'
import { issueObserver as observer } from '../client/issue-observer'
import { IssueOpening, useIssueOpening } from '../client/issue-opening'
import { useMobilePool } from '../client/mobile-pool'
import { useOptionalServerProfile } from '../client/server-profile-context'
import { useMobileShell } from '../client/shell'
import type { MobileTrpc } from '../client/trpc'
import { useIssueCloseGuard } from '../client/use-issue-close'
import { resolveEdgeFromPool } from '../client/use-issue-model'
import { issueArtifactHref, issueArtifactLabel } from '../lib/issue-artifacts'
import { alpha } from '../theme/mix'
import { color, font, gutter, leading, mono, radius, sans, space } from '../theme/theme'
import { ActionSheet } from './ActionSheet'
import { AgentMark, kindTone, markSize } from './AgentMark'
import { ArtifactViewer } from './ArtifactViewer'
import { BodyPending } from './BodyPending'
import { BottomSheet } from './BottomSheet'
import { Composer } from './Composer'
import { failureText } from './compose/failure-text'
import { Icon } from './Icon'
import { IdSquare } from './IdSquare'
import { IssueCloseSheet } from './IssueCloseSheet'
import { ChevronDown, ChevronRight, X } from './icons'
import { PressableScale } from './PressableScale'
import { RichMarkdown } from './RichMarkdown'
import { StageGlyph } from './StageGlyph'
import { WEB } from './task-detail/detail-metrics'
import { FailedStart, failedStart } from './task-detail/FailedStart'

const NO_SESSIONS: readonly never[] = []

/** The session row's harness chip. Named because the mark is sized from it. */
const SESSION_CHIP = 20

/**
 * THE TASK INSPECTOR — one sheet, two detents [POD-592, POD-724].
 *
 * Medium is the peek: identity, the decision band, and the beginning of the
 * scroll. Large is the whole inspector plus the comment composer.
 *
 * POD-724 made it the ONLY task-reveal surface on the phone. There were two:
 * this one, and a `TaskPeekSheet` that opened from the session header, from
 * POD-refs in chat and from the work list — a fixed-height card with
 * `animationType="slide"`, no drag, no detents, and its own subset of the same
 * facts. So "peek at a task" meant a sheet you could pull on when you arrived
 * from the deck and a sheet that ignored your finger when you arrived from the
 * transcript, and the two disagreed about what a task even shows. One object
 * now, on the shared {@link BottomSheet}, reached from everywhere.
 *
 * THE SCROLL IS LOCKED AT MEDIUM (the sheet primitive enforces it): dragging
 * content upward promotes the sheet first, and only then does the scroll take
 * over. That is the standard iOS rule and the thing that makes a two-detent
 * sheet feel like one surface rather than a window with a list glued inside it.
 */
/** The BottomSheet's exit is a spring; this is the settle it is tuned to, and
 *  what the viewer waits out before presenting (iOS drops a modal presented
 *  during another's dismissal). */
const SHEET_EXIT_MS = 280

export const TaskSheet = observer(function TaskSheet({
  pool,
  issue: suppliedIssue,
  onClose,
  onOpenSession,
  onOpenIssue,
}: {
  pool?: MobxPool | null
  /** Which task; the sheet reads it from the pool as its model. */
  issue: IssueViewModel | null
  onClose: () => void
  onOpenSession: (session: SessionView) => void
  /** Retarget the sheet at another task (a subtask row). Absent = navigate. */
  onOpenIssue?: (issue: IssueWithBodies) => void
}) {
  const trpc = useTrpc()
  const attachedPool = useMobilePool()
  pool ??= attachedPool
  const resolved = suppliedIssue && pool ? readPageIssue(pool, suppliedIssue.id) : null
  const issue = typeof resolved === 'symbol' ? null : resolved
  const router = useRouter()

  // The composer empties as it sends, so a comment that did not go out is kept
  // here, with its reason and a way to send it again.
  const [comment, setComment] = useState<
    | { state: 'posting' | 'posted'; issueId: string }
    | { state: 'failed'; issueId: string; body: string; why: string }
    | null
  >(null)
  const post = (body: string) => {
    if (!issue) return
    const issueId = issue.id
    setComment({ state: 'posting', issueId })
    issueWrites(trpc)
      .addComment.mutate({ id: issueId, body })
      .then(() => setComment({ state: 'posted', issueId }))
      .catch((cause: unknown) =>
        setComment({ state: 'failed', issueId, body, why: failureText(cause) }),
      )
  }
  const receipt = comment && comment.issueId === issue?.id ? comment : null
  const openPage = () => {
    if (!issue) return
    onClose()
    router.push(`/issue/${encodeURIComponent(issue.id)}`)
  }

  /**
   * THE ARTIFACT OPENS *ABOVE* THIS SHEET, NOT INSIDE IT.
   *
   * The viewer is a `Modal`, and it used to render inside {@link SheetBody} —
   * which is itself inside the BottomSheet's `Modal`. iOS silently drops a
   * modal presented from within another, so the tap did nothing at all: no
   * viewer, no fetch, no error (proven 2026-08-28 from the device's own URL
   * cache — every artifact type had HTTP rows except the ones opened here).
   *
   * So the row hands the artifact UP, the sheet dismisses, and the viewer
   * presents from the root once that dismissal has finished — the same
   * ordering the action sheets keep (see ActionSheet's deferral note). The
   * href is captured at press time because `issue` is null by the time the
   * viewer opens.
   */
  const [viewer, setViewer] = useState<{ artifact: IssuePanelArtifact; url: string } | null>(null)
  const openArtifact = (artifact: IssuePanelArtifact, url: string) => {
    onClose()
    setTimeout(() => setViewer({ artifact, url }), SHEET_EXIT_MS)
  }

  return (
    <>
      <IssueOpening pool={pool} open={issue !== null}>
        <BottomSheet
          visible={issue !== null}
          onClose={onClose}
          mode="detented"
          testID="task-sheet"
          head={
            issue ? (
              <SheetHead
                pool={pool}
                issue={issue}
                onOpenSession={onOpenSession}
                onOpenPage={openPage}
              />
            ) : null
          }
          footer={
            issue ? (
              <View>
                {receipt?.state === 'failed' ? (
                  <View style={styles.receipt}>
                    <Text accessibilityRole="alert" style={[styles.receiptText, styles.failed]}>
                      Comment not posted. {receipt.why}
                    </Text>
                    <PressableScale
                      accessibilityRole="button"
                      onPress={() => post(receipt.body)}
                      style={styles.receiptAction}
                    >
                      <Text style={styles.link}>Try again</Text>
                    </PressableScale>
                  </View>
                ) : receipt ? (
                  <View style={styles.receipt}>
                    <Text accessibilityLiveRegion="polite" style={styles.receiptText}>
                      {receipt.state === 'posting' ? 'Posting…' : 'Comment posted.'}
                    </Text>
                  </View>
                ) : null}
                <Composer placeholder="Comment on this task…" onSend={post} />
              </View>
            ) : null
          }
          footerRule={false}
        >
          {issue ? (
            <SheetBody
              pool={pool}
              issue={issue}
              onOpenArtifact={openArtifact}
              onOpenSession={onOpenSession}
              onOpenIssue={(target) => {
                if (onOpenIssue) return onOpenIssue(target)
                onClose()
                router.push(`/issue/${encodeURIComponent(target.id)}`)
              }}
            />
          ) : null}
        </BottomSheet>
      </IssueOpening>
      <ArtifactViewer
        artifact={viewer?.artifact ?? null}
        url={viewer?.url ?? null}
        onClose={() => setViewer(null)}
      />
    </>
  )
})

/**
 * The fixed head — bounded BY CONSTRUCTION: a ref line, a title, one control
 * row and a one-line decision band. Nothing data-sized is allowed above the
 * scroll; the desktop dock became unscrollable the moment a stack of offer
 * cards was let into its fixed region.
 */
const SheetHead = observer(function SheetHead({
  pool,
  issue,
  onOpenSession,
  onOpenPage,
}: {
  pool?: MobxPool | null
  issue: IssueWithBodies
  onOpenSession: (session: SessionView) => void
  /** The whole task page, where its question is answered and its fields edited. */
  onOpenPage: () => void
}) {
  const { update: updateIssue, close: closeIssue } = useCommands<MobileTrpc>().issues,
    { startIssueSession } = useCommands<MobileTrpc>().sessions
  const hasCloseBlockers = useIssueCloseGuard()
  const [stageOpen, setStageOpen] = useState(false)
  const [closeReason, setCloseReason] = useState<IssueCloseReason | null>(null)
  const views = useIssueOpening()
  const detail = views?.row(issue.id)
  // Refused (POD-7595): the head claims nothing about who is on the task and
  // offers no Run now or Answer: an agent may be working or asking.
  const unavailable = detail?.sessionsUnavailable === true
  const mine = unavailable ? NO_SESSIONS : (detail?.inspectorSessions ?? [])
  if (typeof mine === 'symbol') throw mine
  const asking = mine.filter((session) => session.attention)
  const op = operationalState(issue, mine)
  const presence = detail?.presence
  // An open seat only: a task whose agents all ended can be run again.
  const active = unavailable ? NO_SESSIONS : (detail?.dockActiveSessions ?? NO_SESSIONS)
  const seat = typeof active === 'symbol' ? undefined : active[0]
  // Run now's own failure: the server ends that session before it is ever open.
  const failed = WEB && !seat && !isFinished(issue) ? failedStart(mine) : undefined
  const question = issue.needsHuman ? issue.asked?.question?.trim() : undefined
  const act = asking.length > 0 || question ? 'Answer' : seat ? 'Open chat' : 'Run now'

  return (
    <View style={styles.head}>
      <View style={styles.identRow}>
        <IdSquare
          issue={issue}
          state={
            issue.needsHuman
              ? 'waiting'
              : unavailable
                ? 'idle'
                : mine.length > 0
                  ? 'working'
                  : 'queued'
          }
          size={22}
        />
        <Text style={[styles.chip, styles.chipRef]}>{issueDisplayRef(issue)}</Text>
        <View style={styles.flex} />
        <Text style={styles.chip}>P{issue.priority}</Text>
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Open task page"
          onPress={onOpenPage}
          style={({ pressed }) => [styles.open, pressed && styles.rowPressed]}
        >
          <Text style={styles.link}>Open</Text>
        </PressableScale>
      </View>

      <Text numberOfLines={2} style={styles.title}>
        {detail?.title ?? issue.title}
      </Text>

      <View style={styles.decide}>
        <PressableScale
          style={styles.stagePill}
          accessibilityRole="button"
          accessibilityLabel="Change stage"
          onPress={() => setStageOpen(true)}
        >
          <Text style={styles.stagePillText}>{issueStatusControlLabel(issue)}</Text>
          <Icon as={ChevronDown} size={16} color={color.textDim} />
        </PressableScale>
        {/* `Answer` is a ROUTE, not a second answering surface: the agent that
            stopped already has its offer card and its buttons in the transcript.
            With nobody on the task at all, the same slot starts one. */}
        {unavailable ? null : (
          <PressableScale
            style={styles.primary}
            accessibilityRole="button"
            accessibilityLabel={act}
            onPress={() => {
              const target = asking[0]
              if (target) return onOpenSession(target)
              if (question) return onOpenPage()
              // Somebody is on it: Run now would start a second agent beside them.
              if (seat) return onOpenSession(seat)
              // An `issue.begin` record (POD-6526): the session paints at once and
              // a failure is told once, on the shell's banner.
              startIssueSession({ issueId: issue.id as IssueId, mode: 'begin' })
            }}
          >
            <Text style={styles.primaryText}>{act}</Text>
          </PressableScale>
        )}
      </View>

      {failed ? <FailedStart session={failed} onOpenSession={() => onOpenSession(failed)} /> : null}

      {unavailable ? (
        <Text style={styles.presence} testID="sheet-sessions-unavailable">
          Sessions not available
        </Text>
      ) : asking.length > 0 ? (
        <View style={styles.asking}>
          <Text style={styles.askingText}>
            <Text style={styles.askingLead}>
              {asking.length} agent{asking.length === 1 ? '' : 's'}{' '}
              {asking.length === 1 ? 'is' : 'are'} asking.
            </Text>{' '}
            {asking[0]?.offer?.message?.trim() || 'Open the transcript to answer.'}
          </Text>
        </View>
      ) : question ? (
        <View style={styles.asking}>
          <Text style={styles.askingText} numberOfLines={3}>
            {question}
          </Text>
        </View>
      ) : op.state === 'waiting' ? (
        <View style={[styles.asking, styles.blocked]}>
          <Text style={[styles.askingText, styles.blockedText]}>{op.label}</Text>
        </View>
      ) : presence ? (
        <Text style={styles.presence}>{presence.text}</Text>
      ) : null}

      <SheetShellError />

      {/* The deck card gets the SAME status list as everywhere else (POD-1074),
          endings included — marking a task done from the deck is the most
          ordinary thing anyone does here. The terminal picks close with their
          reason rather than parking the row on the done lane with none. */}
      <ActionSheet
        visible={stageOpen}
        title="Status"
        onClose={() => setStageOpen(false)}
        actions={issueStatusMenuEntries().map((entry) => ({
          label: entry.label,
          ...(entry.hint ? { hint: entry.hint } : {}),
          icon: <StageGlyph stage={entry.status} size={15} ground={color.surface} />,
          selected: entry.value === issueStatusValueOf(issue),
          disabled: entry.value === issueStatusValueOf(issue),
          onPress: () => {
            const intent = parseIssueStatusValue(entry.value)
            if (!intent) return
            if (intent.kind === 'stage') {
              void updateIssue(issue.id, { stage: intent.stage }).catch(() => {})
              return
            }
            // The SAME guard the task page and the desktop raise (POD-1129),
            // over the same derivation — and raised only when it has something
            // to say, so a tidy task still closes on the press.
            if (hasCloseBlockers(issue.id)) {
              setCloseReason(intent.reason)
              return
            }
            void closeIssue(issue.id, intent.reason).catch(() => {})
          },
        }))}
      />

      <IssueCloseSheet
        issue={issue}
        reason={closeReason}
        onConfirm={(reason) => {
          void closeIssue(issue.id, reason).catch(() => {})
        }}
        onClose={() => setCloseReason(null)}
      />
    </View>
  )
})

/**
 * A status change or close that failed, said on the sheet. The shell's banner
 * carries every such failure, the server's later refusals included, but it is
 * drawn under an open sheet: dimmed at half height, covered at full. Same
 * notice, same dismissal, so it is never owed twice.
 */
function SheetShellError() {
  const { error } = useMobileShell()
  if (!error) return null
  return (
    <View style={styles.shellError} accessibilityRole="alert" testID="sheet-shell-error">
      <Text numberOfLines={3} style={[styles.receiptText, styles.failed]}>
        {error.message}
      </Text>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel="Dismiss error"
        onPress={error.dismiss}
        style={({ pressed }) => [styles.shellErrorDismiss, pressed && styles.rowPressed]}
      >
        <Icon as={X} size={18} color={color.dangerText} />
      </PressableScale>
    </View>
  )
}

const SheetBody = observer(function SheetBody({
  pool,
  issue,
  onOpenArtifact,
  onOpenSession,
  onOpenIssue,
}: {
  pool?: MobxPool | null
  issue: IssueWithBodies
  /** Hands the artifact up: the viewer must present ABOVE this sheet's modal. */
  onOpenArtifact: (artifact: IssuePanelArtifact, url: string) => void
  onOpenSession: (s: SessionView) => void
  onOpenIssue: (issue: IssueWithBodies) => void
}) {
  const httpOrigin = useHttpOrigin()
  const profile = useOptionalServerProfile()
  const views = useIssueOpening()
  const detail = views?.row(issue.id)
  const children = detail?.children ?? []
  const mine = detail?.inspectorSessions ?? []
  // Prefer the immutable hosted id. The slug fallback keeps URL-selected web
  // profiles scoped when an id is not available yet.
  const workspace = profile?.config.workspaceId ?? profile?.config.workspaceSlug
  const panel = issue.panel
  const notesUpdatedAt = issue.notesUpdatedAt
  const activityNotes = issue.activityNotes
  const description = issue.description
  const git = issue.gitState

  return (
    <View style={styles.body}>
      {/* The task in the author's own words, UNCAPPED — it sits in the scroll
          precisely so it can be. */}
      {description === LOADING ? (
        <BodyPending label="Description" unavailable={issue.descriptionUnavailable} />
      ) : description.trim() ? (
        <View style={styles.prose}>
          <RichMarkdown text={description} />
        </View>
      ) : null}

      <Part
        title="Current update"
        meta={
          notesUpdatedAt !== LOADING && notesUpdatedAt
            ? relativeTime(notesUpdatedAt, Date.now())
            : undefined
        }
      >
        {activityNotes === LOADING || notesUpdatedAt === LOADING ? (
          <BodyPending label="Current update" unavailable={issue.activityNotesUnavailable} />
        ) : (
          <Text style={[styles.proseTight, activityNotes ? null : styles.proseEmpty]}>
            {activityNotes || 'No status posted yet.'}
          </Text>
        )}
      </Part>

      {panel === LOADING ? (
        <BodyPending label="Artifacts" unavailable={issue.panelUnavailable} />
      ) : panel?.artifacts.length ? (
        <Part title="Artifacts" meta={String(panel.artifacts.length)}>
          {panel.artifacts.map((artifact) => {
            const url = issueArtifactHref(issue, artifact, httpOrigin, workspace)
            const label = issueArtifactLabel(artifact)
            return (
              <PressableScale
                key={`${artifact.addedAt}:${artifact.path}`}
                accessibilityRole={url ? 'button' : undefined}
                accessibilityLabel={url ? `Open ${label}` : label}
                disabled={!url}
                onPress={url ? () => onOpenArtifact(artifact, url) : undefined}
                scaleTo={0.99}
                style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              >
                <Text numberOfLines={1} style={styles.rowTitle}>
                  {label}
                </Text>
                {url ? <Icon as={ChevronRight} size={14} color={color.textMicro} /> : null}
              </PressableScale>
            )
          })}
        </Part>
      ) : null}
      {typeof children === 'symbol' ? (
        <BodyPending label="Sub-tasks" unavailable={detail?.childrenUnavailable} />
      ) : children.length > 0 ? (
        <Part title="Sub-tasks" meta={subtaskMeta(issue)}>
          {children.map((child) => (
            <SheetChildRow key={child.id} child={child} onOpenIssue={onOpenIssue} />
          ))}
        </Part>
      ) : null}

      {typeof mine === 'symbol' ? (
        <BodyPending label="Agents and sessions" unavailable={detail?.sessionsUnavailable} />
      ) : mine.length > 0 ? (
        <Part title="Agents and sessions" meta={String(mine.length)}>
          {mine.map((session) => (
            <SheetSessionRow
              key={session.sessionId}
              session={session}
              onOpenSession={onOpenSession}
            />
          ))}
        </Part>
      ) : null}

      <SheetRelations issue={issue} pool={pool ?? null} onOpenIssue={onOpenIssue} />

      {issue.branch ? (
        <Part title="Branch and worktree">
          <Text style={styles.branch}>{issue.branch}</Text>
          <Text style={styles.gitLine}>
            {git?.ahead ? `↑${git.ahead} · ` : ''}
            {git?.dirtyFiles ? `${git.dirtyFiles} dirty` : 'clean'}
            {issue.worktreePath
              ? ` · ${issue.worktreePath.replace(/^.*[\\/]\.worktrees[\\/]/, `…${machinePathSeparator(issue.worktreePath)}`)}`
              : ''}
          </Text>
        </Part>
      ) : null}
    </View>
  )
})

const SheetRelations = observer(function SheetRelations({
  issue,
  pool,
  onOpenIssue,
}: {
  issue: IssueWithBodies
  pool: MobxPool | null
  onOpenIssue: (issue: IssueWithBodies) => void
}) {
  const relations = (issue as PageIssue).relationGroups
  if (relations === LOADING) return <BodyPending label="Relations" />
  return relations.length > 0 ? (
    <Part title="Relations" meta={String(relations.length)}>
      {relations.map((rel) => (
        <SheetRelationRow key={rel.section} rel={rel} pool={pool} onOpenIssue={onOpenIssue} />
      ))}
    </Part>
  ) : null
})

function Part({
  title,
  meta,
  children,
}: {
  title: string
  meta?: string
  children: React.ReactNode
}) {
  return (
    <View style={styles.part}>
      <View style={styles.partHdr}>
        <Text style={styles.partTitle} accessibilityRole="header">
          {title}
        </Text>
        {meta ? <Text style={styles.partMeta}>{meta}</Text> : null}
      </View>
      {children}
    </View>
  )
}

const SheetChildRow = observer(function SheetChildRow({
  child,
  onOpenIssue,
}: {
  child: PageIssue
  onOpenIssue: (issue: IssueWithBodies) => void
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={`${issueDisplayRef(child)} ${child.authoredTitle}`}
      onPress={() => onOpenIssue(child)}
      scaleTo={0.99}
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
    >
      <Text style={styles.rowRef}>{issueDisplayRef(child)}</Text>
      <Text numberOfLines={1} style={styles.rowTitle}>
        {child.authoredTitle}
      </Text>
      <Icon as={ChevronRight} size={14} color={color.textMicro} />
    </PressableScale>
  )
})
const SheetSessionRow = observer(function SheetSessionRow({
  session,
  onOpenSession,
}: {
  session: DetailSession
  onOpenSession: (session: SessionView) => void
}) {
  const tone = kindTone(session.agentKind)
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={`Open ${sessionTitle(session)}`}
      onPress={() => onOpenSession(session)}
      scaleTo={0.99}
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
    >
      <View style={[styles.kind, { backgroundColor: tone.bg }]}>
        <AgentMark kind={session.agentKind} size={markSize(SESSION_CHIP)} ink={tone.fg} />
      </View>
      <Text numberOfLines={1} style={styles.rowTitle}>
        {sessionTitle(session)}
      </Text>
      {session.attention ? <View style={styles.dot} /> : null}
      <Text style={styles.rowStamp}>{relativeTime(session.activityAt, Date.now())}</Text>
    </PressableScale>
  )
})
const SheetRelationRow = observer(function SheetRelationRow({
  rel,
  pool,
  onOpenIssue,
}: {
  onOpenIssue: (issue: IssueWithBodies) => void
  rel: Exclude<PageIssue['relationGroups'], typeof LOADING>[number]
  pool: MobxPool | null
}) {
  return rel.entries.map((entry) => {
    const edge = resolveEdgeFromPool(pool, entry.id)
    const target = edge.render === 'issue' ? edge.resolution.value : undefined
    return (
      <PressableScale
        key={`${entry.type}:${entry.id}`}
        accessibilityRole={target ? 'button' : undefined}
        accessibilityLabel={
          target ? `${rel.section}: ${issueDisplayRef(target)} ${target.title}` : undefined
        }
        disabled={!target}
        onPress={target ? () => onOpenIssue(target as PageIssue) : undefined}
        scaleTo={0.99}
        style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      >
        <Text style={styles.relation}>{rel.section}</Text>
        <Text numberOfLines={1} style={styles.rowTitle}>
          {target
            ? `${issueDisplayRef(target)} ${target.title}`
            : edge.render === 'opaque'
              ? 'A task you cannot see'
              : 'Loading…'}
        </Text>
        {target ? <Icon as={ChevronRight} size={16} color={color.textFaint} /> : null}
      </PressableScale>
    )
  })
})

const styles = StyleSheet.create({
  flex: { flex: 1 },

  head: {
    paddingHorizontal: gutter,
    paddingBottom: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: alpha(color.border, 0.7),
  },
  identRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginBottom: 4 },
  chip: {
    ...mono(400),
    fontSize: font.micro,
    paddingHorizontal: space.sm,
    paddingVertical: 3,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    color: color.textDim,
    backgroundColor: color.surface,
    overflow: 'hidden',
  },
  chipRef: { ...mono(600), color: color.body },
  title: {
    ...sans(600),
    fontSize: 19,
    lineHeight: 24,
    color: color.text,
    letterSpacing: -0.3,
  },
  decide: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginTop: space.md },
  stagePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: space.md,
    borderRadius: radius.control,
    backgroundColor: color.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
  },
  stagePillText: { ...sans(600), fontSize: font.small, color: color.text },
  primary: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    borderRadius: radius.control,
    backgroundColor: color.accent,
  },
  primaryText: { ...sans(600), fontSize: font.small, color: color.onAccent },
  asking: {
    marginTop: 11,
    padding: 10,
    borderRadius: radius.md,
    backgroundColor: color.accentSoft,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.accentBorder,
  },
  askingText: { ...sans(400), fontSize: font.tiny, lineHeight: 18, color: color.accentTint },
  askingLead: { ...sans(600), color: color.accentTint },
  blocked: { backgroundColor: color.dangerSoft, borderColor: alpha(color.danger, 0.4) },
  blockedText: { color: color.dangerText },
  presence: { ...mono(400), fontSize: font.micro, color: color.textMicro, marginTop: 10 },

  body: { paddingHorizontal: gutter, paddingTop: space.md },
  prose: { marginBottom: 20 },
  proseTight: {
    ...sans(400),
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
    color: color.body,
  },
  proseEmpty: { color: color.textFaint },

  part: { marginBottom: 20 },
  partHdr: { flexDirection: 'row', alignItems: 'center', gap: 9, marginBottom: space.sm },
  partTitle: { ...sans(600), color: color.textDim, fontSize: font.tiny },
  partMeta: { ...mono(400), fontSize: font.micro, color: color.textMicro },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 44,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: alpha(color.hairline, 0.55),
  },
  rowPressed: { backgroundColor: color.surfacePressed },
  rowRef: { ...mono(400), fontSize: font.micro, color: color.textMicro, minWidth: 52 },
  rowTitle: { ...sans(400), flex: 1, fontSize: font.small, color: color.text },
  relation: { ...sans(400), fontSize: font.tiny, color: color.textDim },
  open: { minHeight: 44, minWidth: 44, alignItems: 'flex-end', justifyContent: 'center' },
  link: { ...sans(600), fontSize: font.small, color: color.accentTint },
  receipt: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: gutter,
    paddingTop: space.xs,
  },
  shellError: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: space.md,
    paddingLeft: space.md,
    borderRadius: radius.control,
    backgroundColor: color.dangerSoft,
  },
  shellErrorDismiss: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  receiptText: {
    ...sans(400),
    flex: 1,
    color: color.textDim,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
  },
  failed: { color: color.dangerText },
  receiptAction: { minHeight: 44, justifyContent: 'center' },
  rowStamp: { ...mono(400), fontSize: font.micro, color: color.textMicro },
  kind: {
    width: SESSION_CHIP,
    height: SESSION_CHIP,
    borderRadius: radius.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: color.accent },

  branch: { ...mono(400), fontSize: font.micro, color: color.accentTint },
  gitLine: { ...mono(400), fontSize: font.micro, color: color.textFaint, marginTop: 4 },
})

/** "done / total" over all history; empty while the stubs are on their way (POD-7088). */
function subtaskMeta(issue: { childCount: number; childDoneCount: number }): string {
  const progress = childProgressOf(issue)
  return progress ? `${progress.childDoneCount} / ${progress.childCount}` : ''
}
