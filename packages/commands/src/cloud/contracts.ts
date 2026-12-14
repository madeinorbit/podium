/**
 * THE CLOUD CONTRACTS — the cloud machine commands `cloud.createMachine · cloud.sleep ·
 * cloud.wake · cloud.delete` (POD-8516, on `sync.submit`), and the old per-session
 * `cloud.createAgent · cloud.moveSession` (the plain path, until POD-8586 removes them).
 *
 * A cloud machine is a machine of the workspace that the cloud racks: its rows are Podium's, and
 * a background job asks the control plane to create, sleep, wake or delete it
 * (docs/design/cloud-machines.md 5.4 and 5.5). `capabilities` stays a query.
 *
 * ---------------------------------------------------------------------------
 * CLASSIFICATION: `owned-compute`, AND THE LINT AGREES BY CONSTRUCTION
 * ---------------------------------------------------------------------------
 *
 * ADR 9 D3 rule 3 — facts about a machine inherit the machine's scoping — and a
 * cloud runtime IS a machine, differing from a registered one only in who racks
 * it. `classificationErrors` requires `resource: 'machine'` for this class, which
 * is the correct row gate: there is nothing else for a runtime's grants to hang
 * on.
 *
 * ---------------------------------------------------------------------------
 * TWO VERBS, AND THE SPLIT IS THE ONE JUDGEMENT IN THIS FILE
 * ---------------------------------------------------------------------------
 *
 * `createAgent`, `sleep`, `wake` and `delete` are `manage`: they provision, stop
 * or destroy compute and decide what it costs. `createMachine` is a member's
 * `write`, the authority of adding a machine to one's own custody (design 5.4). `moveSession` is `use` — it places an EXISTING session
 * onto compute, which is the same code-execution boundary a spawn crosses
 * (readiness §3.1.4 M2), and grading it `manage` would mean a member who may run
 * work on a tenant could not relocate their own session onto it.
 *
 * The distinction is not cosmetic: it is the difference between "may spend this
 * tenant's budget" and "may run there". A single grade would have collapsed them
 * and forced one of the two to be wrong.
 *
 * ---------------------------------------------------------------------------
 * ONLINE-ONLY, ALL SIX — D18.3 IS UNARGUABLE HERE
 * ---------------------------------------------------------------------------
 *
 * ADR 3 Amendment 1 D18.3: a command that executes on owned compute may not be
 * queued and replayed after the world has moved. For provisioning the failure is
 * expensive rather than merely wrong — a queued `createMachine` drained after a
 * reconnect bills for a machine nobody is waiting for, and a queued `wake`
 * replayed after the member moved on restarts billing.
 *
 * ---------------------------------------------------------------------------
 * NO INPUT NAMES A TENANT (ADR 13, POD-7310)
 * ---------------------------------------------------------------------------
 *
 * The tenant a runtime belongs to is the workspace the server bound the request
 * to (`ctx.boundWorkspace`, from the edge), never a field the client sends. Every
 * input below is a plain (stripping) `z.object`: the `tenantId` an older client
 * still sends is an unknown key, the parse drops it, and it never reaches the
 * handler. The command then acts on the caller's own bound workspace. A runtime
 * id the caller names is checked against the bound workspace before the provider
 * is asked to act on it (`CloudService`).
 */

import { CLOUD_HARNESS_KINDS, IssueIdField, MachineIdField, SessionIdField } from '@podium/model'
import { z } from 'zod'
import type {
  AttributionPolicy,
  CommandContract,
  DeliveryPolicy,
  ErrorConsistency,
  RedactionPolicy,
  TransportTag,
  VisibilityClass,
} from '../contract'

/** `trpc` alone: the web cloud panel is the only caller. No CLI verb and no MCP
 *  tool names any of these; measured rather than assumed. The cloud machine commands are sent
 *  through `sync.submit`, which is served on tRPC too. */
const SERVED_ON: readonly TransportTag[] = ['trpc']

const CLOUD_VISIBILITY: VisibilityClass = 'owned-compute'

const CLOUD_DELIVERY: DeliveryPolicy = {
  class: 'online-only',
  outboxReconciliation:
    'NEVER queued (ADR 3 Amendment 1 D18.3). These provision, destroy and place work on hosted ' +
    'compute, and a replay after the world moved is expensive rather than merely wrong: a drained ' +
    '`createAgent` bills for a runtime nobody awaits, and ' +
    'a drained `moveSession` would lift a session whose local state has since changed. ADR 3 D4 ' +
    'rule 4 also applies — the relay’s durable agent queue is a delivery mechanism for an ' +
    'already-authorized ONLINE command, never an Outbox offline class.',
  applyTimeReauthorization:
    'Re-authorized at every apply against the delegation resolved LIVE (ADR 9 D5 A1), never a ' +
    'capability frozen at spawn: losing the tenant grant between call and apply denies the command. ' +
    'The provider is also consulted per call — a tenant whose plan no longer permits a size is ' +
    'refused by the provider rather than by a cached answer.',
}

const CLOUD_REDACTION: RedactionPolicy = {
  reviewed: true,
  inputPaths: [],
  outputPaths: [],
  note:
    'No credential crosses this surface, and the candidates were named rather than waved past. ' +
    'No input names a tenant: the server sends the bound workspace as the provider’s tenant. The repo descriptor is ' +
    'owner/name on a PUBLIC forge coordinate — no token, no clone URL with credentials in it; the ' +
    'provider holds its own forge credential and this command never carries one. `purpose` and ' +
    '`displayName` are human labels. The RESULT is a runtime descriptor (id, status, size) and ' +
    'carries no connection secret back, which is why `outputPaths` is empty rather than unexamined.',
}

const CLOUD_ATTRIBUTION: AttributionPolicy = {
  actor: 'from-capability',
  onBehalfOf: 'from-delegation',
  wirePlacement: 'separate-field',
  reservedWireKeys: ['actor', 'onBehalfOf'],
  rationale:
    'Both halves from the transport principal, never from payload. These commands SPEND MONEY and ' +
    'start compute, so "who asked" is the accountability record that matters most in the whole ' +
    'command plane — and the tenant is a routing address (the bound workspace), which Amendment 1 ' +
    'D17 forbids doubling as the record. An agent provisioning on its human’s behalf must be distinguishable from the human.',
}

/**
 * readiness §3.1.4 M5 over Amendment 1 D20.2, the machine carve-out, for the same
 * reason it applies to every other owned-compute family: "you may not use this
 * tenant" and "this runtime is gone" demand different actions from the caller,
 * and collapsing them makes hosted compute unusable. The shipped surface already
 * behaves this way — an unconfigured provider raises
 * `CloudRuntimeUnavailableError` and surfaces as PRECONDITION_FAILED, which is a
 * different refusal from a denied grant.
 */
const CLOUD_ERRORS: ErrorConsistency = {
  callerSuppliedTargetId: true,
  invisibleFailsAs: 'nonexistent',
  distinguishesUnauthorizedFromUnreachable: true,
  note:
    'M5 wins at the machine boundary: an unavailable or unconfigured provider fails ' +
    'PRECONDITION_FAILED while a denied tenant grant fails as a refusal, because "not yours" and ' +
    '"not there" need different responses. D20.2 still governs inside a tenant the caller may ' +
    'already use — an unknown runtime id and one belonging to another tenant fail alike, so the id ' +
    'space cannot be iterated to enumerate someone else’s runtimes.',
}

const CREATES_A_RUNTIME = {
  creates: ['cloud-runtime'],
  owner: 'on-behalf-of-human',
  visibility: CLOUD_VISIBILITY,
  inheritanceOnCreate: 'parent',
  note:
    'A new runtime inherits the TENANT it was provisioned in (ADR 9 D3 rule 3), which is what ' +
    '`inheritanceOnCreate: "parent"` records — the `owner` field admits one literal and cannot ' +
    'express an inherits-from-tenant rule, so the inheritance column carries it. Nobody gains or ' +
    'loses sight of a runtime by creating one; the tenant already decided who can see it.',
} as const

const CREATES_NOTHING = {
  creates: [],
  note: 'Acts on a runtime that already exists. Mints no entity and moves no ownership.',
} as const

// ---------------------------------------------------------------------------
// Shared input pieces — the SAME objects the shipped surface validated with
// ---------------------------------------------------------------------------

export const cloudRepoInput = z.object({
  provider: z.literal('github'),
  owner: z.string().min(1).max(4096),
  name: z.string().min(1).max(4096),
  ref: z.string().min(1).max(4096).optional(),
})

export const cloudRuntimeSizeInput = z.enum(['small', 'medium', 'large'])

export const cloudSourceSessionInput = z.object({
  sessionId: z.string().min(1).max(4096).pipe(SessionIdField),
  // Cloud-movable harnesses, derived from the model slice (POD-4737) — the
  // same membership CloudAgentKind reads, so the contract and the gate can
  // never disagree about which harnesses move to a cloud runtime.
  agent: z.enum(CLOUD_HARNESS_KINDS),
  resumeRef: z.string().min(1).max(4096).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  machineId: z.string().min(1).max(4096).pipe(MachineIdField).optional(),
})

// ---------------------------------------------------------------------------
// The cloud machine commands (POD-8516): rows and a job, on the sync write entry point
// ---------------------------------------------------------------------------

/**
 * THE FOUR CLOUD MACHINE COMMANDS ARE ROW WRITES (POD-8516; design record
 * docs/design/cloud-machines.md 5.4). Each writes the workspace's rows and schedules a background
 * job in one unit of work on `sync.submit`; none calls the control plane while the caller waits.
 * They differ from `createAgent` and `moveSession` above all in that: those still provision in the
 * request, on the plain path, until POD-8586 removes them.
 */
const CLOUD_MACHINE_DELIVERY: DeliveryPolicy = {
  class: 'online-only',
  outboxReconciliation:
    'NEVER queued (ADR 3 Amendment 1 D18.3): each decides what billed compute exists or runs. A ' +
    'drained `createMachine` would make a machine nobody awaits, and a drained `wake` would start ' +
    'billing after the member has moved on. The write itself is recorded, so a repeat of one ' +
    '`mutationId` answers the first result.',
  applyTimeReauthorization:
    'Re-authorized at apply: the member floor and the account’s role now, then `manage` on the ' +
    'named machine from the stored grants and custody. The plan is read again at apply, and the ' +
    'machine limit compared under the workspace write lock.',
}

const CLOUD_MACHINE_REDACTION: RedactionPolicy = {
  reviewed: true,
  inputPaths: [],
  outputPaths: [],
  note:
    'No credential crosses these commands: the input is a machine name, a size or a machine id, ' +
    'and the result is a machine id and a generation. The control plane’s references are never ' +
    'answered.',
}

/** A cloud machine of this workspace, named by its machine id. */
export const cloudMachineIdInput = z.object({
  machineId: z.string().min(1).max(512).pipe(MachineIdField),
})

export const cloudCreateMachineInput = z.object({
  name: z.string().trim().min(1).max(200),
  size: cloudRuntimeSizeInput,
})

export const cloudCreateMachineContract = {
  name: 'cloud.createMachine',
  version: 2,
  visibility: CLOUD_VISIBILITY,
  input: cloudCreateMachineInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    confirmation: 'none',
    rationale:
      'The same authority as adding a machine (design 5.4): any signed-in member, for their own ' +
      'custody, never an agent. The machine is the caller’s, counts against the plan’s machine ' +
      'limit, and is created by a background job; the command writes the rows only. No ' +
      'confirmation: the client asks before it sends, and a machine nobody wants is deleted ' +
      'with `cloud.delete`.',
    machineVerb: 'manage',
  },
  exposure: SERVED_ON,
  delivery: CLOUD_MACHINE_DELIVERY,
  redaction: CLOUD_MACHINE_REDACTION,
  ownership: {
    creates: ['machine'],
    owner: 'on-behalf-of-human',
    visibility: CLOUD_VISIBILITY,
    inheritanceOnCreate: 'parent',
    note:
      'A pending machine of the workspace, owned and held by the member who asked (an agent ' +
      'never creates one). Its cloud row names the same member as its creator.',
  },
  attribution: CLOUD_ATTRIBUTION,
  errorConsistency: CLOUD_ERRORS,
  conflict: 'cmd',
  conflictRule:
    'One machine per command: a repeat of the same mutationId answers the first machine id; the background create job calls the control plane with an idempotency key, so a job that runs twice makes one runtime',
} as const satisfies CommandContract<typeof cloudCreateMachineInput>

/** A power command's policy: `manage` on the named cloud machine. */
const powerPolicy = (rationale: string, confirmation: 'none' | 'confirm') =>
  ({
    // A write on the machine row's state, as the fleet's machine writes are; the machine's
    // `manage` verb is the target check's (a member may not `manage` by role).
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    confirmation,
    rationale,
    machineVerb: 'manage',
  }) as const

const powerContract = <N extends string>(
  name: N,
  policy: ReturnType<typeof powerPolicy>,
  conflictRule: string,
) =>
  ({
    name,
    version: 1,
    visibility: CLOUD_VISIBILITY,
    input: cloudMachineIdInput,
    policy,
    exposure: SERVED_ON,
    delivery: CLOUD_MACHINE_DELIVERY,
    redaction: CLOUD_MACHINE_REDACTION,
    ownership: CREATES_NOTHING,
    attribution: CLOUD_ATTRIBUTION,
    errorConsistency: CLOUD_ERRORS,
    conflict: 'cmd',
    conflictRule,
  }) as const satisfies CommandContract<typeof cloudMachineIdInput>

export const cloudSleepContract = powerContract(
  'cloud.sleep',
  powerPolicy(
    'Puts a cloud machine to sleep: its disk is kept, what runs on it stops, and billing for ' +
      'compute stops. `manage` on the machine, which its owner and an admin hold (design 5.4).',
    'confirm',
  ),
  'The latest wish wins: a new generation, and the pending wake of an older one does nothing',
)

export const cloudWakeContract = powerContract(
  'cloud.wake',
  powerPolicy(
    'Wakes a sleeping cloud machine, which restarts billing: `manage` on the machine, and the ' +
      'plan must offer cloud machines. No confirmation: waking loses nothing.',
    'none',
  ),
  'The latest wish wins: a new generation, and the pending sleep of an older one does nothing',
)

export const cloudDeleteContract = powerContract(
  'cloud.delete',
  powerPolicy(
    'Deletes a cloud machine and its disk, then removes the machine from the workspace as ' +
      'Remove machine does. `manage` on the machine; confirmed, since nothing on it survives.',
    'confirm',
  ),
  'Final: once asked, sleep and wake are refused, and a second delete answers the first',
)

/** The cloud machine commands on the sync write entry point, by wire name. */
export const CLOUD_MACHINE_SYNC_COMMANDS = [
  'cloud.createMachine',
  'cloud.sleep',
  'cloud.wake',
  'cloud.delete',
] as const

// ---------------------------------------------------------------------------
// cloud.createAgent
// ---------------------------------------------------------------------------

export const cloudCreateAgentInput = z.object({
  displayName: z.string().min(1).max(4096),
  size: cloudRuntimeSizeInput.optional(),
  repo: cloudRepoInput,
  issueId: IssueIdField.optional(),
  purpose: z
    .string()
    .max(256 * 1024)
    .optional(),
  sourceSession: cloudSourceSessionInput.optional(),
})

export const cloudCreateAgentContract = {
  name: 'cloud.createAgent',
  version: 1,
  visibility: CLOUD_VISIBILITY,
  input: cloudCreateAgentInput,
  policy: {
    action: 'manage',
    roleFloor: 'admin',
    resource: 'machine',
    confirmation: 'confirm',
    rationale:
      'Provisions a billed cloud agent in the request, an admin act. `repo` is REQUIRED: an ' +
      'agent exists to work on a checkout. Removed with the per-session surface by POD-8586. ' +
      'Note the surface this ' +
      'shares with `moveSession`: `sourceSession` lets a caller seed a new runtime from an existing ' +
      'session WITHOUT hibernating the local one, which is why `moveSession` is a separate command ' +
      'rather than a flag — the two differ in what happens to the session you already have.',
    machineVerb: 'manage',
  },
  exposure: SERVED_ON,
  delivery: CLOUD_DELIVERY,
  redaction: CLOUD_REDACTION,
  ownership: CREATES_A_RUNTIME,
  attribution: CLOUD_ATTRIBUTION,
  errorConsistency: CLOUD_ERRORS,
  conflict: 'cmd',
  conflictRule: 'The provider call is the commit point and a retry adopts rather than duplicates',
} as const satisfies CommandContract<typeof cloudCreateAgentInput>

// ---------------------------------------------------------------------------
// cloud.moveSession
// ---------------------------------------------------------------------------

export const cloudMoveSessionInput = z.object({
  sessionId: z.string().min(1).max(4096).pipe(SessionIdField),
  size: cloudRuntimeSizeInput.optional(),
  repo: cloudRepoInput.optional(),
  hibernateLocal: z.boolean().optional(),
})

/**
 * THE ONE COMMAND HERE THAT WRITES SOMETHING OTHER THAN A RUNTIME, and it is why
 * this contract is not a copy of `createAgent`'s.
 *
 * With `hibernateLocal`, it parks the LOCAL session — a `personal` write on a
 * session row — in addition to provisioning. The visibility class stays
 * `owned-compute` because that is the state the command is ABOUT and the class
 * the gate hangs on, but the local hibernate is a real second effect and the
 * handler orders it deliberately: the runtime is created FIRST and the local
 * session parked only after it succeeds, so a provisioning failure never leaves
 * the user with a hibernated session and nowhere for it to have gone.
 */
export const cloudMoveSessionContract = {
  name: 'cloud.moveSession',
  version: 1,
  visibility: CLOUD_VISIBILITY,
  input: cloudMoveSessionInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    confirmation: 'none',
    rationale:
      '`use` AND `member`, where the other four are `manage`/`admin`, and this is the judgement the ' +
      'file header sets out. Moving a session PLACES EXISTING WORK on compute — the same ' +
      'code-execution boundary a spawn crosses (readiness §3.1.4 M2) — rather than deciding what ' +
      'hardware exists. Grading it `manage` would mean a member who may run work on a tenant could ' +
      'not relocate their own session onto it, which is the difference between "may spend this ' +
      'tenant’s budget" and "may run there". `write` rather than `manage` for the same reason, and ' +
      'because with `hibernateLocal` it writes the caller’s own session row. No confirmation: the ' +
      'local session is HIBERNATED rather than killed, and the handler refuses outright when it ' +
      'cannot be parked safely — the guard is a precondition, not a dialog.',
    machineVerb: 'use',
  },
  exposure: SERVED_ON,
  delivery: CLOUD_DELIVERY,
  redaction: CLOUD_REDACTION,
  ownership: CREATES_A_RUNTIME,
  attribution: CLOUD_ATTRIBUTION,
  errorConsistency: CLOUD_ERRORS,
  conflict: 'cmd',
  conflictRule:
    'Relocates a session to another machine; a move racing a second move is refused rather than applied twice, since a session has exactly one placement',
} as const satisfies CommandContract<typeof cloudMoveSessionInput>

/** The commands still on the plain path, until POD-8586 removes them. */
export const CLOUD_CONTRACTS = {
  createAgent: cloudCreateAgentContract,
  moveSession: cloudMoveSessionContract,
} as const

export type CloudContractName = keyof typeof CLOUD_CONTRACTS

export const CLOUD_CONTRACT_NAMES = Object.keys(CLOUD_CONTRACTS).sort() as CloudContractName[]

/** The cloud machine commands (POD-8516), on `sync.submit`. */
export const CLOUD_MACHINE_CONTRACTS = {
  createMachine: cloudCreateMachineContract,
  sleep: cloudSleepContract,
  wake: cloudWakeContract,
  delete: cloudDeleteContract,
} as const
