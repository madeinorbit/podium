import {
  type CloudCapabilities,
  cloudPicker,
  type LastPlace,
  lastPlace,
  sizeLabel,
} from '@podium/client-core/cloud-place'
import { useCommands, useRequestClient } from '@podium/client-core/react'
import type { MobxPool } from '@podium/client-graph'
import { instancePreferences } from '@podium/client-graph/instance-preferences'
import { here } from '@podium/client-graph/lookup'
import { sandboxes } from '@podium/client-graph/sandbox-view'
import { type AgentKind, asIssueId, CLOUD_PLACE, type CloudPlace } from '@podium/model/browser'
import { Cloud } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react'
import { useWorklistPool } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { MENU_ITEM, MENU_ITEM_DISABLED, MENU_SUBTEXT } from '@/lib/menu-surface'
import { usePersistedUiState } from '@/lib/use-persisted-ui-state'

export const CloudContext = createContext<{
  pool?: MobxPool | null
  start?: (id: string, agent: AgentKind, place: CloudPlace) => Promise<boolean>
  capabilities?: CloudCapabilities
  order?: readonly string[]
  last: LastPlace
  remember: (place: LastPlace) => void
}>({ last: {}, remember: () => {} })

/** One plan answer for all open pickers of this signed-in workspace. A focus
 * refresh picks up a plan change. No polling, and no wait on the start path. */
export const CloudPlaces = observer(function CloudPlaces({ children }: { children: ReactNode }) {
  const client = useRequestClient<Trpc>()
  const pool = useWorklistPool()
  const order = pool ? instancePreferences(pool)?.sandboxProviderOrder : undefined
  const commands = useCommands<Trpc>()
  const [capabilities, setCapabilities] = useState<CloudCapabilities>()
  const [last, remember] = usePersistedUiState('podium.launch.place', lastPlace, JSON.stringify)
  useEffect(() => {
    let request = 0
    const refresh = async () => {
      const current = ++request
      try {
        const answer = await client.cloud.capabilities.query()
        if (request === current) setCapabilities(answer)
      } catch {
        // End the initial "Checking" state even if the server doesn't answer.
        if (request === current)
          setCapabilities((previous) => previous ?? { enabled: false, sizes: [] })
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      request++
      window.removeEventListener('focus', refresh)
    }
  }, [client])
  const value = useMemo(
    () => ({
      capabilities,
      order,
      last,
      remember,
      pool,
      async start(id: string, agentKind: AgentKind, cloud: CloudPlace) {
        const issue = pool && here(pool.model('issue', id))
        if (!issue) throw new Error('Wait for the task to load.')
        const issueId = asIssueId(id)
        if (!issue.workBegun) {
          await commands.issues.update(issueId, { machineId: CLOUD_PLACE, cloud })
          return commands.sessions.startIssueSession({ issueId, agentKind, mode: 'begin' }).settled
        }
        return commands.sessions.launch({
          issueId,
          agentKind,
          target: {
            path: issue.worktreePath ?? issue.repoPath,
            repoPath: issue.repoPath,
            cloud,
          },
        }).settled
      },
    }),
    [capabilities, order, last, remember, pool, commands],
  )
  return <CloudContext.Provider value={value}>{children}</CloudContext.Provider>
})

/** A member can still manage an existing sandbox after new starts are disabled. */
export function useCloudSettings(): boolean {
  const { capabilities, pool } = useContext(CloudContext)
  return (
    capabilities?.enabled === true ||
    (!!pool && sandboxes(pool).machines.some((machine) => machine.owned))
  )
}

/** Cloud is a place, never a placeholder MachineId. Size, provider and place
 * travel between tasks. Sharing is always scoped to this particular start. */
export function useCloudPicker() {
  const { capabilities: plan, order, last, remember, pool, start } = useContext(CloudContext)
  const [choice, setChoice] = useState<CloudPlace>()
  const picker = cloudPicker(plan, last, choice, order)
  return {
    ...picker,
    pool,
    start,
    select: (next: CloudPlace) => {
      const place = cloudPicker(plan, last, next, order).place
      setChoice(place)
      remember({ ...last, machineId: CLOUD_PLACE, size: place.size, provider: place.provider })
    },
    machine: (machineId: string) => {
      if (picker.enabled) remember({ ...last, machineId, size: picker.place.size })
    },
  }
}
export type CloudPicker = ReturnType<typeof useCloudPicker>

/** An ordinary machine can send a running agent to a fresh sandbox. */
export function useCloudHandoff() {
  const { capabilities, pool } = useContext(CloudContext)
  const picker = cloudPicker(capabilities)
  return (session?: { machineId?: string | null; agentKind: string } | null) => {
    if (!session || !picker.supports(session.agentKind)) return undefined
    if (pool && session.machineId && here(pool.model('machine', session.machineId))?.isSandbox)
      return undefined
    return {
      label: 'Cloud',
      hint: picker.status(session.agentKind).description,
    }
  }
}

/** Keep the login sentence legible in either handoff submenu. */
export function CloudHandoffItem({
  hint,
  refused,
  onSelect,
}: {
  hint?: string
  /** Why the session cannot go to a sandbox. */
  refused?: string
  onSelect: (place?: CloudPlace) => void
}) {
  const picker = useCloudPicker()
  const { size, provider } = picker.place
  const options = !refused && (picker.sizes.length > 1 || !!picker.provider)
  return (
    <>
      <button
        data-pressable
        type="button"
        role="menuitem"
        disabled={refused !== undefined}
        className={`${refused ? MENU_ITEM_DISABLED : MENU_ITEM} flex-col items-stretch gap-0.5`}
        onClick={() => onSelect(options ? picker.place : undefined)}
      >
        <span className="flex items-center gap-2">
          <Cloud size={14} aria-hidden="true" /> Cloud · own sandbox
        </span>
        {(refused ?? hint) && (
          <span className={`${MENU_SUBTEXT} whitespace-normal`}>{refused ?? hint}</span>
        )}
      </button>
      {options && (
        <div className="grid gap-1 px-1 py-1 text-[11.5px]">
          <label className="flex items-center justify-between gap-2">
            Size
            <select
              className="max-w-40 rounded border bg-chip p-1"
              value={size}
              onChange={(event) => {
                const next = picker.sizes.find((s) => s === event.target.value)
                if (next) picker.select({ size: next, provider })
              }}
            >
              {picker.sizes.map((s) => (
                <option key={s} value={s}>
                  {sizeLabel[s]}
                </option>
              ))}
            </select>
          </label>
          {picker.provider && (
            <label className="flex items-center justify-between gap-2">
              Provider
              <select
                className="max-w-40 rounded border bg-chip p-1"
                value={provider ?? ''}
                onChange={(event) =>
                  picker.select({ size, provider: event.target.value || undefined })
                }
              >
                {picker.providerOptions.map((option) => (
                  <option key={option.value} value={option.value} disabled={option.disabled}>
                    {[option.label, option.caption].filter(Boolean).join(' · ')}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
    </>
  )
}
