/**
 * SETTINGS → CONNECTIONS, THE VIEW MODEL (POD-9279).
 *
 * The list of connected assistants is a request answer of this view: no other screen shows a
 * connection. It is read when the page opens and again when the person comes back to the window,
 * because connecting an assistant happens in another tab.
 */
import { RequestAnswer } from '@podium/client-graph/request-answer'
import { lazy } from '@podium/mobx-helpers'
import type { AssistantConnectionId, RepoId } from '@podium/model/browser'
import { action, observable } from 'mobx'
import type { Trpc } from '@/app/trpc'
import { type AlertsApi, alertsApi } from './connection-alerts-view'

type ListAnswer = Awaited<ReturnType<Trpc['assistantConnections']['list']['query']>>
/** A machine it can be told to remember, with the agents and models there. */
export type MachineOption = Awaited<
  ReturnType<Trpc['assistantConnections']['choices']['query']>
>[number]
type AgentOption = MachineOption['agents'][number]
export type Connection = ListAnswer['connections'][number]
export type ProjectChoice = ListAnswer['repos'][number]
export interface ProfileChoice {
  readonly id: string
  readonly name: string
}

/** Each remembered choice by itself: `null` forgets it, an absent one is kept. */
export interface DefaultsChange {
  readonly machine?: string | null
  readonly agent?: string | null
  readonly model?: string | null
  readonly effort?: string | null
}

export interface Choice {
  readonly value: string
  readonly label: string
  readonly disabled?: boolean
}

/** Each option once; the stored one stays in the list when it is no longer offered. */
function withStored(options: readonly Choice[], stored: Choice | null): readonly Choice[] {
  const once = [...new Map(options.map((each) => [each.value, each])).values()]
  return stored && !once.some((each) => each.value === stored.value)
    ? [...once, { ...stored, disabled: true }]
    : once
}

/** A model's option names its agent too: two agents can offer the same one. */
const modelValue = (agent: string, model: string): string => `${agent}:${model}`

/** What a change of one connection may name; an absent field is kept. */
export interface ConnectionChange {
  /** `null` or blank: the name it registered with. */
  readonly name?: string | null
  readonly repos?: readonly RepoId[] | null
  readonly agentProfile?: string | null
  /** `null`: forget everything it remembers. */
  readonly defaults?: DefaultsChange | null
  readonly allTasks?: boolean
  readonly paused?: boolean
}

/** The calls this page makes; tests and the layout harness pass their own. */
export interface ConnectionsApi {
  list(): Promise<ListAnswer>
  profiles(): Promise<readonly ProfileChoice[]>
  choices(): Promise<readonly MachineOption[]>
  update(
    input: { readonly id: AssistantConnectionId } & ConnectionChange,
  ): Promise<
    Pick<Connection, 'name' | 'repos' | 'agentProfileId' | 'defaults' | 'allTasks' | 'paused'>
  >
  revoke(input: { readonly id: AssistantConnectionId }): Promise<unknown>
  /** Its alerts (connection-alerts.tsx); absent where the caller shows none. */
  readonly alerts?: AlertsApi
}

export function connectionsApi(trpc: Trpc): ConnectionsApi {
  return {
    list: () => trpc.assistantConnections.list.query(),
    profiles: async () =>
      (await trpc.agentProfiles.list.query({})).map(({ id, name }) => ({ id, name })),
    choices: () => trpc.assistantConnections.choices.query(),
    update: ({ id, name, repos, agentProfile, defaults, allTasks, paused }) =>
      trpc.assistantConnections.update.mutate({
        id,
        ...(name === undefined ? {} : { name }),
        ...(repos === undefined ? {} : { repos: repos && [...repos] }),
        ...(agentProfile === undefined ? {} : { agentProfile }),
        ...(defaults === undefined ? {} : { defaults }),
        ...(allTasks === undefined ? {} : { allTasks }),
        ...(paused === undefined ? {} : { paused }),
      }),
    revoke: ({ id }) => trpc.assistantConnections.revoke.mutate({ id }),
    alerts: alertsApi(trpc),
  }
}

interface Answer {
  readonly connections: readonly Connection[]
  readonly repos: readonly ProjectChoice[]
  readonly profiles: readonly ProfileChoice[]
}

export class ConnectionsView extends RequestAnswer<Answer> {
  /** The projects last picked for a connection that is now set to all: "Only some" restores them. */
  private readonly picked = observable.map<AssistantConnectionId, readonly RepoId[]>()
  /** Changes run one after another: each is computed from the answer the one before it left. */
  private changes: Promise<unknown> = Promise.resolve()

  /** The machines, agents and models to choose from, asked for when a connection is opened. */
  readonly options = new RequestAnswer<readonly MachineOption[]>()

  constructor(private readonly api: ConnectionsApi) {
    super()
  }

  get alerts(): AlertsApi | undefined {
    return this.api.alerts
  }

  reload(): Promise<void> {
    return this.load(async () => {
      const [{ connections, repos }, profiles] = await Promise.all([
        this.api.list(),
        this.api.profiles(),
      ])
      return { connections, repos, profiles }
    })
  }

  loadOptions(): Promise<void> {
    return this.options.load(() => this.api.choices())
  }

  @lazy get connections(): readonly Connection[] {
    return this.answer?.connections ?? []
  }
  @lazy get projects(): readonly ProjectChoice[] {
    return this.answer?.repos ?? []
  }
  @lazy get profiles(): readonly ProfileChoice[] {
    return this.answer?.profiles ?? []
  }

  connection(id: AssistantConnectionId): Connection | undefined {
    return this.connections.find((each) => each.id === id)
  }

  /** The projects it may use, in the list's order; a repository no longer here is left out. */
  allowedProjects(connection: Connection): readonly ProjectChoice[] {
    const { repos } = connection
    return repos === null ? this.projects : this.projects.filter(({ id }) => repos.includes(id))
  }

  projectsLine(connection: Connection): string {
    if (connection.repos === null) return 'All projects'
    return (
      this.allowedProjects(connection)
        .map((project) => project.name)
        .join(', ') || 'No projects'
    )
  }

  profileName(id: string | null): string {
    if (id === null) return 'Your default profile'
    return this.profiles.find((profile) => profile.id === id)?.name ?? 'A deleted profile'
  }

  /** What it remembers, as one line of plain words; undefined: nothing. */
  rememberedLine({ defaults }: Connection): string | undefined {
    const { machine, agent, model, effort } = defaults
    const parts = [
      ...(model ? [`${model.name}${agent ? ` (${agent.name})` : ''}`] : agent ? [agent.name] : []),
      ...(effort ? [`effort ${effort}`] : []),
      ...(machine ? [`on ${machine.name}`] : []),
    ]
    return parts.length > 0 ? parts.join(', ') : undefined
  }

  /** The agents on the machine it remembers, else on every one. */
  private agentsFor({ defaults: { machine } }: Connection): readonly AgentOption[] {
    return (this.options.answer ?? [])
      .filter(({ id }) => !machine || id === machine.id)
      .flatMap(({ agents }) => agents)
  }

  machineOptions({ defaults: { machine } }: Connection): readonly Choice[] {
    return withStored(
      (this.options.answer ?? []).map(({ id, name, online }) => ({
        value: id,
        label: online ? name : `${name} (offline)`,
      })),
      machine && { value: machine.id, label: machine.name },
    )
  }

  agentOptions(connection: Connection): readonly Choice[] {
    const { agent } = connection.defaults
    return withStored(
      this.agentsFor(connection).map(({ id, name }) => ({ value: id, label: name })),
      agent && { value: agent.id, label: agent.name },
    )
  }

  /** The models of the agent it remembers, or of every agent, named with theirs. */
  modelOptions(connection: Connection): readonly Choice[] {
    const { agent, model } = connection.defaults
    return withStored(
      this.agentsFor(connection)
        .filter(({ id }) => !agent || id === agent.id)
        .flatMap(({ id, name, models }) =>
          models.map((each) => ({
            value: modelValue(id, each.id),
            label: agent ? each.name : `${each.name} · ${name}`,
          })),
        ),
      model && { value: modelValue(agent?.id ?? '', model.id), label: model.name },
    )
  }

  modelPicked({ defaults: { agent, model } }: Connection): string | null {
    return model && modelValue(agent?.id ?? '', model.id)
  }

  effortOptions(connection: Connection): readonly Choice[] {
    const { agent, model, effort } = connection.defaults
    const levels = this.agentsFor(connection)
      .filter(({ id }) => !agent || id === agent.id)
      .flatMap(({ models }) => models)
      .filter(({ id }) => !model || id === model.id)
      .flatMap(({ efforts }) => efforts)
    return withStored(
      levels.map((level) => ({ value: level, label: level })),
      effort === null ? null : { value: effort, label: effort },
    )
  }

  /** Another machine keeps the agent and model it also has; what it lacks is forgotten with it. */
  rememberMachine(id: AssistantConnectionId, machine: string | null): Promise<void> {
    return this.change(id, ({ defaults: { agent, model } }) => {
      const there = this.options.answer?.find((each) => each.id === machine)
      const runs = there?.agents.find((each) => each.id === agent?.id)
      const lacksAgent = there !== undefined && agent !== null && runs === undefined
      const lacksModel =
        runs !== undefined &&
        model !== null &&
        runs.models.length > 0 &&
        !runs.models.some((each) => each.id === model.id)
      return {
        defaults: {
          machine,
          ...(lacksAgent ? { agent: null, effort: null } : {}),
          ...(lacksModel ? { model: null, effort: null } : {}),
        },
      }
    })
  }

  rememberAgent(id: AssistantConnectionId, agent: string | null): Promise<void> {
    return this.change(id, () => ({ defaults: { agent } }))
  }

  rememberModel(id: AssistantConnectionId, picked: string | null): Promise<void> {
    const at = picked?.indexOf(':') ?? -1
    return this.change(id, () => ({
      defaults:
        picked === null
          ? { model: null }
          : { agent: picked.slice(0, at), model: picked.slice(at + 1) },
    }))
  }

  rememberEffort(id: AssistantConnectionId, effort: string | null): Promise<void> {
    return this.change(id, () => ({ defaults: { effort } }))
  }

  forgetAll(id: AssistantConnectionId): Promise<void> {
    return this.change(id, () => ({ defaults: null }))
  }

  /** Every project, or only those picked. */
  limitProjects(id: AssistantConnectionId, limited: boolean): Promise<void> {
    return this.change(id, (current) => {
      if (limited) return { repos: this.picked.get(id) ?? this.projects.map((each) => each.id) }
      if (current.repos !== null) this.remember(id, current.repos)
      return { repos: null }
    })
  }

  allowProject(id: AssistantConnectionId, project: RepoId, allowed: boolean): Promise<void> {
    return this.change(id, (current) => {
      // The server refuses a repository it no longer has, so a change drops those too.
      const kept = this.allowedProjects(current)
        .map((each) => each.id)
        .filter((each) => each !== project)
      return { repos: allowed ? [...kept, project] : kept }
    })
  }

  chooseProfile(id: AssistantConnectionId, agentProfile: string | null): Promise<void> {
    return this.change(id, () => ({ agentProfile }))
  }

  rename(id: AssistantConnectionId, name: string): Promise<void> {
    return this.change(id, () => ({ name }))
  }

  reachAll(id: AssistantConnectionId, allTasks: boolean): Promise<void> {
    return this.change(id, () => ({ allTasks }))
  }

  pause(id: AssistantConnectionId, paused: boolean): Promise<void> {
    return this.change(id, () => ({ paused }))
  }

  async revoke(id: AssistantConnectionId): Promise<void> {
    await this.api.revoke({ id })
    this.replace((rows) => rows.filter((each) => each.id !== id))
  }

  private change(
    id: AssistantConnectionId,
    next: (current: Connection) => ConnectionChange,
  ): Promise<void> {
    const run = this.changes.then(async () => {
      const current = this.connection(id)
      if (!current) throw new Error('This assistant is no longer connected.')
      const { name, repos, agentProfileId, defaults, allTasks, paused } = await this.api.update({
        id,
        ...next(current),
      })
      this.replace((rows) =>
        rows.map((each) =>
          each.id === id
            ? { ...each, name, repos, agentProfileId, defaults, allTasks, paused }
            : each,
        ),
      )
    })
    this.changes = run.catch(() => undefined)
    return run
  }

  @action private remember(id: AssistantConnectionId, repos: readonly RepoId[]): void {
    this.picked.set(id, repos)
  }

  /** Put a finished write into the answer. A read that began before it is older, so it is dropped. */
  @action private replace(next: (rows: readonly Connection[]) => readonly Connection[]): void {
    if (!this.answer) return
    if (this.loading) this.cancel()
    this.answer = { ...this.answer, connections: next(this.answer.connections) }
  }

  dispose(): void {
    this.options.close()
    this.close()
  }
}
