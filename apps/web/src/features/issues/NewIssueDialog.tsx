import { AUTO } from '@podium/client-core/agent-models'
import { randomUUID } from '@podium/client-core/id'
import type { RepoView } from '@podium/client-core/values'
import { LOADING } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import { newTaskBase } from '@podium/client-graph/repo-base-branch'
import { issueWrites } from '@podium/commands/issues-synced'
import {
  agentCapabilityRejection,
  agentLoginCondition,
  asMachineId,
  asSessionId,
  CLOUD_PLACE,
  DEFAULT_CLOUD_SIZE,
  DEFAULT_HARNESS_AGENT,
  ISSUE_STAGES,
  type IssueStage,
  type MachineFacts,
  machinePathBasename,
  machinesForRepoOrClone,
  onlineMachinesForRepoOrClone,
} from '@podium/model/browser'
import type { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderGit2,
  GitBranch,
  Paperclip,
  Server,
  X,
  Zap,
} from 'lucide-react'
import { observer } from 'mobx-react-lite'
import type { ComponentProps, JSX, ReactNode } from 'react'
import { forwardRef, useEffect, useMemo, useRef, useState } from 'react'
import {
  useCommandLaunchActions,
  useCommandLaunchCatalog,
  useCommandLaunchOrigin,
  useCommandTargetMachines,
} from '@/app/command-launch-data'
import { useWorklistPool } from '@/app/store-worklist-pool'
import { MachinePresenceDot } from '@/components/machine-presence'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { AttachmentStrip } from '@/features/chat/AttachmentStrip'
import { useAttachments } from '@/features/chat/use-attachments'
import { CloudChoices, sizeLabel } from '@/features/machines/CloudChoices'
import { useCloudPicker } from '@/features/machines/cloud-place'
import { CapabilityAgentMenu } from '@/features/setup-agents/CapabilityAgentMenu'
import {
  agentFleetStatus,
  candidateFromAvailability,
  capabilityHint,
  capabilityReason,
  SIGNED_OUT_HINT,
} from '@/lib/agent-capability'
import { usePodiumDefaultParentBranch } from '@/lib/BaseBranchMenu'
import { useIsMobile } from '@/lib/hooks/use-is-mobile'
import {
  issueAgentIcon,
  issueAgentLabel,
  issueAgentOptions,
  issueDefaultAgentKind,
} from '@/lib/issue-agents'
import { EffortPicker, ModelPicker } from '@/lib/ModelEffortPicker'
import { MENU_HEADER, MENU_HEADER_REF, MENU_HINT, MENU_RULE } from '@/lib/menu-surface'
import { modChord } from '@/lib/mod-chord'
import { useMyCodingHarness } from '@/lib/my-preferences'
import { PropertyMenu, type PropertyOption } from '@/lib/PropertyMenu'
import { useNativeDraftText } from '@/lib/use-native-draft-text'
import { cn } from '@/lib/utils'
import { STAGE_LABELS } from './issue-card'
import { PriorityGlyph, StageGlyph } from './issue-glyphs'

/**
 * THE COMPOSER READS WHERE · WHAT · HOW (POD-1285).
 *
 * It used to be one flat wrap of nine pills — repo, branch, stage, priority,
 * type, labels, assignee, agent, model, effort — over a `<details>` block whose
 * only content was a Linear search. Everything a task needs before it exists sat
 * at the same weight as everything you would rather set on it afterwards, and
 * the repo (which decides what every other control even means) was a pill in the
 * middle of the row.
 *
 * The redesign splits the card into three zones, in the order the decisions are
 * actually made:
 *
 *   WHERE  the header — repo, then stage. Both scope the task; neither is a
 *          property OF it.
 *   WHAT   the body — title, description, priority. The task itself.
 *   HOW    the start-work band — agent · model · effort, and the machine. None of
 *          it means anything until work starts, so it lives UNDER `Start work
 *          now` and collapses to one line when that is off.
 *
 * Type, labels, assignee, branch and Linear linking left the composer entirely:
 * they are set on the issue after it exists, and the server picks the parent
 * branch: the selected repository's base branch, else
 * `settings.gitWorkflow.defaultParentBranch`, else the repository's own main
 * branch (POD-2065). The header says which with a quiet "from <branch>" line
 * ({@link BaseBranchNote}); it is information, not a picker.
 */

/**
 * The composer's pill: a `PropertyMenu` trigger sized as a CONTROL.
 *
 * It was `rounded-full` — the shape this app gives a tag, i.e. a thing you read.
 * Every one of these opens a menu, so they are squared off to the 7px radius the
 * rest of the shell's controls wear, at the 26px height the runs-on band's
 * instrument group is built on. Forwards ref + injected props so Base UI's
 * `render={…}` wires the open handler onto the button.
 */
const PillButton = forwardRef<
  HTMLButtonElement,
  ComponentProps<typeof Button> & { icon?: ReactNode; label: string; chevron?: boolean }
>(({ icon, label, chevron = true, className, children, ...props }, ref) => (
  <Button
    ref={ref}
    type="button"
    variant="outline"
    size="sm"
    className={cn('h-[26px] gap-[7px] rounded-[7px] px-[9px] text-[12px] font-normal', className)}
    {...props}
  >
    {icon}
    {label}
    {children}
    {chevron && <ChevronDown size={14} aria-hidden="true" className="text-text-faint" />}
  </Button>
))
PillButton.displayName = 'PillButton'

const BASE_BRANCH_TITLE = {
  repo: "This repository's base branch. Change it from the project's ⋯ menu or Settings › Projects.",
  podium:
    'The Podium default parent branch (Settings › Projects). This repository has no base branch of its own.',
  auto: 'Podium picks main, master or the checked-out branch when the task is created.',
} as const

/** What the new task will branch from: repository base, Podium default, or auto-detect. */
const BaseBranchNote = observer(function BaseBranchNote({
  repoId,
  podiumDefault,
}: {
  repoId: string | undefined
  podiumDefault: string | undefined
}): JSX.Element {
  const pool = useWorklistPool()
  const repo = pool && repoId ? here(pool.model('repo', repoId)) : undefined
  const base = newTaskBase(repo?.defaultParentBranch, podiumDefault)
  return (
    <span
      className="flex min-w-0 items-center gap-[5px] pl-1 text-[11.5px] text-text-faint"
      title={BASE_BRANCH_TITLE[base.source]}
      data-testid="new-task-base-branch"
      data-source={base.source}
    >
      <GitBranch size={12} aria-hidden="true" className="flex-none" />
      <span className="truncate">
        from{' '}
        {base.branch ? (
          <span className="font-mono text-[11px] text-text-dim">{base.branch}</span>
        ) : (
          'auto-detected branch'
        )}
      </span>
    </span>
  )
})

/**
 * WHO CAN HOST THIS TASK.
 *
 * The options are the machines that carry this repo or a clone of it, and the
 * eligible set is the online half of that — `machinesForRepoOrClone` /
 * `onlineMachinesForRepoOrClone`, the same pair `NewPanelMenu` uses, so the two
 * overlays never disagree about who can run something.
 *
 * A host that refuses the agent stays LISTED and disabled with its reason on the
 * row (`capabilityHint`), never silently dropped: a machine missing from a list
 * reads as a machine you do not have. A host that is merely signed out is a
 * different answer and gets a different one — `agentLoginCondition` is a
 * WARNING, not a refusal, here exactly as in the "+" menu: the session opens and
 * you log in in the pane, so disabling the row would refuse a start that works.
 */
function MachineMenu({
  picker,
  trigger,
  machines,
  agentKind,
  agentName,
  autoMachine,
  value,
  onSelect,
}: {
  picker: ReturnType<typeof useCloudPicker>
  trigger: ReactNode
  machines: MachineFacts[]
  agentKind: string
  agentName: string
  autoMachine: MachineFacts | undefined
  /** `''` = Auto. */
  value: string
  onSelect: (machineId: string) => void
}): JSX.Element {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={trigger as JSX.Element} />
      <DropdownMenuContent align="start" className="w-[264px]">
        <div className={MENU_HEADER}>
          <span>MACHINE</span>
          <span className={MENU_HEADER_REF}>has podium</span>
        </div>
        <CloudChoices
          picker={picker}
          value={value === CLOUD_PLACE ? picker.place : undefined}
          onSelect={() => onSelect(CLOUD_PLACE)}
        />
        <DropdownMenuItem
          className={value ? undefined : 'bg-hairline-soft text-text-strong'}
          onClick={() => onSelect('')}
        >
          <Zap className="size-3.5 flex-none text-text-dim" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">Auto</span>
          <span className={MENU_HINT}>
            {autoMachine?.name ?? (picker.supports(agentKind) ? 'Cloud' : 'no host')}
          </span>
        </DropdownMenuItem>
        {/* Auto names its pick above; this says what the pick is FOR. It is
            agent-specific, so it re-reads whenever the agent changes. */}
        <p className="px-[5px] pt-[3px] pb-[6px] font-mono text-[10.5px] leading-[1.45] text-text-faint">
          picks an online host that can run {agentName}
        </p>
        <hr className={MENU_RULE} />
        {machines.map((machine) => {
          const rejection = agentCapabilityRejection(machine, agentKind)
          const reason = capabilityReason(machine.name, agentName, rejection)
          const loggedOut = agentLoginCondition(machine, agentKind) === 'logged-out'
          // The right column is the machine's hardware OR its refusal, never
          // both: a row that reads "darwin arm64 · offline" invites you to click
          // the half that is still true.
          const hint =
            capabilityHint(rejection) ??
            (loggedOut
              ? SIGNED_OUT_HINT
              : machine.inventory
                ? `${machine.inventory.os} ${machine.inventory.arch}`
                : '')
          return (
            <DropdownMenuItem
              key={machine.id}
              disabled={rejection !== undefined}
              title={reason ?? undefined}
              className={cn(machine.id === value && 'bg-hairline-soft text-text-strong')}
              onClick={() => onSelect(machine.id)}
            >
              <MachinePresenceDot machine={machine} className="mx-[4px]" />
              <span className="min-w-0 flex-1 truncate">{machine.name}</span>
              {hint && <span className={MENU_HINT}>{hint}</span>}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function NewIssueDialog(
  props: Omit<Parameters<typeof NewIssueDialogBody>[0], 'data'>,
): JSX.Element {
  const data = useCommandLaunchCatalog()
  if (!data || data === LOADING)
    return (
      <Dialog open onOpenChange={(open) => !open && props.onClose()}>
        <DialogContent>
          <DialogTitle>New task</DialogTitle>
          <p>Loading launch choices…</p>
        </DialogContent>
      </Dialog>
    )
  return <NewIssueDialogBody {...props} data={data} />
}

const NewIssueDialogBody = observer(function NewIssueDialogBody({
  data,
  onClose,
  initialStage,
  initialCloud,
}: {
  data: Exclude<ReturnType<typeof useCommandLaunchCatalog>, typeof LOADING | undefined>
  onClose: () => void
  /** Lane the composer was opened from. Presets the Stage pill; creation itself is
   *  always Backlog server-side, so a non-backlog stage is applied as a post-create
   *  patch. */
  initialStage?: IssueStage
  initialCloud?: boolean
}): JSX.Element {
  const { machines } = data
  const launch = useCommandLaunchActions()
  const { trpc, spawnIssueAgent } = launch
  const isMobile = useIsMobile()
  const titleRef = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const descriptionRef = useRef<HTMLTextAreaElement>(null)
  const initialTitle = useNativeDraftText(titleRef, title)
  const initialDescription = useNativeDraftText(descriptionRef, description)
  const [stage, setStage] = useState<IssueStage>(initialStage ?? 'backlog')
  const [priority, setPriority] = useState(2)
  // Default repo = the most recently used one (mount-time snapshot).
  const [repoPath, setRepoPath] = useState(() => data.initialRepoPath)
  // The Podium-wide parent branch, from the synced instance settings (POD-6677).
  const podiumDefaultBranch = usePodiumDefaultParentBranch()
  const defaultAgent = useMyCodingHarness() ?? DEFAULT_HARNESS_AGENT
  // '' = use the configured default agent (no flag).
  const [agent, setAgent] = useState('')
  // 'auto' = inherit the settings default model/effort (no per-issue override).
  const [model, setModel] = useState(AUTO)
  const [effort, setEffort] = useState(AUTO)
  // '' = Auto, i.e. let the server resolve a host at spawn time.
  const picker = useCloudPicker()
  const [picked, setPicked] = useState<string | undefined>(initialCloud ? CLOUD_PLACE : undefined)
  const machineChoice = picked ?? picker.preferred ?? ''
  const cloud = machineChoice === CLOUD_PLACE && picker.enabled
  const setMachineChoice = (id: string) => {
    setPicked(id)
    if (id !== CLOUD_PLACE) picker.machine(id)
  }
  const [startNow, setStartNow] = useState(true)
  const [createMore, setCreateMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // The task does not exist yet: its files wait on the server under an id of
  // their own until the create claims them.
  const [uploadScope] = useState(() => asSessionId(`new-task-${randomUUID()}`))
  const attachments = useAttachments({ sessionId: uploadScope, trpc, destination: 'issue' })

  // Most-recently-used repos first — matches the sidebar's New-agent menu.
  const repoOptions = useMemo<PropertyOption[]>(
    () =>
      data.repoPaths.map((path) => ({
        value: path,
        label: machinePathBasename(path),
        icon: <FolderGit2 size={13} aria-hidden="true" className="text-muted-foreground" />,
      })),
    [data.repoPaths],
  )
  const stageOptions: PropertyOption[] = ISSUE_STAGES.map((s) => ({
    value: s,
    label: STAGE_LABELS[s],
    icon: <StageGlyph stage={s} />,
  }))
  const priorityOptions: PropertyOption[] = [0, 1, 2, 3, 4].map((p) => ({
    value: String(p),
    label: `P${p}`,
    icon: <PriorityGlyph priority={p} />,
  }))
  // Model + effort are scoped to the effective agent; changing agent resets both
  // (a model/effort valid for one CLI is usually meaningless for another).
  const agentKind = issueDefaultAgentKind(agent || defaultAgent)
  const agentName = issueAgentLabel(agent || defaultAgent)
  const selectAgent = (value: string) => {
    setAgent(value)
    setModel(AUTO)
    setEffort(AUTO)
  }

  // The cross-machine view of the selected repo. `machinesForRepoOrClone` reads
  // `machines` + `originUrl` off it, so a repo the replica has not merged into a
  // view yet simply offers no hosts rather than offering all of them.
  const origin = useCommandLaunchOrigin(repoPath)
  const repoView: RepoView | undefined = origin && origin !== LOADING ? origin.repo : undefined
  const repoMachines = repoView ? machinesForRepoOrClone(repoView, machines) : []
  const agentOptions = issueAgentOptions(defaultAgent).map((option) => {
    const kind = issueDefaultAgentKind(option.value || defaultAgent)
    const label = issueAgentLabel(kind)
    const candidates = repoMachines
      .filter((machine) => !machineChoice || machine.id === machineChoice)
      .map((machine) =>
        candidateFromAvailability(
          machine,
          machine.use === 'denied' ? 'unauthorized' : machine.online ? 'available' : 'unreachable',
          kind,
        ),
      )
    return {
      ...option,
      // Selection already identifies the default; repeating "default" in the
      // label adds no information and makes the control read like a setting.
      label,
      status: cloud
        ? picker.status(kind)
        : repoMachines.length > 0
          ? agentFleetStatus(candidates, label)
          : {},
    }
  })
  const eligibleIds = new Set(
    (repoView ? onlineMachinesForRepoOrClone(repoView, machines) : [])
      .filter((m) => agentCapabilityRejection(m, agentKind) === undefined)
      .map((m) => m.id),
  )
  const targetMachines = useCommandTargetMachines(repoView, machines, [agentKind])
  const autoMachine = machines.find((machine) => machine.id === targetMachines[agentKind])
  const pinnedMachine = machineChoice ? repoMachines.find((m) => m.id === machineChoice) : undefined
  // A host pinned while it was up can go down before you press Create. The pin is
  // not silently honoured and not silently dropped either: the pill says so, and
  // the create falls back to Auto.
  const pinnedUnavailable =
    pinnedMachine !== undefined && !eligibleIds.has(pinnedMachine.id) ? pinnedMachine : undefined
  const effectiveMachine = pinnedUnavailable ? undefined : pinnedMachine
  const canSubmit =
    Boolean(title.trim()) &&
    Boolean(repoPath) &&
    !busy &&
    // A create that outran its uploads would file the task without them.
    !attachments.uploading &&
    (machineChoice !== CLOUD_PLACE || picker.enabled) &&
    (!startNow || !cloud || picker.supports(agentKind))
  const placement = cloud
    ? { cloud: picker.place }
    : effectiveMachine
      ? { machineId: asMachineId(effectiveMachine.id) }
      : {}
  const catalogMachine = cloud ? undefined : (effectiveMachine ?? autoMachine)?.id

  /**
   * START WORK NOW IS AN `issue.start` (POD-6421): the pool paints the task and
   * its starting agent on every device at once, from the record, while it waits
   * (also for a machine that is away). A failure shows on the task's session and
   * as a notice, a proposal as the proposed task it is (PoolLaunches). The
   * dialog only waits until the start is durably queued.
   */
  const start = async (files: RuntimeAttachmentRef[]): Promise<void> => {
    const started = spawnIssueAgent({
      target: {
        path: repoPath,
        repoPath,
        ...placement,
        ...(repoView?.repoId !== undefined ? { repoId: repoView.repoId } : {}),
      },
      title: title.trim(),
      description: description.trim(),
      ...(files.length ? { attachments: files } : {}),
      // '' leaves the task on the configured default agent, as the create did.
      agentKind,
      ...(agent ? {} : { inheritAgent: true }),
      ...(model !== AUTO ? { model } : {}),
      ...(effort !== AUTO ? { effort } : {}),
      ...(priority !== 2 ? { priority } : {}),
      // The start reads In progress; another chosen stage is applied after it.
      ...(stage !== 'backlog' ? { stage } : {}),
    })
    if (cloud && !createMore) {
      launch.setSelectedIssueId(started.issueId)
      launch.setSelectedWorktree(repoPath)
      launch.setPanelMode(started.sessionId, 'chat')
      launch.setPane('A', started.sessionId)
      launch.setView('workspace')
      void started.proposed.then((proposed) => {
        if (!proposed) return
        launch.setPane('A', null)
        launch.setOpenIssueId(started.issueId)
        launch.setView('issues')
      })
    }
    if (!(await started.settled)) throw new Error("Couldn't start the task.")
  }

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError('')
    try {
      const files = attachments.ready().refs
      if (startNow) {
        await start(files)
      } else {
        const created = await issueWrites(trpc).create.mutate({
          repoPath,
          title: title.trim(),
          description: description.trim() || undefined,
          ...(files.length ? { attachments: files } : {}),
          ...(picker.enabled ? placement : {}),
          startNow: false,
          // Omit fields at their defaults so a bare issue stays bare.
          ...(priority !== 2 ? { priority } : {}),
        })
        // `create` always lands in Backlog, so honor the chosen stage with a
        // follow-up patch. Backlog is the default — no patch needed.
        if (stage !== 'backlog') {
          await trpc.issues.update.mutate({ id: created.id, patch: { stage } })
        }
      }
      if (createMore) {
        // Keep the chosen properties; clear only the per-issue text and refocus.
        setTitle('')
        setDescription('')
        attachments.clear()
        setBusy(false)
        titleRef.current?.focus()
      } else {
        onClose()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  const cloudLabel =
    picker.place.size && picker.place.size !== DEFAULT_CLOUD_SIZE
      ? `Cloud · ${sizeLabel[picker.place.size]}`
      : 'Cloud'
  const machinePill = (
    <PillButton
      aria-label="Machine"
      icon={
        cloud ? (
          <Cloud size={15} aria-hidden="true" />
        ) : (
          <Server
            size={15}
            aria-hidden="true"
            className={pinnedUnavailable ? 'text-warning' : 'text-text-dim'}
          />
        )
      }
      label={cloud ? cloudLabel : (pinnedMachine?.name ?? 'Auto')}
      className={cn(
        'font-normal',
        pinnedUnavailable && 'border-warning/40 text-warning hover:text-warning',
      )}
    >
      {pinnedUnavailable ? (
        <span className="font-mono text-[11px] text-warning/80">
          {capabilityHint(agentCapabilityRejection(pinnedUnavailable, agentKind)) ?? 'unavailable'}{' '}
          · pick another host
        </span>
      ) : pinnedMachine || cloud ? null : (
        <span className="flex items-center gap-[5px] font-mono text-[11px] text-text-dim">
          <span aria-hidden="true" className="text-text-faint">
            ·
          </span>
          {autoMachine ? (
            <>
              <span className="size-[5px] rounded-full bg-success-solid" aria-hidden="true" />
              {autoMachine.name}
            </>
          ) : picker.supports(agentKind) ? (
            'Cloud'
          ) : (
            'no host'
          )}
        </span>
      )}
    </PillButton>
  )

  return (
    <Dialog
      open
      modal={isMobile ? 'trap-focus' : true}
      onOpenChange={(o) => {
        if (!o) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[min(720px,calc(100dvh-2rem))] w-full max-w-[660px] flex-col gap-0 overflow-hidden rounded-[14px] bg-bar p-0 sm:max-w-[660px]"
        // The whole card takes a drop: a file let go beside the text would
        // otherwise make the browser leave the app for it.
        {...attachments.dropHandlers}
        onPaste={attachments.onPaste}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            void submit()
            return
          }
          // ⌥S toggles the band. `code` rather than `key`: Alt+S emits 'ß' on a
          // mac layout, which is not a letter this app could match on.
          if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyS') {
            e.preventDefault()
            setStartNow((on) => !on)
          }
        }}
      >
        {attachments.dragOver && (
          <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-[10px] border-2 border-dashed border-primary bg-primary/[0.07]">
            <span className="inline-flex items-center gap-2.5 rounded-lg bg-bar px-4 py-3 text-[12.5px] font-semibold text-text-strong shadow-[inset_0_0_0_1px_var(--border-strong),0_12px_30px_var(--carve-popover-near)]">
              <Paperclip size={14} className="text-primary" aria-hidden="true" />
              Drop files to attach
            </span>
          </div>
        )}
        {/* ── WHERE ───────────────────────────────────────────────────────── */}
        <div className="flex h-[46px] flex-none items-center gap-2 border-b border-hairline-soft px-4">
          <DialogTitle className="sr-only">New Task</DialogTitle>
          <PropertyMenu
            trigger={
              <PillButton
                icon={<FolderGit2 size={13} aria-hidden="true" />}
                label={machinePathBasename(repoPath) || 'Repo'}
              />
            }
            options={repoOptions}
            selectedValue={repoPath}
            placeholder="Select a repo…"
            onSelect={(v) => {
              setRepoPath(v)
              // Hosts are scoped to the repo — a pin from the previous one may
              // not even carry this checkout.
              setMachineChoice('')
            }}
          />
          <ChevronRight size={16} aria-hidden="true" className="text-text-faint" />
          <PropertyMenu
            trigger={<PillButton icon={<StageGlyph stage={stage} />} label={STAGE_LABELS[stage]} />}
            options={stageOptions}
            selectedValue={stage}
            onSelect={(v) => setStage(v as IssueStage)}
          />
          {podiumDefaultBranch !== undefined && (
            <BaseBranchNote repoId={repoView?.repoId} podiumDefault={podiumDefaultBranch} />
          )}
          <span className="ml-auto font-mono text-[10px] text-text-faint">esc</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </Button>
        </div>

        {/* ── WHAT ────────────────────────────────────────────────────────── */}
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] pt-5 pb-4">
          <Input
            // The caret starts in the title (the design's blinking cursor). It is
            // also what keeps the dialog's initial focus INSIDE the body: with the
            // header pill first in the DOM, Base UI's focus trap opened on the repo
            // trigger, and the trap then fought that menu's own type-ahead field for
            // focus — the menu opened and closed itself on the next tick.
            autoFocus
            ref={titleRef}
            aria-label="Title"
            defaultValue={initialTitle}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Task title"
            className="h-auto border-none bg-transparent px-0 py-0 font-medium text-[17px] tracking-[-0.015em] shadow-none focus-visible:ring-0 dark:bg-transparent"
          />

          <Textarea
            ref={descriptionRef}
            aria-label="Description"
            defaultValue={initialDescription}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Add description…"
            className="min-h-[104px] resize-none border-none bg-transparent px-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
          />

          <AttachmentStrip attachments={attachments.attachments} onRemove={attachments.remove} />
          <input
            ref={attachments.fileInputRef}
            type="file"
            multiple
            className="hidden"
            aria-label="Files to attach"
            onChange={attachments.onFileInputChange}
          />

          <div className="flex items-center gap-[7px]">
            <PropertyMenu
              trigger={
                <PillButton
                  icon={<PriorityGlyph priority={priority} />}
                  label={`P${String(priority)}`}
                  chevron={false}
                />
              }
              options={priorityOptions}
              selectedValue={String(priority)}
              onSelect={(v) => setPriority(Number(v))}
            />
            <PillButton
              icon={<Paperclip size={13} aria-hidden="true" className="text-text-dim" />}
              label="Attach"
              aria-label="Attach files"
              title="Attach files, or paste or drop them here"
              chevron={false}
              disabled={busy}
              onClick={attachments.openFilePicker}
            />
          </div>

          {error && <p className="text-[12px] text-destructive">{error}</p>}
        </div>

        {/* ── HOW ─────────────────────────────────────────────────────────── */}
        <div className="flex-none border-t border-hairline-soft bg-engraved px-[18px] py-3">
          <div className="flex items-center gap-[9px]">
            <Label className="cursor-pointer gap-[9px] font-medium text-[12.5px] text-text-strong">
              <Checkbox checked={startNow} onCheckedChange={(c) => setStartNow(c === true)} />
              Start work now
            </Label>
            {!startNow && (
              <span className="font-mono text-[11px] text-text-faint">
                {picker.enabled
                  ? 'Choose where to run later'
                  : 'off — agent, model and machine are chosen when you start it'}
              </span>
            )}
            <span
              className="ml-auto font-mono text-[10px] text-text-faint"
              role="img"
              aria-label="Alt S"
            >
              ⌥S
            </span>
          </div>

          {(startNow || picker.visible) && (
            <div className="mt-[11px] flex flex-wrap items-center gap-[7px]">
              {/* One instrument, three readings — the group the cold-deck
                  composer already wears. The dividers ride the model and effort
                  segments' own left border so a harness with no effort ladder
                  (EffortPicker renders nothing) cannot leave a hanging rule. */}
              {startNow && (
                <div className="inline-flex h-[26px] max-w-full flex-none items-stretch overflow-hidden rounded-[7px] bg-[var(--well-floor)] shadow-[inset_0_0_0_1px_var(--hairline-bar)]">
                  <CapabilityAgentMenu
                    trigger={
                      <button
                        type="button"
                        data-pressable
                        aria-label="Agent"
                        className="inline-flex h-[26px] items-center gap-1.5 px-2.5 text-[12px] leading-none font-medium text-text-strong hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        {issueAgentIcon(agent || defaultAgent, 12)}
                        {agentName}
                      </button>
                    }
                    options={agentOptions}
                    setup={{
                      machineId: cloud ? undefined : machineChoice || undefined,
                      machines: repoMachines,
                      onStart: (harness, machineId) => {
                        selectAgent(harness)
                        setMachineChoice(machineId)
                      },
                    }}
                    selectedValue={agent}
                    onSelect={selectAgent}
                  />
                  <ModelPicker
                    variant="composer"
                    className="h-[26px] border-l border-hairline-bar"
                    agentKind={agentKind}
                    cloud={cloud}
                    machineId={catalogMachine}
                    value={model}
                    onChange={(m) => {
                      // Effort is per-model — reset it whenever the model changes.
                      setModel(m)
                      setEffort(AUTO)
                    }}
                  />
                  <EffortPicker
                    variant="composer"
                    className="h-[26px] border-l border-hairline-bar"
                    agentKind={agentKind}
                    cloud={cloud}
                    machineId={catalogMachine}
                    model={model}
                    value={effort}
                    onChange={setEffort}
                  />
                </div>
              )}
              <MachineMenu
                picker={picker}
                trigger={machinePill}
                machines={repoMachines}
                agentKind={agentKind}
                agentName={agentName}
                autoMachine={autoMachine}
                value={machineChoice}
                onSelect={setMachineChoice}
              />
              {startNow && cloud && !picker.supports(agentKind) && (
                <span role="alert" className="text-xs text-warning">
                  Choose an agent available in Cloud.
                </span>
              )}
            </div>
          )}
        </div>

        {/* ── COMMIT ──────────────────────────────────────────────────────── */}
        <div className="flex min-h-[56px] flex-none flex-wrap items-center gap-2 border-t border-hairline-soft px-3 py-2 sm:gap-3 sm:px-4">
          <Label className="mr-auto cursor-pointer gap-2 font-normal text-[12.5px] text-muted-foreground">
            <Switch checked={createMore} onCheckedChange={(c) => setCreateMore(c === true)} />
            Create more
          </Label>
          <span
            className="hidden font-mono text-[10.5px] text-text-faint sm:inline"
            role="img"
            aria-label={modChord('↵') === '⌘↵' ? 'Command Enter' : 'Control Enter'}
          >
            {modChord('↵')}
          </span>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            pending={busy}
            pendingLabel={isMobile ? 'Creating…' : 'Creating task…'}
            onClick={() => void submit()}
          >
            Create
            <ArrowRight size={15} aria-hidden="true" />
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
})
