import { useCommands, useRequestClient } from '@podium/client-core/react'
import type { MobxPool } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import { sandboxLoginSentence } from '@podium/model'
import {
  type AgentKind,
  asIssueId,
  CLOUD_PLACE,
  type CloudMachineSize,
  type CloudPlace,
  DEFAULT_CLOUD_SIZE,
  harnessRejection,
  type SandboxChoiceOffer,
} from '@podium/model/browser'
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react'
import { useWorklistPool } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { usePersistedUiState } from '@/lib/use-persisted-ui-state'

export interface CloudCapabilities {
  enabled: boolean
  sizes: readonly CloudMachineSize[]
  reason?: string
  sandboxChoices?: readonly SandboxChoiceOffer[]
  harnesses?: readonly string[]
  image?: { harnesses: readonly string[] }
}
interface LastPlace {
  machineId?: string
  size?: CloudMachineSize
  defaultSize?: CloudMachineSize
}
function lastPlace(raw: string | null): LastPlace {
  try {
    const value = JSON.parse(raw ?? '{}')
    return {
      machineId: typeof value?.machineId === 'string' ? value.machineId : undefined,
      size: value?.size,
      defaultSize: value?.defaultSize,
    }
  } catch {
    return {}
  }
}
export const CloudContext = createContext<{
  pool?: MobxPool | null
  start?: (id: string, agent: AgentKind, place: CloudPlace) => Promise<boolean>
  capabilities?: CloudCapabilities
  last: LastPlace
  remember: (place: LastPlace) => void
}>({ last: {}, remember: () => {} })

/** One plan answer for all open pickers of this signed-in workspace. A focus
 * refresh picks up a plan change. No polling, and no wait on the start path. */
export function CloudPlaces({ children }: { children: ReactNode }) {
  const client = useRequestClient<Trpc>()
  const pool = useWorklistPool()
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
    [capabilities, last, remember, pool, commands],
  )
  return <CloudContext.Provider value={value}>{children}</CloudContext.Provider>
}

export function cloudSupports(plan: CloudCapabilities, kind: string): boolean {
  const harnesses = plan.image?.harnesses ?? plan.harnesses
  return (
    kind === 'shell' ||
    ((!harnesses || harnesses.includes(kind)) &&
      !harnessRejection({ id: CLOUD_PLACE, online: false, sandbox: true }, kind))
  )
}

/** Cloud is a place, never a placeholder MachineId. Only size and the place
 * travel between tasks. Sharing is always scoped to this particular start. */
export function useCloudPicker() {
  const { capabilities: plan, last, remember, pool, start } = useContext(CloudContext)
  const [choice, setChoice] = useState<CloudPlace>()
  const size = [choice?.size, last.defaultSize, last.size, DEFAULT_CLOUD_SIZE, plan?.sizes[0]].find(
    (s): s is CloudMachineSize => !!s && !!plan?.sizes.includes(s),
  )
  const enabled = !!plan?.enabled && !!size
  const reason = plan?.reason || (plan?.enabled && !size ? 'No sizes available' : undefined)
  const place = { ...choice, size }
  return {
    pool,
    start,
    enabled,
    reason,
    visible: enabled || !!reason,
    sizes: plan?.sizes ?? [],
    offers: (choice: SandboxChoiceOffer) =>
      enabled && (plan?.sandboxChoices?.includes(choice) ?? choice === 'task'),
    place,
    preferred: enabled ? last.machineId : undefined,
    supports: (kind: string) => !!plan && enabled && cloudSupports(plan, kind),
    status: (kind: string) => {
      if (plan && !cloudSupports(plan, kind)) return { hidden: true }
      // A new sandbox has no connected machine to serve descriptors yet.
      const descriptor = BUNDLED_DESCRIPTORS.find((item) => item.kind === kind)
      return descriptor?.sandboxLogin
        ? { description: sandboxLoginSentence(descriptor.sandboxLogin, descriptor.label) }
        : {}
    },
    select: (next: CloudPlace) => {
      setChoice(next)
      remember({ ...last, machineId: CLOUD_PLACE, size: next.size ?? size })
    },
    machine: (machineId: string) => {
      if (enabled) remember({ ...last, machineId, size })
    },
  }
}
export type CloudPicker = ReturnType<typeof useCloudPicker>
