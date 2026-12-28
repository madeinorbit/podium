import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import { sandboxLoginSentence } from '@podium/model'
import {
  CLOUD_PLACE,
  type CloudMachineSize,
  type CloudPlace,
  DEFAULT_CLOUD_SIZE,
  harnessRejection,
  type MachineFacts,
  machineChoices,
  runAgent,
  type SandboxChoiceOffer,
} from '@podium/model/browser'

export interface CloudCapabilities {
  enabled: boolean
  sizes: readonly CloudMachineSize[]
  reason?: string
  sandboxChoices?: readonly SandboxChoiceOffer[]
  harnesses?: readonly string[]
  image?: { harnesses: readonly string[] }
}
export interface LastPlace {
  machineId?: string
  size?: CloudMachineSize
  defaultSize?: CloudMachineSize
}
export function lastPlace(raw: string | null): LastPlace {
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

export function cloudPicker(plan?: CloudCapabilities, last: LastPlace = {}, choice?: CloudPlace) {
  const size = [choice?.size, last.defaultSize, last.size, DEFAULT_CLOUD_SIZE, plan?.sizes[0]].find(
    (s): s is CloudMachineSize => !!s && !!plan?.sizes.includes(s),
  )
  const enabled = !!plan?.enabled && !!size
  const reason = plan?.reason || (plan?.enabled && !size ? 'No sizes available' : undefined)
  const place = { ...choice, size }
  return {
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

export const sandboxSleepWarning =
  'Sleep pauses work in this sandbox. Writing a message or opening a terminal wakes it.'

export function sandboxElapsed(now: number, since: string | null, first: number) {
  return Math.max(0, Math.floor((now - (since ? Date.parse(since) : first)) / 1000))
}
