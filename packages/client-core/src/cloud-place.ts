import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import { sandboxLoginSentence } from '@podium/model'
import {
  CLOUD_PLACE,
  type CloudMachineSize,
  type CloudMachineWire,
  type CloudPlace,
  DEFAULT_CLOUD_SIZE,
  harnessRejection,
  type MachineFacts,
  machineChoices,
  orderedProviders,
  runAgent,
  type SandboxChoiceOffer,
  type SandboxProvider,
  sessionMoveBlocker,
} from '@podium/model/browser'

export interface CloudCapabilities {
  enabled: boolean
  sizes: readonly CloudMachineSize[]
  providers?: readonly SandboxProvider[]
  reason?: string
  sandboxChoices?: readonly SandboxChoiceOffer[]
  harnesses?: readonly string[]
  image?: { harnesses: readonly string[] }
}
export interface LastPlace {
  machineId?: string
  provider?: string
  size?: CloudMachineSize
  defaultSize?: CloudMachineSize
}
export function lastPlace(raw: string | null): LastPlace {
  try {
    const value = JSON.parse(raw ?? '{}')
    return {
      machineId: typeof value?.machineId === 'string' ? value.machineId : undefined,
      size: value?.size,
      provider: typeof value?.provider === 'string' ? value.provider : undefined,
      defaultSize: value?.defaultSize,
    }
  } catch {
    return {}
  }
}
export const sizeLabel: Record<CloudMachineSize, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
}
const cpu: Record<CloudMachineSize, number> = { small: 2, medium: 4, large: 8 }
export const resources = (size: CloudMachineSize) => `${cpu[size]} vCPU · ${cpu[size] * 2} GB`

export function cloudSupports(plan: CloudCapabilities, kind: string): boolean {
  const harnesses = plan.image?.harnesses ?? plan.harnesses
  return (
    kind === 'shell' ||
    ((!harnesses || harnesses.includes(kind)) &&
      !harnessRejection({ id: CLOUD_PLACE, online: false, sandbox: true }, kind))
  )
}

export function providerOptions(
  providers: readonly SandboxProvider[],
  size: CloudMachineSize | undefined,
) {
  const first = providers[0]
  if (!first || providers.length < 2) return []
  return [
    { value: '', label: 'Automatic', caption: `${first.name} first`, disabled: false },
    ...providers.map(({ id, name, sizes, state, reason }) => {
      const unavailable = state === 'unavailable' || state === 'not-configured'
      const wrongSize = size && !sizes.includes(size)
      const caption = unavailable
        ? (reason ?? (state === 'not-configured' ? 'Not configured' : 'Unavailable'))
        : wrongSize
          ? `${sizeLabel[size]} unavailable`
          : state === 'at-capacity'
            ? 'Full · Start waits for room'
            : undefined
      return { value: id, label: name, caption, disabled: unavailable || !!wrongSize }
    }),
  ]
}

export function cloudPicker(
  plan?: CloudCapabilities,
  last: LastPlace = {},
  choice?: CloudPlace,
  order?: readonly string[],
) {
  const size = [choice?.size, last.defaultSize, last.size, DEFAULT_CLOUD_SIZE, plan?.sizes[0]].find(
    (s): s is CloudMachineSize => !!s && !!plan?.sizes.includes(s),
  )
  const enabled = !!plan?.enabled && !!size
  const reason = plan?.reason || (plan?.enabled && !size ? 'No sizes available' : undefined)
  const providers = orderedProviders(plan?.providers ?? [], order)
  const options = providerOptions(providers, size)
  const wanted = choice ? choice.provider : last.provider
  const provider = options.find((option) => option.value === wanted && !option.disabled)?.value
  const place: CloudPlace = { ...choice, size, provider: provider || undefined }
  return {
    enabled,
    reason,
    visible: enabled || !!reason,
    sizes: plan?.sizes ?? [],
    providers,
    providerOptions: options,
    provider: options.find((option) => option.value === provider) ?? options[0],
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
  }
}

export type CloudPickerPlan = ReturnType<typeof cloudPicker>

export type SubtaskPlace = 'task' | 'parent' | null
export const subtaskOptions = [
  { value: 'task', label: 'Their own sandboxes' },
  { value: 'parent', label: 'This sandbox' },
  { value: 'auto', label: 'Inherit' },
]

export function cloudCaption(picker: CloudPickerPlan, sharing = false) {
  return picker.reason ?? (!sharing ? 'Own sandbox' : undefined)
}

export function sandboxMoveChoices(machines: readonly MachineFacts[], agentKind: string) {
  return machineChoices(
    machines.filter((m) => !m.sandbox),
    runAgent(agentKind),
  ).filter((choice) => choice.listed)
}

/** Why the agent in a sandbox cannot move to a machine, or undefined. A start that failed can. */
export function sandboxMoveRefusal(session: {
  agentKind: string
  status?: string
  resumable?: boolean
  neverBound?: true
  spawnFailure?: string
}): string | undefined {
  if (session.status === 'exited' && session.spawnFailure) return undefined
  const blocker = sessionMoveBlocker(session)
  if (blocker === 'no-conversation') return 'Nothing to move yet. Send the agent a message first'
  if (blocker !== 'harness') return undefined
  const name = BUNDLED_DESCRIPTORS.find((item) => item.kind === session.agentKind)?.label
  return `${name ?? 'These'} sessions can't be moved`
}

export const sandboxSleepWarning =
  'Sleep pauses work in this sandbox. Writing a message or opening a terminal wakes it.'

export function sandboxElapsed(now: number, since: string | null, first: number) {
  return Math.max(0, Math.floor((now - (since ? Date.parse(since) : first)) / 1000))
}

export interface SandboxDeletePreview {
  tasks: string[]
  agents: string[]
  work: string[]
  saved: boolean
  /** Replies from older servers lack this flag. */
  current?: boolean
}

export type SandboxPreviewRequest = () => Promise<SandboxDeletePreview | null>

/** No route, an inaccessible sandbox or a partial response must never read as clean. */
export async function readSandboxPreview(request: SandboxPreviewRequest) {
  try {
    const result = await request()
    if (
      result &&
      [result.tasks, result.agents, result.work].every(
        (list) => Array.isArray(list) && list.every((item) => typeof item === 'string'),
      ) &&
      typeof result.saved === 'boolean' &&
      (result.current === undefined || typeof result.current === 'boolean')
    )
      return result
  } catch {
    // The local roster is still useful when the server cannot answer.
  }
  return null
}

export const sandboxDeleteDescription =
  'The sandbox and its disk will be removed. The next message to a task or agent in it makes a new sandbox with the saved work.'

/** Match the UTC date in the task's restore comment. A skipped or incomplete
 * final save must never promise that everything survived. */
export function sandboxWorkNotice(cloud: CloudMachineWire) {
  if (!cloud.savedAt) return
  const at = `${cloud.savedAt.slice(0, 16).replace('T', ' ')} UTC`
  if (cloud.powerObserved === 'deleted') {
    if (cloud.savedWork === 'held') return 'Your work is saved. Writing makes a new sandbox.'
    return `Only the save from ${at} is available. Writing makes a new sandbox.`
  }
  if (cloud.savedWork === 'restored') return `Restored from the save on ${at}.`
}

export const sandboxPreviewUnknown =
  'Podium could not look into this sandbox. It saves the work first and deletes the sandbox only when that worked.'
export const sandboxDeleteTimeout =
  'If the sandbox does not answer for 10 minutes, Podium deletes it with only the last save. Any newer work is lost.'

export function sandboxWorkKnown(
  preview: SandboxDeletePreview | null,
): preview is SandboxDeletePreview {
  // Before the current flag, an unanswered check with no prior save came back as [] and false.
  return !!preview && (preview.current ?? (preview.saved || preview.work.length > 0))
}

export function sandboxWorkSummary(preview: SandboxDeletePreview | null, discard: boolean) {
  if (!sandboxWorkKnown(preview))
    return discard
      ? 'Podium could not check what would be lost. Any work since the last save will be lost permanently.'
      : sandboxPreviewUnknown
  if (discard)
    return preview.saved
      ? 'Only work already saved or pushed will survive. Any newer work will be lost permanently.'
      : 'You will permanently lose any of this work that has not been saved or pushed.'
  if (!preview.work.length) return 'All changes are pushed. There’s nothing to save.'
  return preview.saved
    ? 'Podium has saved this work.'
    : 'Podium will save this work before deleting the sandbox.'
}
