import { relativeTime } from '@podium/client-core/focus'
import { here } from '@podium/client-graph/lookup'
import { type Sandbox, sandboxes } from '@podium/client-graph/sandbox-view'
import { asIssueId, DEFAULT_CLOUD_SLEEP_AFTER_MINUTES, type IssueId } from '@podium/model/browser'
import { submitNow } from '@podium/protocol'
import { Pencil, Plus } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { useContext, useState } from 'react'
import { Button } from '@/components/ui/button'
import { NewIssueDialog } from '@/features/issues/NewIssueDialog'
import { sizeLabel } from '@/features/machines/CloudChoices'
import { CloudContext, type CloudPicker } from '@/features/machines/cloud-place'
import { SandboxChip } from '@/features/machines/SandboxChip'
import { useAgeNow } from '@/lib/clock-hooks'
import { useSettingsFrame } from '../settings-frame'
import { useSettingsTrpc } from '../stable-access'
import { NumberRow, Section, SwitchRow } from './shared'

type OpenIssue = (id: IssueId) => void

const sleepLabel = (minutes: number) => (minutes === 0 ? 'Task closes' : `${minutes} min`)

const SleepTime = observer(function SleepTime({ box }: { box: Sandbox }) {
  const api = useSettingsTrpc()
  const minutes = box.machine.cloud?.sleepAfterMinutes
  if (minutes === undefined) return <p className="settings-prose">This sandbox is gone.</p>
  const set = (sleepAfterMinutes: number) =>
    submitNow(api, 'cloud.setSleepAfter', { machineId: box.machine.id, sleepAfterMinutes })
  return (
    <Section title="Sleep time">
      <SwitchRow
        label="Stay awake while the task is open"
        value={minutes === 0}
        onChange={(keepAwake) => set(keepAwake ? 0 : minutes || DEFAULT_CLOUD_SLEEP_AFTER_MINUTES)}
      />
      {minutes > 0 && (
        <NumberRow
          label="Sleep when idle for"
          description="Choose 5 to 240 minutes without work or an open terminal, desktop or preview."
          value={minutes}
          min={5}
          max={240}
          unit="minutes"
          onChange={(next) =>
            set(next == null ? DEFAULT_CLOUD_SLEEP_AFTER_MINUTES : Math.round(next))
          }
        />
      )}
    </Section>
  )
})

const SandboxRow = observer(function SandboxRow({
  box,
  openIssue,
  canSetSleepAfter,
  provider,
}: {
  box: Sandbox
  openIssue: OpenIssue
  canSetSleepAfter: boolean
  provider?: string
}) {
  const { openTakeover } = useSettingsFrame()
  const { pool } = useContext(CloudContext)
  const id = box.displayTaskId
  const task = pool && id ? here(pool.model('issue', id)) : undefined
  const name = task?.title || box.machine.name
  const cloud = box.machine.cloud
  const used = box.lastUsed
  const now = useAgeNow(used || 0, 0, !!used)
  if (!cloud) return null
  return (
    <tr className="grid grid-cols-2 items-center gap-x-3 gap-y-2 border-hairline-soft border-t px-4 py-3 first:border-t-0 @min-[690px]:table-row @min-[690px]:first:border-t">
      <th
        scope="row"
        className="settings-label col-span-2 min-w-0 text-left [overflow-wrap:anywhere] @min-[690px]:py-3 @min-[690px]:pl-4"
      >
        {task ? (
          <button
            type="button"
            className="text-left hover:underline"
            onClick={() => openIssue(asIssueId(task.id))}
          >
            {name}
          </button>
        ) : (
          name
        )}
        {box.state === 'Failed' && cloud.failureReason && (
          <p className="settings-prose text-destructive">{cloud.failureReason}</p>
        )}
      </th>
      <td className="col-span-2 @min-[690px]:w-1/3 @min-[690px]:py-3">
        <SandboxChip
          machineId={box.machine.id}
          issueId={task?.machineId === box.machine.id ? task.id : undefined}
          sessionId={box.agents[0]?.sessionId}
        />
      </td>
      <td>
        <span className="settings-micro block @min-[690px]:hidden">Size</span>
        {sizeLabel[cloud.size]}
      </td>
      <td className="[overflow-wrap:anywhere] @min-[690px]:min-w-20">
        <span className="settings-micro block @min-[690px]:hidden">Provider</span>
        {provider ?? box.providerName ?? 'Automatic'}
      </td>
      <td>
        <span className="settings-micro block @min-[690px]:hidden">Last used</span>
        {used ? (
          <time
            className="whitespace-nowrap"
            dateTime={used}
            title={new Date(used).toLocaleString()}
          >
            {relativeTime(used, now)}
          </time>
        ) : (
          '—'
        )}
      </td>
      <td className="whitespace-nowrap @min-[690px]:pr-4">
        <span className="settings-micro block @min-[690px]:hidden">Sleep after</span>
        {canSetSleepAfter && cloud.powerDesired !== 'deleted' ? (
          <button
            type="button"
            className="inline-flex items-center gap-1 text-left text-text-strong hover:underline"
            aria-label={`Sleep time for ${name}, ${sleepLabel(cloud.sleepAfterMinutes)}`}
            onClick={() => openTakeover({ title: name, content: <SleepTime box={box} /> })}
          >
            {sleepLabel(cloud.sleepAfterMinutes)}
            <Pencil size={11} className="text-text-faint" aria-hidden="true" />
          </button>
        ) : (
          sleepLabel(cloud.sleepAfterMinutes)
        )}
      </td>
    </tr>
  )
})

export const CloudSandboxes = observer(function CloudSandboxes({
  picker,
  openIssue,
  canSetSleepAfter,
  providers,
}: {
  picker: CloudPicker
  openIssue: OpenIssue
  canSetSleepAfter: boolean
  providers?: readonly { id: string; name: string }[] | null
}) {
  const [creating, setCreating] = useState(false)
  const { capabilities } = useContext(CloudContext)
  const view = picker.pool && sandboxes(picker.pool)
  const mine = view?.machines.filter((machine) => machine.owned && !machine.revokedAt) ?? []
  const create = picker.enabled && (
    <Button size="sm" variant="outline" type="button" onClick={() => setCreating(true)}>
      <Plus size={14} aria-hidden="true" />
      New task in the cloud
    </Button>
  )
  return (
    <Section
      title="Your sandboxes"
      list
      action={mine.length ? create : undefined}
      hint={
        mine.length ? 'Use the Cloud menu to wake, put to sleep or delete a sandbox.' : undefined
      }
    >
      {mine.length && view ? (
        <div className="@container">
          <table
            aria-label="Your sandboxes"
            className="block w-full text-left text-xs @min-[690px]:table [&_td]:align-middle @min-[690px]:[&_td]:pl-3"
          >
            <thead className="settings-micro hidden @min-[690px]:table-header-group [&_th]:py-2 [&_th]:pl-3 [&_th]:font-medium">
              <tr>
                <th scope="col">Task</th>
                <th scope="col">State</th>
                <th scope="col">Size</th>
                <th scope="col">Provider</th>
                <th scope="col" className="whitespace-nowrap">
                  Last used
                </th>
                <th scope="col" className="whitespace-nowrap pr-4">
                  Sleep after
                </th>
              </tr>
            </thead>
            <tbody className="block @min-[690px]:table-row-group">
              {mine.map((machine) => (
                <SandboxRow
                  key={machine.id}
                  box={view.sandbox(machine)}
                  openIssue={openIssue}
                  canSetSleepAfter={canSetSleepAfter}
                  provider={
                    providers?.find((provider) => provider.id === machine.cloud?.provider)?.name
                  }
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="settings-list-note flex flex-col items-start gap-3">
          <p className="settings-prose">
            Cloud gives each task a sandbox where agents can work while your computer is off. It
            sleeps when idle and wakes when you send a message or open a terminal.
          </p>
          {create || (
            <p role="status" className="settings-prose">
              {picker.reason ||
                (capabilities
                  ? 'Cloud is unavailable in this workspace.'
                  : 'Checking cloud availability…')}
            </p>
          )}
        </div>
      )}
      {creating && <NewIssueDialog initialCloud onClose={() => setCreating(false)} />}
    </Section>
  )
})
