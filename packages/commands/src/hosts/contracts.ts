/** Server-derived reclaim inventory; the memory read is a machine query. */
import { MachineIdField } from '@podium/model'
import { z } from 'zod'
import type { CommandContract } from '../contract'

/** No machine selects the workspace inventory and never measures paths on an implicit machine. */
export const hostsReclaimInventoryInput = z
  .object({ machineId: MachineIdField.optional() })
  .optional()

export const hostsReclaimInventoryContract = {
  name: 'hosts.reclaimInventory',
  version: 1,
  visibility: 'owned-compute',
  input: hostsReclaimInventoryInput,
  policy: {
    action: 'read',
    roleFloor: 'member',
    resource: 'machine',
    confirmation: 'none',
    machineVerb: 'use',
    rationale:
      'Reads registered checkout and issue facts and asks the named machine for a disk estimate. It writes nothing. Measuring paths on owned compute requires machine use.',
  },
  exposure: ['trpc'],
  delivery: {
    class: 'online-only',
    outboxReconciliation:
      'Never queued: a disk estimate describes the current checkout inventory, and replaying it later would answer a different question.',
    applyTimeReauthorization:
      'Checks the current machine grant for each call; roots and reclaim candidates are derived server-side.',
  },
  redaction: {
    reviewed: true,
    inputPaths: [],
    outputPaths: [],
    note: 'The output names registered checkout paths and unowned git worktrees on a machine the caller may use. Paths are derived server-side from repos and issues; callers supply only a machine id.',
  },
  ownership: { creates: [], note: 'Measures the selected machine and stores nothing.' },
  attribution: {
    actor: 'from-capability',
    onBehalfOf: 'from-delegation',
    wirePlacement: 'separate-field',
    reservedWireKeys: ['actor', 'onBehalfOf'],
    rationale:
      'The principal requesting compute and the delegation allowing it remain distinct even though the read persists nothing.',
  },
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: true,
    note: 'An inaccessible machine and a machine that cannot answer require different recovery. Access is checked before any machine read.',
  },
  conflict: 'n/a',
} as const satisfies CommandContract<typeof hostsReclaimInventoryInput>

export const HOST_CONTRACTS = { reclaimInventory: hostsReclaimInventoryContract } as const
export type HostContractName = keyof typeof HOST_CONTRACTS
export const HOST_CONTRACT_NAMES = Object.keys(HOST_CONTRACTS).sort() as HostContractName[]
