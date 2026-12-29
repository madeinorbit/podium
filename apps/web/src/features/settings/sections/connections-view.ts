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

type ListAnswer = Awaited<ReturnType<Trpc['assistantConnections']['list']['query']>>
export type Connection = ListAnswer['connections'][number]
export type ProjectChoice = ListAnswer['repos'][number]
export interface ProfileChoice {
  readonly id: string
  readonly name: string
}

/** What a change of one connection may name; an absent field is kept. */
export interface ConnectionChange {
  /** `null` or blank: the name it registered with. */
  readonly name?: string | null
  readonly repos?: readonly RepoId[] | null
  readonly agentProfile?: string | null
  readonly allTasks?: boolean
  readonly paused?: boolean
}

/** The calls this page makes; tests and the layout harness pass their own. */
export interface ConnectionsApi {
  list(): Promise<ListAnswer>
  profiles(): Promise<readonly ProfileChoice[]>
  update(
    input: { readonly id: AssistantConnectionId } & ConnectionChange,
  ): Promise<Pick<Connection, 'name' | 'repos' | 'agentProfileId' | 'allTasks' | 'paused'>>
  revoke(input: { readonly id: AssistantConnectionId }): Promise<unknown>
}

export function connectionsApi(trpc: Trpc): ConnectionsApi {
  return {
    list: () => trpc.assistantConnections.list.query(),
    profiles: async () =>
      (await trpc.agentProfiles.list.query({})).map(({ id, name }) => ({ id, name })),
    update: ({ id, name, repos, agentProfile, allTasks, paused }) =>
      trpc.assistantConnections.update.mutate({
        id,
        ...(name === undefined ? {} : { name }),
        ...(repos === undefined ? {} : { repos: repos && [...repos] }),
        ...(agentProfile === undefined ? {} : { agentProfile }),
        ...(allTasks === undefined ? {} : { allTasks }),
        ...(paused === undefined ? {} : { paused }),
      }),
    revoke: ({ id }) => trpc.assistantConnections.revoke.mutate({ id }),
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

  constructor(private readonly api: ConnectionsApi) {
    super()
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
      const { name, repos, agentProfileId, allTasks, paused } = await this.api.update({
        id,
        ...next(current),
      })
      this.replace((rows) =>
        rows.map((each) =>
          each.id === id ? { ...each, name, repos, agentProfileId, allTasks, paused } : each,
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
    this.close()
  }
}
