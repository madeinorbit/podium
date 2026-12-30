import { useClientRuntime, useCommands } from '@podium/client-core/react'
import type { SessionView } from '@podium/client-core/session-values'
import { reposToViews } from '@podium/client-core/values'
import { LOADING } from '@podium/client-graph'
import {
  type MissionActionInputs,
  missionView,
  readMissionHandoffTargets,
} from '@podium/client-graph/mission-view'
import {
  CLOUD_PLACE,
  type CloudPlace,
  cloudHandoffRejection,
  handoffAvailability,
  isSnoozed,
  type Placement,
  snoozeUntil1h,
  snoozeUntilTomorrow5am,
} from '@podium/model/browser'
import {
  AlarmClock,
  AlarmClockOff,
  ArchiveRestore,
  ArrowRightLeft,
  ChevronRight,
  Mail,
  MailOpen,
  MessageSquareText,
  Moon,
  Pencil,
  Play,
  Square,
  Trash2,
} from 'lucide-react'
import { type JSX, useCallback, useState } from 'react'
import { createPortal } from 'react-dom'
import { useWorklistPoolProjection } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { CloudHandoffItem, useCloudHandoff } from '@/features/machines/cloud-place'
import { useSessionGuard } from '@/lib/hooks/use-session-guard'
import { useFeature } from '@/lib/use-feature'
import { useDeadlineNow } from './clock-hooks'
import {
  MENU_EMPTY,
  MENU_HEADER,
  MENU_HEADER_REF,
  MENU_HINT,
  MENU_ITEM,
  MENU_ITEM_DESTRUCTIVE,
  MENU_ITEM_DISABLED,
  MENU_PANEL,
  MENU_RULE,
  MENU_SECTION,
  MENU_SUBTEXT,
} from './menu-surface'
import {
  type ContextMenuAnchor,
  handoffBlockerText,
  handoffRejectionText,
  sessionMenuEligibility,
} from './session-context-menu'
import { useSessionHandoff } from './session-handoff'
import { useCursorMenu } from './use-cursor-menu'
import { sessionDisplayName } from './WorkerLabel'

/**
 * Right-click context menu for a session — the same actions the panel/agent
 * toolbars expose (rename, pin, snooze, hibernate, resume, BTW, end, delete),
 * gathered in one place so they're reachable without hunting hover targets. Used
 * by the sidebar panel rows and the FLIGHT DECK, which is where sessions live;
 * POD-710 took it off the tab, because a tab is a view and a menu that can kill
 * an agent from one is exactly the tab/session conflation that work undoes. The
 * tab's own menu instead offers "Reveal in flight deck" (POD-1077), so the
 * boundary costs reach rather than access.
 * Cursor-anchored portal
 * (matches SnoozeControl's pattern), clamped into the viewport, dismissed on
 * outside-click / Escape / scroll.
 */
export interface SessionContextMenuProps {
  session: SessionView
  anchor: ContextMenuAnchor
  onClose: () => void
  onRename: () => void
  poolInputs: Pick<MissionActionInputs, 'repos' | 'machines' | 'issue'>
}
export function SessionContextMenu({
  session,
  anchor,
  onClose,
  onRename,
  poolInputs,
}: SessionContextMenuProps): JSX.Element {
  const owner = useClientRuntime<Trpc>()
  const commandModules = useCommands<Trpc>()

  const {
    snooze: setSnooze,
    clearSnooze,
    hibernate: hibernateSession,
    resume: resurrectSession,
    markRead: markSessionRead,
    markUnread: markSessionUnread,
  } = commandModules.sessions
  const handoffSession = useSessionHandoff()
  const cloudHandoff = useCloudHandoff()
  const cloud = cloudHandoff(session)
  const { repos, machines, issue } = poolInputs
  const { guardedDelete, guardedEnd, guardedArchive } = useSessionGuard(undefined, undefined, [
    session,
  ])
  const handoffEnabled = useFeature('session-handoff')
  const now = useDeadlineNow(
    session.snoozedUntil && session.snoozedUntil !== 'forever'
      ? Date.parse(session.snoozedUntil)
      : undefined,
  )
  // The attached issue is part of the handoff gate: a session whose cwd drifted
  // onto the main checkout is still eligible via the issue's worktree (SP-3f7a).
  // Viewport clamp + outside-press/Escape/scroll dismissal, shared with the two
  // other cursor-anchored panels (`use-cursor-menu.ts`).
  const { ref, pos } = useCursorMenu(anchor, onClose)
  const [handoffTop, setHandoffTop] = useState<number | null>(null)
  const targetsOpen = handoffEnabled && handoffTop !== null
  const readTargets = useCallback(
    (pool: import('@podium/client-graph').MobxPool) =>
      targetsOpen ? readMissionHandoffTargets(missionView(pool), session.sessionId) : undefined,
    [targetsOpen, session.sessionId],
  )
  const targets = useWorklistPoolProjection(readTargets, undefined)
  const repoViews = reposToViews(targets && targets !== LOADING ? targets.repos : repos)
  const cloudRefused = cloudHandoffRejection(session, repoViews, issue)
  const { blocker, candidates } = handoffAvailability(
    session,
    repoViews,
    targets && targets !== LOADING ? targets.machines : machines,
    issue,
  )

  const id = session.sessionId
  const snoozed = isSnoozed(session, now)
  const { canHibernate, canResume, canEnd, canDelete, canMarkRead, canMarkUnread } =
    sessionMenuEligibility(session)

  const run = (fn: () => void | Promise<void>): void => {
    void fn()
    onClose()
  }

  // The session's own pane narrates the move (HandoverPane), so this toast is for
  // the operator who is looking somewhere else: it names WHICH session landed
  // WHERE, and a failure names the target it never reached (the server rolls the
  // session back to where it was).
  // A `session.handoff` effect record (POD-6422); the hook tells how it ended.
  const handoff = (machineId: Placement, machineName: string, place?: CloudPlace): void => {
    onClose()
    handoffSession(
      id,
      machineId,
      { session: sessionDisplayName(session), machine: machineName },
      place,
    )
  }

  const itemCls = MENU_ITEM

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label="Session actions"
      className={`fixed z-[60] min-w-[196px] ${MENU_PANEL}`}
      style={{ left: pos.x, top: pos.y }}
      // The host opens this on contextmenu; suppress a nested browser menu.
      onContextMenu={(e) => e.preventDefault()}
    >
      {}
      <div className={`${MENU_HEADER} px-[5px]`}>
        <span>AGENT</span>
        <span className={`${MENU_HEADER_REF} min-w-0 truncate normal-case`}>
          {sessionDisplayName(session)}
        </span>
      </div>
      <button
        data-pressable
        type="button"
        role="menuitem"
        className={itemCls}
        onClick={() => run(onRename)}
      >
        <Pencil size={14} aria-hidden="true" /> Rename
      </button>
      {/* Email-style read toggle (#138): mark a read session unread (or an unread
          one read) — mutually exclusive. Store actions are optimistic. */}
      {canMarkUnread && (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => run(() => markSessionUnread(id))}
        >
          <Mail size={14} aria-hidden="true" /> Mark as unread
        </button>
      )}
      {canMarkRead && (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => run(() => markSessionRead(id))}
        >
          <MailOpen size={14} aria-hidden="true" /> Mark as read
        </button>
      )}

      <div className={MENU_SECTION}>SNOOZE</div>
      {snoozed ? (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => run(() => clearSnooze(id))}
        >
          <AlarmClockOff size={14} aria-hidden="true" /> Un-snooze
        </button>
      ) : (
        <>
          <button
            data-pressable
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => run(() => setSnooze(id, snoozeUntil1h(Date.now())))}
          >
            <AlarmClock size={14} aria-hidden="true" /> For 1 hour
          </button>
          <button
            data-pressable
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => run(() => setSnooze(id, snoozeUntilTomorrow5am(Date.now())))}
          >
            <AlarmClock size={14} aria-hidden="true" /> Until tomorrow
          </button>
          <button
            data-pressable
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => run(() => setSnooze(id, null))}
          >
            <AlarmClock size={14} aria-hidden="true" /> Until next message
          </button>
        </>
      )}

      <div className={MENU_SECTION}>MANAGE</div>
      {canHibernate && (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => run(() => hibernateSession(id))}
        >
          <Moon size={14} aria-hidden="true" /> Hibernate
        </button>
      )}
      {canResume && (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() =>
            run(async () => {
              await resurrectSession(id)
            })
          }
        >
          <Play size={14} aria-hidden="true" /> Resume
        </button>
      )}
      {/* When enabled, a blocker disables handoff and says why inline; otherwise
          the submenu names every other repo machine (POD-821). */}
      {handoffEnabled &&
        (blocker ? (
          <button
            data-pressable
            type="button"
            role="menuitem"
            disabled
            className={`${MENU_ITEM_DISABLED} flex-col items-stretch gap-0.5`}
          >
            <span className="flex items-center gap-2">
              <ArrowRightLeft size={14} aria-hidden="true" /> Handoff
            </span>
            <span className={MENU_SUBTEXT}>{handoffBlockerText(blocker, session.agentKind)}</span>
          </button>
        ) : (
          <button
            data-pressable
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={handoffTop !== null}
            className={itemCls}
            onMouseEnter={(event) => setHandoffTop(event.currentTarget.offsetTop)}
            onClick={(event) => setHandoffTop(event.currentTarget.offsetTop)}
          >
            <ArrowRightLeft size={14} aria-hidden="true" /> Handoff
            <ChevronRight size={12} aria-hidden="true" className="ml-auto text-text-dim" />
          </button>
        ))}
      {/* ARCHIVE IS GONE FROM THIS MENU (POD-1077), and only its escape hatch
          remains. Archiving a session was never filing — POD-108 made it park
          the process — so it was a third spelling of "stop the agent" sitting
          between Hibernate and Close, and the one that said least about what it
          did. The gesture itself is not lost: archiving the ISSUE cascades to
          every member session (#133), and the SP-6144 sweep archives stopped,
          read sessions on its own. What a menu must never do is strand a state,
          so an already-archived session still offers the way back. */}
      {session.archived && (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => run(() => guardedArchive(id, false))}
        >
          <ArchiveRestore size={14} aria-hidden="true" /> Unarchive
        </button>
      )}
      {/* The two ways out, under a rule and named by what survives. Everything
          above this line is reversible; nothing below it is fully. */}
      {(canEnd || canDelete) && <hr className={MENU_RULE} />}
      {canEnd && (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => run(() => guardedEnd(id))}
        >
          <Square size={14} aria-hidden="true" /> End session
          <span className={MENU_HINT}>frees worktree</span>
        </button>
      )}
      {canDelete && (
        <button
          data-pressable
          type="button"
          role="menuitem"
          className={MENU_ITEM_DESTRUCTIVE}
          onClick={() => run(() => guardedDelete(id))}
        >
          <Trash2 size={14} aria-hidden="true" /> Delete session…
        </button>
      )}
      {handoffEnabled && handoffTop !== null && (
        <div
          role="menu"
          aria-label="Handoff targets"
          className={`absolute left-full z-[61] min-w-[180px] ${MENU_PANEL}`}
          style={{
            ...(pos.x + 380 > window.innerWidth ? { left: 'auto', right: '100%' } : {}),
            top: handoffTop - 4,
          }}
        >
          {cloud && (
            <CloudHandoffItem
              hint={cloud.hint}
              refused={cloudRefused && handoffRejectionText(cloudRefused, session.agentKind)}
              onSelect={(place) => handoff(CLOUD_PLACE, cloud.label, place)}
            />
          )}
          {!cloud && candidates.length === 0 && (
            <div className={MENU_EMPTY}>No other machine has this repo</div>
          )}
          {candidates.map(({ machine, rejection }) =>
            rejection ? (
              <button
                data-pressable
                key={machine.id}
                type="button"
                role="menuitem"
                disabled
                className={MENU_ITEM_DISABLED}
              >
                <span className="size-2 rounded-full bg-muted-foreground" aria-hidden="true" />
                {machine.name}
                <span className={MENU_HINT}>
                  {handoffRejectionText(rejection, session.agentKind, machine)}
                </span>
              </button>
            ) : (
              <button
                data-pressable
                key={machine.id}
                type="button"
                role="menuitem"
                className={itemCls}
                onClick={() => handoff(machine.id, machine.name)}
              >
                <span className="size-2 rounded-full bg-live" aria-hidden="true" />
                {machine.name}
              </button>
            ),
          )}
        </div>
      )}
    </div>,
    document.body,
  )
}
