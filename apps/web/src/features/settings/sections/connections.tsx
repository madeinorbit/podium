/**
 * SETTINGS → CONNECTIONS (POD-9279): the outside assistants this person connected to the
 * workspace (ChatGPT, Claude, …).
 *
 * The page gives the address to paste into an assistant, lists the connected ones, and opens one
 * to name it, limit its projects, choose the agent profile its tasks start with, see and change the
 * machine, agent, model and effort it was told to remember (POD-9405), pause or revoke it.
 * It exists only where the server names an address (`assistantAddress`, surfaces.ts).
 *
 * THE NAME IS THE PERSON'S (POD-9320): an assistant may register as something nobody recognises.
 * Everything here calls it by their name, with "registered as …" beside it when the two differ.
 *
 * A CONNECTION IS SHOWN AS WORKING ONLY WHEN IT WORKS. Its sign-in ends when it is not used for
 * a month, and the platform can withdraw it; the server asks the platform each time, and the row
 * then says "Reconnect needed". One the person paused says so too.
 */
import { relativeTime } from '@podium/client-core/focus'
import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import { focusRefresh } from '@podium/client-graph/answer-refresh'
import { observer, useOpeningView } from '@podium/client-graph/react'
import type { AssistantConnectionId } from '@podium/model/browser'
import { Bot, Copy, ExternalLink, RefreshCw } from 'lucide-react'
import { type JSX, useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useWorklistPool } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useAgeNow, useDeadlineNow } from '@/lib/clock-hooks'
import { useSettingsFrame } from '../settings-frame'
import { settingsReceipt } from '../settings-receipt'
import { ConnectionAlertsSection } from './connection-alerts'
import {
  type Choice,
  type Connection,
  type ConnectionsApi,
  ConnectionsView,
  connectionsApi,
} from './connections-view'
import {
  ConfirmInline,
  EntityRow,
  Row,
  Section,
  SegmentedRow,
  SelectRow,
  SwitchRow,
  TextRow,
} from './shared'

/** Where a person reads how to connect an assistant (POD-6321 writes the page). */
export const ASSISTANT_DOCS_URL = 'https://podium.do/docs/guides/assistants'

export const ConnectionsSection = observer(function ConnectionsSection({
  trpc,
  api: injected,
}: {
  trpc?: Trpc
  api?: ConnectionsApi
}): JSX.Element {
  const { assistantAddress } = useServerCapabilities()
  const api = useMemo(() => injected ?? connectionsApi(trpc as Trpc), [injected, trpc])
  const create = useCallback(() => new ConnectionsView(api), [api])
  const view = useOpeningView(useWorklistPool(), create)
  useEffect(() => {
    if (!view) return
    void view.reload()
    // Connecting happens in the assistant's own window: read again on the way back.
    return focusRefresh(() => void view.reload())
  }, [view])

  return (
    <>
      {assistantAddress && <AddressSection address={assistantAddress} />}
      {view && <ConnectionList view={view} />}
    </>
  )
})

function AddressSection({ address }: { address: string }): JSX.Element {
  const id = useId()
  const [notice, setNotice] = useState('')
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(address)
      setNotice('Address copied.')
    } catch {
      setNotice('Select the address and copy it.')
    }
  }
  return (
    <Section title="Connect an assistant">
      {/* Its own line: the address must be readable whole, so it cannot sit in the control column. */}
      <div className="settings-list-row">
        <label className="settings-label" htmlFor={id}>
          Address
        </label>
        <p className="settings-prose mt-1">
          Add a custom connector in ChatGPT, Claude or another assistant and paste this address.
          Then sign in to Podium and choose this workspace.{' '}
          <a
            className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline"
            href={ASSISTANT_DOCS_URL}
            target="_blank"
            rel="noreferrer"
          >
            Step by step
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </p>
        <div className="mt-3 flex items-center gap-2">
          <Input
            id={id}
            readOnly
            className="min-w-0 max-w-md flex-1"
            value={address}
            onFocus={(event) => event.target.select()}
          />
          <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
            <Copy size={13} aria-hidden="true" />
            Copy
          </Button>
        </div>
        <p className="settings-micro mt-1.5 empty:hidden" role="status">
          {notice}
        </p>
      </div>
    </Section>
  )
}

/** The pane of one connection, titled with what it is called now. */
const detailPane = (view: ConnectionsView, { id, name }: Pick<Connection, 'id' | 'name'>) => ({
  title: name,
  content: <ConnectionDetail view={view} id={id} />,
})

const ConnectionList = observer(function ConnectionList({
  view,
}: {
  view: ConnectionsView
}): JSX.Element {
  const { openTakeover } = useSettingsFrame()
  const open = (connection: Connection): void => openTakeover(detailPane(view, connection))
  return (
    <Section title="Connected assistants">
      {view.error && (
        <div className="settings-list-note flex flex-wrap items-center gap-2">
          <p role="alert" className="settings-prose text-destructive">
            {view.answer
              ? 'Couldn’t check your connections. This list may be out of date.'
              : 'Couldn’t load your connections.'}
          </p>
          <Button type="button" size="xs" variant="outline" onClick={() => void view.reload()}>
            <RefreshCw aria-hidden="true" />
            Try again
          </Button>
        </div>
      )}
      {!view.answer && !view.error && <p className="settings-prose">Loading connections…</p>}
      {view.answer && view.connections.length === 0 && (
        <p className="settings-prose" data-testid="assistant-connections-empty">
          No assistants connected yet. One appears here after you sign in to Podium from it.
        </p>
      )}
      {view.connections.map((connection) => (
        <ConnectionRow
          key={connection.id}
          view={view}
          connection={connection}
          onOpen={() => open(connection)}
        />
      ))}
    </Section>
  )
})

const ConnectionRow = observer(function ConnectionRow({
  view,
  connection,
  onOpen,
}: {
  view: ConnectionsView
  connection: Connection
  onOpen: () => void
}): JSX.Element {
  const signedOut = useSignedOut(connection)
  return (
    <div data-testid="assistant-connection">
      <EntityRow
        leading={<Bot size={16} />}
        title={connection.name}
        pills={
          signedOut ? (
            <Badge variant="warning">Reconnect needed</Badge>
          ) : (
            connection.paused && <Badge variant="outline">Paused</Badge>
          )
        }
        subtitle={
          // One run of text, so a narrow row wraps it as a sentence.
          <span>
            {connection.name !== connection.clientName &&
              `Registered as ${connection.clientName} · `}
            <LastUsed at={connection.lastUsedAt} />
            {!signedOut &&
              connection.signIn.state === 'active' &&
              ` · reconnect after ${day(connection.signIn.until)} if unused`}
            {` · ${view.projectsLine(connection)}`}
            {view.rememberedLine(connection) && ` · Uses ${view.rememberedLine(connection)}`}
          </span>
        }
        onClick={onOpen}
      />
    </div>
  )
})

/** Whether the assistant's sign-in is over, also when that happens while the page is open. */
function useSignedOut({ signIn }: Connection): boolean {
  const until = signIn.state === 'active' ? Date.parse(signIn.until) : undefined
  const now = useDeadlineNow(until)
  return signIn.state === 'ended' || (until !== undefined && now >= until)
}

const day = (iso: string): string =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

function LastUsed({ at }: { at: string | null }): JSX.Element {
  const now = useAgeNow(at ?? 0, 0, at !== null)
  return <>{at === null ? 'Not used yet' : `Last used ${relativeTime(at, now)}`}</>
}

const DEFAULT_PROFILE = '__default__'

/** One connection, opened in the pane. It reads the list's answer, so it shows every change. */
export const ConnectionDetail = observer(function ConnectionDetail({
  view,
  id,
}: {
  view: ConnectionsView
  id: AssistantConnectionId
}): JSX.Element {
  const connection = view.connection(id)
  return connection ? (
    <OpenConnection view={view} connection={connection} />
  ) : (
    <p className="settings-prose">This assistant is no longer connected.</p>
  )
})

const OpenConnection = observer(function OpenConnection({
  view,
  connection,
}: {
  view: ConnectionsView
  connection: Connection
}): JSX.Element {
  const { openTakeover, closeTakeover } = useSettingsFrame()
  const [revoking, setRevoking] = useState(false)
  const signedOut = useSignedOut(connection)
  const { id, name, clientName, signIn } = connection
  const limited = connection.repos !== null
  const allowed = new Set(view.allowedProjects(connection).map((project) => project.id))

  const revoke = async (): Promise<void> => {
    await view.revoke(id)
    closeTakeover()
    settingsReceipt(`${name} revoked`)
  }
  const rename = async (next: string): Promise<void> => {
    await view.rename(id, next)
    const renamed = view.connection(id)
    if (renamed) openTakeover(detailPane(view, renamed))
  }

  return (
    <>
      <Section>
        <TextRow
          label="Name"
          description={`What Podium calls it. It registered as ${clientName}; clear the name to use that.`}
          value={name}
          onChange={rename}
        />
        <Row
          label="Connected"
          description={
            signedOut
              ? connection.lastUsedAt === null
                ? `Its sign-in was not finished or has ended. Connect it again from ${name}.`
                : `Its sign-in has ended, so it can’t reach Podium. Connect it again from ${name}; its tasks and settings here stay.`
              : signIn.state === 'active'
                ? `Stays connected while you use it. If unused, it must be connected again after ${day(signIn.until)}.`
                : undefined
          }
          readOnly
          readOnlyValue={
            signedOut ? (
              <Badge variant="warning">Reconnect needed</Badge>
            ) : (
              day(connection.createdAt)
            )
          }
        />
        <Row
          label="Last used"
          readOnly
          readOnlyValue={
            connection.lastUsedAt === null ? 'Not yet' : <Ago at={connection.lastUsedAt} />
          }
        />
      </Section>
      <Section title="What it may do">
        <SelectRow
          label="Agent profile"
          description="The profile its tasks start with."
          value={connection.agentProfileId ?? DEFAULT_PROFILE}
          options={[
            { value: DEFAULT_PROFILE, label: view.profileName(null) },
            ...view.profiles.map((profile) => ({ value: profile.id, label: profile.name })),
            // A profile deleted since: named as such, and kept until another is chosen.
            ...(connection.agentProfileId !== null &&
            !view.profiles.some((profile) => profile.id === connection.agentProfileId)
              ? [
                  {
                    value: connection.agentProfileId,
                    label: view.profileName(connection.agentProfileId),
                    disabled: true,
                  },
                ]
              : []),
          ]}
          onChange={(value) => view.chooseProfile(id, value === DEFAULT_PROFILE ? null : value)}
        />
        <SegmentedRow
          label="Tasks"
          description={
            connection.allTasks
              ? `${name} can see and steer all your tasks in this workspace and read their conversations, code changes and attached files. What it reads goes to the company behind it.`
              : `${name} can see and steer only the tasks it started and read their conversations, code changes and attached files. What it reads goes to the company behind it.`
          }
          value={connection.allTasks ? 'all' : 'own'}
          options={[
            { value: 'all', label: 'All my tasks' },
            { value: 'own', label: 'Only tasks it started' },
          ]}
          onChange={(value) => view.reachAll(id, value === 'all')}
        />
        <SegmentedRow
          label="Projects"
          description={
            limited && allowed.size === 0
              ? `${name} can’t see or start tasks until you allow a project.`
              : `Where ${name} may see, steer and start tasks.`
          }
          value={limited ? 'some' : 'all'}
          options={[
            { value: 'all', label: 'All' },
            { value: 'some', label: 'Only some' },
          ]}
          onChange={(value) => view.limitProjects(id, value === 'some')}
        />
        {limited &&
          view.projects.map((project) => (
            <SwitchRow
              key={project.id}
              label={project.name}
              value={allowed.has(project.id)}
              onChange={(on) => view.allowProject(id, project.id, on)}
            />
          ))}
      </Section>
      <RememberedSection view={view} connection={connection} />
      {view.alerts && <ConnectionAlertsSection api={view.alerts} id={id} name={name} />}
      <Section title="Access">
        <SwitchRow
          label={`Pause ${name}`}
          description={
            connection.paused
              ? `${name} is refused until you resume it. Its tasks keep running.`
              : `${name} is refused while paused. Its tasks keep running.`
          }
          value={connection.paused}
          onChange={(on) => view.pause(id, on)}
        />
        <div>
          <Row
            label={`Revoke ${name}`}
            description="It is refused from its next request on. Its tasks stay where they are."
          >
            <Button type="button" variant="destructive" size="sm" onClick={() => setRevoking(true)}>
              Revoke…
            </Button>
          </Row>
          {revoking && (
            <ConfirmInline
              sentence={`Revoke ${name}? This can’t be undone. Connecting it again makes a new connection without these settings. To stop it for a while, pause it instead.`}
              actionLabel={`Revoke ${name}`}
              destructive
              onConfirm={revoke}
              onCancel={() => setRevoking(false)}
            />
          )}
        </div>
      </Section>
    </>
  )
})

/** No choice remembered, as an option's value. */
const NOT_SET = '__not_set__'

/** What it was told to use for every task, in the assistant or here. */
const RememberedSection = observer(function RememberedSection({
  view,
  connection,
}: {
  view: ConnectionsView
  connection: Connection
}): JSX.Element {
  useEffect(() => void view.loadOptions(), [view])
  const { id, name, defaults } = connection
  const line = view.rememberedLine(connection)
  const [failed, setFailed] = useState<string>()
  const forget = async (): Promise<void> => {
    setFailed(undefined)
    try {
      await view.forgetAll(id)
    } catch (error) {
      setFailed(error instanceof Error ? error.message : String(error))
    }
  }
  const row = (
    label: string,
    stored: string | null | undefined,
    options: readonly Choice[],
    remember: (value: string | null) => Promise<void>,
    description?: string,
  ): JSX.Element => (
    <SelectRow
      label={label}
      description={description}
      value={stored ?? NOT_SET}
      options={[{ value: NOT_SET, label: 'Not set' }, ...options]}
      onChange={(value) => remember(value === NOT_SET ? null : value)}
    />
  )
  return (
    <Section title="What it remembers">
      <Row
        label="For every task it starts"
        description={
          line
            ? `${name} uses ${line}, unless you name something else for a task.`
            : `Nothing yet. Tell ${name} “always use …”, or choose here. What is not set, the agent profile or your own default decides.`
        }
      >
        {line && (
          <Button type="button" variant="outline" size="sm" onClick={() => void forget()}>
            Forget all
          </Button>
        )}
      </Row>
      {failed && (
        <p role="alert" className="settings-list-note settings-prose text-destructive">
          Nothing was forgotten: {failed}
        </p>
      )}
      {view.options.error && (
        <div className="settings-list-note flex flex-wrap items-center gap-2">
          <p role="alert" className="settings-prose text-destructive">
            Couldn’t load your machines and models.
          </p>
          <Button type="button" size="xs" variant="outline" onClick={() => void view.loadOptions()}>
            <RefreshCw aria-hidden="true" />
            Try again
          </Button>
        </div>
      )}
      {row('Machine', defaults.machine?.id, view.machineOptions(connection), (value) =>
        view.rememberMachine(id, value),
      )}
      {row('Agent', defaults.agent?.id, view.agentOptions(connection), (value) =>
        view.rememberAgent(id, value),
      )}
      {row('Model', view.modelPicked(connection), view.modelOptions(connection), (value) =>
        view.rememberModel(id, value),
      )}
      {row(
        'Effort',
        defaults.effort,
        view.effortOptions(connection),
        (value) => view.rememberEffort(id, value),
        'How long the model thinks before acting.',
      )}
    </Section>
  )
})

function Ago({ at }: { at: string }): JSX.Element {
  const now = useAgeNow(at)
  return <>{relativeTime(at, now)}</>
}
