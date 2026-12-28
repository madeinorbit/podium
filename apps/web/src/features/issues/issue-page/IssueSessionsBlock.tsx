import type { SessionView } from '@podium/client-core/session-values'
/**
 * The Sessions block of the properties aside: who is on this task, the ghosts of
 * sessions that moved on, and — until somebody picks the work up — the launch
 * box holding the agent / model / effort / machine it starts with and the button
 * that starts it. Split out of issue-page-properties.tsx (POD-646); the box is
 * {@link LaunchBox} (POD-1224), shared with the right dock's task panel since
 * POD-1457.
 *
 * THE BOX LEAVES WHEN THE WORK BEGINS (POD-1585). It is a launch instrument, and
 * on running work there is nothing left to launch: the block is then the roster
 * and only the roster. Its old second face — `+ Session` beside `+ Shell` — put
 * the two loudest buttons in the aside on the one state that wanted neither, and
 * both moves live where they belong already (the flight deck spawns an agent
 * onto running work; a shell is a tab).
 *
 * PARTIAL WORLD, TWICE OVER.
 *
 *  1. A MEMBER SESSION the principal cannot see is simply not in `sessions`, and
 *     the list renders what it holds. It does NOT render a placeholder row for a
 *     member id it cannot resolve: a stub saying "a session you cannot see"
 *     would be an existence claim about a session, which is a §3.1.2 policy
 *     question this surface's cross-boundary decision does not cover (that one
 *     is about ISSUE edges). Silence is the conservative answer, and it is the
 *     behaviour that already shipped.
 *  2. A MOVED-ON session points at the ISSUE it continued on, and that IS an
 *     issue edge — so it resolves through the same resolver and policy as every
 *     other one, instead of the `byId.get()` that rendered invisible and deleted
 *     alike as "another issue".
 */
import { motionPhase, motionTiming } from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph/models'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import type { IssueSessionSummaryEntry } from '@podium/model'
import type { SessionId } from '@podium/model/browser'
import { isFinished } from '@podium/model/browser'
import { issueDisplayRef } from '@podium/protocol'
import type { JSX } from 'react'
import type { IssueViewModel } from '@/app/store'
import { SandboxChip } from '@/features/machines/SandboxChip'
import { agentFleetTileTint, agentIconFor } from '@/lib/agent-tone'
import { PhaseTimer } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { sessionDisplayName } from '@/lib/WorkerLabel'
import { NotAvailable } from '../BodyPending'
import { issueRefLong } from '../issue-card'
import type { IssuePageCommands } from '../issue-page-commands'
import { LaunchBox, type LaunchMachine, useIssueWorkBegun } from '../LaunchBox'
import { SectionHeading } from './chrome'
import { edgeIssue, useIssueEdgeResolver } from './issue-edges'
import { issueObserver as observer } from './issue-observer'
import { useIssuePageContext } from './issue-page-data'
import { type MemberNamer, personName } from './issue-provenance'

/**
 * ONE ROSTER ROW — the harness mark, the session's name, and what it is doing.
 *
 * The block used to list session titles as bare ghost buttons: the richest,
 * most Podium-specific data on the page rendered as the plainest thing on it,
 * and the only surface in the app where a session appeared without its mark or
 * its phase. It now speaks the same three-part sentence the sidebar row, the
 * Now block and the board card's fleet stack all speak.
 */
const SessionRosterRow = observer(function SessionRosterRow({
  session,
  issue,
  onOpen,
  muted = false,
  trailing,
  title,
}: {
  session: SessionView
  issue: IssueViewModel
  onOpen: () => void
  muted?: boolean
  trailing?: JSX.Element | null
  title?: string
}): JSX.Element {
  const AgentIcon = agentIconFor(session.agentKind)
  const timing = motionTiming(session)
  const phase =
    'motion' in session
      ? isFinished(issue)
        ? 'done'
        : (session as SessionModel).motion
      : motionPhase(session, issue)
  return (
    <button
      data-pressable
      type="button"
      className={cn(
        // 28px, the rail's one list-row height (POD-1163) — the relations rows
        // below ran 24 and this ran 30, so two lists in the same column had two
        // cadences and neither matched the 30px property rows above them.
        '-mx-1.5 flex h-7 items-center gap-2 rounded-[4.8px] px-1.5 text-left transition-colors hover:bg-accent/60',
        muted && 'opacity-70',
      )}
      title={title ?? `Open ${sessionDisplayName(session)}`}
      onClick={onOpen}
    >
      <span
        className={cn(
          'flex size-[17px] flex-none items-center justify-center rounded-[5px] border',
          agentFleetTileTint(session.agentKind),
        )}
      >
        {AgentIcon ? <AgentIcon size={11} strokeWidth={1.8} aria-hidden="true" /> : '✳'}
      </span>
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-foreground/90">
        {sessionDisplayName(session)}
      </span>
      <SandboxChip sessionId={session.sessionId} compact />
      {trailing ?? (
        <PhaseTimer
          phase={timing.phase}
          sinceMs={timing.sinceMs}
          {...(timing.baseMs !== undefined ? { baseMs: timing.baseMs } : {})}
          {...(timing.totalMs !== undefined ? { totalMs: timing.totalMs } : {})}
          size={9}
          mutedWaiting={phase !== 'waiting'}
        />
      )}
    </button>
  )
})

/**
 * ANOTHER MEMBER'S SESSION, AS D13 LETS A TASK READER SEE IT (POD-6295;
 * design §2.3): whose it is, its title, and whether it is live or idle. It is
 * a plain row, not a button: the reader cannot open, read or drive another
 * member's session, so nothing here offers to.
 */
export const OtherMemberSessionRow = observer(function OtherMemberSessionRow({
  summary,
  owner,
}: {
  summary: IssueSessionSummaryEntry
  owner: string
}): JSX.Element {
  const live = summary.state === 'live'
  return (
    <div
      className="flex h-7 items-center gap-2 text-[12.5px]"
      data-testid="other-member-session"
      title={`${owner}'s session. Only ${owner} can open it.`}
    >
      <span
        aria-hidden="true"
        className={cn(
          'size-[7px] flex-none rounded-full',
          live ? 'bg-emerald-500' : 'border border-muted-foreground/50',
        )}
      />
      <span className="min-w-0 flex-1 truncate text-foreground/85">{summary.title}</span>
      <span className="flex-none truncate text-[11.5px] text-text-dim">{owner}</span>
      <span className="flex-none font-mono shell-type-micro text-text-faint">
        {live ? 'live' : 'idle'}
      </span>
    </div>
  )
})

export const IssueSessionsBlock = observer(function IssueSessionsBlock({
  issue,
  busy,
  commands,
  memberSessions: suppliedMembers,
  movedOn: suppliedMoved,
  machines,
  onOpenSession,
  otherSessions = [],
  nameOf,
}: {
  issue: IssueViewModel
  busy: boolean
  commands: IssuePageCommands
  /** Other members' sessions on the task, as D13 summaries (POD-6295). */
  otherSessions?: readonly IssueSessionSummaryEntry[]
  /** A member's display name, for the summaries' owners. */
  nameOf?: MemberNamer
  memberSessions?: SessionView[]
  /** Forwarding ghosts (POD-89): sessions BORN here that re-homed elsewhere.
   *  "No agents" was misread as work lost — the honest shape is "the agent moved
   *  on to POD-x". */
  movedOn?: SessionView[]
  machines: LaunchMachine[]
  onOpenSession: (session: { sessionId: SessionId }) => void
}): JSX.Element {
  const resolve = useIssueEdgeResolver()
  const page = useIssuePageContext()
  const row = page?.views.row(issue.id)
  const workBegun = useIssueWorkBegun(issue.id)
  // Refused (POD-7595): no rows and no count; it will not load by itself.
  const membersUnavailable = !suppliedMembers && row?.sessionsUnavailable === true
  const movedUnavailable = !suppliedMoved && row?.movedOnUnavailable === true
  const memberSessions = suppliedMembers ?? (membersUnavailable ? [] : row?.memberSessions) ?? []
  const movedOn = suppliedMoved ?? (movedUnavailable ? [] : row?.movedOn) ?? []
  if (typeof memberSessions === 'symbol' || typeof movedOn === 'symbol') throw LOADING
  const unavailable = membersUnavailable || movedUnavailable
  return (
    <section className="flex flex-col gap-2">
      <SectionHeading count={unavailable ? undefined : String(issue.sessionSummary?.total ?? 0)}>
        Sessions
      </SectionHeading>
      {unavailable && <NotAvailable what="sessions" />}
      {memberSessions.length > 0 && (
        <div className="flex flex-col">
          {memberSessions.map((s) => (
            <SessionRosterRow
              key={s.sessionId}
              session={s}
              issue={issue}
              onOpen={() => onOpenSession(s)}
            />
          ))}
        </div>
      )}
      {movedOn.length > 0 && (
        <div className="flex flex-col" data-testid="moved-on-sessions">
          {movedOn.map((s) => {
            const dest = edgeIssue(resolve(s.issueId))
            return (
              <SessionRosterRow
                key={s.sessionId}
                session={s}
                issue={issue}
                muted
                title={dest ? `Session continued on ${issueRefLong(dest)}` : 'Session moved on'}
                onOpen={() => onOpenSession(s)}
                trailing={
                  <span className="flex-none font-mono shell-type-micro text-text-faint tabular-nums">
                    ⤷ {dest ? issueDisplayRef(dest) : 'elsewhere'}
                  </span>
                }
              />
            )
          })}
        </div>
      )}
      {otherSessions.length > 0 && (
        <div className="flex flex-col" data-testid="other-member-sessions">
          {otherSessions.map((summary, index) => (
            <OtherMemberSessionRow
              // biome-ignore lint/suspicious/noArrayIndexKey: D13 carries no session id; owner, title and order are the row
              key={`${summary.owner ?? ''}|${summary.title}|${index}`}
              summary={summary}
              owner={summary.owner ? personName(summary.owner, nameOf) : 'a member'}
            />
          ))}
        </div>
      )}
      {!workBegun && (
        <LaunchBox issue={issue} busy={busy} commands={commands} machines={machines} />
      )}
    </section>
  )
})
