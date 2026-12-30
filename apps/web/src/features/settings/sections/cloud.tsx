import { AnswerRefresh } from '@podium/client-graph/answer-refresh'
import { RequestAnswer } from '@podium/client-graph/request-answer'
import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import { deadlineClock } from '@podium/mobx-helpers'
import {
  type CredentialView,
  type IssueId,
  orderedProviders,
  type SandboxProvider,
  sandboxLoginStatus,
} from '@podium/model'
import type { HarnessAgent, PodiumSettings } from '@podium/runtime'
import { GripVertical } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { Trpc } from '@/app/trpc'
import { Button } from '@/components/ui/button'
import { PasteForm } from '@/features/credentials/paste-form'
import { sizeLabel } from '@/features/machines/CloudChoices'
import { CloudContext, useCloudPicker } from '@/features/machines/cloud-place'
import { useAdminSections } from '../admin-viewer'
import { useSettingsMachines } from '../readers'
import { useSettingsRecords } from '../record-readers'
import { SettingsPageSection } from '../settings-anchors'
import { useSettingsFrame } from '../settings-frame'
import { useSettingsClient, useSettingsTrpc } from '../stable-access'
import { CloudSandboxes } from './cloud-sandboxes'
import { SandboxSetup } from './sandbox-setup'
import { Row, Section, SelectRow, SwitchRow } from './shared'

type CloudDetails = Awaited<ReturnType<Trpc['cloud']['settings']['query']>>
const credentialKey = (row: CredentialView) => row.id
const states = {
  connected: 'Connected',
  'not-configured': 'Not configured',
  'at-capacity': 'At capacity',
  unavailable: 'Unavailable',
}

function ProviderRows({
  providers,
  save,
}: {
  providers: readonly SandboxProvider[]
  save?: (ids: string[]) => void
}) {
  const [drag, setDrag] = useState<{ from: number; to: number }>()
  const [announcement, announce] = useState('')
  const move = (from: number, to: number) => {
    const current = providers[from]
    if (!save || !current || from === to || !providers[to]) return
    const ids = providers.map((p) => p.id)
    ids.splice(from, 1)
    ids.splice(to, 0, current.id)
    save(ids)
    announce(`${current.name} moved to position ${to + 1} of ${ids.length}`)
  }
  const editable = !!save && providers.length > 1
  return (
    <>
      {providers.map(({ id, name, state, reason }, index) => {
        const status = reason ?? states[state]
        const target = drag && drag.to === index && drag.from !== index
        return (
          <div
            key={id}
            data-provider-position={index}
            className={target ? 'bg-accent/50' : undefined}
          >
            <Row
              label={`${index + 1}. ${name}`}
              readOnly={!editable}
              readOnlyValue={status}
              setting="sandboxProviderOrder"
            >
              <span className="settings-label text-muted-foreground">{status}</span>
              <button
                type="button"
                aria-label={`Reorder ${name}`}
                aria-keyshortcuts="ArrowUp ArrowDown"
                title="Drag or press the up and down arrow keys"
                className="inline-flex size-8 touch-none cursor-grab items-center justify-center rounded-md max-md:ml-auto text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                  event.preventDefault()
                  move(index, index + (event.key === 'ArrowUp' ? -1 : 1))
                }}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return
                  event.currentTarget.setPointerCapture(event.pointerId)
                  setDrag({ from: index, to: index })
                }}
                onPointerMove={(event) => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
                  const row = document
                    .elementFromPoint(event.clientX, event.clientY)
                    ?.closest<HTMLElement>('[data-provider-position]')
                  if (row) setDrag({ from: index, to: Number(row.dataset.providerPosition) })
                }}
                onPointerUp={() => {
                  if (drag) move(drag.from, drag.to)
                  setDrag(undefined)
                }}
                onLostPointerCapture={() => setDrag(undefined)}
              >
                <GripVertical size={16} aria-hidden="true" />
              </button>
            </Row>
          </div>
        )
      })}
      <span className="sr-only" role="status">
        {announcement}
      </span>
    </>
  )
}

function Providers({
  admin,
  providers,
  save,
  loading,
  retry,
}: {
  admin?: CloudDetails['admin']
  providers?: readonly SandboxProvider[] | null
  save?: (ids: string[]) => void
  loading: boolean
  retry: () => void
}) {
  const limits = admin?.limits
  return (
    <SettingsPageSection id="cloud-providers">
      <Section
        title={admin ? 'Provider order and limits' : 'Provider order'}
        list
        hint={
          save && providers && providers.length > 1
            ? 'Drag a provider or use the up and down arrow keys to change the order for this workspace. Automatic uses the first provider with room for the selected size.'
            : 'Automatic uses the first provider with room for the selected size.'
        }
      >
        {!providers ? (
          <div className="settings-list-note flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="settings-prose">
              {loading ? 'Checking providers…' : 'Provider status is unavailable.'}
            </p>
            {!loading && (
              <Button size="sm" variant="outline" type="button" onClick={retry}>
                Try again
              </Button>
            )}
          </div>
        ) : providers.length ? (
          <ProviderRows providers={providers} save={save} />
        ) : (
          <p className="settings-prose">No providers configured.</p>
        )}
        {limits && (
          <>
            <Row label="Sandboxes per member" readOnly readOnlyValue={limits.perMember} />
            <Row label="Awake per member" readOnly readOnlyValue={limits.awakePerMember} />
            <Row
              label="Awake in this workspace"
              readOnly
              readOnlyValue={limits.awakePerWorkspace}
            />
            {limits.awakeHoursPerMonth !== undefined && (
              <Row
                label="Awake hours per month"
                readOnly
                readOnlyValue={limits.awakeHoursPerMonth}
              />
            )}
          </>
        )}
      </Section>
    </SettingsPageSection>
  )
}

interface Props {
  settings: PodiumSettings
  patch: (values: Partial<PodiumSettings>) => void
  openIssue: (id: IssueId) => void
}

export const CloudSection = observer(function CloudSection({ settings, patch, openIssue }: Props) {
  const trpc = useSettingsTrpc()
  const { setSettingsTab } = useSettingsClient()
  const { openTakeover, closeTakeover } = useSettingsFrame()
  const admin = useAdminSections().sections.includes('machines')
  const { capabilities, last, remember } = useContext(CloudContext)
  const picker = useCloudPicker()
  const machines = useSettingsMachines()
  const status = useMemo(() => new RequestAnswer<CloudDetails>(), [])
  const refresh = useMemo(
    () => new AnswerRefresh(() => status.load(() => trpc.cloud.settings.query())),
    [trpc, status],
  )
  useEffect(() => {
    refresh.open()
    return () => {
      refresh.close()
      status.close()
    }
  }, [refresh, status])
  const read = useCallback(() => trpc.credentials.list.query(), [trpc])
  const { request, reload } = useSettingsRecords('credential', read, credentialKey)
  const credentials =
    request?.answer && !request.pending && !request.error ? request.models : undefined
  const tokens = credentials?.filter(
    (c) => c.access === 'owner' && c.type === 'git.token' && c.status !== 'revoked',
  )
  const details = admin && !status.error ? status.answer?.admin : undefined
  const offers = details ? details.providers : capabilities?.providers
  const providers = offers && orderedProviders(offers, settings.sandboxProviderOrder)
  const now = deadlineClock.read()
  for (const credential of credentials ?? []) {
    if (credential.expiresAt) deadlineClock.reached(Date.parse(credential.expiresAt))
  }
  const preferences: PodiumSettings['sandboxes'] & { sandbox?: 'task' | 'own' | 'parent' } =
    settings.sandboxes
  const save = (changes: Partial<typeof preferences>) =>
    patch({ sandboxes: { ...preferences, ...changes } })
  const sharing = [
    { value: 'task', label: 'One per task' },
    { value: 'own', label: 'One per agent' },
    { value: 'parent', label: 'Share with parent task' },
  ] as const
  const options = sharing.filter((item) => picker.offers(item.value))
  const credentialStatus = request?.error ? 'Couldn’t load credentials.' : 'Checking credentials…'
  return (
    <>
      <SettingsPageSection id="sandboxes">
        <CloudSandboxes
          picker={picker}
          openIssue={openIssue}
          canSetSleepAfter={!!status.answer?.canSetSleepAfter}
          providers={providers}
        />
      </SettingsPageSection>
      <SettingsPageSection id="cloud-defaults">
        {(picker.enabled || preferences.bringAgentSetup) && (
          <Section title="Sandbox defaults">
            {picker.enabled && picker.place.size && (
              <SelectRow
                label="Default size"
                device
                description="You can choose a different size when you start a task."
                options={picker.sizes.map((value) => ({ value, label: sizeLabel[value] }))}
                value={picker.place.size}
                onChange={(defaultSize) => remember({ ...last, defaultSize })}
              />
            )}
            {preferences.sandbox && options.length > 1 && (
              <SelectRow
                label="Sharing"
                options={options}
                value={preferences.sandbox}
                setting="sandboxes.sandbox"
                description="Agents in a shared sandbox can read each other’s credentials."
                onChange={(sandbox) => save({ sandbox })}
              />
            )}
            <SandboxSetup
              enabled={preferences.bringAgentSetup}
              onChange={(bringAgentSetup) => save({ bringAgentSetup })}
            />
          </Section>
        )}
      </SettingsPageSection>
      <SettingsPageSection id="cloud-git">
        <Section
          title="Git in the cloud"
          hint="For private repositories, git and gh try these connections in order. Public repositories need no login."
        >
          <Row
            label="GitHub App"
            description="The workspace app gives your sandbox temporary access to one GitHub repository at a time."
            readOnly
            readOnlyValue={
              status.error
                ? 'Unavailable'
                : !status.answer
                  ? 'Checking…'
                  : status.answer.githubApp
                    ? 'Configured'
                    : 'Not configured'
            }
          />
          <Row
            label="Git tokens"
            description={
              <>
                Your sandboxes can use a token from your vault for its matching git host.
                {tokens?.length ? (
                  <span className="mt-1 block break-words">
                    {tokens.map((token) => (
                      <span className="block" key={token.id}>
                        {token.label} · {token.identity.host}
                        {token.status !== 'ok' ||
                        (token.expiresAt && Date.parse(token.expiresAt) <= now)
                          ? ' · Needs attention'
                          : ''}
                      </span>
                    ))}
                  </span>
                ) : (
                  <span className="block mt-1" role="status">
                    {tokens ? 'No git tokens saved.' : credentialStatus}
                  </span>
                )}
              </>
            }
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                openTakeover({
                  title: 'Add a git token',
                  content: (
                    <PasteForm
                      mode={{ kind: 'add', type: 'git.token' }}
                      deps={{ commands: trpc.credentials, reload: () => void reload() }}
                      onDone={closeTakeover}
                    />
                  ),
                })
              }
            >
              Add git token
            </Button>
          </Row>
          <SwitchRow
            setting="sandboxes.useMachineGitLogins"
            label="Use the git logins of my machines in my sandboxes"
            description="Podium asks one of your online machines for its git login when needed, so agents can read it and use all its permissions."
            value={preferences.useMachineGitLogins}
            onChange={(useMachineGitLogins) => save({ useMachineGitLogins })}
          />
        </Section>
      </SettingsPageSection>
      <SettingsPageSection id="cloud-logins">
        <Section
          title="Agent logins"
          list
          hint="For a new sandbox, Podium checks your default credential, subscriptions and machine logins."
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setSettingsTab('credentials')}
            >
              Manage credentials
            </Button>
          }
        >
          {!credentials ? (
            <p role="status" className="settings-prose">
              {credentialStatus}
            </p>
          ) : !picker.enabled ? (
            <p role="status" className="settings-prose">
              {capabilities
                ? picker.reason || 'Cloud is unavailable in this workspace.'
                : 'Checking cloud availability…'}
            </p>
          ) : (
            BUNDLED_DESCRIPTORS.filter((item) => picker.supports(item.kind)).map((item) => {
              const login = sandboxLoginStatus(
                item,
                credentials,
                machines,
                settings.credentialDefaults[item.kind as HarnessAgent],
                now,
              )
              return (
                <Row
                  key={item.kind}
                  label={item.label}
                  description={login.description}
                  readOnly
                  readOnlyValue={login.label}
                />
              )
            })
          )}
        </Section>
      </SettingsPageSection>
      {admin || providers?.length ? (
        <Providers
          admin={details}
          providers={providers}
          save={details ? (ids) => patch({ sandboxProviderOrder: ids }) : undefined}
          loading={status.loading}
          retry={() => refresh.refresh()}
        />
      ) : null}
    </>
  )
})
