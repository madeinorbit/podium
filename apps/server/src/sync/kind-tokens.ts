import { HARNESS_VERSION_POLICIES } from '@podium/harness/browser'
import { DRIVER_IDS, RETIRED_DRIVER_IDS } from '@podium/harness/metadata'
import {
  AgentCandidate,
  AgentKind,
  DEFAULT_FLEET_UPDATE_CHANNEL,
  declaredRules,
  instancePreferencesRecordOf,
  MAX_AGENT_PROFILE_CANDIDATES,
  RECORDS,
  recordOf,
  type Where,
  WorkflowStep,
  WorkflowStepEvidence,
} from '@podium/model'
import {
  FeedChange,
  type MetadataEntityKind,
  SERVER_MOVE_CAPABILITY,
  type SyncKindTokens,
  schemaDigest,
  wireSchemaDigest,
} from '@podium/protocol'
import { commandStatusKinds } from '@podium/protocol/command-status'
import { DEFAULT_SETTINGS } from '@podium/runtime'
import type { SyncRepository } from '@podium/sync'
import type { z } from 'zod'
import { driverFamilyForId, harnessCapabilitiesFor } from '../harness-manifest'
import {
  EFFECT_PUBLISHED_INPUT,
  SYSTEM_EFFECT_KINDS_OFF_FEED,
} from '../modules/effects/published-input'

import { CONFIRMED_PER_SESSION } from '../modules/message-feed/feed'
import { OOM_ATTRIBUTION_WINDOW_MS } from '../modules/sessions/session-record'
import { KIND_SALTS } from './kind-salts'
import { DATABASE_ONLY_BUILDERS } from './record-builders'

// Code constants that influence a record's value or membership automatically
// change its token. The change capture cannot notice these changes on
// upgrade: no row changed. Keep these inputs beside the schema inputs.
const profileInputs = {
  modelDefault: AgentCandidate.shape.model.parse(undefined),
  effortDefault: AgentCandidate.shape.effort.parse(undefined),
  maxCandidates: MAX_AGENT_PROFILE_CANDIDATES,
}
const codeInputs: Partial<Record<MetadataEntityKind, unknown>> = {
  // Upgrades must refresh stubs when their declared fields change, even at the same feed number.
  issueProjection: { stub: recordOf('issueProjection').stub },
  machine: {
    agentKinds: AgentKind.options,
    defaultUpdateChannel: DEFAULT_FLEET_UPDATE_CHANNEL,
  },
  machineAccess: {
    harnessVersionPolicies: HARNESS_VERSION_POLICIES,
    wireSchemaDigest: wireSchemaDigest(),
    serverMoveCapability: SERVER_MOVE_CAPABILITY,
  },
  session: {
    harnessCapabilities: Object.fromEntries(
      AgentKind.options.map((kind) => {
        const capabilities = harnessCapabilitiesFor(kind)
        return [
          kind,
          capabilities
            ? { handoff: capabilities.handoff, promptModeHints: capabilities.promptModeHints }
            : null,
        ]
      }),
    ),
    driverFamilies: Object.fromEntries(
      [...DRIVER_IDS, ...RETIRED_DRIVER_IDS].map((id) => [id, driverFamilyForId(id) ?? null]),
    ),
    oomAttributionWindowMs: OOM_ATTRIBUTION_WINDOW_MS,
  },
  instancePreferences: instancePreferencesRecordOf(DEFAULT_SETTINGS),
  // The wire schema fingerprints default wrappers, not their values. These
  // parsers fill absent fields when reading stored profiles, steps and evidence.
  agentProfile: profileInputs,
  workflowRevision: {
    instructionsDefault: WorkflowStep.shape.instructions.parse(undefined),
    completionGuidanceDefault: WorkflowStep.shape.completionGuidance.parse(undefined),
  },
  workflowRun: { profile: profileInputs, evidenceDefaults: WorkflowStepEvidence.parse({}) },

  message: { confirmedPerSession: CONFIRMED_PER_SESSION },
}

// A kind's published meaning changed in code, and a data migration's generation bump: both
// in `kind-salts.ts`.

// The scoped feed has its own schema for some kinds. Other kinds use the
// opaque arm of the feed envelope and publish the value from MetadataChange.
// The value is optional on a change envelope. Keep that wrapper in the
// fingerprint even for kinds whose records are generated from a declaration.
const schemas = new Map<MetadataEntityKind, z.ZodTypeAny>([
  ...RECORDS.map((record) => [record.kind, record.schema.optional()] as const),
  ...FeedChange.options.map((arm) => [arm.shape.entity.value, arm.shape.value] as const),
])
const kinds = DATABASE_ONLY_BUILDERS.map(({ kind }) => kind)

// These predicates select persisted collection members, including comes-with
// rules. Their declaration is shared by the server fetch and the device.
const collectionRules = new Map<string, Record<string, Where>>()
for (const { id, of, where } of declaredRules(RECORDS)) {
  let rules = collectionRules.get(of)
  if (rules === undefined) {
    rules = {}
    collectionRules.set(of, rules)
  }
  rules[id] = where
}

/** Object insertion order is not a policy change. Arrays retain their order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    )
  }
  return value
}

function digestFor(
  kind: MetadataEntityKind,
  input: unknown = codeInputs[kind],
  salts: Partial<Record<MetadataEntityKind, string>> = KIND_SALTS,
): string {
  const schema = schemas.get(kind)
  if (!schema) throw new Error(`No wire schema for sync kind ${kind}`)
  const salt = salts[kind] ?? ''
  const collections = collectionRules.get(kind)
  const fingerprintInput = collections === undefined ? input : { code: input, collections }
  return schemaDigest(
    schema,
    fingerprintInput === undefined
      ? salt
      : `${salt}\n${JSON.stringify(canonical(fingerprintInput))}`,
  )
}
const digests = kinds.map((kind) => digestFor(kind))

/**
 * A record kind's token digest under other salts: what a release with those salts published
 * for this release's schema and code inputs. Tests use it to stand in for a device that saved
 * the kind before a salt changed. Not the effect kind, whose input is the served executor set.
 */
export function kindDigestWithSalts(
  kind: Exclude<MetadataEntityKind, 'effect'>,
  salts: Partial<Record<MetadataEntityKind, string>>,
): string {
  return digestFor(kind, codeInputs[kind], salts)
}

export async function readKindTokens(
  sync: SyncRepository,
  effectKinds: readonly string[] = [],
): Promise<SyncKindTokens> {
  const generations = new Map(
    (await sync.readKindGenerations()).map(({ kind, generation }) => [kind, generation]),
  )
  // The worker receives the same served set as the server's executor registry.
  // Registration order and repeated entries do not change published records.
  const effectDigest = digestFor('effect', {
    rules: EFFECT_PUBLISHED_INPUT,
    systemOffFeed: SYSTEM_EFFECT_KINDS_OFF_FEED,
    served: [...new Set(effectKinds)].sort(),
    // The machine command kinds whose records publish their body (POD-8015).
    commandStatus: commandStatusKinds(),
  })
  return Object.fromEntries(
    kinds.map((kind, index) => [
      kind,
      `${kind === 'effect' ? effectDigest : digests[index]}:${generations.get(kind) ?? 0}`,
    ]),
  )
}

/**
 * THE KIND GENERATION BUMP, PER WORKSPACE (POD-6959 design 2.7): the statement a
 * data migration or boot repair runs when it rewrote the model rows of `kinds`.
 * Each kind's generation moves by one in every workspace that has a feed
 * (`sync_feed`), and starts at 1 where the workspace had none, so every client of
 * every workspace reloads those kinds. One statement, the same text on SQLite and
 * Postgres (`WHERE true` settles SQLite's parse of an upsert over a SELECT).
 */
export function kindGenerationBump(kinds: readonly MetadataEntityKind[]): string {
  if (kinds.length === 0) throw new Error('a kind generation bump names at least one kind')
  const list = [...new Set(kinds)]
    .map((kind, index) => `SELECT '${kind.replaceAll("'", "''")}'${index === 0 ? ' AS kind' : ''}`)
    .join(' UNION ALL ')
  return (
    'INSERT INTO sync_kind (workspace_id, kind, generation) ' +
    `SELECT feed.workspace_id, bumped.kind, 1 FROM sync_feed AS feed, (${list}) AS bumped WHERE true ` +
    'ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1'
  )
}
