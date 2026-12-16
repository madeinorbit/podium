import {
  boundedArray,
  boundedRecord,
  DriverFamilyWire,
  ResumeRef,
  SessionIdField,
  WIRE_FRAME_LIST_MAX,
  WIRE_RECORD_KEYS_MAX,
} from '@podium/model'
import { z } from 'zod'
import { ContextObservation, SessionMetadataObservation } from './context-read'
import { PendingInteraction } from './runtime-interactions'
import { ProviderCursor } from './runtime-state'

/**
 * The live identity half of the identity triangle — WHO and WHERE the process
 * is. Re-added under the header's rule (no producer, no schema) because W5's
 * snapshot frame carries one and the daemon produces it.
 *
 * `process.key` is OPAQUE AND DRIVER-PRIVATE by contract: a podium-host label, a
 * scope unit name, a socket path. The wire carries it without interpreting it,
 * which is what lets one schema serve every family.
 */
export const SessionBinding = z.object({
  sessionId: z.string().min(1).pipe(SessionIdField),
  driver: z.string().min(1),
  family: DriverFamilyWire,
  harness: z.string().min(1),
  workdir: z.string(),
  /** NULLABLE, not optional: a harness that mints its resume ref lazily (Codex
   *  rollout files) genuinely has none yet, and `null` says so where an absent
   *  key would read as "not carried on this wire". */
  resume: ResumeRef.nullable(),
  principal: z.string().optional(),
  process: z.object({
    key: z.string().min(1),
    scopeUnit: z.string().optional(),
    pid: z.number().int().optional(),
  }),
  bindingVersion: z.number().int().nonnegative(),
})
export type SessionBinding = z.infer<typeof SessionBinding>

/**
 * OBSERVATION BOOTSTRAP: what the causal contract needs to resume WATCHING.
 *
 * Exactly one of these opens an event stream, and everything after it is a
 * cursor-fenced live delta. That is the property the whole `stream.live`
 * classification rests on, and this schema is what makes it invocable across the
 * wire.
 */
export const SessionSnapshot = z.object({
  binding: SessionBinding,
  /** The folded projection. An open record for the same directional reason
   *  `RuntimeEventBody.change` is: `AgentRuntimeState` is `@podium/model`'s and
   *  is re-narrowed at the driver contract boundary. */
  state: boundedRecord(z.string(), z.unknown(), WIRE_RECORD_KEYS_MAX),
  cursor: ProviderCursor,
  /** NON-NEGATIVE, matching the contract type exactly (POD-2023 review, 6a).
   *  It was `positive()`, which made the wire NARROWER than the type it
   *  projects — the one asymmetry the drift guard below would have caught, and
   *  did once it existed. */
  observerGeneration: z.number().int().nonnegative(),
  turnEpoch: z.number().int().nonnegative(),
  interactions: boundedArray(PendingInteraction, WIRE_FRAME_LIST_MAX).readonly(),
  title: z.string().optional(),
  metadata: boundedArray(SessionMetadataObservation, WIRE_FRAME_LIST_MAX).readonly().optional(),
  context: ContextObservation.optional(),
  at: z.string().datetime(),
})
export type SessionSnapshot = z.infer<typeof SessionSnapshot>
