/**
 * A CLOUD MACHINE'S STATE (POD-8516; design record docs/design/cloud-machines.md 4.3), as the
 * `cloudMachine` record carries it to client apps. One record per cloud machine, keyed by its
 * machine id; the machine itself is the ordinary `machine` record.
 *
 * `powerDesired` is what the member asked for; `powerObserved` is the last state the control
 * plane reported or the reconcile job read. A client shows a cloud machine whose daemon is online
 * as awake, whatever `powerObserved` says (design 5.5).
 */
import { z } from 'zod'
import { IssueIdField, MachineIdField, UserIdField } from '../ids'
import type { HarnessAgent } from './agent'

export const CLOUD_MACHINE_SIZES = ['small', 'medium', 'large'] as const
export const CloudMachineSize = z.enum(CLOUD_MACHINE_SIZES)
export type CloudMachineSize = z.infer<typeof CloudMachineSize>

/**
 * WHO SHARES A SANDBOX (docs/design/cloud-sandboxes.md 3.1): `task`, all agents of the task in one
 * worktree (the default); `own`, this one agent; `parent`, the sandbox of the parent task; or the
 * id of a sandbox that already runs. A sandbox never serves two members.
 */
export const SANDBOX_CHOICES = ['task', 'own', 'parent'] as const
export const SandboxChoice = z.union([z.enum(SANDBOX_CHOICES), MachineIdField])
export type SandboxChoice = z.infer<typeof SandboxChoice>

/**
 * WHERE THE SUB-TASKS OF A TASK RUN (design 3.1): their own sandboxes, or the task's. Set on the
 * parent task; a start that says nothing itself takes the nearest one above it.
 */
export const SubtaskSandbox = z.enum(['task', 'parent'])
export type SubtaskSandbox = z.infer<typeof SubtaskSandbox>

/**
 * How many agents a sandbox of a size runs without getting slow. More are started all the same,
 * with a warning (`sandboxCrowdedText`).
 */
export const SANDBOX_COMFORTABLE_AGENTS: Readonly<Record<CloudMachineSize, number>> = {
  small: 2,
  medium: 4,
  large: 8,
}

/** The sharing choices a server carries out now (`cloud.capabilities`): a client app offers these
 *  and no other. `named`: a sandbox that already runs, by its id. */
export type SandboxChoiceOffer = (typeof SANDBOX_CHOICES)[number] | 'named'

/**
 * THE CLOUD AS A PLACE (docs/design/cloud-sandboxes.md 3.2). Wherever a person or an agent picks a
 * machine, this word picks a sandbox instead; what a start does with it is
 * `modules/cloud/placement.ts` on the server. It is never a machine id.
 */
export const CLOUD_PLACE = 'cloud'

export interface SandboxProvider {
  id: string
  name: string
  sizes: readonly CloudMachineSize[]
  state: 'connected' | 'at-capacity' | 'not-configured' | 'unavailable'
  reason?: string
}

/** Intersect the workspace preference with configured providers. New ones follow in operator order. */
export function orderedProviders<T extends { id: string }>(
  configured: readonly T[],
  preference?: readonly string[],
): readonly T[] {
  if (!preference?.length) return configured
  const remaining = new Map(configured.map((provider) => [provider.id, provider]))
  const ordered: T[] = []
  for (const id of preference) {
    const provider = remaining.get(id)
    if (provider) ordered.push(provider)
    remaining.delete(id)
  }
  return ordered.concat([...remaining.values()])
}

/** What may be said with {@link CLOUD_PLACE}. Absent fields take the defaults. */
export const CloudPlace = z.object({
  sandbox: SandboxChoice.optional(),
  size: CloudMachineSize.optional(),
  /** A sandbox provider's id; absent: the control plane places it. */
  provider: z.string().min(1).max(64).optional(),
})
export type CloudPlace = z.infer<typeof CloudPlace>

/** The size a sandbox gets when nobody chose one. */
export const DEFAULT_CLOUD_SIZE: CloudMachineSize = 'medium'

/**
 * THE AGENTS OF THE SANDBOX IMAGE, by harness kind. The image recipe installs this list
 * (podium-cloud `sandbox-image/provision.sh`), and a sandbox whose daemon has not reported yet is
 * judged by it (`harnessRejection`): it has no inventory of its own.
 */
export const SANDBOX_IMAGE_HARNESSES = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'grok',
  'cursor',
  'antigravity',
] as const satisfies readonly HarnessAgent[]

export const DEFAULT_CLOUD_SLEEP_AFTER_MINUTES = 10
export const CLOUD_SLEEP_SETTING = 'cloud.sleepAfterMinutes'
export const CloudSleepAfterMinutes = z.union([z.literal(0), z.number().int().min(5).max(240)])

/** A machine of the workspace, or the cloud. */
export const PlacementField = z.union([z.literal(CLOUD_PLACE), MachineIdField])
export type Placement = z.infer<typeof PlacementField>

/** `sandbox`: made by a start. `machine`: a member's own long-lived cloud machine. */
export const CloudMachinePurpose = z.enum(['sandbox', 'machine'])
export type CloudMachinePurpose = z.infer<typeof CloudMachinePurpose>

export const CloudMachinePowerDesired = z.enum(['awake', 'asleep', 'deleted'])
export type CloudMachinePowerDesired = z.infer<typeof CloudMachinePowerDesired>

/** `restoring` is set by the restore paths of the backup, placement and repair tasks. */
export const CloudMachinePowerObserved = z.enum([
  'provisioning',
  'awake',
  'sleeping',
  'asleep',
  'waking',
  'restoring',
  'failed',
  'deleting',
  'deleted',
])
export type CloudMachinePowerObserved = z.infer<typeof CloudMachinePowerObserved>

// A queued start has no provider operation in flight. Its job checks again
// against the current plan. A provider can be full below the plan limit.
export const CloudCapacityWait = z.object({
  kind: z.enum(['create', 'wake']),
  reason: z.enum(['pending', 'turn', 'limit', 'provider']),
  awake: z.number().int().nonnegative().optional(),
  limit: z.number().int().nonnegative().optional(),
})
export type CloudCapacityWait = z.infer<typeof CloudCapacityWait>

export const CloudMachineWire = z.object({
  machineId: MachineIdField,
  /** The task whose start made it, for display only; null for a member's own cloud machine. Who
   *  uses it is read from the tasks and sessions with its machine id. */
  madeForIssueId: IssueIdField.nullable(),
  purpose: CloudMachinePurpose,
  /** The provider that runs it, or the one asked for while it is not made yet; null: automatic. */
  provider: z.string().nullable(),
  size: CloudMachineSize,
  powerDesired: CloudMachinePowerDesired,
  powerObserved: CloudMachinePowerObserved,
  capacityWait: CloudCapacityWait.optional(),
  /** When `powerObserved` was last written (ISO). */
  observedAt: z.string(),
  /** A stable code (`no-enrollment`, `platform-lost`, `limit`, `control-plane`, …). */
  failureCode: z.string().nullable(),
  /** The sentence a person reads. */
  failureReason: z.string().nullable(),
  /** 0 keeps the sandbox awake while in use by an open task. */
  sleepAfterMinutes: z.number().int().nonnegative(),
  /** When its work was last saved in Podium (ISO); absent: never yet. */
  savedAt: z.string().optional(),
  /** After deletion, whether the last save covers the final work. On its replacement,
   *  `restored` identifies the save put back when the new sandbox was made. */
  savedWork: z.enum(['held', 'previous', 'restored']).optional(),
  /** What the last save could not hold, as a person reads it: files left out, a branch too large. */
  saveProblem: z.string().optional(),
  /** When it is deleted by itself unless somebody uses it before (ISO). Its work is saved first.
   *  Shown in the last {@link SANDBOX_DELETE_SHOWN_DAYS} days. */
  deleteAt: z.string().optional(),
  /** It takes over from a deleted sandbox, whose saved work is being put into it. */
  returning: z.literal(true).optional(),
  createdByUserId: UserIdField,
  createdAt: z.string(),
})
export type CloudMachineWire = z.infer<typeof CloudMachineWire>

/** A sandbox nobody uses is deleted after this long (docs/design/cloud-sandboxes.md 3.10). */
export const SANDBOX_UNUSED_DAYS = 3
/** One that sleeps is deleted after this long, used or not. */
export const SANDBOX_ASLEEP_DAYS = 14
export const SANDBOX_DELETE_SHOWN_DAYS = 3

/** The date a person sees on a sandbox about to be deleted; undefined: not yet, or never. */
export function sandboxDeleteShown(
  cloud: Pick<CloudMachineWire, 'deleteAt'> | null | undefined,
  now: number,
): string | undefined {
  const at = cloud?.deleteAt
  if (!at || Date.parse(at) - now > SANDBOX_DELETE_SHOWN_DAYS * 86_400_000) return undefined
  return at
}

/** What a person should know of a sandbox's saved work and its end, in one line each. */
export function sandboxNotices(cloud: CloudMachineWire, now: number): string[] {
  const at = sandboxDeleteShown(cloud, now)
  const day = at && new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
  return [
    ...(cloud.failureCode === 'save-failed' && cloud.failureReason ? [cloud.failureReason] : []),
    ...(cloud.saveProblem && cloud.saveProblem !== cloud.failureReason ? [cloud.saveProblem] : []),
    ...(day ? [`Deleted on ${day} unless it is used. Its work stays saved.`] : []),
  ]
}

/** Read by machine and session views. A live daemon wins over a late provider observation. */
export function cloudSleepState(
  cloud: Pick<CloudMachineWire, 'powerDesired' | 'powerObserved'> | null | undefined,
  online: boolean | undefined,
): 'sleeping' | 'asleep' | 'waking' | undefined {
  if (!cloud || online || cloud.powerObserved === 'failed') return
  // Still somebody's machine: its work is saved, and the next use brings it back (POD-9333).
  if (cloud.powerObserved === 'deleted') return 'asleep'
  if (cloud.powerDesired === 'deleted') return
  if (cloud.powerDesired === 'asleep')
    return cloud.powerObserved === 'asleep' ? 'asleep' : 'sleeping'
  if (['sleeping', 'asleep', 'waking'].includes(cloud.powerObserved)) return 'waking'
}
