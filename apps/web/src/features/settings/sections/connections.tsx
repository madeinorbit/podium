/**
 * SETTINGS → CONNECTIONS (POD-6317, assistant MCP design §2.1).
 *
 * The outside assistants this member connected to Podium (ChatGPT, Claude, …).
 * Each row says which assistant, since when, when it last acted, and links to
 * its HOME ISSUE: the ordinary Podium issue its tasks are filed under. From
 * here the member narrows the repos its tasks may be filed in, picks the agent
 * profile they start with, or revokes it.
 *
 * Two ways to stop an assistant, and the confirmation says which is which:
 * closing the home issue PAUSES it (reopen to resume); revoking ENDS it, at
 * once, for good.
 *
 * DATA. The connection list is a request answer of this view (no other screen
 * shows a connection), loaded with the agent-profile names in one read. The
 * home issue is NOT copied into it: the row holds the id and reads the shared
 * issue model, so its number, title and state are the board's own.
 */

import { relativeTime } from '@podium/client-core/focus'
import { LOADING } from '@podium/client-graph/loading'
import { isGone } from '@podium/client-graph/lookup'
import type { MobxPool } from '@podium/client-graph/pool'
import { useOpeningView } from '@podium/client-graph/react'
import { RequestAnswer } from '@podium/client-graph/request-answer'
import { lazy } from '@podium/mobx-helpers'
import type { IssueId } from '@podium/model/browser'
import { machinePathBasename } from '@podium/model/browser'
import { Bot, ExternalLink, RefreshCw } from 'lucide-react'
import { action, observable } from 'mobx'
import { observer } from 'mobx-react-lite'
import { type JSX, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useWorklistPool } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useAgeNow } from '@/lib/clock-hooks'
import { Section } from './shared'

/** Where a person reads how to connect an assistant (POD-6321 writes the page). */
export const ASSISTANT_DOCS_URL = 'https://podium.do/docs/guides/assistants'

type ListAnswer = Awaited<ReturnType<Trpc['assistantConnections']['list']['query']>>
export type ConnectionRow = ListAnswer['connections'][number]
export interface ProfileChoice {
  readonly id: string
  readonly name: string
}

/** The four calls this page makes; the section builds it from tRPC, tests and
 *  the layout harness pass their own. */
export interface AssistantConnectionsApi {
  list(): Promise<ListAnswer>
  profiles(): Promise<readonly ProfileChoice[]>
  update(input: {
    id: string
    repos?: readonly string[] | null
    agentProfile?: string | null
  }): Promise<unknown>
  revoke(input: { id: string }): Promise<unknown>
}

export function trpcConnectionsApi(trpc: Trpc): AssistantConnectionsApi {
  return {
    list: () => trpc.assistantConnections.list.query(),
    profiles: async () =>
      (await trpc.agentProfiles.list.query({})).map((p) => ({ id: p.id, name: p.name })),
    update: (input) =>
      trpc.assistantConnections.update.mutate({
        id: input.id as ConnectionRow['id'],
        ...(input.repos !== undefined ? { repos: input.repos ? [...input.repos] : null } : {}),
        ...(input.agentProfile !== undefined ? { agentProfile: input.agentProfile } : {}),
      }),
    revoke: (input) =>
      trpc.assistantConnections.revoke.mutate({ id: input.id as ConnectionRow['id'] }),
  }
}

interface Answer extends ListAnswer {
  readonly profiles: readonly ProfileChoice[]
}

/**
 * The view model of one opening of this tab: the list answer, and which row is
 * being edited or confirmed (one at a time). Form input lives in the editor.
 */
export class ConnectionsView extends RequestAnswer<Answer> {
  @observable accessor editingId: string | null = null
  @observable accessor confirmingId: string | null = null
  @observable accessor busyId: string | null = null
  @observable accessor actionError: string | null = null

  constructor(
    readonly pool: MobxPool,
    private readonly api: AssistantConnectionsApi,
  ) {
    super()
  }

  @action reload(): Promise<void> {
    return this.load(async () => {
      const [list, profiles] = await Promise.all([this.api.list(), this.api.profiles()])
      return { ...list, profiles }
    })
  }

  @lazy get connections(): readonly ConnectionRow[] {
    return this.answer?.connections ?? []
  }
  @lazy get repoPaths(): readonly string[] {
    return this.answer?.repoPaths ?? []
  }
  @lazy get profiles(): readonly ProfileChoice[] {
    return this.answer?.profiles ?? []
  }

  profileName(id: string | null): string {
    if (id === null) return 'Your default profile'
    return this.profiles.find((p) => p.id === id)?.name ?? 'A deleted profile'
  }

  @action edit(id: string | null): void {
    this.editingId = id
    this.confirmingId = null
    this.actionError = null
  }
  @action confirm(id: string | null): void {
    this.confirmingId = id
    this.editingId = null
    this.actionError = null
  }

  async save(
    id: string,
    patch: { repos: readonly string[] | null; agentProfile: string | null },
  ): Promise<void> {
    await this.run(id, () => this.api.update({ id, ...patch }), 'Couldn’t save the changes.')
  }
  async revoke(id: string): Promise<void> {
    await this.run(id, () => this.api.revoke({ id }), 'Couldn’t revoke the connection.')
  }

  private async run(id: string, call: () => Promise<unknown>, failed: string): Promise<void> {
    this.setBusy(id, null)
    try {
      await call()
      this.done()
      await this.reload()
    } catch (error) {
      this.setBusy(null, `${failed} ${error instanceof Error ? error.message : ''}`.trim())
    }
  }
  @action private setBusy(id: string | null, error: string | null): void {
    this.busyId = id
    this.actionError = error
  }
  @action private done(): void {
    this.busyId = null
    this.editingId = null
    this.confirmingId = null
  }

  dispose(): void {
    this.close()
  }
}

/** Settings → Connections. `api` defaults to the server; tests and the harness pass theirs. */
export const ConnectionsSection = observer(function ConnectionsSection({
  trpc,
  api: injected,
  onOpenIssue,
}: {
  trpc?: Trpc
  api?: AssistantConnectionsApi
  onOpenIssue: (id: IssueId) => void
}): JSX.Element {
  const api = useMemo(() => injected ?? trpcConnectionsApi(trpc as Trpc), [injected, trpc])
  const create = useCallback((pool: MobxPool) => new ConnectionsView(pool, api), [api])
  const view = useOpeningView(useWorklistPool(), create)
  useEffect(() => {
    void view?.reload()
  }, [view])

  return (
    <Section
      title="Connections"
      hint="Assistants you connected to Podium, such as ChatGPT or Claude. Each one files its tasks as sub-issues of its own issue, where you can follow them."
    >
      {view && <ConnectionsBody view={view} onOpenIssue={onOpenIssue} />}
    </Section>
  )
})

const ConnectionsBody = observer(function ConnectionsBody({
  view,
  onOpenIssue,
}: {
  view: ConnectionsView
  onOpenIssue: (id: IssueId) => void
}): JSX.Element {
  if (view.answer === undefined && view.error) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="settings-prose text-destructive">
          Couldn’t load your connections.
        </p>
        <Button type="button" size="xs" variant="outline" onClick={() => void view.reload()}>
          <RefreshCw aria-hidden="true" />
          Try again
        </Button>
      </div>
    )
  }
  if (view.answer === undefined) return <p className="settings-prose">Loading connections…</p>
  if (view.connections.length === 0) return <EmptyConnections />
  return (
    <div
      className="divide-y divide-hairline-soft/70 border-y border-hairline-soft/70"
      data-testid="assistant-connections"
    >
      {view.connections.map((connection) => (
        <ConnectionRowView
          key={connection.id}
          view={view}
          connection={connection}
          onOpenIssue={onOpenIssue}
        />
      ))}
    </div>
  )
})

function EmptyConnections(): JSX.Element {
  return (
    <div className="flex items-start gap-3 py-2" data-testid="assistant-connections-empty">
      <Bot className="mt-0.5 size-4 flex-none text-muted-foreground" aria-hidden="true" />
      <div>
        <p className="settings-label text-foreground">No assistants connected</p>
        <p className="settings-prose mt-1">
          Add Podium as a connector in ChatGPT, Claude or another assistant, and it shows up here
          the first time you sign in from it.{' '}
          <a
            className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline"
            href={ASSISTANT_DOCS_URL}
            target="_blank"
            rel="noreferrer"
          >
            How to connect an assistant
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </p>
      </div>
    </div>
  )
}

const LastUsed = observer(function LastUsed({ at }: { at: string | null }) {
  const now = useAgeNow(at ?? 0, 0, at !== null)
  return <>{at ? `last used ${relativeTime(at, now)}` : 'not used yet'}</>
})

function connectedSince(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

function reposSummary(repos: readonly string[] | null): string {
  if (repos === null) return 'All repos'
  if (repos.length === 0) return 'No repos'
  return repos.map((path) => machinePathBasename(path) || path).join(', ')
}

/** The home issue's ref and title from the shared issue model, and whether it is closed. */
function homeIssueOf(pool: MobxPool, id: string) {
  const issue = pool.model('issue', id)
  if (issue === LOADING || isGone(issue)) return null
  return {
    ref: issue.displayRef,
    title: issue.title,
    closed: issue.stage === 'done' || issue.closedReason != null,
  }
}

const HomeIssueLink = observer(function HomeIssueLink({
  view,
  connection,
  onOpenIssue,
}: {
  view: ConnectionsView
  connection: ConnectionRow
  onOpenIssue: (id: IssueId) => void
}) {
  const home = homeIssueOf(view.pool, connection.homeIssueId)
  const label = home?.ref ? `${home.ref} ${home.title}` : `${connection.clientName} issue`
  return (
    <Button
      type="button"
      variant="link"
      size="xs"
      className="h-auto px-0 text-xs"
      data-testid="connection-home-issue"
      onClick={() => onOpenIssue(connection.homeIssueId as IssueId)}
    >
      {label}
    </Button>
  )
})

const PausedBadge = observer(function PausedBadge({
  view,
  connection,
}: {
  view: ConnectionsView
  connection: ConnectionRow
}) {
  const home = homeIssueOf(view.pool, connection.homeIssueId)
  if (!home?.closed) return null
  return (
    <Badge variant="outline" className="h-4 px-1.5 text-[11px]">
      Paused
    </Badge>
  )
})

const ConnectionRowView = observer(function ConnectionRowView({
  view,
  connection,
  onOpenIssue,
}: {
  view: ConnectionsView
  connection: ConnectionRow
  onOpenIssue: (id: IssueId) => void
}): JSX.Element {
  const editing = view.editingId === connection.id
  const confirming = view.confirmingId === connection.id
  return (
    <div className="py-3.5" data-testid="assistant-connection">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <Bot className="mt-0.5 size-4 flex-none text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="settings-label truncate text-foreground">{connection.clientName}</p>
              <PausedBadge view={view} connection={connection} />
            </div>
            <p className="settings-micro mt-1">
              Connected {connectedSince(connection.createdAt)} ·{' '}
              <LastUsed at={connection.lastUsedAt} />
            </p>
            <p className="settings-micro mt-0.5">
              Tasks under{' '}
              <HomeIssueLink view={view} connection={connection} onOpenIssue={onOpenIssue} />
            </p>
            <p className="settings-micro mt-0.5">
              {reposSummary(connection.repos)} · {view.profileName(connection.agentProfileId)}
            </p>
          </div>
        </div>
        {!editing && !confirming && (
          <div className="flex gap-2 self-start">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => view.edit(connection.id)}
            >
              Edit
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              onClick={() => view.confirm(connection.id)}
            >
              Revoke
            </Button>
          </div>
        )}
      </div>
      {editing && <ConnectionEditor view={view} connection={connection} />}
      {confirming && <RevokeConfirmation view={view} connection={connection} />}
    </div>
  )
})

const DEFAULT_PROFILE = '__default__'

const ConnectionEditor = observer(function ConnectionEditor({
  view,
  connection,
}: {
  view: ConnectionsView
  connection: ConnectionRow
}): JSX.Element {
  // Form input: this editor's own state, seeded from the row when it opens.
  const [allRepos, setAllRepos] = useState(connection.repos === null)
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    () => new Set(connection.repos ?? view.repoPaths),
  )
  const [profile, setProfile] = useState(connection.agentProfileId ?? DEFAULT_PROFILE)
  const id = useId()
  const ref = useRef<HTMLElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const busy = view.busyId === connection.id
  const nothingPicked = !allRepos && picked.size === 0
  const toggle = (path: string, on: boolean) =>
    setPicked((current) => {
      const next = new Set(current)
      if (on) next.add(path)
      else next.delete(path)
      return next
    })

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={`Edit ${connection.clientName}`}
      className="mt-3 space-y-4 rounded-md border border-hairline-soft bg-muted/30 p-3 outline-none"
      data-testid="connection-editor"
    >
      <fieldset className="space-y-2">
        <legend className="settings-label text-foreground">Repos</legend>
        <p className="settings-micro">Where {connection.clientName} may file new tasks.</p>
        <label className="flex items-center gap-2 text-[13px]">
          <input
            type="radio"
            className="accent-primary"
            name={`${id}-repos`}
            checked={allRepos}
            onChange={() => setAllRepos(true)}
          />
          All repos you can use
        </label>
        <label className="flex items-center gap-2 text-[13px]">
          <input
            type="radio"
            className="accent-primary"
            name={`${id}-repos`}
            checked={!allRepos}
            onChange={() => setAllRepos(false)}
          />
          Only these repos
        </label>
        {!allRepos && (
          <ul className="ml-6 space-y-1.5">
            {view.repoPaths.map((path, i) => (
              // The checkbox sits BESIDE its label, never inside it: a <label>
              // wrapping a Base UI checkbox swallows a click on the box itself
              // (RepoScanResults.tsx has the full story).
              <li key={path} className="flex items-center gap-2 text-[13px]">
                <Checkbox
                  id={`${id}-repo-${i}`}
                  checked={picked.has(path)}
                  onCheckedChange={(on) => toggle(path, on === true)}
                  aria-label={machinePathBasename(path) || path}
                />
                <label htmlFor={`${id}-repo-${i}`} className="flex min-w-0 cursor-pointer gap-2">
                  <span>{machinePathBasename(path) || path}</span>
                  <span className="settings-micro truncate">{path}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <div className="space-y-2">
        <p className="settings-label text-foreground" id={`${id}-profile`}>
          Agent profile
        </p>
        <p className="settings-micro">The profile its tasks start with.</p>
        <Select value={profile} onValueChange={(value) => setProfile(value ?? DEFAULT_PROFILE)}>
          <SelectTrigger
            className="w-full max-w-xs"
            aria-labelledby={`${id}-profile`}
            data-testid="connection-profile"
          >
            <SelectValue>
              {profile === DEFAULT_PROFILE ? 'Your default profile' : view.profileName(profile)}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={DEFAULT_PROFILE}>Your default profile</SelectItem>
            {view.profiles.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          pending={busy}
          pendingLabel="Saving…"
          disabled={nothingPicked}
          onClick={() =>
            void view.save(connection.id, {
              repos: allRepos ? null : view.repoPaths.filter((path) => picked.has(path)),
              agentProfile: profile === DEFAULT_PROFILE ? null : profile,
            })
          }
        >
          Save
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => view.edit(null)}
        >
          Cancel
        </Button>
        {nothingPicked && <span className="settings-micro">Pick at least one repo.</span>}
      </div>
      {view.actionError && (
        <p role="alert" className="settings-prose text-destructive">
          {view.actionError}
        </p>
      )}
    </section>
  )
})

const RevokeConfirmation = observer(function RevokeConfirmation({
  view,
  connection,
}: {
  view: ConnectionsView
  connection: ConnectionRow
}): JSX.Element {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const busy = view.busyId === connection.id
  const name = connection.clientName
  return (
    <section
      ref={ref}
      className="mt-3 rounded-md border border-destructive/30 bg-destructive/5 p-3 outline-none"
      aria-label={`Confirm revoking ${name}`}
      tabIndex={-1}
      data-testid="connection-revoke-confirm"
    >
      <p className="settings-prose">
        Revoke <strong>{name}</strong>? It stops at once: its next request to Podium is refused, and
        connecting it again starts a new connection. Its tasks stay where they are.
      </p>
      <p className="settings-prose mt-1.5">
        To pause {name} instead, close its issue. Reopening the issue lets it work again.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          type="button"
          size="xs"
          variant="destructive"
          pending={busy}
          pendingLabel="Revoking…"
          onClick={() => void view.revoke(connection.id)}
        >
          Revoke {name}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => view.confirm(null)}
        >
          Cancel
        </Button>
      </div>
      {view.actionError && (
        <p role="alert" className="settings-prose mt-2 text-destructive">
          {view.actionError}
        </p>
      )}
    </section>
  )
})
