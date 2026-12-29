/**
 * THE CLOUD CONTRACTS — the cloud machine commands `cloud.createMachine · cloud.sleep ·
 * cloud.wake · cloud.delete · cloud.retry` (POD-8516, POD-9344, on `sync.submit`).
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
 * ONLINE-ONLY, ALL OF THEM — D18.3 IS UNARGUABLE HERE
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
 * handler. The command then acts on the caller's own bound workspace. A machine
 * id the caller names is checked against that workspace before rows and a job
 * are written (`CloudMachineService`).
 */

import { CloudSleepAfterMinutes, MachineIdField, SessionIdField } from '@podium/model'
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

const CREATES_NOTHING = {
  creates: [],
  note: 'Acts on a runtime that already exists. Mints no entity and moves no ownership.',
} as const

// ---------------------------------------------------------------------------
// Shared input pieces — the SAME objects the shipped surface validated with
// ---------------------------------------------------------------------------

export const cloudRuntimeSizeInput = z.enum(['small', 'medium', 'large'])

// ---------------------------------------------------------------------------
// The cloud machine commands (POD-8516): rows and a job, on the sync write entry point
// ---------------------------------------------------------------------------

/**
 * THE CLOUD MACHINE COMMANDS ARE ROW WRITES (POD-8516; design record
 * docs/design/cloud-machines.md 5.4). Each writes the workspace's rows and schedules a background
 * job in one unit of work on `sync.submit`; none calls the control plane while the caller waits.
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

export const cloudSetSleepAfterContract = {
  ...powerContract(
    'cloud.setSleepAfter',
    powerPolicy('Changing the idle timeout needs manage on this machine.', 'none'),
    'The last setting wins. The daemon discards an older revision.',
  ),
  input: cloudMachineIdInput.extend({ sleepAfterMinutes: CloudSleepAfterMinutes }),
}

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

export const cloudDeleteContract = {
  ...powerContract(
    'cloud.delete',
    powerPolicy(
      'Deletes a cloud machine and its disk, then removes the machine from the workspace as ' +
        'Remove machine does. A sandbox first saves what no origin has (docs/design/' +
        'cloud-sandboxes.md 3.10); `withoutSaving` skips that. `manage` on the machine; confirmed.',
      'confirm',
    ),
    'Final: once asked, sleep and wake are refused, and a second delete answers the first',
  ),
  input: cloudMachineIdInput.extend({ withoutSaving: z.boolean().optional() }),
}

export const cloudCancelStartContract = {
  ...powerContract(
    'cloud.cancelStart',
    powerPolicy(
      'Withdraw a queued start with manage on this sandbox. A wake keeps the sleeping disk.',
      'none',
    ),
    'Only while still queued. Admission or another power request makes this cancellation stale.',
  ),
  input: cloudMachineIdInput.extend({ sessionId: SessionIdField.optional() }),
}

export const cloudRetryContract = powerContract(
  'cloud.retry',
  powerPolicy(
    'Asks for a failed cloud machine again, under the same machine id: a sandbox that never ran is ' +
      'made again and the starts that waited for it start again; one that ran before is woken ' +
      '(docs/design/cloud-sandboxes.md 4). `manage` on the machine; no confirmation, as for wake.',
    'none',
  ),
  'One retry per failure: a machine that has not failed refuses, so a second one finds nothing to do',
)

/** The cloud machine commands on the sync write entry point, by wire name. */
export const CLOUD_MACHINE_SYNC_COMMANDS = [
  'cloud.createMachine',
  'cloud.sleep',
  'cloud.wake',
  'cloud.delete',
  'cloud.retry',
  'cloud.cancelStart',
  'cloud.setSleepAfter',
] as const

/** The cloud machine commands (POD-8516), on `sync.submit`. */
export const CLOUD_MACHINE_CONTRACTS = {
  createMachine: cloudCreateMachineContract,
  sleep: cloudSleepContract,
  wake: cloudWakeContract,
  delete: cloudDeleteContract,
  retry: cloudRetryContract,
  cancelStart: cloudCancelStartContract,
  setSleepAfter: cloudSetSleepAfterContract,
} as const
