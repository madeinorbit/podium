import type { SpawnTarget } from '@podium/client-core'
import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import type { IssueNavigationModel } from '@podium/client-core/values'
import {
  issueReferenceModel,
  isUnstartedSession,
  panelLabel,
  resolveDefaultAgent,
} from '@podium/client-core/values'
import { LOADING } from '@podium/client-graph'
import {
  commandIssueReference,
  commandIssueSearchRef,
} from '@podium/client-graph/command-launch-views'
import { issueSearch } from '@podium/client-graph/issue-search'
import { here } from '@podium/client-graph/lookup'
import { IssueModel } from '@podium/client-graph/models'
import { machinePathBasename } from '@podium/model'
import type { AgentKind, IssueId, SessionId } from '@podium/model/browser'
import { isSnoozed, snoozeUntil1h, snoozeUntilTomorrow5am } from '@podium/model/browser'
import {
  AlarmClock,
  AlarmClockOff,
  ArchiveRestore,
  BarChart3,
  Bot,
  Brain,
  CalendarClock,
  Clipboard,
  Cloud,
  FolderPlus,
  GitBranch,
  LayoutPanelLeft,
  Mail,
  MailOpen,
  Moon,
  PanelRightClose,
  Play,
  Search,
  Settings,
  Square,
  SquareKanban,
  SquarePlus,
  Star,
  Trash2,
  Workflow,
} from 'lucide-react'
import { observer } from 'mobx-react-lite'
import type { JSX } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { openAddProject } from '@/app/desktop-menu'
import { IssueReference } from '@/components/IssueReference'
import { ScreenRefreshMark } from '@/components/ScreenRefreshMark'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { STAGE_LABELS } from '@/features/issues/issue-card'
import {
  IssueCloseDialog,
  type IssueCloseReason,
  useIssueCloseGuard,
} from '@/features/issues/issue-lifecycle'
import { paletteIssueMenuData } from '@/features/issues/issue-menu-palette'
import { issueMenuPaletteCommands } from '@/features/issues/issue-menu-palette-commands'
import { NewIssueDialog } from '@/features/issues/NewIssueDialog'
import { CloudChoices } from '@/features/machines/CloudChoices'
import { useCloudPicker } from '@/features/machines/cloud-place'
import { useAdminSections } from '@/features/settings/admin-viewer'
import { SETTINGS_TABS } from '@/features/settings/page-definitions'
import { adminSectionOf, pageServed } from '@/features/settings/surfaces'
import { useSettingsAvailability } from '@/features/settings/use-settings-availability'
import { openPodiumRepo } from '@/features/tips/github-star-link'
import { agentIconFor } from '@/lib/agent-tone'
import { useSessionGuard } from '@/lib/hooks/use-session-guard'
import { AgentStatusGlyph, WorkingMark } from '@/lib/motion'
import { useMyCodingHarness } from '@/lib/my-preferences'
import { sessionMenuEligibility } from '@/lib/session-context-menu'
import { useSessionHandoff } from '@/lib/session-handoff'
import { useFeature } from '@/lib/use-feature'
import { normalizeTitle, sessionDisplayName } from '@/lib/WorkerLabel'
import {
  useCommandIssue,
  useCommandLaunchActions,
  type useCommandPaletteData,
  useCommandPaletteOpen,
  useCommandPaletteSnapshot,
  useCommandSession,
  useCommandSessionLookup,
} from './command-launch-data'
import {
  defaultHighlight,
  filterCommandCandidates,
  flattenGroups,
  isResting,
  moveHighlight,
  orderCommandGroups,
  type PaletteCandidate,
  type PaletteCommand,
  type PaletteGroup,
  type PaletteGroupId,
  type PaletteIcon,
} from './command-palette'
import { CommandPlaceHint, CommandPlaceTitle } from './command-place-labels'
import { RIGHT_PANELS } from './RightDock'
import {
  CLOSE_RIGHT_PANEL,
  OPEN_RIGHT_PANEL_EVENT,
  type RightPanelTab,
  rightPanelAllowed,
} from './shell-state'
import type { IssueViewModel, MainView } from './store'
import { useWorklistPool } from './store-worklist-pool'

type PaletteIssue = Pick<
  IssueViewModel,
  'id' | 'seq' | 'title' | 'stage' | 'displayRef' | 'linearIdentifier' | 'parentId'
> &
  Partial<Pick<IssueViewModel, 'archived' | 'deletedAt' | 'isDraftVessel'>>

/**
 * App-wide Cmd/Ctrl+K command palette. Mounted once at shell level; the store's
 * `paletteOpen` drives it. See `command-palette.ts` for the grouping model and
 * `.cmdk-*` in styles.css for the surface.
 */
export function CommandPalette(): JSX.Element {
  const paletteOpen = useCommandPaletteOpen()
  const { setPaletteOpen, closeIssue } = useCommandLaunchActions()
  // These flows outlive the palette (which closes on execute), so they live
  // here as siblings rather than inside the palette dialog.
  const [newIssueOpen, setNewIssueOpen] = useState(false)
  // The close guard is one of them (POD-1114). A palette row that closes a task
  // must raise the SAME dialog the context menu and the issue page raise, and
  // the palette has already unmounted by the time the command runs — so the
  // dialog is a sibling of the palette rather than a child of it, holding the
  // issue the request was made against.
  //
  // Target and reason are separate pieces of state, as they are on the compact
  // controls: dismissing nulls the REASON, which is what closes the dialog, and
  // the target stays so the alert can play its exit rather than being yanked out
  // of the tree mid-fade.
  const [closeTarget, setCloseTarget] = useState<IssueNavigationModel | null>(null)
  const [closeReason, setCloseReason] = useState<IssueCloseReason | null>(null)
  const [closing, setClosing] = useState(false)
  const needsCloseGuard = useIssueCloseGuard()
  const confirmClose = (reason: IssueCloseReason): void => {
    if (!closeTarget) return
    setClosing(true)
    closeIssue(closeTarget.id, reason)
      .then(() => setCloseReason(null))
      .catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => setClosing(false))
  }
  return (
    <>
      {paletteOpen && (
        <PaletteDialog
          onClose={() => setPaletteOpen(false)}
          onNewIssue={() => setNewIssueOpen(true)}
          onAddRepo={openAddProject}
          onRequestClose={(issue, reason) => {
            // Raised only when it has something to name (POD-1278); a tidy task
            // closes on the row's press like every other palette command.
            if (!needsCloseGuard(issue)) {
              void closeIssue(issue.id, reason).catch((error: unknown) =>
                toast.error(error instanceof Error ? error.message : String(error)),
              )
              return
            }
            setCloseTarget(issue)
            setCloseReason(reason)
          }}
        />
      )}
      {newIssueOpen && <NewIssueDialog onClose={() => setNewIssueOpen(false)} />}
      {closeTarget && (
        <IssueCloseDialog
          issue={closeTarget}
          reason={closeReason}
          busy={closing}
          onOpenChange={(open) => !open && setCloseReason(null)}
          onConfirm={confirmClose}
        />
      )}
    </>
  )
}

/** Static group names. `on-task` / `on-agent` name their subject instead. */
const GROUP_LABEL: Record<PaletteGroupId, string> = {
  recent: 'Recent',
  task: 'Tasks',
  agent: 'Agents',
  place: 'Worktrees',
  'on-task': 'Task',
  'on-agent': 'Agent',
  action: 'Actions',
}

function isIndexedCommand(command: PaletteCandidate): boolean {
  return (
    command.group === 'recent' ||
    command.group === 'task' ||
    command.group === 'agent' ||
    command.group === 'place'
  )
}

function PaletteDialog(
  props: Omit<
    Parameters<typeof PaletteDialogBody>[0],
    'data' | 'sessions' | 'selectedSessions' | 'recent' | 'openedDefaultAgent'
  >,
): JSX.Element {
  const snapshot = useCommandPaletteSnapshot()
  const data = snapshot?.data
  if (!snapshot || !data || data === LOADING)
    return (
      <Dialog open onOpenChange={(open) => !open && props.onClose()}>
        <DialogContent>
          <DialogTitle>Command palette</DialogTitle>
          <p>Loading commands…</p>
        </DialogContent>
      </Dialog>
    )
  return (
    <PaletteDialogBody
      {...props}
      data={data}
      sessions={snapshot.sessions}
      selectedSessions={snapshot.selectedSessions}
      recent={snapshot.recent}
      openedDefaultAgent={snapshot.defaultAgent}
    />
  )
}

const PaletteDialogBody = observer(function PaletteDialogBody({
  onClose,
  onNewIssue,
  onAddRepo,
  onRequestClose,
  data,
  sessions,
  selectedSessions,
  recent,
  openedDefaultAgent,
}: {
  data: Exclude<ReturnType<typeof useCommandPaletteData>, typeof LOADING | undefined>
  sessions: import('@podium/client-core/session-values').SessionView[]
  selectedSessions: import('@podium/client-core/session-values').SessionView[]
  recent: import('@podium/client-graph/command-launch-views').RecentCommand[]
  openedDefaultAgent: AgentKind
  onClose: () => void
  onNewIssue: () => void
  onAddRepo: () => void
  onRequestClose: (issue: IssueNavigationModel, reason: IssueCloseReason) => void
}): JSX.Element {
  const { repos, machines, paneA, openIssueId, selectedIssueId, issues, spawnTargets } = data
  const sessionAtPress = useCommandSessionLookup()
  const {
    trpc,
    markIssueRead,
    markIssueUnread,
    updateIssue,
    setPinned,
    deleteIssue,
    closeIssue,
    deferIssue,
    undeferIssue,
    setIssueLabels,
    restoreIssue,
    markSessionRead,
    markSessionUnread,
    setPane,
    setView,
    setSettingsTab,
    setSelectedWorktree,
    setSelectedIssueId,
    setOpenIssueId,
    setSnooze,
    clearSnooze,
    hibernateSession,
    resurrectSession,
    spawnDraftAgent,
    startIssueSession,
  } = useCommandLaunchActions()
  const cloud = useCloudPicker()
  const [pickedCloud, setPickedCloud] = useState<boolean>()
  const handOff = useSessionHandoff()
  const repoViews = data.repoViews
  const workflowsEnabled = useFeature('workflows')
  const automationsEnabled = useFeature('automations')
  // Admin tabs only for a viewer the server offers them to (POD-6299).
  const viewer = useAdminSections()
  const availability = useSettingsAvailability(viewer)
  const server = useServerCapabilities()
  const handoffEnabled = useFeature('session-handoff')
  const gitPanelEnabled = useFeature('git-panel')
  const messagesPanelEnabled = useFeature('messages-panel')
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  // Only a keyboard move scrolls the list. Scrolling because the POINTER
  // crossed a half-visible row moves that row out from under the cursor, which
  // fires another mousemove: the list walks itself while the hand is still.
  const scrollOnHighlight = useRef(false)

  // The user's persisted default agent — same source the sidebar button reads.
  const agentSetting = useMyCodingHarness()

  const pool = useWorklistPool()
  const search = pool ? issueSearch(pool).read(query, pool.queries.localTextIds(query)) : undefined
  const searching = (search?.pending ?? false) && !search?.refreshing
  const serverIssueHits =
    search?.serverIds.flatMap((id) => {
      const issue = pool && here(pool.model('issue', id))
      return issue ? [issue as unknown as PaletteIssue] : []
    }) ?? []
  const resting = isResting(query)

  // Spawn targets for "New agent": the currently selected worktree AND the
  // sidebar "New <Agent> in <Repo>" button's default (the most recently active
  // repo's primary worktree) — both offered when they differ.
  const defaultAgent: AgentKind = agentSetting
    ? resolveDefaultAgent(agentSetting, [])
    : openedDefaultAgent
  const inCloud = cloud.supports(defaultAgent) && (pickedCloud ?? cloud.preferred === 'cloud')
  const launchTarget = (target: SpawnTarget): SpawnTarget =>
    inCloud
      ? { path: target.path, repoPath: target.repoPath, repoId: target.repoId, cloud: cloud.place }
      : target
  /** Close the palette, then run — optimistic close; errors toast downstream. */
  const execute = (run: () => void | Promise<void>): void => {
    onClose()
    void run()
  }

  const openSession = (sessionId: SessionId, cwd: string, issueId?: IssueId): void => {
    // A draft spawn passes its issue id so the draft-agent row is selected; plain
    // session navigation passes none (worktree selection, issue cleared).
    setSelectedIssueId(issueId ?? null)
    setSelectedWorktree(cwd)
    setPane('A', sessionId)
    setView('workspace')
  }

  const issueMenuData = (() =>
    paletteIssueMenuData({
      codingHarness: agentSetting,
      issues,
      selectedIssue: data.selectedIssue ?? null,
      issueId: openIssueId ?? selectedIssueId,
      sessions: selectedSessions,
      repos,
      machines,
      handoffEnabled,
      repoViews,
    }))()

  const focusedValue = useCommandSession(paneA && data.sessionIds.includes(paneA) ? paneA : null)
  const focused = focusedValue !== LOADING ? focusedValue : undefined

  const { guardedDelete, guardedEnd, guardedArchive } = useSessionGuard(
    focused?.sessionId,
    undefined,
    focused ? [focused] : [],
  )
  const commands = ((): PaletteCandidate[] => {
    const out: PaletteCandidate[] = []
    const add = (...commands: PaletteCommand[]) =>
      out.push(
        ...commands.map((command) => ({
          id: command.id,
          group: command.group,
          search: () => command,
          build: () => command,
        })),
      )

    const sessionCommand = (
      s: (typeof sessions)[number],
      group: 'recent' | 'agent',
    ): PaletteCandidate => ({
      id: `${group}-session:${s.sessionId}`,
      group,
      eligible: () => !s.archived,
      // Declared session fields only; formatted labels belong to returned rows.
      search: () => ({
        label: s.archived
          ? ''
          : isUnstartedSession(s)
            ? 'New session'
            : s.name?.trim() || normalizeTitle(s.title) || 'untitled',
        keywords: [machinePathBasename(s.cwd), s.agentKind, 'agent', 'session'],
      }),
      build: () => ({
        id: `${group}-session:${s.sessionId}`,
        group,
        label: sessionDisplayName(s),
        keywords: [machinePathBasename(s.cwd), s.agentKind, 'agent', 'session'],
        hint: machinePathBasename(s.cwd),
        sessionId: s.sessionId,
        run: () => {
          const current = sessionAtPress(s.sessionId)
          if (current && current !== LOADING) openSession(current.sessionId, current.cwd)
        },
      }),
    })
    const issueCommand = (i: PaletteIssue, group: 'recent' | 'task'): PaletteCandidate => ({
      id: `${group}-issue:${i.id}`,
      group,
      eligible: () => !('archived' in i && (i.archived || i.deletedAt || i.isDraftVessel)),
      search: () => ({
        label: i.title,
        keywords: ['task', 'issue', commandIssueSearchRef(i), STAGE_LABELS[i.stage]],
      }),
      build: () => ({
        id: `${group}-issue:${i.id}`,
        group,
        label: i.title,
        keywords: ['task', 'issue', commandIssueSearchRef(i), STAGE_LABELS[i.stage]],
        issueReference: commandIssueReference(i),
        issue: i instanceof IssueModel ? i : undefined,
        run: () => {
          setOpenIssueId(i.id)
          setView('issues')
        },
      }),
    })

    // ── Recent: the resting state's whole answer ──────────────────────────
    // Agents by last activity, tasks by last touch, merged and cut to the cap.
    // This is the ONE place the palette ranks by time rather than by match, and
    // it exists because "what was I just doing" is the question ⌘K is opened
    // with when there is nothing typed yet.
    for (const item of recent) {
      if (item.kind === 'session') {
        const session = sessions.find((s) => s.sessionId === item.id)
        if (session) out.push(sessionCommand(session, 'recent'))
      } else {
        const issue = issues.find((i) => i.id === item.id)
        if (issue) out.push(issueCommand(issue, 'recent'))
      }
    }

    // ── Tasks (local replica + server search hits, deduped) ───────────────
    const serverIds = new Set(serverIssueHits.map((issue) => issue.id))
    const taskIssues = new Map([...issues, ...serverIssueHits].map((issue) => [issue.id, issue]))
    for (const issue of taskIssues.values()) {
      const candidate = issueCommand(issue, 'task')
      out.push(
        serverIds.has(issue.id)
          ? {
              ...candidate,
              // Server search reaches archived tasks outside the local catalog.
              eligible: () => !issue.deletedAt && !issue.isDraftVessel,
              search: () => ({
                ...candidate.search(),
                keywords: [...(candidate.search().keywords ?? []), query],
              }),
            }
          : candidate,
      )
    }

    // ── Agents ────────────────────────────────────────────────────────────
    for (const s of sessions) {
      out.push(sessionCommand(s, 'agent'))
    }

    // ── Worktrees ─────────────────────────────────────────────────────────
    for (const repo of repoViews) {
      for (const w of repo.worktrees) {
        add({
          id: `place:${w.path}`,
          group: 'place',
          worktree: w,
          label: w.branch ?? (machinePathBasename(w.path) || w.path),
          keywords: [repo.name, 'worktree', 'branch', w.path],
          hint: repo.name,
          icon: GitBranch,
          run: () => {
            setSelectedIssueId(null)
            setSelectedWorktree(w.path)
            setView('workspace')
          },
        })
      }
    }

    // ── Actions on the selected task ──────────────────────────────────────
    if (issueMenuData) {
      add(
        ...issueMenuPaletteCommands(issueMenuData, {
          trpc,
          markIssueRead,
          markIssueUnread,
          updateIssue,
          setPinned,
          deleteIssue,
          closeIssue,
          deferIssue,
          undeferIssue,
          setIssueLabels,
          restoreIssue,
          startIssueSession,
          setOpenIssueId: (id) => setOpenIssueId(id as IssueId),
          setView: (view) => setView(view),
          // Closing goes to the shared guard, not straight to the store action
          // (POD-1114) — the palette must not be the one route that closes a
          // task without showing what is still unresolved.
          requestClose: (reason) => onRequestClose(issueMenuData.first, reason),
          // A `session.handoff` effect record (POD-6422); the hook tells how it ended.
          handoff: (machineId) => {
            const sessionId = issueMenuData.handoff?.sessionId
            if (!sessionId) return
            const session = selectedSessions.find((s) => s.sessionId === sessionId)
            handOff(sessionId, machineId, {
              session: session ? sessionDisplayName(session) : sessionId,
              machine:
                issueMenuData.handoff?.options.find((o) => o.value === machineId)?.label ??
                machineId,
            })
          },
        }),
      )
    }

    // ── Actions on the focused agent — the context menu's own gates ───────
    if (focused) {
      const id = focused.sessionId
      const { canHibernate, canResume, canEnd, canDelete, canMarkRead, canMarkUnread } =
        sessionMenuEligibility(focused)
      const snoozed = isSnoozed(focused, Date.now())
      const sess = (cmd: Omit<PaletteCommand, 'group'>): void => {
        add({ ...cmd, group: 'on-agent' })
      }
      if (canMarkUnread)
        sess({
          id: 'session:mark-unread',
          label: 'Mark as unread',
          icon: Mail,
          run: () => markSessionUnread(id),
        })
      if (canMarkRead)
        sess({
          id: 'session:mark-read',
          label: 'Mark as read',
          icon: MailOpen,
          run: () => markSessionRead(id),
        })
      if (snoozed) {
        sess({
          id: 'session:unsnooze',
          label: 'Un-snooze',
          icon: AlarmClockOff,
          run: () => clearSnooze(id),
        })
      } else {
        sess({
          id: 'session:snooze-1h',
          label: 'Snooze for 1 hour',
          icon: AlarmClock,
          run: () => setSnooze(id, snoozeUntil1h(Date.now())),
        })
        sess({
          id: 'session:snooze-tomorrow',
          label: 'Snooze until tomorrow',
          icon: AlarmClock,
          run: () => setSnooze(id, snoozeUntilTomorrow5am(Date.now())),
        })
        sess({
          id: 'session:snooze-next',
          label: 'Snooze until next message',
          icon: AlarmClock,
          run: () => setSnooze(id, null),
        })
      }
      if (canHibernate)
        sess({
          id: 'session:hibernate',
          label: 'Hibernate',
          icon: Moon,
          run: () => hibernateSession(id),
        })
      if (canResume)
        sess({
          id: 'session:resume',
          label: 'Resume',
          icon: Play,
          run: () => {
            void resurrectSession(id)
          },
        })
      // Only the way BACK from archived (POD-1077) — archiving a session parks
      // its process rather than filing it, so the menus stopped offering it and
      // the palette must not remain the back door to a verb they retired.
      if (focused.archived)
        sess({
          id: 'session:archive',
          label: 'Unarchive',
          icon: ArchiveRestore,
          run: () => guardedArchive(id, false),
        })
      // `stop` and `end session` used to be KEYWORDS ON THE KILL, so typing the
      // name of the safe verb offered the terminal one. They belong to the verb
      // that bears them; delete keeps only words that mean deletion.
      if (canEnd)
        sess({
          id: 'session:end',
          label: 'End session',
          keywords: ['stop', 'end', 'close', 'finish'],
          icon: Square,
          run: () => guardedEnd(id),
        })
      if (canDelete)
        sess({
          id: 'session:delete',
          label: 'Delete session',
          keywords: ['kill', 'remove', 'destroy'],
          icon: Trash2,
          run: () => guardedDelete(id),
        })
      sess({
        id: 'session:copy-id',
        label: 'Copy session id',
        icon: Clipboard,
        run: () => navigator.clipboard?.writeText(id).catch(() => {}),
      })
    }

    // ── Actions: create ───────────────────────────────────────────────────
    add({
      id: 'action:star-github',
      group: 'action',
      label: 'Star Podium on GitHub',
      keywords: ['github', 'star', 'support', 'open source'],
      icon: Star,
      run: openPodiumRepo,
    })
    add({
      id: 'action:new-task',
      group: 'action',
      label: 'New task',
      keywords: ['create', 'add', 'issue'],
      icon: SquarePlus,
      run: onNewIssue,
    })
    for (const target of spawnTargets) {
      add({
        id: `action:new-agent:${target.path}`,
        group: 'action',
        label: `New ${panelLabel(defaultAgent)} agent in ${machinePathBasename(target.path)}${inCloud ? ' · Cloud' : ''}`,
        keywords: ['session', 'spawn', 'start', 'new agent'],
        icon: agentIconFor(defaultAgent) ?? Bot,
        run: () => {
          // Optimistic (#119): the store paints the row instantly; navigate now.
          const { sessionId, issueId } = spawnDraftAgent({
            target: launchTarget(target),
            agentKind: defaultAgent,
          })
          openSession(sessionId, target.path, issueId)
        },
      })
    }
    add({
      id: 'action:add-repo',
      group: 'action',
      label: 'Add repo…',
      keywords: ['repository', 'project', 'scan', 'clone', 'folder'],
      icon: FolderPlus,
      run: onAddRepo,
    })

    // ── Actions: go to ────────────────────────────────────────────────────
    const views: [MainView, string, string[], PaletteIcon][] = [
      ['workspace', 'Go to Work', ['workspace', 'terminal', 'agents'], LayoutPanelLeft],
      ['issues', 'Go to Tasks', ['kanban', 'board', 'tracker', 'issues'], SquareKanban],
      ['workflows', 'Go to Workflows', ['process', 'steps'], Workflow],
      ['automations', 'Go to Automations', ['schedule', 'cron', 'routine'], CalendarClock],
      ['usage', 'Go to Usage', ['quota', 'cost', 'analytics', 'spend'], BarChart3],
      ['settings', 'Go to Settings', ['preferences', 'config'], Settings],
    ]
    for (const [view, label, keywords, icon] of views) {
      if (view === 'workflows' && !workflowsEnabled) continue
      if (view === 'automations' && !automationsEnabled) continue
      add({
        id: `action:view-${view}`,
        group: 'action',
        label,
        keywords: [...keywords, 'switch', 'view', 'go to'],
        icon,
        run: () => setView(view),
      })
    }

    // What agents remember about me (POD-7748): a Settings page, and a way there by name.
    if (availability.memory)
      add({
        id: 'action:view-memory',
        group: 'action',
        label: 'Go to Memory',
        keywords: ['remember', 'facts', 'forget', 'profile', 'switch', 'view', 'go to'],
        icon: Brain,
        run: () => setSettingsTab('memory'),
      })

    // ── Actions: the right dock ───────────────────────────────────────────
    // Every panel has a cell in the right rail and, until now, exactly one of

    // the source, so a new panel arrives here for free.
    const panelAllowed = (panel: RightPanelTab): boolean =>
      rightPanelAllowed(panel, {
        git: gitPanelEnabled,
        messages: messagesPanelEnabled,
        concertmaster: availability.concertmaster,
      })
    for (const panel of RIGHT_PANELS) {
      if (!panelAllowed(panel.id)) continue
      add({
        id: `action:panel-${panel.id}`,
        group: 'action',
        label: `Open ${panel.label} panel`,
        keywords: ['dock', 'panel', 'side', panel.label],
        icon: panel.icon,
        run: () => openRightPanel(panel.id),
      })
    }
    add({
      id: 'action:panel-close',
      group: 'action',
      label: 'Close side panel',
      keywords: ['dock', 'hide', 'panel'],
      icon: PanelRightClose,
      run: () => openRightPanel(null),
    })

    // ── Actions: settings destinations ────────────────────────────────────
    for (const tab of SETTINGS_TABS) {
      const section = adminSectionOf(tab.key)
      if (section && !viewer.sections.includes(section)) continue
      if (!pageServed(tab.key, server, availability)) continue
      add({
        id: `action:settings-${tab.key}`,
        group: 'action',
        label: `Settings · ${tab.label}`,
        keywords: ['settings', 'preferences', 'config', tab.label, tab.keywords],
        icon: tab.icon,
        run: () => setSettingsTab(tab.key),
      })
    }

    return out
  })()

  // Stored for this query of the opening: metadata updates reach the small
  // addressed rows without re-ranking the catalog under the user.
  // biome-ignore lint/correctness/useExhaustiveDependencies: contextual actions do not invalidate catalog order
  const indexedGroups = useMemo(
    () => filterCommandCandidates(query, commands.filter(isIndexedCommand)),
    [query, recent, sessions, issues, serverIssueHits, repoViews],
  )
  const contextGroups = useMemo(
    () =>
      filterCommandCandidates(
        query,
        commands.filter((command) => !isIndexedCommand(command)),
      ),
    [query, commands],
  )
  const groups = useMemo(
    () => orderCommandGroups(query, [...indexedGroups, ...contextGroups]),
    [query, indexedGroups, contextGroups],
  )
  const flat = useMemo(() => flattenGroups(groups), [groups])
  const resultOrder = flat.map((command) => command.id).join('\0')
  // The free-text fallback ("spawn an agent with what I typed") is a QUERY row:
  // with nothing typed it would only restate the Actions group's own "New …
  // agent in <worktree>", which is the same spawn with an empty first prompt.
  const fallbackTargets = resting ? [] : spawnTargets
  const rowCount = flat.length + fallbackTargets.length

  // Reset on a new query or result order; live label updates keep the selection.
  // biome-ignore lint/correctness/useExhaustiveDependencies: query and resultOrder intentionally reset selection even when the count is unchanged
  useEffect(() => {
    setHighlight(defaultHighlight(flat.length))
  }, [query, resultOrder, flat.length])

  // Keep the highlighted row visible as the roving selection moves.
  useEffect(() => {
    if (!scrollOnHighlight.current) return
    scrollOnHighlight.current = false
    listRef.current
      ?.querySelector(`#palette-item-${highlight}`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  const runFallback = (target: SpawnTarget): void => {
    const text = query.trim()
    execute(() => {
      const { sessionId, issueId } = spawnDraftAgent({
        target: launchTarget(target),
        agentKind: defaultAgent,
        firstPrompt: text || undefined,
      })
      openSession(sessionId, target.path, issueId)
    })
  }

  const runRow = (index: number): void => {
    const cmd = flat[index]
    if (cmd) execute(cmd.run)
    else {
      const target = fallbackTargets[index - flat.length]
      if (target) runFallback(target)
    }
  }

  const onInputKeyDown = (e: React.KeyboardEvent): void => {
    const down = e.key === 'ArrowDown' || (e.ctrlKey && e.key.toLowerCase() === 'n')
    const up = e.key === 'ArrowUp' || (e.ctrlKey && e.key.toLowerCase() === 'p')
    if (down || up) {
      e.preventDefault()
      scrollOnHighlight.current = true
      setHighlight((i) => moveHighlight(i, down ? 1 : -1, rowCount))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      runRow(highlight)
    } else if (e.key === 'Escape' && query) {
      // Two-stage escape (cmdk-style): first clears the query, second closes.
      e.preventDefault()
      e.stopPropagation()
      setQuery('')
    }
  }

  const taskSubject =
    groups.some((group) => group.group === 'on-task') && issueMenuData
      ? issueReferenceModel(issueMenuData.first).ref
      : undefined
  const agentSubject =
    groups.some((group) => group.group === 'on-agent') && focused
      ? sessionDisplayName(focused)
      : undefined
  const groupHeading = (group: PaletteGroup): string => {
    if (group.group === 'on-task' && taskSubject) return `Task · ${taskSubject}`
    if (group.group === 'on-agent' && agentSubject) return `Agent · ${agentSubject}`
    return GROUP_LABEL[group.group]
  }

  let rowIndex = 0
  const row = (cmd: PaletteCommand): JSX.Element => {
    const idx = rowIndex++
    return (
      <PaletteRow
        key={cmd.id}
        cmd={cmd}
        index={idx}
        active={idx === highlight}
        onHover={() => setHighlight(idx)}
        onRun={() => runRow(idx)}
      />
    )
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose()
      }}
    >
      <DialogContent
        aria-label="Command palette"
        showCloseButton={false}
        position="viewport"
        className="cmdk-panel"
      >
        <div className="cmdk-surface">
          <DialogTitle className="sr-only">Command palette</DialogTitle>
          {/* THE FIELD IS THE WELL. The command bar's signature control — a groove
            carved into the chassis, lit along its lower lip — at full width.
            The palette IS the command bar, arrived at the centre of the screen;
            wearing the bar's own material is what says so. */}
          <div className="cmdk-field">
            <Search size={15} className="cmdk-field-glyph" aria-hidden="true" />
            <ScreenRefreshMark refreshing={search?.refreshing ?? false} />
            <input
              autoFocus
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-listbox"
              aria-activedescendant={rowCount > 0 ? `palette-item-${highlight}` : undefined}
              placeholder="Search tasks, agents and commands…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onInputKeyDown}
              className="cmdk-input"
            />
            {cloud.visible && spawnTargets.length > 0 && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger
                  className="flex items-center gap-1 text-xs text-text-dim"
                  aria-label="New agent machine"
                >
                  <Cloud size={13} aria-hidden="true" />
                  {inCloud ? 'Cloud' : 'Auto'}
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-60">
                  <CloudChoices
                    picker={cloud}
                    value={inCloud ? cloud.place : undefined}
                    onSelect={() => setPickedCloud(true)}
                  />
                  <DropdownMenuItem
                    onClick={() => {
                      cloud.machine('')
                      setPickedCloud(false)
                    }}
                  >
                    Auto
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {searching && <WorkingMark size={15} className="cmdk-field-spinner" />}
          </div>
          <div
            ref={listRef}
            id="palette-listbox"
            role="listbox"
            aria-label="Commands"
            className="cmdk-list"
          >
            {groups.map((g) => (
              // biome-ignore lint/a11y/useSemanticElements: Command groups are part of the palette's composite listbox.
              <div key={g.group} role="group" aria-label={groupHeading(g)} className="cmdk-group">
                <div className="cmdk-group-label" aria-hidden="true">
                  <span className="cmdk-group-name">{groupHeading(g)}</span>
                  {g.total > g.commands.length && (
                    <span className="cmdk-group-count">
                      {g.commands.length}/{g.total}
                    </span>
                  )}
                </div>
                {g.commands.map(row)}
              </div>
            ))}
            {/* Free-text fallback — always the last rows, and the ONLY rows when a
              query matches nothing: spawn an agent with the query as its first
              prompt, one row per target (current worktree / last repo's). */}
            {/* A search that found nothing has to SAY so. With spawn targets
              present the fallback rows keep the list non-empty, so the designed
              empty state below never fires — and a lone "NEW AGENT" heading
              looks like a result, not like the end of the road. */}
            {flat.length === 0 && fallbackTargets.length > 0 && (
              <p className="cmdk-nomatch">No match for “{query.trim()}”</p>
            )}
            {fallbackTargets.length > 0 && (
              // biome-ignore lint/a11y/useSemanticElements: Command groups are part of the palette's composite listbox.
              <div role="group" aria-label="New agent" className="cmdk-group">
                <div className="cmdk-group-label" aria-hidden="true">
                  <span className="cmdk-group-name">New agent</span>
                </div>
                {fallbackTargets.map((target) => {
                  const idx = rowIndex++
                  return (
                    <button
                      data-pressable
                      key={target.path}
                      id={`palette-item-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={idx === highlight}
                      tabIndex={-1}
                      className="cmdk-row"
                      data-active={idx === highlight || undefined}
                      onMouseMove={() => setHighlight(idx)}
                      onClick={() => runRow(idx)}
                    >
                      <span className="cmdk-row-lead" aria-hidden="true">
                        <Bot size={15} />
                      </span>
                      <span className="cmdk-row-title">
                        New agent{query.trim() ? `: “${query.trim()}”` : ''}
                      </span>
                      <span className="cmdk-row-hint">{machinePathBasename(target.path)}</span>
                      <PaletteEnterCap />
                    </button>
                  )
                })}
              </div>
            )}
            {rowCount === 0 && (
              <div className="cmdk-empty">
                <p className="cmdk-empty-label">No match</p>
                <p className="cmdk-empty-text">
                  Nothing here answers “{query.trim()}”. Add a repo to start an agent from a search.
                </p>
              </div>
            )}
          </div>
          {/* The status strip's grammar, borrowed: mono at label scale on --bar,
            closing the surface the way the shell's own bottom edge closes the
            window. It is also where the ⌘K hint that used to sit in the app's
            footer all day now lives — stated once, while it is useful. */}
          <div className="cmdk-foot">
            <span className="cmdk-keys">
              <kbd>↑↓</kbd>
              <span>move</span>
              <kbd>↵</kbd>
              <span>run</span>
              <kbd>esc</kbd>
              <span>{query ? 'clear' : 'close'}</span>
            </span>
            <span className="cmdk-count">
              {resting
                ? `${commands.length} commands`
                : `${rowCount} ${rowCount === 1 ? 'match' : 'matches'}`}
            </span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
})

/** The one yellow thing in the palette: what Enter will do, on the row it will
 *  do it to. Reserved space on every row so the hint column never jitters as
 *  the highlight moves. */
function PaletteEnterCap(): JSX.Element {
  return (
    <span className="cmdk-row-cap" aria-hidden="true">
      ↵
    </span>
  )
}

const PaletteRow = observer(function PaletteRow({
  cmd,
  index,
  active,
  onHover,
  onRun,
}: {
  cmd: PaletteCommand
  index: number
  active: boolean
  onHover: () => void
  onRun: () => void
}): JSX.Element {
  const value = useCommandSession(cmd.sessionId ?? null)
  const session = value && value !== LOADING ? value : undefined
  const liveIssue = useCommandIssue(cmd.issue ? null : (cmd.issueReference?.issueId ?? null))
  const reference =
    cmd.issue && typeof cmd.issue.seq === 'number'
      ? commandIssueReference(cmd.issue)
      : liveIssue
        ? issueReferenceModel(liveIssue)
        : cmd.issueReference
  const Icon = cmd.icon
  return (
    <button
      data-pressable
      id={`palette-item-${index}`}
      data-command-id={cmd.id}
      type="button"
      role="option"
      aria-selected={active}
      disabled={cmd.sessionId !== undefined && !session}
      tabIndex={-1}
      className="cmdk-row"
      data-active={active || undefined}
      onMouseMove={onHover}
      onClick={onRun}
    >
      {reference ? (
        <IssueReference
          model={reference}
          size={14}
          className="cmdk-row-issue"
          refClassName="cmdk-row-ref"
          titleClassName="cmdk-row-title"
        />
      ) : (
        <>
          <span className="cmdk-row-lead" aria-hidden="true">
            {Icon ? <Icon size={15} /> : null}
          </span>
          <span className="cmdk-row-title">
            {session ? (
              sessionDisplayName(session)
            ) : cmd.worktree ? (
              <CommandPlaceTitle worktree={cmd.worktree} />
            ) : (
              cmd.label
            )}
          </span>
        </>
      )}
      {session && <AgentStatusGlyph session={session} variant="row" />}
      {cmd.worktree ? (
        <span className="cmdk-row-hint">
          <CommandPlaceHint worktree={cmd.worktree} />
        </span>
      ) : (
        cmd.hint && <span className="cmdk-row-hint">{cmd.hint}</span>
      )}
      <PaletteEnterCap />
    </button>
  )
})

/** Ask the shell for a dock panel; `null` closes it. The panel state is
 *  AppShell-local, so this crosses by window event like the git stamp does. */
function openRightPanel(panel: RightPanelTab | null): void {
  window.dispatchEvent(
    new CustomEvent(OPEN_RIGHT_PANEL_EVENT, { detail: panel ?? CLOSE_RIGHT_PANEL }),
  )
}
