import { panelLabel } from '@podium/client-core/values'
import type { IssueModel, MachineModel, MobxPool, SessionModel } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import { companion, lazy } from '@podium/mobx-helpers'
import {
  type CloudMachineWire,
  isFinished,
  sandboxStartProgress,
  sandboxStepLabel,
} from '@podium/model/browser'
import { compareShallow } from 'mobx'

export function sandboxes(pool: MobxPool) {
  return pool.sources.view('web.sandboxes', () => new Sandboxes(pool))
}

/** The working set, grouped once while visible. Never infer occupancy from
 * madeForIssueId. It describes the origin even after a session moves. */
class Sandboxes {
  constructor(readonly pool: MobxPool) {}
  readonly sandbox = companion((machine: MachineModel) => new Sandbox(machine, this))
  @lazy({ equals: compareShallow }) get machines() {
    return Array.from(this.pool.tables.machine.keys()).flatMap((id) => {
      const box = this.at(id)
      return box ? [box.machine] : []
    })
  }
  @lazy({ equals: compareShallow }) get named() {
    return this.machines.filter((machine) => machine.owned && machine.use === 'granted')
  }
  @lazy({ equals: compareShallow }) get tasks() {
    const result: IssueModel[] = []
    for (const id of this.pool.tables.issue.keys()) {
      const issue = here(this.pool.model('issue', id))
      if (
        this.at(issue?.machineId) &&
        issue &&
        !issue.archived &&
        !issue.deletedAt &&
        !isFinished(issue)
      )
        result.push(issue)
    }
    return result
  }
  @lazy({ equals: compareShallow }) get agents() {
    const result: SessionModel[] = []
    for (const id of this.pool.tables.session.keys()) {
      const session = here(this.pool.model('session', id))
      if (this.at(session?.machineId) && session?.open) result.push(session)
    }
    return result
  }
  at(machineId: string | undefined | null) {
    const machine = machineId && here(this.pool.model('machine', machineId))
    return machine &&
      machine.cloud?.purpose === 'sandbox' &&
      machine.cloud.powerDesired !== 'deleted'
      ? this.sandbox(machine)
      : undefined
  }
}

export function powerLabel(cloud: CloudMachineWire, online: boolean) {
  if (online) return 'Running'
  if (cloud.powerObserved === 'failed') return 'Failed'
  if (cloud.powerDesired === 'asleep' || cloud.powerObserved === 'sleeping') return 'Asleep'
  return 'Starting'
}

export class Sandbox {
  constructor(
    readonly machine: MachineModel,
    private readonly view: Sandboxes,
  ) {}
  @lazy get state() {
    const cloud = this.machine.cloud
    return cloud && powerLabel(cloud, this.machine.online)
  }
  @lazy({ equals: compareShallow }) get tasks() {
    return this.view.tasks.filter((task) => task.machineId === this.machine.id)
  }
  @lazy({ equals: compareShallow }) get agents() {
    return this.view.agents.filter((agent) => agent.machineId === this.machine.id)
  }
  @lazy({ equals: compareShallow }) get interruptedBySleep() {
    return this.agents.filter((agent) =>
      agent.agentKind === 'shell'
        ? agent.status === 'live' || agent.status === 'starting'
        : agent.workingFact,
    )
  }
  @lazy get count() {
    return this.tasks.length + this.agents.length
  }
  @lazy get shared() {
    // A task and its only agent are the ordinary, private case.
    const [task] = this.tasks
    const [agent] = this.agents
    if (this.count === 2 && task && agent) return agent.issueId !== task.id
    return this.count > 1
  }
  agentFor(taskId: string | undefined) {
    const task = taskId && here(this.view.pool.model('issue', taskId))
    if (!task) return
    // Include a failed start. A failure ends its session, so it leaves agents.
    return task.sessions.ready
      .filter((agent) => agent.machineId === this.machine.id && !agent.archived)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
  }
}

export type StartSession = Pick<
  SessionModel,
  | 'agentKind'
  | 'status'
  | 'startWait'
  | 'spawnFailure'
  | 'createdAt'
  | 'queuedMessageCount'
  | 'desired'
  | 'lifecycleFailure'
>

export function startLine(cloud: CloudMachineWire, online: boolean, session?: StartSession) {
  const state = powerLabel(cloud, online)
  const waking =
    !online &&
    (cloud.powerObserved === 'waking' ||
      (cloud.powerObserved === 'asleep' &&
        (cloud.powerDesired === 'awake' || !!session?.queuedMessageCount)))
  if (state === 'Asleep' && !waking) return { label: 'Asleep · wakes when you write' }
  const runOpen = session?.status === 'starting'
  const startFailure =
    session?.spawnFailure ??
    (session?.desired === 'running' ? session.lifecycleFailure?.reason : undefined)
  const wait = session?.startWait
  const agent = session ? panelLabel(session.agentKind) : 'agent'
  const loginOpen = wait === 'signing-in' || wait === 'sign-in'
  if (state === 'Running' && !runOpen && !startFailure && !loginOpen) return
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
    codeOpen: !!wait && !loginOpen,
  })
  if (!progress.step) return
  // Only an automatic login is timed. A manual one waits for the person.
  if (progress.step === 'signing-in' && wait === 'sign-in')
    return { label: `Sign in to ${agent}`, needsSignIn: true }
  const label =
    waking && progress.step === 'sandbox' ? 'Waking' : sandboxStepLabel(progress.step, agent)
  return {
    label,
    failure: progress.failure,
    // An asleep reading can be days old when the first wake request is queued.
    since: waking
      ? cloud.powerObserved === 'waking'
        ? cloud.observedAt
        : null
      : (session?.createdAt ?? cloud.createdAt),
  }
}
