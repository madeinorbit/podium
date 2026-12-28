/**
 * "A MACHINE, OR THE CLOUD" (docs/design/cloud-sandboxes.md 3.1 to 3.3): what a caller may say
 * where a machine is chosen, how it reads, and what a person sees while a sandbox starts. Pure, for
 * the server, the CLI, the assistant tools and every client app.
 */
import {
  CLOUD_MACHINE_SIZES,
  CLOUD_PLACE,
  type CloudMachineSize,
  type CloudMachineWire,
  CloudPlace,
  type Placement,
  SANDBOX_COMFORTABLE_AGENTS,
  type SandboxChoice,
} from '../entities/cloud-machine'
import type { MachineId } from '../ids/brands'

/** A choice of place, read. `automatic`: the pin was cleared. */
export type ReadPlacement =
  | { readonly kind: 'machine'; readonly machineId: MachineId }
  | { readonly kind: 'cloud'; readonly place: CloudPlace }
  | { readonly kind: 'automatic' }

/** The refusal of a machine named together with cloud options. */
export const CLOUD_OPTIONS_WITH_MACHINE =
  'A sandbox, its size and its provider can be chosen only with the cloud, not with a machine.'

/**
 * The one reading of the two fields a command carries: `machineId` (a machine's id or `cloud`)
 * and `cloud` (which sandbox, its size, its provider). Undefined: nothing was said. Options without
 * a machine mean the cloud. Throws {@link CLOUD_OPTIONS_WITH_MACHINE} for options with a machine.
 */
export function readPlacement(input: {
  readonly machineId?: Placement | null | undefined
  readonly cloud?: CloudPlace | undefined
}): ReadPlacement | undefined {
  const { machineId, cloud } = input
  if (machineId === CLOUD_PLACE || (machineId === undefined && cloud !== undefined)) {
    return { kind: 'cloud', place: cloud ?? {} }
  }
  if (cloud !== undefined) throw new Error(CLOUD_OPTIONS_WITH_MACHINE)
  if (machineId === undefined) return undefined
  return machineId === null ? { kind: 'automatic' } : { kind: 'machine', machineId }
}

/** What an issue's record says of its place: the pin and the wish, one of them at most. */
export function placeFields(input: Parameters<typeof readPlacement>[0]): {
  machineId?: MachineId | null
  cloudPlace?: CloudPlace | null
} {
  const place = readPlacement(input)
  switch (place?.kind) {
    case undefined:
      return {}
    case 'cloud':
      return { machineId: null, cloudPlace: place.place }
    case 'machine':
      return { machineId: place.machineId, cloudPlace: null }
    case 'automatic':
      return { machineId: null, cloudPlace: null }
  }
}

/**
 * The cloud options of a command line: `--machine cloud [--sandbox task|own|parent|<id>]
 * [--size small|medium|large] [--provider <id>]`. Undefined: it does not name the cloud. Throws,
 * in words for the person, for options without the cloud and for values that are none.
 */
export function cloudPlaceFromFlags(flags: {
  readonly machine?: unknown
  readonly sandbox?: unknown
  readonly size?: unknown
  readonly provider?: unknown
}): CloudPlace | undefined {
  const { machine, sandbox, size, provider } = flags
  const said = { sandbox, size, provider }
  const options = Object.entries(said).filter(([, value]) => value !== undefined)
  if (machine !== CLOUD_PLACE) {
    if (options.length === 0) return undefined
    throw new Error(`--${options[0]?.[0]} goes with --machine cloud`)
  }
  const parsed = CloudPlace.safeParse(Object.fromEntries(options))
  if (parsed.success) return parsed.data
  const field = parsed.error.issues[0]?.path[0]
  throw new Error(
    field === 'size'
      ? `--size is one of ${CLOUD_MACHINE_SIZES.join(', ')}`
      : `--${String(field)} is not valid`,
  )
}

/**
 * Which sandbox a start in the cloud uses, first answer wins (design 3.1): the start itself, the
 * task, the nearest parent task that says it for its sub-tasks, the member's default, `task`.
 */
export function resolveSandboxChoice(from: {
  readonly start?: SandboxChoice | undefined
  readonly task?: SandboxChoice | undefined
  readonly parents?: SandboxChoice | undefined
  readonly member?: SandboxChoice | undefined
}): SandboxChoice {
  return from.start ?? from.task ?? from.parents ?? from.member ?? 'task'
}

/**
 * What a person reads when `agents` agents, the new one counted, are more than a sandbox of `size`
 * runs well; undefined while there is room.
 */
export function sandboxCrowdedText(size: CloudMachineSize, agents: number): string | undefined {
  if (agents <= SANDBOX_COMFORTABLE_AGENTS[size]) return undefined
  return `${agents} agents now share a ${size} sandbox, which is slow for more than ${SANDBOX_COMFORTABLE_AGENTS[size]}. Give the next one its own sandbox, or start the task in a larger one`
}

// ---------------------------------------------------------------------------
// What a person sees while a sandbox starts (design 3.3)
// ---------------------------------------------------------------------------

export type SandboxStartStep = 'sandbox' | 'connecting' | 'code' | 'setup' | 'signing-in' | 'agent'

export interface SandboxStartFacts {
  readonly cloud: Pick<
    CloudMachineWire,
    'powerDesired' | 'powerObserved' | 'failureReason' | 'observedAt' | 'createdAt'
  >
  /** The sandbox's daemon is online. */
  readonly online: boolean
  /** The session's start waits for its repository's clone or its branch (`startWaitsOn` is set). */
  readonly codeOpen: boolean
  readonly setupOpen?: boolean
  /** A copy of a login this session needs has not ended. */
  readonly loginOpen: boolean
  /** The session's first run has not reported (`starting`). */
  readonly runOpen: boolean
  /** The session's own start failure, in the server's words. */
  readonly startFailure?: string | undefined
}

export interface SandboxStartProgress {
  /** The step that runs now, or that failed; undefined: the agent runs. */
  readonly step?: SandboxStartStep
  /** The steps before it, in order. */
  readonly done: readonly SandboxStartStep[]
  /** Why `step` failed, in one sentence. */
  readonly failure?: string
}

const STEPS: readonly SandboxStartStep[] = [
  'sandbox',
  'connecting',
  'code',
  'setup',
  'signing-in',
  'agent',
]

const at = (step: SandboxStartStep, failure?: string): SandboxStartProgress => ({
  step,
  done: STEPS.slice(0, STEPS.indexOf(step)),
  ...(failure === undefined ? {} : { failure }),
})

/**
 * The step of a start in a sandbox, from the synced rows alone. An online daemon wins over a power
 * state whose report was lost. A sandbox that sleeps by itself is no start: ask only for a session
 * whose run is open or failed.
 */
export function sandboxStartProgress(facts: SandboxStartFacts): SandboxStartProgress {
  const { cloud } = facts
  if (!facts.online) {
    if (cloud.powerObserved === 'failed') {
      return at('sandbox', cloud.failureReason ?? 'The sandbox could not be started.')
    }
    if (cloud.powerObserved !== 'awake') return at('sandbox', facts.startFailure)
    if (facts.startFailure === undefined) return at('connecting')
  }
  if (facts.codeOpen) return at('code')
  if (facts.setupOpen) return at('setup')
  if (facts.loginOpen) return at('signing-in')
  if (facts.startFailure !== undefined) return at('agent', facts.startFailure)
  if (facts.runOpen) return at('agent')
  return { done: STEPS }
}

/** What each step is called. `agent` is the harness's display name. */
export function sandboxStepLabel(step: SandboxStartStep, agent: string): string {
  switch (step) {
    case 'sandbox':
      return 'Starting sandbox'
    case 'connecting':
      return 'Connecting'
    case 'code':
      return 'Getting the code'
    case 'setup':
      return 'Setting up'
    case 'signing-in':
      return 'Signing in'
    case 'agent':
      return `Starting ${agent}`
  }
}
