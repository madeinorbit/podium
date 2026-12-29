/**
 * Per-schema sample overrides for the golden wire fixtures (POD-360).
 *
 * The walker in `sampler.ts` produces path-derived strings for free-form
 * `z.string()` fields. That is correct for branded ids (brands are
 * compile-time only) and for open vocabularies like preference paths. It is
 * NOT correct for closed vocabularies enforced by `.superRefine` /
 * `.refine` — the path string fails parse, and the fixture case records a
 * `parseError` instead of a wire pin.
 *
 * The walker checks this map by schema identity before walking a node, so a
 * refined field nested inside a larger object (e.g. `LayoutState.entityId`)
 * hits the same override as the schema when exported alone.
 *
 * Add an entry when a new schema cannot be satisfied by the generic walker.
 * Do not weaken the schema to make sampling easier — the override is the
 * intentional fixture value.
 */

import {
  AgentProfileName,
  AssistantConnectionId,
  CidrRange,
  ContextComposition,
  ContextDetail,
  ContextLastRequest,
  ContextModelIdentity,
  ContextOccupancy,
  ContextSummary,
  CredentialId,
  contextUsagePercentOf,
  DriverFamilyWire,
  EFFECT_STATUSES,
  EffectStatusOnWire,
  InviteId,
  LAYOUT_EXACT_KEYS,
  LayoutKeyField,
  LayoutSnapshot,
  MachineId,
  MESSAGE_DELIVERY_STATUSES,
  MemberId,
  MessageDeliveryStatusOnWire,
  MessageId,
  NewEffectId,
  NewIssueId,
  NewSessionId,
  SessionConditionLive,
} from '@podium/model'
import type { z } from 'zod'
import { DaemonPtyInputMetadata } from '../binary-envelope'
import { SessionOpenUrlMessage } from '../messages/browser-open'
import { DesktopPerson, DesktopStreamPath } from '../messages/desktop'
import { HomeCredentialId } from '../messages/homes'
import {
  ChatgptListenCommandBody,
  CommitNameField,
  HandoffMoveId,
  HomeEnsureCommandBody,
  PeekSha,
  RepoCloneCommandBody,
} from '../messages/machine-commands'
import { ContextObservation } from '../messages/runtime'
import { ObservationInputOrigin } from '../messages/runtime-state'
import { ToolMountName } from '../messages/terminal'
import { TopicKeyField, topicKey } from '../planes/topics'
import type { SampleOptions } from './sampler'

/** One exact key from the closed layout vocabulary — stable fixture pin. */
const FIXTURE_LAYOUT_KEY = LAYOUT_EXACT_KEYS[0]

export type SampleOverride = (opts: SampleOptions, path: string) => unknown

/**
 * Schema identity → fixture value. Keys must be the same zod instances the
 * registry walks (exported singletons), not reconstructed clones.
 */
// Explicit Map type params: a heterogeneous array of [ZodEffects<…>, fn]
// otherwise collapses key/value types and fails typecheck.
export const SAMPLE_OVERRIDES = new Map<z.ZodTypeAny, SampleOverride>([
  [
    DaemonPtyInputMetadata,
    (opts) => ({
      v: 1,
      type: 'ptyInput',
      sessionId: 'sessionId',
      inputOrigin: ObservationInputOrigin.options[opts.arm % ObservationInputOrigin.options.length],
      input: { stream: 'fixture', seq: 1, clientId: 'connection' },
    }),
  ],
  // Strict machine ids exclude the array brackets in a nested fixture path.
  [MachineId, (_opts, path) => path.replace(/[^A-Za-z0-9._-]/g, '_') || 'machine-id'],
  // The HTTP(S) destination uses a custom refine, rather than Zod's URL check.
  [
    SessionOpenUrlMessage.shape.url,
    (_opts, path) => `https://example.test/${encodeURIComponent(path)}`,
  ],
  // Prefix-validated KSUIDs need fixed valid bodies, not path-derived strings.
  // Each …IdField aliases its …Id schema, so these also cover both field exports.
  [MemberId, () => 'mem_0ujtsYcgvSTl8PAuAdqWYSMnLOv'],
  [InviteId, () => 'inv_0ujtsYcgvSTl8PAuAdqWYSMnLOv'],
  [AssistantConnectionId, () => 'acn_0ujtsYcgvSTl8PAuAdqWYSMnLOv'],
  // `msg_` + a UUID (POD-4763): the path-derived "MessageId" fails the regex.
  [MessageId, () => 'msg_0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e70'],
  // `cred_` + a UUID (credential management, plan Task 1): same reason.
  [CredentialId, () => 'cred_0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e71'],
  // A home's credential segment (credential management §10, Task 8): `cred_`
  // and a directory-safe tail; the path-derived "credentialId" fails it.
  [HomeCredentialId, () => 'cred_0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e71'],
  // A clone (POD-8082): `owner/name`, a folder name and a prefix each have a pattern a
  // path-derived string fails. Arm 0 is a GitHub clone into a named folder; arm 1 an address
  // cloned into the managed folder, with the prefix in the full form.
  [
    RepoCloneCommandBody,
    (opts: SampleOptions) =>
      opts.arm >= 1
        ? {
            machineId: 'machine-1',
            repository: { originUrl: 'https://example.test/acme/project.git' },
            destination: { managed: { name: 'project', suffix: 'a1b2c3d4' } },
            ...(opts.mode === 'full' ? { prefix: 'PRJ' } : {}),
          }
        : {
            machineId: 'machine-1',
            repository: { github: 'acme/project' },
            destination: { parentPath: '/home/u/src', name: 'project' },
            ...(opts.mode === 'full' ? { prefix: 'PRJ' } : {}),
          },
  ],
  // A sign-in's home (POD-8117): the home id names a credential and its harness; a
  // path-derived "homeId" is no credential home.
  [
    HomeEnsureCommandBody,
    () => ({
      attemptId: 'signin_0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e72',
      homeId: 'cred_0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e71:claude-code',
      harness: 'claude-code',
    }),
  ],
  // A ChatGPT sign-in's listener (POD-8189): the state's SHA-256 is 64 hex characters.
  [
    ChatgptListenCommandBody,
    () => ({
      attemptId: 'chatgpt_0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e73',
      port: 1455,
      stateHash: 'a'.repeat(64),
      notAfter: 1_796_995_600_000,
    }),
  ],
  // A lowercase slug (POD-6107): the path-derived "AgentProfileName" fails the regex.
  [AgentProfileName, () => 'build'],
  // A lowercase MCP server name (POD-7776): the path-derived "toolMounts[0].name" fails the regex.
  [ToolMountName, () => 'podium'],
  // A desktop home key (POD-7732): a folder-safe name, never a path-derived "".
  [DesktopPerson, () => 'member-1'],
  // A fixed streaming-worker resource (POD-7726): "" is no resource.
  [DesktopStreamPath, () => '/api/status'],
  // A network range (credential management §8): a path-derived string is no range.
  [CidrRange, () => '192.168.1.0/24'],
  // A workspace peek's git object ids (POD-8073): hex, not a path-derived string.
  [PeekSha, () => '0123456789abcdef0123456789abcdef01234567'],
  [CommitNameField, () => '0123456789abcdef0123456789abcdef01234567'],
  // A session move's id (POD-8072): `mov_` and a uuid, not a path-derived string.
  [HandoffMoveId, () => 'mov_00000000-0000-4000-8000-000000000000'],
  // Closed isLayoutKey vocabulary (POD-1350 / POD-402). Path-derived samples
  // like "" / "entityId" / "key" fail the refine; pin the first exact key.
  [LayoutKeyField, () => FIXTURE_LAYOUT_KEY],
  // Record keys are plain z.string() with a whole-object refine, so the
  // LayoutKeyField override does not reach them — pin a valid map.
  [
    LayoutSnapshot,
    (opts: SampleOptions) =>
      opts.mode === 'minimal'
        ? {}
        : { [FIXTURE_LAYOUT_KEY]: { unknownFixture: FIXTURE_LAYOUT_KEY } },
  ],
  // Normalizing transforms the generic walker cannot satisfy transparently.
  // Both are INTENDED product behaviour with dedicated unit proof elsewhere,
  // so the corpus pins the steady-state values and leaves the normalization
  // to those tests — a golden that sampled the legacy input would record a
  // parse rewrite, which the transparency assertion exists to forbid.
  //
  // `embedded` IS ACCEPTED AND NORMALIZED to `server` where it enters
  // (POD-4612): an older peer's value parses, but parse rewrites it, so the
  // walker must never emit it here. Alternate the two steady-state families
  // by arm so both keep wire coverage; the legacy value stays covered in
  // `messages/driver-family-wire.test.ts`.
  [DriverFamilyWire, (opts: SampleOptions) => (opts.arm % 2 === 0 ? 'server' : 'terminal')],
  // A status a client does not know reads as `typed` (still on its way)
  // instead of refusing the row (POD-4885): the generic walker's
  // path-derived string would take that branch and parse would rewrite it.
  // Cycle the known lifecycle so every sampled value survives the read;
  // unknown statuses stay covered in `entities/message-delivery.test.ts` and
  // the POD-4885 section of `messages.test.ts`.
  [
    MessageDeliveryStatusOnWire,
    (opts: SampleOptions) => MESSAGE_DELIVERY_STATUSES[opts.arm % MESSAGE_DELIVERY_STATUSES.length],
  ],
  // The same rule for effect records (ADR 12 D5): an unknown status reads as
  // `unknown`, so a path-derived string would record a parse rewrite. Cycle the
  // known statuses; the unknown read is covered in `entities/effect.test.ts`.
  [EffectStatusOnWire, (opts: SampleOptions) => EFFECT_STATUSES[opts.arm % EFFECT_STATUSES.length]],
  // Device-minted ids (ADR 12 D4) are a prefix and a version-4 UUID: the
  // path-derived string fails the shape check.
  [NewEffectId, () => 'eff_0b6f3c2e-4d1a-4e8b-9c7d-5a2f1e3b4c6d'],
  [NewIssueId, () => 'iss_0b6f3c2e-4d1a-4e8b-9c7d-5a2f1e3b4c6d'],
  [NewSessionId, () => '0b6f3c2e-4d1a-4e8b-9c7d-5a2f1e3b4c6d'],
  // A topic key is a well-formed `kind:id` (ADR 7 Am.2 D23): the path-derived
  // string has no separator and fails the refine.
  [TopicKeyField, () => topicKey('machine.condition', 'machineId')],
])

export type SampleFixup = (value: unknown, opts: SampleOptions, path: string) => unknown

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The one 64-hex digest every `^[a-f0-9]{64}$` field in these fixtures uses. */
const DIGEST = 'a'.repeat(64)

/**
 * Schema identity → repair of a CROSS-FIELD invariant, applied after the walk.
 *
 * The difference from SAMPLE_OVERRIDES is the reason this exists: an override
 * REPLACES a node, so using one on a wide object would freeze that object's
 * fixture at whatever fields someone typed out by hand, and a field added to the
 * schema later would never appear in the golden. These fixtures exist to make
 * exactly that addition visible. A fixup keeps the schema-derived sample and
 * adjusts only the handful of fields a `.superRefine` correlates.
 *
 * Prefer deriving the corrected value FROM the sample (copy the order's own head
 * sha into its receipt) over asserting a constant — a constant is a second copy
 * of the invariant, and it drifts.
 */
export const SAMPLE_FIXUPS = new Map<z.ZodTypeAny, SampleFixup>([
  // Context's partial fields are independent optionals; a minimal valid
  // observation still needs one measured value. Keep the remaining walk so
  // future additive fields remain visible in the full golden.
  [
    ContextModelIdentity,
    (value) =>
      isRecord(value) && value.modelId === undefined && value.providerId === undefined
        ? { ...value, modelId: 'synthetic-model' }
        : value,
  ],
  [
    ContextOccupancy,
    (value) =>
      isRecord(value) &&
      value.usedTokens === undefined &&
      value.percent === undefined &&
      value.remainingTokens === undefined
        ? {
            ...value,
            usedTokens: { value: 0, accuracy: 'reported', source: 'synthetic measurement' },
          }
        : value,
  ],
  [
    ContextLastRequest,
    (value) => {
      if (!isRecord(value)) return value
      const request = { ...value }
      const quantities = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']
      if (quantities.every((key) => request[key] === undefined))
        request.input = { value: 0, accuracy: 'reported', source: 'synthetic request' }
      const input = request.input
      const read = isRecord(request.cacheRead) ? Number(request.cacheRead.value) : 0
      const write = isRecord(request.cacheWrite) ? Number(request.cacheWrite.value) : 0
      if (isRecord(input))
        request.input = { ...input, value: Math.max(Number(input.value), read + write) }
      return request
    },
  ],
  [
    ContextComposition,
    (value) => {
      if (!isRecord(value) || !Array.isArray(value.rows)) return value
      // The walk's full row has an arbitrary parentId. Make it a real child of
      // one matching parent, preserving every sampled optional field.
      const rows = value.rows.flatMap((row: unknown) => {
        if (!isRecord(row) || row.parentId === undefined) return [row]
        const parent = {
          ...row,
          id: `${row.id}-parent`,
          parentId: undefined,
          childrenCoverage: row.attribution === 'unattributed' ? 'partial' : 'complete',
        }
        return [parent, { ...row, parentId: parent.id }]
      })
      const used = rows
        .filter((row) => isRecord(row) && row.parentId === undefined && row.kind === 'used')
        .reduce<number>(
          (sum, row) =>
            sum + (isRecord(row) && isRecord(row.tokens) ? Number(row.tokens.value) : 0),
          0,
        )
      return {
        ...value,
        coverage: 'partial',
        rows,
        ...(isRecord(value.usedTokens) ? { usedTokens: { ...value.usedTokens, value: used } } : {}),
      }
    },
  ],
  [
    ContextDetail,
    (value) =>
      isRecord(value) && value.lastRequest === undefined && value.composition === undefined
        ? {
            ...value,
            lastRequest: { input: { value: 0, accuracy: 'reported', source: 'synthetic request' } },
          }
        : value,
  ],
  [
    ContextObservation,
    (value) => {
      if (!isRecord(value) || !isRecord(value.context)) return value
      const context = value.context
      const revision = context.status === 'available' ? context.sample : context.revision
      return isRecord(revision)
        ? {
            ...value,
            observerGeneration: revision.observerGeneration,
            turnEpoch: revision.turnEpoch,
          }
        : value
    },
  ],
  [
    SessionConditionLive,
    (value) => {
      if (!isRecord(value) || !isRecord(value.context) || value.contextUsagePercent === undefined)
        return value
      const percent = contextUsagePercentOf(ContextSummary.parse(value.context))
      if (percent !== undefined) return { ...value, contextUsagePercent: percent }
      const { contextUsagePercent: _legacy, ...rest } = value
      return rest
    },
  ],
])
