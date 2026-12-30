import {
  type CloudPickerPlan,
  readSandboxPreview,
  type SandboxDeletePreview,
  type SandboxPreviewRequest,
  sandboxWorkKnown,
  sandboxWorkNotice,
  sandboxWorkSummary,
} from '@podium/client-core/cloud-place'
import { panelLabel, sessionDisplayName } from '@podium/client-core/values'
import { companion, lazy } from '@podium/mobx-helpers'
import {
  type CloudMachineWire,
  type CloudPlace,
  cloudSleepState,
  isFinished,
  type MachineId,
  type SandboxChoice,
  sandboxStartProgress,
  sandboxStepLabel,
} from '@podium/model/browser'
import { submitNow } from '@podium/protocol'
import { action, compareShallow, observable, observableRef, runInAction } from 'mobx'
import { here } from './lookup'
import type { IssueModel, MachineModel, SessionModel } from './models'
import type { MobxPool } from './pool'

export function sandboxes(pool: MobxPool) {
  return pool.sources.view('sandboxes', () => new Sandboxes(pool))
}

// Keep an outstanding last save visible to its owner, but never offer its sandbox to join.
const waitingToDelete = (cloud: CloudMachineWire) =>
  cloud.powerDesired === 'deleted' &&
  (cloud.capacityWait?.kind === 'wake' || cloud.powerObserved === 'waking')

/** The working set, grouped once while visible. Never infer occupancy from
 * madeForIssueId. It describes the origin even after a session moves. */
class Sandboxes {
  constructor(readonly pool: MobxPool) {}
  readonly sandbox = companion((machine: MachineModel) => new Sandbox(machine, this))
  readonly task = companion((issue: IssueModel) => new TaskPlacement(issue, this))
  @lazy({ equals: compareShallow }) get visible() {
    return Array.from(this.pool.tables.machine.keys()).flatMap((id) => {
      const box = this.forDisplay(id)
      return box ? [box.machine] : []
    })
  }
  @lazy({ equals: compareShallow }) get machines() {
    return this.visible.filter((machine) => machine.cloud?.powerObserved !== 'deleted')
  }
  @lazy({ equals: compareShallow }) get named() {
    return this.machines.filter(
      (machine) =>
        machine.owned && machine.use === 'granted' && machine.cloud?.powerDesired !== 'deleted',
    )
  }
  at(machineId: string | undefined | null) {
    const box = this.forDisplay(machineId)
    return box?.machine.cloud?.powerObserved === 'deleted' ? undefined : box
  }
  /** A deleted disk with a save still belongs on its task, never in the
   * active sandbox list or as a target for another task. */
  forDisplay(machineId: string | undefined | null) {
    const machine = machineId && here(this.pool.model('machine', machineId))
    if (!machine || machine.revokedAt || machine.cloud?.purpose !== 'sandbox') return
    const cloud = machine.cloud
    if (cloud.powerObserved === 'deleted') return cloud.savedAt ? this.sandbox(machine) : undefined
    if (cloud.powerDesired !== 'deleted' || waitingToDelete(cloud)) return this.sandbox(machine)
  }
}

export function powerLabel(cloud: CloudMachineWire, online: boolean) {
  if (cloud.powerObserved === 'deleted') return 'Deleted'
  if (waitingToDelete(cloud)) return 'Waiting'
  if (online) return 'Running'
  if (cloud.capacityWait) return 'Waiting'
  if (cloud.powerObserved === 'failed') return 'Failed'
  const sleep = cloudSleepState(cloud, online)
  if (sleep === 'sleeping' || sleep === 'asleep') return 'Asleep'
  return 'Starting'
}

const quantity = (n: number, unit: string) => (n ? `${n} ${unit}${n === 1 ? '' : 's'}` : '')

export type SandboxPower =
  | 'sleep'
  | 'wake'
  | 'retry'
  | 'delete'
  | 'deleteWithoutSaving'
  | 'cancelStart'

export class Sandbox {
  constructor(
    readonly machine: MachineModel,
    private readonly view: Sandboxes,
  ) {}
  @lazy({ equals: compareShallow }) get sleepChoices(): Sandbox[] {
    return this.view.named
      .filter(
        (machine) =>
          machine !== this.machine &&
          machine.cloud?.powerDesired === 'awake' &&
          machine.cloud.powerObserved === 'awake' &&
          machine.online &&
          machine.availability?.daemon !== false,
      )
      .map((machine) => this.view.sandbox(machine))
      .sort(
        (a, b) =>
          Number(!!a.interruptedBySleep.length) - Number(!!b.interruptedBySleep.length) ||
          a.machine.name.localeCompare(b.machine.name),
      )
  }
  @lazy get online() {
    return this.machine.online && this.machine.availability?.daemon !== false
  }
  progress(session?: StartSession) {
    const cloud = this.machine.cloud
    const line = cloud && startLine(cloud, this.online, session)
    if (!line || !this.online || !session?.startCloneId || session.startWait !== 'cloning')
      return line
    const clone = this.machine.commandStatuses.find((record) => record.id === session.startCloneId)
    if (clone?.kind !== 'repo.clone' || clone.status !== 'running' || !clone.stage) return line
    const detail = clone.statusText?.line
    return detail ? { ...line, label: `${line.label} · ${detail}` } : line
  }
  @lazy get state() {
    const cloud = this.machine.cloud
    return cloud && powerLabel(cloud, this.online)
  }
  @lazy get providerName() {
    const id = this.machine.cloud?.provider
    return id === 'boat' ? 'boat.dev' : id === 'cloudkin' ? 'Podium' : id
  }
  @lazy get workNotice() {
    const cloud = this.machine.cloud
    return cloud && sandboxWorkNotice(cloud)
  }
  @lazy get saveFailure() {
    const cloud = this.machine.cloud
    return cloud?.failureCode === 'save-failed' &&
      cloud.powerObserved === 'awake' &&
      cloud.powerDesired === 'awake'
      ? cloud.failureReason
      : undefined
  }
  /** A change of occupants or save status invalidates an open confirmation. */
  @lazy get deleteKey() {
    const cloud = this.machine.cloud
    return JSON.stringify([
      this.machine.id,
      cloud?.observedAt,
      cloud?.savedAt,
      this.saveFailure,
      this.tasks.map((task) => task.id),
      this.agents.map((agent) => agent.id),
    ])
  }
  @lazy({ equals: compareShallow }) get tasks(): IssueModel[] {
    return this.machine.issues.ready.filter(
      (task) => !task.archived && !task.deletedAt && !isFinished(task),
    )
  }
  @lazy({ equals: compareShallow }) get agents(): SessionModel[] {
    return this.machine.sessions.ready.filter((agent) => agent.open)
  }
  @lazy({ equals: compareShallow }) get interruptedBySleep() {
    return this.agents.filter((agent) =>
      agent.agentKind === 'shell'
        ? agent.status === 'live' || agent.status === 'starting'
        : agent.workingFact,
    )
  }
  /** A shared sandbox has one row. Prefer an active task, and keep the
   * original task available for an idle sandbox that has no occupants left. */
  @lazy get displayTaskId() {
    return this.tasks[0]?.id ?? this.agents[0]?.issueId ?? this.machine.cloud?.madeForIssueId
  }
  @lazy get lastUsed() {
    return this.machine.sessions.ready.reduce(
      (last, agent) => (agent.activityAt > last ? agent.activityAt : last),
      this.machine.cloud?.createdAt ?? '',
    )
  }
  @lazy get count() {
    return this.tasks.length + this.agents.length
  }
  @lazy({ equals: compareShallow }) get workers(): SessionModel[] {
    return this.agents.filter((agent) => agent.agentKind !== 'shell')
  }
  /** "2 tasks · 3 agents · 1 terminal" */
  @lazy get occupancy() {
    return [
      quantity(this.tasks.length, 'task'),
      quantity(this.workers.length, 'agent'),
      quantity(this.agents.length - this.workers.length, 'terminal'),
    ]
      .filter(Boolean)
      .join(' · ')
  }
  /** How many use it: its agents, or its tasks when more of those are there. A task, its only
   * agent and that person's terminals are one use, the ordinary private case. */
  @lazy get users() {
    const tasks = new Set([
      ...this.tasks.map((task) => task.id),
      ...this.workers.map((agent) => agent.issueId),
    ])
    return Math.max(tasks.size, this.workers.length)
  }
  @lazy get shared() {
    return this.users > 1
  }
  @lazy get sharingLabel() {
    return this.state !== 'Deleted' && this.shared ? `Shared by ${this.users}` : undefined
  }
  /** Retry a failed agent on its existing sandbox. Only a failed sandbox
   * itself needs a retry through the cloud service. */
  async power(
    api: Parameters<typeof submitNow>[0],
    action: SandboxPower,
    session: SessionModel | undefined,
    resume: (id: SessionModel['sessionId']) => Promise<{ ok: boolean; reason?: string }>,
    sleepTarget?: MachineId,
  ) {
    if (action === 'retry' && this.state !== 'Failed' && session) {
      const result = await resume(session.sessionId)
      if (!result.ok) throw new Error(result.reason ?? 'The agent could not restart.')
      return
    }
    if (action === 'deleteWithoutSaving' && !this.saveFailure)
      throw new Error('The sandbox changed. Check its work again before deleting it.')
    const withoutSaving = action === 'deleteWithoutSaving'
    await submitNow(
      api,
      withoutSaving ? 'cloud.delete' : `cloud.${action}`,
      {
        machineId: action === 'sleep' ? (sleepTarget ?? this.machine.id) : this.machine.id,
        ...(withoutSaving ? { withoutSaving: true } : {}),
        ...(action === 'cancelStart' && session ? { sessionId: session.sessionId } : {}),
      },
      {
        confirmed: action === 'sleep' || action === 'delete' || withoutSaving,
      },
    )
  }
}

/**
 * One per open confirmation. An explicit second step lets a person review the loss
 * after a save fails. A new roster or save replaces this view and starts over.
 */
export class SandboxDeletion {
  constructor(
    private readonly box: Sandbox,
    private readonly request: SandboxPreviewRequest,
  ) {}
  @observableRef accessor preview: SandboxDeletePreview | null | undefined = undefined
  @observable accessor discarding = false

  open() {
    let open = true
    void readSandboxPreview(this.request).then((value) => {
      if (open)
        runInAction(() => {
          this.preview = value
        })
    })
    return () => {
      open = false
    }
  }
  @lazy get canDiscard() {
    return !!this.box.saveFailure && this.preview !== undefined
  }
  @action reviewLoss() {
    if (this.canDiscard) this.discarding = true
  }
  @action back() {
    this.discarding = false
  }
  @lazy get confirmation(): 'delete' | 'deleteWithoutSaving' | undefined {
    if (this.preview === undefined) return undefined
    if (this.discarding) return this.canDiscard ? 'deleteWithoutSaving' : undefined
    return 'delete'
  }
  @lazy get confirmLabel() {
    if (this.discarding) return 'Delete without saving'
    return this.canDiscard ? 'Save and delete' : 'Delete sandbox'
  }
  @lazy get title() {
    return this.discarding ? 'Delete without saving?' : 'Delete sandbox?'
  }
  @lazy get summary() {
    return this.preview === undefined
      ? undefined
      : sandboxWorkSummary(this.preview, this.discarding)
  }
  @lazy get showTimeout() {
    return !this.discarding && this.preview !== undefined && !sandboxWorkKnown(this.preview)
  }
  @lazy get workLabel() {
    if (this.preview?.current === false) return 'Last known work'
    if (this.discarding && !this.preview?.saved) return 'Work at risk'
    return 'Unpushed work'
  }
  @lazy({ equals: compareShallow }) get tasks() {
    return this.preview?.tasks ?? this.box.tasks.map((task) => task.title)
  }
  @lazy({ equals: compareShallow }) get agents() {
    return this.preview?.agents ?? this.box.agents.map(sessionDisplayName)
  }
}

/** One task can have helpers on other machines. Only read its own session
 * relation, including failed starts that have already left the live roster. */
class TaskPlacement {
  constructor(
    readonly task: IssueModel,
    private readonly view: Sandboxes,
  ) {}

  @lazy get primary() {
    return this.view.forDisplay(this.task.machineId)
  }

  @lazy get lead() {
    const id = this.primary?.machine.id
    if (!id) return undefined
    let newest: SessionModel | undefined
    for (const agent of this.task.sessions.ready) {
      if (agent.machineId !== id || agent.archived) continue
      if (!newest || agent.createdAt > newest.createdAt) newest = agent
    }
    return newest
  }

  @lazy({ equals: compareShallow }) get pending() {
    const lead = this.lead
    return this.task.sessions.ready.filter((agent) => {
      if (
        agent === lead ||
        agent.archived ||
        (agent.status !== 'starting' && !agent.startWait && !agent.spawnFailure)
      )
        return false
      const box = this.view.at(agent.machineId)
      return !!box?.progress(agent)
    })
  }
}

export type StartSession = Pick<
  SessionModel,
  | 'agentKind'
  | 'status'
  | 'startWait'
  | 'startCloneId'
  | 'spawnFailure'
  | 'createdAt'
  | 'queuedMessageCount'
  | 'desired'
  | 'lifecycleFailure'
> &
  Partial<Pick<SessionModel, 'resumable'>>

export function startLine(cloud: CloudMachineWire, online: boolean, session?: StartSession) {
  if (cloud.powerObserved === 'deleted') return
  if (waitingToDelete(cloud)) {
    return {
      label: cloud.capacityWait
        ? 'Waiting for room to wake this sandbox and save its work before deleting it.'
        : 'Waking this sandbox to save its work before deleting it.',
    }
  }
  if (cloud.capacityWait && !online) {
    const { awake, limit, kind, reason } = cloud.capacityWait
    // A provider refusal can mean there is no disk for another sandbox.
    // Sleeping keeps the disk, so only suggest it for a known awake limit or a wake.
    const hostFull = reason === 'provider' && kind === 'create'
    const count = awake !== undefined && limit !== undefined ? ` (${awake} of ${limit} awake)` : ''
    return {
      label:
        reason === 'provider' && cloud.provider === 'cloudkin'
          ? 'Podium’s sandbox servers are full. We’ll retry automatically unless you cancel.'
          : hostFull
            ? 'No room for another sandbox right now'
            : `Waiting for a free sandbox${count}`,
      waiting: true,
      offerSleep: reason === 'limit' || (reason === 'provider' && kind === 'wake'),
    }
  }
  const state = powerLabel(cloud, online)
  const waking =
    cloudSleepState(cloud, online) === 'waking' ||
    (state === 'Asleep' && !!session?.queuedMessageCount)
  if (state === 'Asleep' && !waking) return { label: 'Asleep · wakes when you write' }
  const runOpen = session?.status === 'starting'
  const startFailure =
    session?.spawnFailure ??
    (session?.desired === 'running' ? session.lifecycleFailure?.reason : undefined)
  const wait = session?.startWait
  const agent = session ? panelLabel(session.agentKind) : 'agent'
  const loginOpen = wait === 'signing-in' || wait === 'sign-in'
  if (state === 'Running' && !runOpen && !startFailure && !loginOpen && wait !== 'setup') return
  const capacity =
    cloud.failureCode === 'limit' ||
    cloud.failureCode === 'capacity' ||
    cloud.failureCode === 'no-capacity'
  const progress = sandboxStartProgress({
    cloud:
      capacity && !cloud.failureReason?.trim()
        ? { ...cloud, failureReason: 'No sandbox is free right now.' }
        : cloud,
    online,
    runOpen,
    startFailure,
    loginOpen,
    codeOpen: !!wait && !loginOpen && wait !== 'setup',
    setupOpen: wait === 'setup',
  })
  if (!progress.step) return
  // Only an automatic login is timed. A manual one waits for the person.
  if (progress.step === 'signing-in' && wait === 'sign-in')
    return { label: `Sign in to ${agent}`, needsSignIn: true }
  const label =
    waking && progress.step === 'sandbox' ? 'Waking' : sandboxStepLabel(progress.step, agent)
  // A session that predates the last save is starting again, even if its
  // harness has no resume reference. A new helper on the same disk is not.
  const createdAt = session?.createdAt ?? cloud.createdAt
  const continuing =
    session?.resumable || (cloud.savedAt && Date.parse(createdAt) <= Date.parse(cloud.savedAt))
  return {
    label,
    failure: progress.failure,
    // An asleep reading can be days old when the first wake request is queued.
    since: waking
      ? cloud.powerObserved === 'waking'
        ? cloud.observedAt
        : null
      : continuing
        ? null
        : createdAt,
  }
}

/** A new top-level task can choose size and provider. Sharing becomes a choice when
 * starting a sub-task or adding an agent to a task. */
export function sandboxOptions(
  picker: CloudPickerPlan,
  pool: MobxPool | null | undefined,
  place: CloudPlace,
  adding?: boolean,
  parentId?: string | null,
  taskMachineId?: string | null,
) {
  const choices =
    (adding || parentId) && picker.offers('named') && pool ? sandboxes(pool) : undefined
  const parent =
    parentId && picker.offers('parent') && pool ? here(pool.model('issue', parentId)) : undefined
  // Adding to a task on an ordinary machine creates a new sandbox. Only
  // offer to share when the current member can actually join the disk.
  const shareTask =
    adding &&
    (taskMachineId === undefined || !!(pool && sandboxes(pool).at(taskMachineId)?.machine.owned))
  const options: { value: SandboxChoice; label: string }[] = [
    ...(picker.offers('task')
      ? [{ value: 'task' as const, label: shareTask ? 'This task’s sandbox' : 'Its own' }]
      : []),
    ...(adding && (shareTask || !picker.offers('task')) && picker.offers('own')
      ? [{ value: 'own' as const, label: 'Its own' }]
      : []),
    ...(parent ? [{ value: 'parent' as const, label: `Shared with ${parent.title}` }] : []),
  ]
  const named = choices?.named ?? []
  const selection =
    !shareTask && adding && place.sandbox === 'own' && picker.offers('task')
      ? 'task'
      : (place.sandbox ?? 'task')
  const selected = options.find((option) => option.value === selection)
  const joined = named.find((machine) => machine.id === place.sandbox)
  const selectedLabel = joined ? `Join ${joined.name}` : (selected?.label ?? 'Choose sandbox')
  const size = place.size ?? picker.place.size
  const existing =
    (shareTask && selected?.value === 'task') || selected?.value === 'parent' || !!joined
  return { choices, options, named, selected, joined, selectedLabel, size, existing }
}
