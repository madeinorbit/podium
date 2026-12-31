// workspace-scoped (POD-6959)

import type { MachineCredentialRotation } from '@podium/protocol'
import { z } from 'zod'
import { captureWrite } from '../sync/capture-pg'
import { CommittedRows } from './committed-rows'
/**
 * Machines aggregate — owns the `machines` table (registered daemons and
 * their token hashes).
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import {
  ConversationDiagnosticWire,
  Inventory,
  type MachineComponent,
  MachineHarnessVersion,
  type MachineId,
  MachinePresenceSource,
  MachineServiceAssignment,
  MachineServiceReport,
  UpdateChannel,
  type UpdateChannel as UpdateChannelValue,
  type UserId,
} from '@podium/model'
import type { PeerBuild } from '@podium/protocol'
import { DaemonLogLevelSettingValue } from '@podium/protocol/daemon'
import { verifyWithMachineKey } from '@podium/runtime/machine-credential'
import type { LedgerWriter } from '@podium/sync'
import { and, asc, eq, gt, isNull, or, type SQL, sql } from 'drizzle-orm'
import type { machines } from '../migrations/schema'
import { dialectOf } from './executor/dialect-prepared'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import {
  executeRaw,
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  WORKSPACE,
} from './executor/sync-drizzle'
import { GrantsRepository } from './grants'
import { MachineRecordContextRepository } from './machine-record-context'
import type { MachineRecord } from './types'

/** RETAINED EXTERNAL-INPUT BRAND CASTS: daemon enrollment and compatibility
 * lookup methods accept machine ids as strings. Their write/query casts decode
 * inputs; selected machine ids and owners flow from the schema. */
/** Defensive parse of a stored inventory blob → undefined on any failure. Goes
 *  through the zod schema (not a bare cast) so schema defaults are applied — a
 *  blob persisted before `tools` existed reads back with `tools: []` (#214). */
function parseInventory(json: unknown): Inventory | undefined {
  if (typeof json !== 'string' || json.length === 0) return undefined
  try {
    const parsed = Inventory.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function parseCaps(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === 'string') : []
  } catch {
    return []
  }
}

export const AssignmentEvidence = z.object({
  version: z.literal(1),
  source: z.string().min(1),
  requestId: z.string().min(1),
})
export const MachineAvailability = z.object({
  epoch: z.string().min(1),
  server: z.boolean(),
  daemon: z.boolean(),
  supervisor: z.boolean(),
})
function parseStored<T>(schema: z.ZodType<T>, raw: unknown): T | null {
  if (typeof raw !== 'string') return null
  try {
    const result = schema.safeParse(JSON.parse(raw))
    return result.success ? result.data : null
  } catch {
    return null
  }
}
export function assignmentComponents(assignment: MachineServiceAssignment): MachineComponent[] {
  return [
    ...(assignment.server ? ['server' as const] : []),
    ...(assignment.agentExecution ? ['daemon' as const] : []),
  ]
}

function parseAssignment(raw: unknown): MachineServiceAssignment {
  if (typeof raw === 'string') {
    try {
      const parsed = MachineServiceAssignment.safeParse(JSON.parse(raw))
      if (parsed.success) return parsed.data
    } catch {}
  }
  return { server: false, agentExecution: false }
}

function parseServiceReport(raw: unknown): MachineServiceReport | null {
  if (typeof raw !== 'string') return null
  try {
    const parsed = MachineServiceReport.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** The versions that parse. One machine's damaged document must not fail the machine list, which
 *  the workspace's start and every machine's connection read (POD-9535). */
function parseHarnessVersions(raw: string | null): MachineHarnessVersion[] {
  if (!raw) return []
  try {
    return Object.values(JSON.parse(raw) ?? {}).flatMap((row) => {
      const parsed = MachineHarnessVersion.safeParse(row)
      return parsed.success ? [parsed.data] : []
    })
  } catch {
    return []
  }
}

function parsePresenceSource(raw: unknown): MachinePresenceSource | null {
  const parsed = MachinePresenceSource.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * WHAT STILL NEEDS MAPPING [spec §6 rules 3, 4 and 6].
 *
 * Drizzle returns the schema's TypeScript names, the `MachineId` and `UserId`
 * brands, and the two `integer({ mode: 'boolean' })` columns as booleans, so the
 * per-column decode this file used to carry is gone. What remains is defensive
 * PARSING of three text blobs and two nullability decisions, and every one of
 * them is a decision the file already documents rather than a driver artefact —
 * see `parseInventory`, `parseCaps`, `parseAssignment` and the comments below.
 */
type MachineSelect = Pick<
  typeof machines.$inferSelect,
  | 'id'
  | 'revokedAt'
  | 'supersededBy'
  | 'name'
  | 'hostname'
  | 'createdAt'
  | 'lastSeenAt'
  | 'inventoryJson'
  | 'harnessVersionsJson'
  | 'appVersion'
  | 'wireSchemaDigest'
  | 'installKind'
  | 'deliveryCapsJson'
  | 'presenceSource'
  | 'serviceAssignmentJson'
  | 'assignmentEvidenceJson'
  | 'availabilityJson'
  | 'serviceReportJson'
  | 'buildReportedAt'
  | 'podiumManaged'
  | 'updateChannelOverride'
  | 'componentsJson'
> & {
  /** `cloud_machines.purpose` of a cloud machine; null for any other. */
  readonly cloudPurpose: string | null
}

/** The columns every machine read projects — the same list, spelled once. */
const MACHINE_COLUMNS = (t: StoreTables) => ({
  revokedAt: t.machines.revokedAt,
  supersededBy: t.machines.supersededBy,
  id: t.machines.id,
  name: t.machines.name,
  hostname: t.machines.hostname,
  createdAt: t.machines.createdAt,
  lastSeenAt: t.machines.lastSeenAt,
  inventoryJson: t.machines.inventoryJson,
  harnessVersionsJson: t.machines.harnessVersionsJson,
  appVersion: t.machines.appVersion,
  wireSchemaDigest: t.machines.wireSchemaDigest,
  installKind: t.machines.installKind,
  deliveryCapsJson: t.machines.deliveryCapsJson,
  presenceSource: t.machines.presenceSource,
  serviceAssignmentJson: t.machines.serviceAssignmentJson,
  assignmentEvidenceJson: t.machines.assignmentEvidenceJson,
  availabilityJson: t.machines.availabilityJson,
  serviceReportJson: t.machines.serviceReportJson,
  buildReportedAt: t.machines.buildReportedAt,
  podiumManaged: t.machines.podiumManaged,
  updateChannelOverride: t.machines.updateChannelOverride,
  componentsJson: t.machines.componentsJson,
  // Written once with the cloud row, never changed. The names are spelled out: in a select from
  // one table a column chunk loses its table, and the condition would compare a column to itself.
  cloudPurpose: sql<
    string | null
  >`(SELECT "cloud"."purpose" FROM "cloud_machines" "cloud" WHERE "cloud"."workspace_id" = "machines"."workspace_id" AND "cloud"."machine_id" = "machines"."id")`.as(
    'cloud_purpose',
  ),
})

export function machineRecordFromRow(r: MachineSelect): MachineRecord {
  const inventory = parseInventory(r.inventoryJson)
  return {
    id: r.id,
    revokedAt: r.revokedAt,
    supersededBy: r.supersededBy,
    harnessVersions: parseHarnessVersions(r.harnessVersionsJson),
    name: r.name,
    hostname: r.hostname,
    createdAt: r.createdAt,
    lastSeenAt: r.lastSeenAt,
    podiumManaged: r.podiumManaged,
    ...(r.cloudPurpose === 'sandbox' ? { sandbox: true as const } : {}),
    // POD-1882: null is MEANINGFUL — no per-machine pin, so this machine follows
    // the fleet default. `catch(null)` keeps an unreadable value reading as "not
    // pinned" rather than inventing a channel for it.
    updateChannelOverride: UpdateChannel.nullable()
      .catch(null)
      .parse(r.updateChannelOverride) as UpdateChannelValue | null,
    ...(inventory !== undefined ? { inventory } : {}),
    appVersion: r.appVersion,
    wireSchemaDigest: r.wireSchemaDigest,
    installKind: r.installKind,
    deliveryCaps: parseCaps(r.deliveryCapsJson),
    presenceSource: parsePresenceSource(r.presenceSource),
    serviceAssignment: parseAssignment(r.serviceAssignmentJson),
    assignmentEvidence: parseStored(AssignmentEvidence, r.assignmentEvidenceJson),
    availability: parseStored(MachineAvailability, r.availabilityJson),
    serviceReport: parseServiceReport(r.serviceReportJson),
    buildReportedAt: r.buildReportedAt,
    components: assignmentComponents(parseAssignment(r.serviceAssignmentJson)),
  }
}

/**
 * EVERY `(table, column)` IN THE SCHEMA THAT STORES A MACHINE ID, written out
 * rather than discovered.
 *
 * The one-time upgrade this replaces (POD-318) asked `sqlite_master` and
 * `PRAGMA table_info` which tables carried a machine column, because a
 * hand-written list of "sessions, repos, conversations" had already shipped
 * once and had already been wrong. The list is safe to write down HERE only
 * because it is no longer a memory: `machines-sentinel-scan.test.ts` derives
 * the same set from `migrations/schema.ts` and fails if a table grows a
 * machine column without appearing below.
 */
/**
 * THE RETIRED MACHINE SENTINELS, SPELLED ONCE IN LIVE CODE (POD-318).
 *
 * `'local'` was a `machines` row's literal id and `'__local__'` was the column
 * default three tables carried; the `MachineId` validator in `@podium/model`
 * refuses both, so no writer can produce either. This is the only other place
 * they are named, and the `local-placeholders` audit counter is what keeps that
 * true — the boot refusal's message reads them from here rather than repeating
 * them.
 */
export const RETIRED_MACHINE_SENTINELS = ['local', '__local__'] as const

export const MACHINE_ID_SITES: readonly string[] = [
  'account_machine_sends.machine_id',
  'agent_branches.machine_id',
  'agent_profiles.machine_id',
  'approval_requests.machine_id',
  'checkout_lost.machine_id',
  'checkout_reach.machine_id',
  'checkouts.machine_id',
  'cloud_machines.machine_id',
  'conversation_segment_incarnations.machine_id',
  'conversation_segments.machine_id',
  'conversations.machine_id',
  'credential_machines.machine_id',
  'credential_placements.machine_id',
  'credential_sign_in_attempts.machine_id',
  'effects.machine_id',
  // Git watching on the daemon (POD-7677).
  'git_ref_tips.machine_id',
  'git_watch_lists.machine_id',
  'issues.machine_id',
  // Machine commands and nudges (POD-7688) and settings held by the daemon (POD-7689).
  'machine_command_heads.machine_id',
  'machine_commands.machine_id',
  'machine_links.machine_id',
  'machine_nudges.machine_id',
  'machine_quota_readings.machine_id',
  // Machine reports (POD-7725).
  'machine_report_heads.machine_id',
  'machine_report_values.machine_id',
  'machine_reports_parked.machine_id',
  'machine_setting_state.machine_id',
  'machines.id',
  'native_login_attempts.machine_id',
  'native_login_transfers.machine_id',
  'repos.machine_id',
  'sandbox_saves.machine_id',
  'session_activity.machine_id',
  'session_agent_state.machine_id',
  'session_context_use.machine_id',
  // Each session's parking facts, kept for its machine (POD-7681).
  'session_parking_facts.machine_id',
  'sessions.machine_id',
  'transcript_costs.machine_id',
]

const machineRecordPage = preparedFamily((db, t, phase: 'start' | 'after') =>
  db
    .select(MACHINE_COLUMNS(t))
    .from(t.machines)
    .where(
      inWorkspace(
        t.machines,
        phase === 'after' ? gt(t.machines.id, param(t.machines.id, 'after')) : undefined,
      ),
    )
    .orderBy(asc(t.machines.id))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

const machineRecordIds = prepared((db, t) =>
  db
    .select({ id: t.machines.id })
    .from(t.machines)
    .where(inWorkspace(t.machines))
    .orderBy(asc(t.machines.id))
    .prepare(),
)

/**
 * The machines a plan's limit counts (POD-8439): live ones, neither revoked nor superseded.
 * Every enrolment counts, whatever its pairing mode: the mode says how a machine was paired,
 * not whose it is.
 */
const liveMachineCount = prepared((db, t) =>
  db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(t.machines)
    .where(
      inWorkspace(
        t.machines,
        isNull(t.machines.revokedAt),
        isNull(t.machines.supersededBy),
        // A deleted sandbox is only the place its work comes back to (POD-9333).
        // The names are spelled out, as in `cloudPurpose` below.
        sql`NOT EXISTS (SELECT 1 FROM "cloud_machines" "gone" WHERE "gone"."workspace_id" = "machines"."workspace_id" AND "gone"."machine_id" = "machines"."id" AND "gone"."power_observed" = 'deleted')`,
      ),
    )
    .prepare(),
)

// Every query this repository runs, prepared once per store [POD-6147].

const liveMachineById = (t: StoreTables): SQL | undefined =>
  inWorkspace(
    t.machines,
    eq(t.machines.id, param(t.machines.id, 'id')),
    isNull(t.machines.revokedAt),
  )

/** The sentinel scan is one constant statement over constant identifiers (see the method). */
const legacySentinelScan = prepared((db) => {
  const sentinels = RETIRED_MACHINE_SENTINELS.map((v) => `'${v}'`).join(', ')
  // Each arm's probe holds its table to the workspace, in the probe's own scope.
  const arms = MACHINE_ID_SITES.map((site) => {
    const [table, column] = site.split('.')
    // CONSTANT-IDENTIFIER STATEMENT POD-3404: the schema-derived arms, at their raw sites.
    return sql`${sql.raw(`SELECT '${site}' AS site WHERE EXISTS (SELECT 1 FROM "${table}" WHERE "${table}".workspace_id = `)}${WORKSPACE}${sql.raw(` AND "${column}" IN (${sentinels}))`)}`
  })
  const statement = sql.join(arms, sql.raw('\nUNION ALL\n'))
  return db.all<{ site: string }>(statement) // CONSTANT-IDENTIFIER STATEMENT POD-3404
})

const upsertEnrolledMachine = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.machines)
      .values({
        workspaceId: WORKSPACE,
        id: sql.placeholder('id'),
        name: sql.placeholder('name'),
        hostname: sql.placeholder('hostname'),
        tokenHash: sql.placeholder('tokenHash'),
        createdAt: sql.placeholder('now'),
        lastSeenAt: sql.placeholder('now'),
        podiumManaged: sql.placeholder('podiumManaged'),
        serviceAssignmentJson: sql.placeholder('serviceAssignmentJson'),
        assignmentEvidenceJson: sql.placeholder('assignmentEvidenceJson'),
      })
      .onConflictDoUpdate({
        target: [t.machines.workspaceId, t.machines.id],
        setWhere: and(
          isNull(t.machines.revokedAt),
          eq(t.machines.credentialKind, 'bearer-hash'),
          isNull(t.machines.publicKey),
        ),
        set: {
          name: sql.placeholder('name'),
          hostname: sql.placeholder('hostname'),
          tokenHash: sql.placeholder('tokenHash'),
          lastSeenAt: sql.placeholder('now'),
          podiumManaged: sql.placeholder('podiumManaged'),
        },
      })
      .returning(),
  ).prepare(),
)

const machinesByCreation = prepared((db, t) =>
  db
    .select(MACHINE_COLUMNS(t))
    .from(t.machines)
    .where(inWorkspace(t.machines))
    .orderBy(asc(t.machines.createdAt))
    .prepare(),
)

const machineById = prepared((db, t) =>
  db
    .select(MACHINE_COLUMNS(t))
    .from(t.machines)
    .where(inWorkspace(t.machines, eq(t.machines.id, param(t.machines.id, 'id'))))
    .prepare(),
)

const machinesByIds = preparedFamily((db, t, size: number) =>
  db
    .select(MACHINE_COLUMNS(t))
    .from(t.machines)
    .where(inWorkspace(t.machines, inListOf(t.machines.id, size)))
    .prepare(),
)

const machineRowById = prepared((db, t) =>
  db
    .select()
    .from(t.machines)
    .where(inWorkspace(t.machines, eq(t.machines.id, param(t.machines.id, 'id'))))
    .prepare(),
)

/** What a daemon's hello is proven against, and whether its row still stands (POD-8491). */
const helloFactsOf = prepared((db, t) =>
  db
    .select({
      revokedAt: t.machines.revokedAt,
      supersededBy: t.machines.supersededBy,
      name: t.machines.name,
      credentialKind: t.machines.credentialKind,
      publicKey: t.machines.publicKey,
      tokenHash: t.machines.tokenHash,
    })
    .from(t.machines)
    .where(inWorkspace(t.machines, eq(t.machines.id, param(t.machines.id, 'id'))))
    .prepare(),
)

/** The credential columns a daemon's hello is proven against. */
interface MachineCredentialFacts {
  readonly revokedAt: unknown
  readonly credentialKind: string | null
  readonly publicKey: string | null
  readonly tokenHash: string | null
}

/**
 * Whether `row` proves a hello: its key signed the transcript, or the token hashes to its
 * own (constant time). The stored discriminator is authoritative; never another kind.
 */
function credentialProves(
  row: MachineCredentialFacts,
  proof: { readonly token: string } | { readonly transcript: string; readonly signature: string },
): boolean {
  return row.revokedAt === null && credentialMatches(row, proof)
}

/** Whether `proof` is made with this row's credential, revoked or not. */
function credentialMatches(
  row: MachineCredentialFacts,
  proof: { readonly token: string } | { readonly transcript: string; readonly signature: string },
): boolean {
  if ('signature' in proof)
    return (
      row.credentialKind === 'ed25519' &&
      row.tokenHash === '' &&
      row.publicKey !== null &&
      verifyWithMachineKey(row.publicKey, proof.transcript, proof.signature)
    )
  if (row.credentialKind !== 'bearer-hash' || row.publicKey !== null || !row.tokenHash) return false
  const a = Buffer.from(createHash('sha256').update(proof.token).digest('hex'))
  const b = Buffer.from(row.tokenHash)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * A DAEMON'S HELLO TO A WORKSPACE NO COMPOSITION HOLDS, PROVEN IN ONE STATEMENT (POD-8491).
 * A suspended or deleted workspace is never loaded; its machine still learns why it is refused,
 * once it proved its key (or its token) against its own row: the row's name, or undefined for
 * anything not proven, revoked or superseded. Reads one row; writes nothing.
 */
export async function proveMachineHello(
  queries: WorkspaceQueries,
  machineId: MachineId,
  proof: { readonly token: string } | { readonly transcript: string; readonly signature: string },
): Promise<{ readonly name: string | null } | undefined> {
  const row = await helloFactsOf(queries.db).get({ id: machineId })
  if (!row || row.supersededBy !== null || !credentialProves(row, proof)) return undefined
  return { name: row.name }
}

/** Unsynced feature columns: changing verbosity changes no client app record. */
const logLevelOf = prepared((db, t) =>
  db
    .select({ revision: t.machines.logLevelRevision, value: t.machines.logLevelJson })
    .from(t.machines)
    .where(liveMachineById(t))
    .prepare(),
)

const logLevelTargetsOf = preparedFamily((db, t, mode: 'all' | 'one') =>
  db
    .select({
      id: t.machines.id,
      name: t.machines.name,
      assignment: t.machines.serviceAssignmentJson,
      availability: t.machines.availabilityJson,
    })
    .from(t.machines)
    .where(
      inWorkspace(
        t.machines,
        isNull(t.machines.revokedAt),
        mode === 'one' ? eq(t.machines.id, param(t.machines.id, 'id')) : undefined,
      ),
    )
    .orderBy(asc(t.machines.id))
    .prepare(),
)

const setLogLevelsOf = preparedFamily((db, t, size: number) =>
  db
    .update(t.machines)
    .set({
      logLevelJson: sql.placeholder('value'),
      logLevelRevision: sql`${t.machines.logLevelRevision} + 1`,
    })
    .where(inWorkspace(t.machines, inListOf(t.machines.id, size), isNull(t.machines.revokedAt)))
    .prepare(),
)

const setAvailabilityOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ availabilityJson: sql.placeholder('availabilityJson') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

/**
 * The same write, only where the stored availability carries `epoch` (POD-8180): the detach of
 * one registry changes nothing once another registry, here or in another process, recorded its
 * own attach.
 */
const setAvailabilityInEpochOf = prepared((db, t) => {
  const storedEpoch =
    dialectOf(db) === 'pg'
      ? sql`(${t.machines.availabilityJson} ->> 'epoch') COLLATE "C"`
      : sql`json_extract(${t.machines.availabilityJson}, '$.epoch')`
  return captureWrite(
    db
      .update(t.machines)
      .set({ availabilityJson: sql.placeholder('availabilityJson') })
      .where(and(liveMachineById(t), sql`${storedEpoch} = ${sql.placeholder('epoch')}`))
      .returning(),
  ).prepare()
})

/**
 * NO PLANE IS ATTACHED ANY MORE where another epoch's availability says one is (POD-9531): the
 * epoch and the server flag stay, so a late detach of that epoch still finds its row. A document
 * that does not parse is left as it is and reads as no availability.
 */
const clearOtherEpochsOf = prepared((db, t) => {
  const stored = t.machines.availabilityJson
  const epoch = sql.placeholder('epoch')
  const pg = dialectOf(db) === 'pg'
  const cleared = pg
    ? sql`(CAST(${stored} AS jsonb) || '{"daemon":false,"supervisor":false}'::jsonb)::json`
    : sql`json_set(${stored}, '$.daemon', json('false'), '$.supervisor', json('false'))`
  const left = pg
    ? sql`(${stored} ->> 'epoch') COLLATE "C" <> ${epoch} AND ((${stored} ->> 'daemon') COLLATE "C" = 'true' OR (${stored} ->> 'supervisor') COLLATE "C" = 'true')`
    : sql`CASE WHEN json_valid(${stored}) THEN json_extract(${stored}, '$.epoch') <> ${epoch} AND (json_extract(${stored}, '$.daemon') = 1 OR json_extract(${stored}, '$.supervisor') = 1) ELSE 0 END`
  return captureWrite(
    db
      .update(t.machines)
      .set({ availabilityJson: cleared })
      .where(inWorkspace(t.machines, left))
      .returning(),
  ).prepare()
})

/** A live machine's harness versions document, as stored. */
const harnessVersionsOf = prepared((db, t) =>
  db
    .select({ harnessVersionsJson: t.machines.harnessVersionsJson })
    .from(t.machines)
    .where(liveMachineById(t))
    .prepare(),
)

const setHarnessVersionsOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ harnessVersionsJson: sql.placeholder('harnessVersionsJson') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

/** `text` without the whitespace outside its strings, as SQLite's JSON functions print it. */
function minifiedJson(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i)
    if (inString) {
      out += c
      if (c === '\\') out += text.charAt(++i)
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c !== ' ' && c !== '\n' && c !== '\r' && c !== '\t') out += c
  }
  return out
}

/** A minified JSON object's members, each as its key's text and its value's text, in order. */
function objectMembers(object: string): { key: string; value: string }[] {
  const members: { key: string; value: string }[] = []
  let depth = 0
  let inString = false
  let start = 1
  for (let i = 1; i < object.length - 1; i += 1) {
    const c = object.charAt(i)
    if (inString) {
      if (c === '\\') i += 1
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{' || c === '[') depth += 1
    else if (c === '}' || c === ']') depth -= 1
    if (!inString && depth === 0 && (c === ',' || i === object.length - 2)) {
      const member = object.slice(start, c === ',' ? i : i + 1)
      // The key is a string, so its closing quote is the first one not escaped.
      let end = 1
      while (member.charAt(end) !== '"') end += member.charAt(end) === '\\' ? 2 : 1
      members.push({ key: member.slice(0, end + 1), value: member.slice(end + 2) })
      start = i + 1
    }
  }
  return members
}

/** A JSON field as SQLite's `json_extract` hands it to SQL: absence and null are null. */
function extracted(value: unknown): string | number | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number' || typeof value === 'string') return value
  return JSON.stringify(value)
}

/** SQLite's order over the values {@link extracted} yields: numbers before text. */
function sqliteLess(a: string | number, b: string | number): boolean {
  if (typeof a === typeof b) return a < b
  return typeof a === 'number'
}

/**
 * THE HARNESS VERSIONS DOCUMENT WITH ONE REPORT SET (POD-6958 design 2.3 rule 6).
 *
 * Exactly what SQLite's `json_set(coalesce(doc, '{}'), '$."<harness>"', json_object(
 * 'harness', …, 'version', …, 'firstSeen', …, 'lastSeen', …))` wrote when this edit
 * ran in SQL: the document minified; the harness's member replaced IN PLACE when the
 * document has one (the first, if a key repeats) and appended otherwise, so the order
 * of the others, which the machine record's `harnessVersions` array follows
 * (`machineRecordFromRow`), never moves; every other member's text kept as it was;
 * and a document that is not an object left as it is. A report older than the stored
 * `lastSeen` keeps the stored version; `firstSeen` and `lastSeen` only widen.
 *
 * In TypeScript rather than SQL because Postgres has no `json_set` for the `json` type,
 * and `jsonb_set` reorders and respaces the whole document, which the sync payload
 * would show. Malformed stored text throws, as `json_set` refused it.
 */
export function withHarnessVersion(
  stored: string | null,
  report: { readonly harness: string; readonly version: string; readonly probedAt: string },
): string {
  const text = stored ?? '{}'
  JSON.parse(text)
  const document = minifiedJson(text)
  if (!document.startsWith('{')) return document
  const members = objectMembers(document)
  const at = members.findIndex(({ key }) => JSON.parse(key) === report.harness)
  const found = members[at]
  const previous: unknown = found === undefined ? undefined : JSON.parse(found.value)
  const field = (name: string) =>
    extracted(
      previous !== null && typeof previous === 'object' && !Array.isArray(previous)
        ? (previous as Record<string, unknown>)[name]
        : undefined,
    )
  const { probedAt } = report
  const lastSeen = field('lastSeen')
  const firstSeen = field('firstSeen') ?? probedAt
  const value = JSON.stringify({
    harness: report.harness,
    version:
      lastSeen !== null && sqliteLess(probedAt, lastSeen) ? field('version') : report.version,
    firstSeen: sqliteLess(probedAt, firstSeen) ? probedAt : firstSeen,
    lastSeen: lastSeen !== null && sqliteLess(probedAt, lastSeen) ? lastSeen : probedAt,
  })
  if (found === undefined) members.push({ key: JSON.stringify(report.harness), value })
  else members[at] = { key: found.key, value }
  return `{${members.map(({ key, value }) => `${key}:${value}`).join(',')}}`
}

const setInventoryOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ inventoryJson: sql.placeholder('inventoryJson') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

/** A live machine's stored inventory text (POD-8005). */
const inventoryJsonOf = prepared((db, t) =>
  db
    .select({ inventoryJson: t.machines.inventoryJson })
    .from(t.machines)
    .where(liveMachineById(t))
    .prepare(),
)

/** A live machine's stored served descriptors (POD-8005). */
const harnessDescriptorsOf = prepared((db, t) =>
  db
    .select({ harnessDescriptors: t.machines.harnessDescriptors })
    .from(t.machines)
    .where(liveMachineById(t))
    .prepare(),
)

const setHarnessDescriptorsOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ harnessDescriptors: sql.placeholder('harnessDescriptors') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

/** Scan diagnostics are saved per machine and read through any server process. */
const scanDiagnostics = preparedFamily((db, t, scope: 'machine' | 'all') =>
  db
    .select({ diagnostics: t.machines.conversationScanDiagnostics })
    .from(t.machines)
    .where(
      inWorkspace(
        t.machines,
        scope === 'machine' ? eq(t.machines.id, param(t.machines.id, 'id')) : undefined,
      ),
    )
    .prepare(),
)
const setScanDiagnostics = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ conversationScanDiagnostics: sql.placeholder('diagnostics') })
      .where(
        and(
          liveMachineById(t),
          sql`CAST(${t.machines.conversationScanDiagnostics} AS text) IS DISTINCT FROM CAST(${sql.placeholder('diagnostics')} AS text)`,
        ),
      )
      .returning(),
  ).prepare(),
)

const setBuildOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        appVersion: sql.placeholder('appVersion'),
        wireSchemaDigest: sql.placeholder('wireSchemaDigest'),
        installKind: sql.placeholder('installKind'),
        deliveryCapsJson: sql.placeholder('deliveryCapsJson'),
        // COALESCE, not a plain write: a report without a source must LEAVE the
        // recorded presence alone rather than clearing it.
        presenceSource: sql`COALESCE(${sql.placeholder('source')}, ${t.machines.presenceSource})`,
        buildReportedAt: sql.placeholder('at'),
      })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

const setSupervisorPresenceOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        appVersion: sql.placeholder('appVersion'),
        wireSchemaDigest: sql.placeholder('wireSchemaDigest'),
        installKind: sql.placeholder('installKind'),
        deliveryCapsJson: sql.placeholder('deliveryCapsJson'),
        presenceSource: 'supervisor',
        serviceReportJson: sql.placeholder('serviceReportJson'),
        buildReportedAt: sql.placeholder('at'),
        lastSeenAt: sql.placeholder('at'),
      })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

const setServiceAssignmentOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        serviceAssignmentJson: sql.placeholder('serviceAssignmentJson'),
        assignmentEvidenceJson: sql.placeholder('assignmentEvidenceJson'),
      })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

const setPresenceSourceOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ presenceSource: sql.placeholder('presenceSource') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

const tokenFactsOf = prepared((db, t) =>
  db
    .select({
      tokenHash: t.machines.tokenHash,
      revokedAt: t.machines.revokedAt,
      kind: t.machines.credentialKind,
      publicKey: t.machines.publicKey,
    })
    .from(t.machines)
    .where(liveMachineById(t))
    .prepare(),
)

/** The rotation CAS names the previous public key, or its absence: two shapes. */
const rotateCredentialOf = preparedFamily((db, t, previousKey: 'null' | 'key') =>
  captureWrite(
    db
      .update(t.machines)
      .set({ credentialKind: 'ed25519', tokenHash: '', publicKey: sql.placeholder('newPublicKey') })
      .where(
        inWorkspace(
          t.machines,
          eq(t.machines.id, param(t.machines.id, 'id')),
          isNull(t.machines.revokedAt),
          isNull(t.machines.supersededBy),
          eq(t.machines.credentialKind, param(t.machines.credentialKind, 'credentialKind')),
          eq(t.machines.tokenHash, param(t.machines.tokenHash, 'tokenHash')),
          previousKey === 'null'
            ? isNull(t.machines.publicKey)
            : eq(t.machines.publicKey, param(t.machines.publicKey, 'publicKey')),
        ),
      )
      .returning(),
  ).prepare(),
)

const adoptHostCredentialOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        credentialKind: 'ed25519',
        tokenHash: '',
        publicKey: sql.placeholder('publicKey'),
        serviceAssignmentJson: sql.placeholder('serviceAssignmentJson'),
        assignmentEvidenceJson: sql.placeholder('assignmentEvidenceJson'),
      })
      .where(
        inWorkspace(
          t.machines,
          eq(t.machines.id, param(t.machines.id, 'id')),
          isNull(t.machines.revokedAt),
          isNull(t.machines.supersededBy),
          eq(t.machines.credentialKind, 'bearer-hash'),
          eq(t.machines.tokenHash, param(t.machines.tokenHash, 'tokenHash')),
          isNull(t.machines.publicKey),
        ),
      )
      .returning(),
  ).prepare(),
)

const setUpdateChannelOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ updateChannelOverride: sql.placeholder('channel') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

const renameMachineOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ name: sql.placeholder('name') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

const custodianOf = prepared((db, t) =>
  db
    .select({ grantee: t.grants.grantee })
    .from(t.grants)
    .where(
      inWorkspace(
        t.grants,
        eq(t.grants.resourceKind, 'machine'),
        eq(t.grants.resourceId, param(t.grants.resourceId, 'id')),
        eq(t.grants.verb, 'manage'),
        eq(t.grants.custody, true),
      ),
    )
    .prepare(),
)

/** The machines one member holds custody of: their sole manage edges. */
const custodyOf = prepared((db, t) =>
  db
    .select({ id: t.grants.resourceId })
    .from(t.grants)
    .where(
      inWorkspace(
        t.grants,
        eq(t.grants.resourceKind, 'machine'),
        eq(t.grants.grantee, param(t.grants.grantee, 'grantee')),
        eq(t.grants.verb, 'manage'),
        eq(t.grants.custody, true),
      ),
    )
    .prepare(),
)

const enrollmentPlaceholders = {
  id: sql.placeholder('id'),
  name: sql.placeholder('name'),
  hostname: sql.placeholder('hostname'),
  tokenHash: sql.placeholder('tokenHash'),
  podiumManaged: sql.placeholder('podiumManaged'),
  credentialKind: sql.placeholder('credentialKind'),
  publicKey: sql.placeholder('publicKey'),
  serviceAssignmentJson: sql.placeholder('serviceAssignmentJson'),
  assignmentEvidenceJson: sql.placeholder('assignmentEvidenceJson'),
}

const insertEnrollment = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.machines)
      .values({
        workspaceId: WORKSPACE,
        ...enrollmentPlaceholders,
        createdAt: sql.placeholder('now'),
        lastSeenAt: sql.placeholder('now'),
      })
      .onConflictDoNothing()
      .returning(),
  ).prepare(),
)

const replaceRevokedEnrollment = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        ...enrollmentPlaceholders,
        revokedAt: null,
        availabilityJson: null,
        lastSeenAt: sql.placeholder('now'),
        inventoryJson: null,
        harnessVersionsJson: null,
        harnessDescriptors: null,
        conversationScanDiagnostics: null,
        serviceReportJson: null,
        appVersion: null,
        wireSchemaDigest: null,
        deliveryCapsJson: null,
        presenceSource: null,
        buildReportedAt: null,
      })
      .where(
        inWorkspace(
          t.machines,
          eq(t.machines.id, param(t.machines.id, 'id')),
          eq(t.machines.revokedAt, param(t.machines.revokedAt, 'replaceRevokedAt')),
          isNull(t.machines.supersededBy),
          sql`CASE WHEN ${t.machines.credentialKind} = 'ed25519' THEN ${t.machines.publicKey} ELSE ${t.machines.tokenHash} END = ${sql.placeholder('replaceIncarnation')}`,
        ),
      )
      .returning(),
  ).prepare(),
)

/** A cloud machine's `pending` row takes its key, once (docs/design/cloud-machines.md 5.1). */
const enrollPendingOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        credentialKind: 'ed25519',
        publicKey: sql.placeholder('publicKey'),
        hostname: sql.placeholder('hostname'),
        lastSeenAt: sql.placeholder('now'),
      })
      .where(
        inWorkspace(
          t.machines,
          eq(t.machines.id, param(t.machines.id, 'id')),
          sql`${t.machines.credentialKind} = 'pending'`,
          isNull(t.machines.revokedAt),
          isNull(t.machines.supersededBy),
        ),
      )
      .returning(),
  ).prepare(),
)

const supersedeMachineOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        supersededBy: sql.placeholder('replacementId'),
        revokedAt: sql`COALESCE(${t.machines.revokedAt}, ${sql.placeholder('now')})`,
        availabilityJson: null,
      })
      .where(inWorkspace(t.machines, eq(t.machines.id, param(t.machines.id, 'id'))))
      .returning(),
  ).prepare(),
)

const revokeMachineOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({
        revokedAt: sql`COALESCE(${t.machines.revokedAt}, ${sql.placeholder('now')})`,
        availabilityJson: null,
      })
      .where(inWorkspace(t.machines, eq(t.machines.id, param(t.machines.id, 'id'))))
      .returning(),
  ).prepare(),
)

const deleteMachineOf = prepared((db, t) =>
  captureWrite(
    db
      .delete(t.machines)
      .where(inWorkspace(t.machines, eq(t.machines.id, param(t.machines.id, 'id'))))
      .returning(),
  ).prepare(),
)

const deleteRegisteredRepositoriesRevision = prepared((db, t) =>
  captureWrite(
    db
      .delete(t.workspaceMeta)
      .where(
        inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, param(t.workspaceMeta.key, 'key'))),
      ),
  ).prepare(),
)

const touchMachineOf = prepared((db, t) =>
  captureWrite(
    db
      .update(t.machines)
      .set({ lastSeenAt: sql.placeholder('now'), hostname: sql.placeholder('hostname') })
      .where(liveMachineById(t))
      .returning(),
  ).prepare(),
)

export class MachinesRepository {
  readonly recordContext: MachineRecordContextRepository
  readonly committed: CommittedRows<typeof machines.$inferSelect>

  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  constructor(
    queries: WorkspaceQueries,
    private readonly grantRepository = new GrantsRepository(queries),
    readonly machineRecordWrites = grantRepository.machineRecordWrites,
  ) {
    this.recordContext = new MachineRecordContextRepository(queries, this.machineRecordWrites)
    this.committed = new CommittedRows(queries.createOrJoinTransaction, 'machines')
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /**
   * The query builder every method below reads through [spec rules 34, 34a].
   *
   * A GETTER, not a field assigned in the constructor: rule 35 makes transaction
   * routing ambient, so this has to resolve the ENCLOSING transaction on every
   * access, and a field frozen at construction never could. B1 changes this one
   * line; no call site moves.
   */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * A MACHINE'S PROOF OUTSIDE A SOCKET HELLO (POD-9106, the live directory): its key's signature
   * over `transcript`, or its bearer token, against its own row, as {@link proveMachineHello}.
   * `removed`: the credential is that row's, and the row is revoked (a superseded one always is).
   * Reads one row; writes nothing.
   */
  async proveCredential(
    machineId: MachineId,
    proof: { readonly token: string } | { readonly transcript: string; readonly signature: string },
  ): Promise<'proven' | 'removed' | 'refused'> {
    const row = await helloFactsOf(this.db).get({ id: machineId })
    if (row === undefined || !credentialMatches(row, proof)) return 'refused'
    return row.revokedAt === null && row.supersededBy === null ? 'proven' : 'removed'
  }

  /**
   * WHERE A RETIRED MACHINE SENTINEL IS STILL STORED — empty on every database
   * a supported install can be holding.
   *
   * This is the residue half of POD-318's one-time boot upgrade, kept after the
   * rewrite itself was retired (POD-3246). The rewrite folded `'local'` and
   * `'__local__'` rows onto the host's minted id; it could go because no
   * released binary ever wrote either value — the sentinels died on 2026-08-02
   * and the first release of any kind is v0.1.0-edge.1 on 2026-08-17 — so a
   * database that has ever been opened by a shipped Podium cannot contain one.
   *
   * The CHECK stays because the alternative to finding out is not finding out.
   * A database that somehow still carries a sentinel is one where the fleet
   * answers to a UUID while rows name a machine that does not exist, and that
   * is precisely how the placeholder era stranded people's sessions. The facade
   * refuses to boot on a non-empty answer rather than serving mixed identities.
   *
   * ONE STATEMENT, not one per table: each arm is an `EXISTS` that stops at the
   * first offending row, and a remote driver pays one round trip for the whole
   * scan instead of fourteen.
   */
  async legacyMachineSentinelSites(): Promise<string[]> {
    // CONSTANT-IDENTIFIER STATEMENT POD-3404 — a WHOLE statement, which rule 1 allows only behind the
    // search port and which this is not. Converted in the most literal form
    // pending the rule: the identifiers are the `MACHINE_ID_SITES` source
    // constant, never user input, and `machines-sentinel-scan.test.ts` derives
    // the same set from the schema and fails if a table grows a machine column
    // without appearing there. One statement for the complete census is the
    // method's documented choice about round trips, not an accident.
    // The statement is built once, in `legacySentinelScan`.
    const rows = await executeRaw(legacySentinelScan(this.db))
    return rows.map((r) => r.site)
  }

  /** Legacy enrollment input names the personal grantee explicitly. Refreshing
   * an existing custodian never transfers custody. */
  async upsertMachine(m: {
    id: string
    name: string
    hostname: string
    tokenHash: string
    ownerUserId: UserId | null
    podiumManaged?: boolean
    assignment?: MachineServiceAssignment
    assignmentEvidence?: z.infer<typeof AssignmentEvidence>
  }): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.createOrJoinTransaction(async () => {
        const now = new Date().toISOString()
        const result = await this.committed.write(
          async () =>
            await upsertEnrolledMachine(this.db).all({
              // EXTERNAL INPUT BRAND DECODE: daemon enrollment supplies its proposed
              // id as a string; the repository is the write boundary that brands it.
              id: m.id as MachineId,
              name: m.name,
              hostname: m.hostname,
              tokenHash: m.tokenHash,
              now,
              podiumManaged: m.podiumManaged ?? true,
              serviceAssignmentJson: JSON.stringify(
                m.assignment ?? { server: false, agentExecution: false },
              ),
              assignmentEvidenceJson: JSON.stringify(
                m.assignmentEvidence ?? { version: 1, source: 'enrollment', requestId: m.id },
              ),
            }),
          'upsert',
        )
        if (result.changes === 1 && m.ownerUserId && (await this.custodian(m.id)) === null)
          await this.setMachineOwner(m.id, m.ownerUserId)
      })
    })
  }

  async listMachines(): Promise<MachineRecord[]> {
    return (await machinesByCreation(this.db).all()).map(machineRecordFromRow)
  }

  /** How many live machines the workspace has: what a plan's machine limit counts (POD-8439). */
  async liveCount(): Promise<number> {
    const [row] = await liveMachineCount(this.db).all()
    return row?.count ?? 0
  }

  /** Every machine is affected by a member's standing or a fleet-wide input. */
  async recordIds(): Promise<MachineId[]> {
    return (await machineRecordIds(this.db).all()).map(({ id }) => id)
  }

  async *recordPages(pageSize = 500): AsyncGenerator<MachineRecord[]> {
    let after: MachineId | undefined
    for (;;) {
      const rows = await machineRecordPage(this.db, after === undefined ? 'start' : 'after').all({
        after: after ?? '',
        limit: pageSize,
      })
      if (rows.length) yield rows.map(machineRecordFromRow)
      if (rows.length < pageSize) return
      after = rows[rows.length - 1]!.id
    }
  }

  /** A command needs the target and its cloud membership in the same read.
   * Neither the inventory nor a second read of a local machine is needed. */
  async commandTarget(id: MachineId) {
    const row = await machineById(this.db).get({ id })
    return row && { revokedAt: row.revokedAt, cloud: row.cloudPurpose !== null }
  }

  async getMachine(id: string): Promise<MachineRecord | undefined> {
    const r = await machineById(this.db).get({ id: id as MachineId })
    if (!r) return undefined
    return machineRecordFromRow(r)
  }

  /** The saved setting, read independently of the synced machine record. */
  async getLogLevel(
    id: MachineId,
  ): Promise<{ revision: number; value: DaemonLogLevelSettingValue } | undefined> {
    const row = await logLevelOf(this.db).get({ id })
    if (row === undefined || row.value === null) return undefined
    return {
      revision: row.revision,
      value: DaemonLogLevelSettingValue.parse(JSON.parse(row.value)),
    }
  }

  /** Only the selection and reply fields: no inventory or synced machine record hydration. */
  async logLevelTargets(
    id?: MachineId,
  ): Promise<{ id: MachineId; name: string; connected: boolean }[]> {
    const rows = await logLevelTargetsOf(this.db, id === undefined ? 'all' : 'one').all(
      id === undefined ? {} : { id },
    )
    return rows
      .filter((row) => id !== undefined || parseAssignment(row.assignment).agentExecution)
      .map((row) => ({
        id: row.id,
        name: row.name,
        connected: parseStored(MachineAvailability, row.availability)?.daemon === true,
      }))
  }

  /** Save a whole selection in the caller's transaction, with one write per bounded batch. */
  async setLogLevels(ids: readonly MachineId[], value: DaemonLogLevelSettingValue): Promise<void> {
    const unique = [...new Set(ids)]
    const text = JSON.stringify(DaemonLogLevelSettingValue.parse(value))
    await this.createOrJoinTransaction(async () => {
      for (let offset = 0; offset < unique.length; offset += 500) {
        const chunk = unique.slice(offset, offset + 500)
        const size = inListSize(chunk.length)
        await setLogLevelsOf(this.db, size).run({ ...inListValues(chunk, size), value: text })
      }
    })
  }

  /** {@link getMachine} for many ids in one query per 500; a missing id is absent. */
  async getMachines(ids: readonly string[]): Promise<Map<string, MachineRecord>> {
    const out = new Map<string, MachineRecord>()
    const unique = [...new Set(ids)]
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const size = inListSize(chunk.length)
      for (const row of await machinesByIds(this.db, size).all(inListValues(chunk, size))) {
        const record = machineRecordFromRow(row)
        out.set(record.id, record)
      }
    }
    return out
  }

  /** Explicit assignment add/remove; attachment never calls this transition. */
  async addMachineComponent(id: string, component: MachineComponent): Promise<boolean> {
    const row = await this.getMachine(id)
    if (!row || row.revokedAt || row.components?.includes(component)) return false
    await this.setServiceAssignment(
      id,
      {
        ...row.serviceAssignment,
        ...(component === 'server' ? { server: true } : { agentExecution: true }),
      },
      { version: 1, source: 'assignment-add', requestId: `${id}:${component}:add` },
    )
    return true
  }

  /**
   * Write the machine's availability. `onlyInEpoch`: only where the stored availability carries
   * that epoch (a detach: it must not undo another registry's attach, POD-8180).
   */
  async setAvailability(
    id: string,
    availability: z.infer<typeof MachineAvailability>,
    options?: { readonly onlyInEpoch?: string },
  ): Promise<void> {
    const value = MachineAvailability.parse(availability)
    const epoch = options?.onlyInEpoch
    await this.committed.write(
      async () =>
        epoch === undefined
          ? await setAvailabilityOf(this.db).all({
              id: id as MachineId,
              availabilityJson: JSON.stringify(value),
            })
          : await setAvailabilityInEpochOf(this.db).all({
              id: id as MachineId,
              availabilityJson: JSON.stringify(value),
              epoch,
            }),
      'upsert',
    )
  }

  /** See {@link clearOtherEpochsOf}. Answers how many machines were still marked as attached. */
  async clearAvailabilityOfOtherEpochs(epoch: string): Promise<number> {
    const cleared = await this.committed.write(
      async () => await clearOtherEpochsOf(this.db).all({ epoch }),
      'upsert',
    )
    return cleared.changes
  }

  /** One atomic replacement per harness; delayed reports cannot roll back the latest version. */
  async recordHarnessVersion(
    id: MachineId,
    report: {
      harness: string
      version: string
      probedAt: string
    },
  ): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      // Read, set and write in one write transaction: the write lock keeps every
      // other writer of the document out between the read and the write.
      await this.createOrJoinTransaction(async () => {
        const row = await harnessVersionsOf(this.db).get({ id })
        await this.committed.write(
          async () =>
            row === undefined
              ? []
              : await setHarnessVersionsOf(this.db).all({
                  id,
                  harnessVersionsJson: withHarnessVersion(row.harnessVersionsJson, report),
                }),
          'upsert',
        )
      })
    })
  }

  /** Persist a daemon-reported inventory (#222) as the raw JSON blob. */
  async setMachineInventory(id: string, inventoryJson: string): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () => await setInventoryOf(this.db).all({ id: id as MachineId, inventoryJson }),
        'upsert',
      )
    })
  }

  /**
   * A live machine's stored inventory as its JSON text (POD-8005): `undefined` when there is no
   * live machine, `null` before its first report.
   */
  async inventoryJson(id: MachineId): Promise<string | null | undefined> {
    const rows = await inventoryJsonOf(this.db).all({ id })
    return rows[0] === undefined ? undefined : (rows[0].inventoryJson ?? null)
  }

  /**
   * A live machine's served harness descriptors as their JSON text (POD-8005): `undefined` when
   * there is no live machine, `null` before its first report.
   */
  async harnessDescriptorsJson(id: MachineId): Promise<string | null | undefined> {
    const rows = await harnessDescriptorsOf(this.db).all({ id })
    return rows[0] === undefined ? undefined : (rows[0].harnessDescriptors ?? null)
  }

  /**
   * Save a machine's served harness descriptors (POD-8005). The column is on no synced record:
   * the write reaches no change log.
   */
  async setHarnessDescriptors(id: MachineId, descriptorsJson: string): Promise<void> {
    await this.committed.write(
      async () =>
        await setHarnessDescriptorsOf(this.db).all({ id, harnessDescriptors: descriptorsJson }),
      'upsert',
    )
  }

  async conversationScanDiagnostics(id?: MachineId): Promise<ConversationDiagnosticWire[]> {
    const rows = await scanDiagnostics(this.db, id === undefined ? 'all' : 'machine').all(
      id === undefined ? {} : { id },
    )
    return rows.flatMap((row) =>
      row.diagnostics
        ? (parseStored(ConversationDiagnosticWire.array(), row.diagnostics) ?? [])
        : [],
    )
  }

  /** The diagnostics column is outside the synced record and changes no client feed. */
  async setConversationScanDiagnostics(
    id: MachineId,
    diagnostics: ConversationDiagnosticWire[],
  ): Promise<void> {
    await this.committed.write(
      async () =>
        await setScanDiagnostics(this.db).all({ id, diagnostics: JSON.stringify(diagnostics) }),
      'upsert',
    )
  }

  /** Persist a compatibility-path build report. */
  async setMachineBuild(
    id: string,
    build: PeerBuild,
    caps: string[],
    at: string,
    source?: MachinePresenceSource,
  ): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () =>
          await setBuildOf(this.db).all({
            id: id as MachineId,
            appVersion: build.appVersion ?? null,
            wireSchemaDigest: build.wireSchemaDigest ?? null,
            installKind: build.installKind ?? null,
            deliveryCapsJson: JSON.stringify(caps),
            source: source ?? null,
            at,
          }),
        'upsert',
      )
    })
  }

  /** One supervisor report atomically owns presence, build and service truth. */
  async setSupervisorPresence(
    id: string,
    build: PeerBuild,
    caps: string[],
    services: MachineServiceReport,
    at: string,
  ): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () =>
          await setSupervisorPresenceOf(this.db).all({
            id: id as MachineId,
            appVersion: build.appVersion ?? null,
            wireSchemaDigest: build.wireSchemaDigest ?? null,
            installKind: build.installKind ?? null,
            deliveryCapsJson: JSON.stringify(caps),
            serviceReportJson: JSON.stringify(services),
            at,
          }),
        'upsert',
      )
    })
  }

  async setServiceAssignment(
    id: string,
    assignment: MachineServiceAssignment,
    evidence: z.infer<typeof AssignmentEvidence> = {
      version: 1,
      source: 'assignment',
      requestId: id,
    },
  ): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      MachineServiceAssignment.parse(assignment)
      AssignmentEvidence.parse(evidence)
      await this.committed.write(
        async () =>
          await setServiceAssignmentOf(this.db).all({
            id: id as MachineId,
            serviceAssignmentJson: JSON.stringify(assignment),
            assignmentEvidenceJson: JSON.stringify(evidence),
          }),
        'upsert',
      )
    })
  }

  /** The server-bit guard and replacement share a transaction with transfer. */
  async replaceExecutionAssignment(
    id: string,
    assignment: MachineServiceAssignment,
    evidence: z.infer<typeof AssignmentEvidence>,
  ): Promise<'updated' | 'missing' | 'server-transfer-required'> {
    return this.createOrJoinTransaction(async () => {
      const row = await this.getMachine(id)
      if (!row || row.revokedAt) return 'missing'
      if (row.serviceAssignment.server !== assignment.server) return 'server-transfer-required'
      await this.setServiceAssignment(id, assignment, evidence)
      return 'updated'
    })
  }

  /** Move only the server bit. S5 moves the caller out of boot provisioning. */
  async transferServerAssignment(
    sourceId: string,
    targetId: string,
    requestId: string,
  ): Promise<void> {
    await this.createOrJoinTransaction(async () => {
      const source = await this.getMachine(sourceId)
      const target = await this.getMachine(targetId)
      if (!source || source.revokedAt || !target || target.revokedAt)
        throw new Error('server transfer requires both enrolled machines')
      const evidence = { version: 1 as const, source: 'server-transfer', requestId }
      await this.setServiceAssignment(
        sourceId,
        { ...source.serviceAssignment, server: false },
        evidence,
      )
      await this.setServiceAssignment(
        targetId,
        { ...target.serviceAssignment, server: true },
        evidence,
      )
    })
  }

  async setPresenceSource(id: string, source: MachinePresenceSource): Promise<void> {
    await this.committed.write(
      async () =>
        await setPresenceSourceOf(this.db).all({ id: id as MachineId, presenceSource: source }),
      'upsert',
    )
  }

  /** Constant-time token comparison using sha-256 hex. */
  async getMachineByToken(id: string, token: string): Promise<boolean> {
    const row = await tokenFactsOf(this.db).get({ id: id as MachineId })
    return !!row && credentialProves({ ...row, credentialKind: row.kind }, { token })
  }

  /** The stored discriminator is authoritative; never attempt another credential kind. */
  async verifyMachineSignature(
    id: MachineId,
    transcript: string,
    signature: string,
  ): Promise<boolean> {
    const row = await machineRowById(this.db).get({ id })
    return !!row && credentialProves(row, { transcript, signature })
  }

  /** New-key possession permits a lost-ack retry; replacement itself is a CAS.
   * The wire public key is the key id, so an id cannot be rebound to other bytes. */
  async rotateCredential(
    id: MachineId,
    rotation: MachineCredentialRotation,
    transcript: string,
  ): Promise<boolean> {
    if (
      rotation.newKeyId !== rotation.newPublicKey ||
      !verifyWithMachineKey(rotation.newPublicKey, transcript, rotation.newSignature)
    )
      return false
    const row = await machineRowById(this.db).get({ id })
    if (!row || row.revokedAt !== null || row.supersededBy !== null) return false
    if (
      row.credentialKind === 'ed25519' &&
      row.tokenHash === '' &&
      row.publicKey === rotation.newPublicKey
    )
      return true
    const previous = rotation.previous
    if (previous.kind === 'ed25519') {
      if (
        row.credentialKind !== 'ed25519' ||
        row.tokenHash !== '' ||
        row.publicKey !== previous.publicKey ||
        !verifyWithMachineKey(previous.publicKey, transcript, previous.signature)
      )
        return false
    } else {
      if (row.credentialKind !== 'bearer-hash' || row.publicKey !== null || !row.tokenHash)
        return false
      const hash = Buffer.from(createHash('sha256').update(previous.token).digest('hex'))
      const expected = Buffer.from(row.tokenHash)
      if (hash.length !== expected.length || !timingSafeEqual(hash, expected)) return false
    }
    const result = await this.committed.write(
      async () =>
        await rotateCredentialOf(this.db, row.publicKey === null ? 'null' : 'key').all({
          id,
          newPublicKey: rotation.newPublicKey,
          credentialKind: row.credentialKind,
          tokenHash: row.tokenHash,
          ...(row.publicKey === null ? {} : { publicKey: row.publicKey }),
        }),
      'upsert',
    )
    // A simultaneous retry of the same intent may have won the CAS.
    return (
      result.changes === 1 ||
      (await this.verifyMachineSignature(id, transcript, rotation.newSignature))
    )
  }

  /**
   * Re-key the server host's own pre-enrollment row (POD-5931).
   *
   * Releases before setup enrollment authenticated the host's local daemon with the
   * same-host bootstrap secret and stored its row as `bearer-hash`. That secret is no
   * longer a machine credential, so an upgraded host would otherwise keep a row nothing
   * can authenticate as. The caller has already proved the id is THIS host's (it comes
   * from the server's own state dir); this CAS only ever moves a live, unsuperseded
   * bearer row onto a key, never one that already carries a key. Retrying with the
   * same key after a lost acknowledgement answers true.
   */
  async adoptLegacyHostCredential(
    id: MachineId,
    publicKey: string,
    assignment: MachineServiceAssignment,
    evidence: z.infer<typeof AssignmentEvidence>,
  ): Promise<boolean> {
    return await this.machineRecordWrites.compare(async () => {
      MachineServiceAssignment.parse(assignment)
      AssignmentEvidence.parse(evidence)
      const row = await machineRowById(this.db).get({ id })
      if (!row || row.revokedAt !== null || row.supersededBy !== null) return false
      if (row.credentialKind === 'ed25519')
        return row.tokenHash === '' && row.publicKey === publicKey
      if (row.credentialKind !== 'bearer-hash' || row.publicKey !== null) return false
      const result = await this.committed.write(
        async () =>
          await adoptHostCredentialOf(this.db).all({
            id,
            publicKey,
            serviceAssignmentJson: JSON.stringify(assignment),
            assignmentEvidenceJson: JSON.stringify(evidence),
            tokenHash: row.tokenHash,
          }),
        'upsert',
      )
      return result.changes === 1
    })
  }

  /** Persist the operator-selected update authority for one managed machine.
   *  `null` clears the pin and returns the machine to the fleet default (POD-1882). */
  async setUpdateChannel(
    id: string,
    channel: UpdateChannelValue | null,
    writer?: Pick<LedgerWriter, 'commit'>,
  ): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () => await setUpdateChannelOf(this.db).all({ id: id as MachineId, channel }),
        'upsert',
      )
    }, writer)
  }

  async renameMachine(
    id: string,
    name: string,
    writer?: Pick<LedgerWriter, 'commit'>,
  ): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () => await renameMachineOf(this.db).all({ id: id as MachineId, name }),
        'upsert',
      )
    }, writer)
  }

  /** Custody is queried from its sole manage edge; never inferred from a row. */
  async custodian(id: string): Promise<UserId | null> {
    const edge = await custodianOf(this.db).get({ id })
    return edge ? (edge.grantee as UserId) : null
  }

  /** The ids of the machines this member holds custody of (POD-6301). */
  async custodyMachineIds(grantee: UserId): Promise<MachineId[]> {
    return (await custodyOf(this.db).all({ grantee })).map((row) => row.id as MachineId)
  }

  /** Change personal custody and its rights in the same transaction. Existing
   * shares remain records; without a custody edge they confer no machine access. */
  async setMachineOwner(id: string, grantee: UserId | null): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.createOrJoinTransaction(async () => {
        const machine = await this.getMachine(id)
        if (!machine || machine.revokedAt) return
        const previous = await this.custodian(id)
        if (previous === grantee) return
        if (previous) {
          await this.grantRepository.remove('machine', id, previous, 'use')
          await this.grantRepository.remove('machine', id, previous, 'manage')
        }
        if (grantee) {
          // One act, one timestamp: both edges sort by created_at and then by key.
          const createdAt = new Date().toISOString()
          for (const verb of ['use', 'manage'] as const)
            await this.grantRepository.upsert({
              resourceKind: 'machine',
              resourceId: id,
              grantee,
              verb,
              custody: verb === 'manage',
              owner: grantee,
              visibility: 'owned-compute',
              createdAt,
              actorKind: 'user',
              actorId: grantee,
              onBehalfOf: grantee,
            })
        }
      })
    })
  }

  /** Internal credential identity used to scope a replacement code; never projected. */
  async credentialIncarnation(id: MachineId): Promise<string | undefined> {
    const row = await machineRowById(this.db).get({ id })
    if (!row) return undefined
    return row.credentialKind === 'ed25519' && row.tokenHash === ''
      ? (row.publicKey ?? undefined)
      : row.credentialKind === 'bearer-hash' && row.publicKey === null
        ? row.tokenHash
        : undefined
  }

  /** One winner: ordinary enrollment cannot overwrite an existing identity. */
  async enrollMachine(
    m: {
      id: MachineId
      name: string
      hostname: string
      tokenHash: string
      /** 'pending': a cloud machine's row before its daemon enrolled (POD-8516): token hash ''
       *  and no public key, so no credential matches it. */
      credentialKind?: 'bearer-hash' | 'ed25519' | 'pending'
      publicKey?: string | null
      ownerUserId: UserId | null
      podiumManaged: boolean
      assignment: MachineServiceAssignment
      assignmentEvidence: z.infer<typeof AssignmentEvidence>
    },
    replaceRevokedAt?: string,
    replaceIncarnation?: string,
  ): Promise<boolean> {
    return this.machineRecordWrites.compare(async () => {
      const now = new Date().toISOString()
      return this.createOrJoinTransaction(async () => {
        const { assignment, assignmentEvidence, ownerUserId, ...identity } = m
        const enrollment = {
          ...identity,
          credentialKind: identity.credentialKind ?? ('bearer-hash' as const),
          publicKey: identity.publicKey ?? null,
          serviceAssignmentJson: JSON.stringify(MachineServiceAssignment.parse(assignment)),
          assignmentEvidenceJson: JSON.stringify(AssignmentEvidence.parse(assignmentEvidence)),
        }
        const values = {
          id: enrollment.id,
          name: enrollment.name,
          hostname: enrollment.hostname,
          tokenHash: enrollment.tokenHash,
          podiumManaged: enrollment.podiumManaged,
          credentialKind: enrollment.credentialKind,
          publicKey: enrollment.publicKey,
          serviceAssignmentJson: enrollment.serviceAssignmentJson,
          assignmentEvidenceJson: enrollment.assignmentEvidenceJson,
          now,
        }
        const result = await this.committed.write(
          async () =>
            replaceRevokedAt === undefined
              ? await insertEnrollment(this.db).all(values)
              : await replaceRevokedEnrollment(this.db).all({
                  ...values,
                  replaceRevokedAt,
                  replaceIncarnation: replaceIncarnation ?? '',
                }),
          'upsert',
        )
        if (result.changes === 1) {
          await this.grantRepository.removeAllForResource('machine', m.id)
          if (ownerUserId) await this.setMachineOwner(m.id, ownerUserId)
        }
        return result.changes === 1
      })
    })
  }

  /**
   * A deleted sandbox work can come back to (POD-9333): the machine just revoked is `owner`'s
   * again, with no key, waiting for the daemon of a new sandbox. False when it is not revoked.
   */
  async reviveSandboxMachine(id: MachineId, owner: UserId): Promise<boolean> {
    const [facts, machine] = [await helloFactsOf(this.db).get({ id }), await this.getMachine(id)]
    if (!facts?.revokedAt || facts.supersededBy !== null || !machine) return false
    return await this.enrollMachine(
      {
        id,
        name: machine.name,
        hostname: '',
        tokenHash: '',
        credentialKind: 'pending',
        ownerUserId: owner,
        podiumManaged: true,
        assignment: { server: false, agentExecution: true },
        assignmentEvidence: { version: 1, source: 'cloud-create', requestId: id },
      },
      facts.revokedAt,
      (facts.credentialKind === 'ed25519' ? facts.publicKey : facts.tokenHash) ?? '',
    )
  }

  /** Whether this is a live cloud machine row that no daemon enrolled into yet. */
  async awaitsEnrollment(id: MachineId): Promise<boolean> {
    const row = await helloFactsOf(this.db).get({ id })
    return (
      row !== undefined &&
      row.credentialKind === 'pending' &&
      row.revokedAt === null &&
      row.supersededBy === null
    )
  }

  /**
   * Turn a `pending` row into an enrolled machine with `publicKey`. Its name, custody and
   * assignment were decided when the row was made and stay. False when the row is no longer
   * pending: another pair won, or the machine was deleted.
   */
  async enrollPendingMachine(m: {
    id: MachineId
    publicKey: string
    hostname: string
  }): Promise<boolean> {
    return await this.machineRecordWrites.compare(async () => {
      const result = await this.committed.write(
        async () => await enrollPendingOf(this.db).all({ ...m, now: new Date().toISOString() }),
        'upsert',
      )
      return result.changes === 1
    })
  }

  /** Supersession is terminal, including for previously issued replacement codes. */
  async supersedeMachine(id: MachineId, replacementId: MachineId): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () =>
          await supersedeMachineOf(this.db).all({
            id,
            replacementId,
            now: new Date().toISOString(),
          }),
        'upsert',
      )
    })
  }

  /** Retain identity and attribution while permanently refusing this credential. */
  async revokeMachine(id: MachineId): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () => await revokeMachineOf(this.db).all({ id, now: new Date().toISOString() }),
        'upsert',
      )
    })
  }

  async deleteMachine(id: string): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.createOrJoinTransaction(async () => {
        await this.committed.write(
          async () => await deleteMachineOf(this.db).all({ id: id as MachineId }),
          'delete',
        )
        await deleteRegisteredRepositoriesRevision(this.db).run({
          key: `registered-repositories.${id}`,
        })
      })
    })
  }

  async touchMachine(id: string, hostname: string): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.committed.write(
        async () =>
          await touchMachineOf(this.db).all({
            id: id as MachineId,
            now: new Date().toISOString(),
            hostname,
          }),
        'upsert',
      )
    })
  }
}
