/**
 * THE CLOUD QUERIES. A cloud machine's state is its synced `cloudMachine` record
 * (POD-8516), so there is no runtime read.
 *
 * A table rather than read contracts: a `visibility` class describes what a
 * command WRITES and a read writes nothing.
 */

import type { TransportTag } from '@podium/commands'
import { MachineIdField } from '@podium/model'
import { z } from 'zod'
import type { CloudService } from './service'

const SERVED_ON: readonly TransportTag[] = ['trpc']

export interface CloudQuery<I extends z.ZodTypeAny, Out> {
  readonly input: I
  readonly exposure: readonly TransportTag[]
  readonly run: (service: CloudService, input: z.infer<I>) => Out
}

const query = <I extends z.ZodTypeAny, Out>(
  input: I,
  run: (service: CloudService, input: z.infer<I>) => Out,
): CloudQuery<I, Out> => ({ input, exposure: SERVED_ON, run })

const noInput = z.object({}).passthrough().optional()

export const CLOUD_QUERIES = {
  projectEnvironment: query(z.object({ repoId: z.string().min(1).max(4096) }), (service, input) =>
    service.projectEnvironment(input.repoId),
  ),
  projectLog: query(z.object({ sessionId: z.string().min(1).max(512) }), (service, input) =>
    service.projectLog(input.sessionId),
  ),
  /** Whether this workspace may have cloud machines (POD-8516): a control plane is configured
   *  and the plan names them. Answers `enabled: false` rather than failing, which lets the UI hide
   *  the cloud surface instead of erroring in it. */
  capabilities: query(noInput, async (service) => await service.capabilities()),
  /** Who uses a sandbox and what in it is on no origin, for the question before a delete. */
  deletePreview: query(
    z.object({ machineId: MachineIdField }),
    async (service, { machineId }) => await service.deletePreview(machineId),
  ),
  agentSetup: query(noInput, async (service) => await service.agentSetup()),
  settings: query(noInput, async (service) => await service.settings()),
} as const

export type CloudQueryName = keyof typeof CLOUD_QUERIES
