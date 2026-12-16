/**
 * THE API-ALONE HARNESS (POD-8185; design "API without session objects", POD-8105, section 3.3
 * item 5). docs/agents/testing.md, "The api-alone harness", says how a task adds a row.
 *
 * One database, on either engine. Process A has only the `api` role: it builds no live
 * composition, and every live constructor of its census (`live/live-census.ts`) stays at 0.
 * Process M has only the `machine` role and holds the workspace, with a daemon linked to it.
 * Process C is a COMBINED reference process (every role) on a COPY of the same database, with
 * the same daemon linked: the database is copied once, after the fixtures are seeded and before
 * the first request (A and M are stopped for the copy and started again).
 *
 * For each driven row of `API_SURFACE` and each of its cases, the harness:
 *
 * 1. reads A's census: no live constructor built, no `live/` timer armed;
 * 2. snapshots both databases (every table, and the change log's head);
 * 3. sends the same request with the same input to A and to C;
 * 4. waits until both have run their after-commit work and the records they wrote (`settle`:
 *    A, then M, which runs A's records; C runs its own), including each fake daemon's saved
 *    receipts of the commands offered to it;
 * 5. reads A's census again: still nothing live after the call and its after-commit work (no
 *    request can reach a session object, a terminal or a machine connection: POD-8190 deleted
 *    the door to them);
 * 6. compares A's and C's answer, the rows each request wrote (each table's rows added and
 *    removed against the snapshot) and the change-log rows after each head.
 *
 * NORMALIZED BEFORE THEY ARE COMPARED (`normalize`): a time (an ISO date, an epoch in
 * milliseconds within a day of now, or any number under a key ending in `At`/`_at`) becomes
 * `<time>`; a change-log or receipt position (`seq`) becomes `<seq>`; an id-like string that
 * a world's database did not hold before the harness's first request is named by when the world
 * minted it, `<minted N.k>` ({@link MintedIds}): each side is judged against its own snapshots,
 * so an id minted on A matches the one minted on C in its own case and in every later one;
 * a machine's attach `epoch` becomes `<epoch>` (each process attaches the daemon itself) and a
 * search `score` is rounded to four places (it weighs an age at the request's moment).
 * Tables the processes write on their own, whatever the request, are left out of the row
 * comparison and named in {@link BACKGROUND_TABLES}; a process's own rows and stamps in a table
 * a request also writes, in {@link BACKGROUND_ROWS} and {@link BACKGROUND_COLUMNS}.
 *
 * PER-PROCESS VALUES ARE LEFT OUT BY NAME: a case whose answer holds values that are the
 * answering process's own (`perf.*`, POD-8164: its rings, counters, id and roles) names those keys
 * in `perProcess` with its reason; {@link withoutPerProcess} replaces each by `<per-process>` in
 * both answers, so everything else (the keys present, the status, the rows, the change log) is
 * still compared.
 *
 * A row that fails is reported by entry and case with every difference; the test fails. A row
 * is never re-marked silently: the census test holds `API_DRIVEN` to the inputs.
 */
import { type AddressInfo, createServer } from 'node:net'
import { asMutationId, mintDeviceId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, CAP_SESSION_ACCESS } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  contextReadFailure,
  type DaemonMessage,
  type SessionContextReadInput,
} from '@podium/protocol/daemon'
import { isPasswordHash } from '@podium/runtime/auth-store'
import type WebSocket from 'ws'
import { API_SURFACE } from '../api-surface'
import { LIVE_CONSTRUCTORS, type LiveCensus } from '../live/live-census'
import { appRouter } from '../router'
import { API_ALONE_FIRST_FRAMES, apiAloneDaemon } from './api-alone-daemon'
import {
  API_ALONE_AUTOMATION_RUN_AT,
  API_ALONE_INPUTS,
  API_ALONE_ISSUE_SEEDS,
  API_ALONE_ISSUES,
  API_ALONE_OFFER_AT,
  API_ALONE_WORKFLOW_NAMES,
  type ApiAloneCase,
  type ApiAloneFixtures,
  type ApiAloneIssue,
  ISSUES_WITH_A_SESSION,
  WAIT_RECORDS,
} from './api-alone-inputs'
import { OPTIONAL, sampleOf, type ZodLike } from './api-alone-schema'
import { seedSurfaceFixtures } from './api-process-proof/seed'
import type { StoredSurfaceRecords } from './api-process-proof/seed-records'
import type { CoreApiAloneOp, CoreChangeRow, CoreSnapshot } from './core-test-api-alone'
import {
  type CoreSessionRowOp,
  type CoreTestDaemon,
  type CoreTestRoute,
  type FeedTestClient,
  fetchCoreDiagnostics,
  openFeedClient,
  startCoreTestCluster,
} from './core-test-cluster'
import { TestRouter } from './many-workspaces/router'
import {
  connectPgTest,
  pgUrlForDatabase,
  quotePgIdentifier,
  type TestStoreEngine,
} from './pg-test-database'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

/**
 * The api process and the machine process of the world under test, and a second api process on
 * the same database (POD-8164 acceptance 2: a write through it wakes a wait on A).
 */
const A = 0
const M = 1
const B = 2

/**
 * Tables a process writes on its own while the harness waits, whatever the request: left out of
 * the row comparison (the change log is compared on its own). Each with its reason.
 */
export const BACKGROUND_TABLES: Readonly<Record<string, string>> = {
  jobs: 'job runners claim, renew and reschedule their rows on their own clock',
  machine_links: "the link holder renews its link's lease on its own clock (POD-8030)",
  steward_state:
    "the steward's poll job moves its event cursor over the change log on its own clock, in whichever process runs the job (POD-8163: it landed inside the planted no-op on SQLite)",
  git_watch_lists:
    "GitRefWatchRefresh rebuilds the machine's derived watched-ref setting on its own debounce boundary after saved-record changes; a started worktree can reach that boundary in different cases on M and C",
}

/**
 * Columns a process maintains on its own schedule in a table a request may also write: left out of
 * the row comparison, so a row whose only difference is one of them is no difference.
 */
const SIGN_IN_LAST_USE = {
  columns: ['last_seen_at', 'updated_at'],
  why: "the auth layer stamps a sign-in's last use at most once a window, on whichever request comes first",
}

export const BACKGROUND_COLUMNS: Readonly<Record<string, { columns: string[]; why: string }>> = {
  // The sign-ins: `session` on Postgres, `identity_session` on SQLite.
  session: SIGN_IN_LAST_USE,
  identity_session: SIGN_IN_LAST_USE,
  machines: {
    columns: ['availability_json'],
    why: "the link holder writes its link's availability, with its own link epoch, when the daemon links (a daemon level writes the same row, POD-8164)",
  },
  session_parking_facts: {
    columns: ['revision'],
    why: "the derived setting's revision counts observed viewer attach/detach transitions, which its refresh queue can coalesce differently in each world; the facts themselves are compared",
  },
}

/**
 * Rows a request writes whose ids each world mints for itself, also in a LATER case, where the
 * row is already known and its id is not judged new: in a matching row every UUID becomes
 * `<minted>` before it is compared.
 */
export const MINTED_ROWS: Readonly<
  Record<string, { row: (row: Record<string, unknown>) => boolean; why: string }>
> = {
  workspace_meta: {
    row: (row) => String(row.key).startsWith('client_log_level'),
    why: "a client log level's raise id is minted by each request, and its answer row is named by the socket holder process of each world (POD-8164)",
  },
}

/**
 * Rows a process writes on its own, in a table a request may also write: left out of the row
 * comparison by what they are.
 */
export const BACKGROUND_ROWS: Readonly<
  Record<string, { row: (row: Record<string, unknown>) => boolean; why: string }>
> = {
  effects: {
    row: (row) => row.actor === 'system:repo-discovery.connect-scan',
    why: "the connect-scans job (POD-7303) starts a linked machine's scan on its own clock",
  },
  sync_access_moves: {
    row: (row) => row.human_id === '#through',
    why: "the recorded-through mark (POD-7585) is a change-log position, moved by whichever process records the log's access moves",
  },
}

/** A snapshot row as the comparison sees it: background columns dropped, background rows gone. */
function comparedRow(table: string, row: string): string | undefined {
  if (table === 'credential_secrets') {
    // AES-GCM draws a fresh nonce and ciphertext for each seal. The surface sender verifies
    // the stored plaintext's digest against its synthetic input in each world separately.
    return JSON.stringify({ ...JSON.parse(row), ciphertext: '<sealed>', nonce: '<seal nonce>' })
  }
  const columns = BACKGROUND_COLUMNS[table]
  const rows = BACKGROUND_ROWS[table]
  const minted = MINTED_ROWS[table]
  if (columns === undefined && rows === undefined && minted === undefined) return row
  const parsed = JSON.parse(row) as Record<string, unknown>
  if (minted?.row(parsed) === true) return row.replace(UUID_IN_TEXT, '<minted>')
  if (rows?.row(parsed) === true) return undefined
  if (columns === undefined) return row
  for (const column of columns.columns) delete parsed[column]
  return JSON.stringify(parsed)
}

/** What a process answered: the HTTP status and the parsed body. */
export interface ApiAloneAnswer {
  readonly status: number
  readonly body: unknown
}

/** One process of the harness, as a row's sender sees it. */
export interface ApiAloneProcess {
  readonly name: 'A' | 'C'
  readonly route: CoreTestRoute
  op(op: CoreApiAloneOp): Promise<unknown>
}

/** A row the harness drives: its entry, its cases, and how a request of it is sent. */
export interface DrivenRow {
  readonly entry: string
  readonly cases: readonly ApiAloneCase[]
  send(to: ApiAloneProcess, input: unknown, which: ApiAloneCase): Promise<ApiAloneAnswer>
}

export interface RowFailure {
  readonly entry: string
  readonly case: string
  readonly problems: readonly string[]
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function answerOf(response: Response): Promise<ApiAloneAnswer> {
  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // Not JSON: compared as text.
  }
  return { status: response.status, body }
}

/** A tRPC query or mutation, as a client app sends it without batching. */
export async function sendProcedure(
  to: ApiAloneProcess,
  name: string,
  type: 'query' | 'mutation',
  input: unknown,
): Promise<ApiAloneAnswer> {
  const url = new URL(`${to.route.httpUrl}/trpc/${name}`)
  if (type === 'query') {
    if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
    return await answerOf(await fetch(url, { headers: to.route.clientHeaders }))
  }
  // A single-call batch with no index0 represents omitted input on the JSON wire. A
  // literal null and an empty JSON request body are different inputs to tRPC.
  if (input === undefined) url.searchParams.set('batch', '1')
  const answer = await answerOf(
    await fetch(url, {
      method: 'POST',
      headers: { ...to.route.clientHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(input === undefined ? {} : input),
    }),
  )
  if (input !== undefined) return answer
  if (!Array.isArray(answer.body) || answer.body.length !== 1)
    throw new Error(`expected one tRPC batch answer: ${JSON.stringify(answer)}`)
  return { ...answer, body: answer.body[0] }
}

/** The existing agent-principal test IPC and the person's real HTTP sync entry. */
export async function sendSyncCommand(
  to: ApiAloneProcess,
  command: string,
  sent: { mutationId: string; input: unknown; agent?: string },
  version = 1,
): Promise<ApiAloneAnswer> {
  if (sent.agent !== undefined) {
    return {
      // This is a private control reply, not an HTTP response.
      status: 200,
      body: await to.op({
        op: 'agent',
        sessionId: sent.agent,
        call: { kind: 'sync', command, mutationId: sent.mutationId, input: sent.input },
      }),
    }
  }
  return await sendProcedure(to, 'sync.submit', 'mutation', {
    mutationId: sent.mutationId,
    command,
    version,
    input: sent.input,
  })
}

/** The rows of `API_SURFACE` in the driven set, with their inputs and senders. */
export function drivenRows(): DrivenRow[] {
  const procedures = appRouter._def.procedures as unknown as Record<string, ProcedureLike>
  return API_SURFACE.filter((row) => row.driven).map((row): DrivenRow => {
    const name = row.entry.slice(row.entry.indexOf(':') + 1)
    if (row.kind === 'trpc') {
      const procedure = procedures[name]
      if (!procedure) throw new Error(`${row.entry}: no such procedure`)
      const type = procedure._def.type === 'query' ? 'query' : 'mutation'
      const cases = API_ALONE_INPUTS[row.entry] ?? (type === 'query' ? [schemaCase(procedure)] : [])
      if (cases.length === 0) throw new Error(`${row.entry}: a write needs its inputs`)
      return {
        entry: row.entry,
        cases,
        send: (to, input) => sendProcedure(to, name, type, input),
      }
    }
    if (row.kind === 'sync') {
      const cases = API_ALONE_INPUTS[row.entry] ?? []
      if (cases.length === 0) throw new Error(`${row.entry}: a write needs its inputs`)
      return {
        entry: row.entry,
        cases,
        send: async (to, input, which) => {
          const sent = input as { mutationId: string; input: unknown; agent?: string }
          return await sendSyncCommand(to, name, sent, which.version ?? 1)
        },
      }
    }
    throw new Error(`${row.entry}: the harness drives tRPC and sync.submit rows only`)
  })
}

/** One entry point of the sweep: what A and C answered. */
export interface SweptAnswer {
  readonly entry: string
  readonly a: number
  readonly c: number
  readonly body: string
}

/** How long one swept request may take before it counts as answered `0` (a wait that waits). */
const SWEEP_TIMEOUT_MS = 20_000
const SWEEP_BATCH = 16

async function sweptStatus(
  url: URL,
  headers: Readonly<Record<string, string>>,
): Promise<[number, string]> {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(SWEEP_TIMEOUT_MS) })
    return [response.status, (await response.text()).slice(0, 300)]
  } catch (error) {
    return [0, String(error)]
  }
}

/**
 * EVERY READ ANSWERS WITHOUT A LIVE PART (POD-8190, acceptance 3). Every query procedure of the
 * served router (input from its schema) and every `GET` route of `API_SURFACE`, sent to A and
 * to C. A problem: a 5xx (or no answer) on A that C did not give too, since a failure both
 * worlds share is not the live part's; a route with verdict e (live traffic of the machine
 * process) that A serves. Mutations and other methods are not sent here: without their
 * hand-written inputs they would run (the driven set sends those). The caller reads A's census
 * after it.
 */
export async function sweepEveryRead(
  harness: Pick<ApiAloneHarness, 'a' | 'c' | 'fixtures'>,
): Promise<{ readonly sent: number; readonly problems: readonly string[] }> {
  const procedures = appRouter._def.procedures as unknown as Record<string, ProcedureLike>
  const requests: { entry: string; verdict: string; url: (to: ApiAloneProcess) => URL }[] = []
  for (const [name, procedure] of Object.entries(procedures)) {
    if (procedure._def.type !== 'query') continue
    // A parser the sampler cannot read (not a zod object) sends no input: the answer is then
    // the procedure's refusal of it, which must still come from the api process alone.
    let input: unknown
    try {
      input = schemaCase(procedure).input(harness.fixtures)
    } catch {
      input = undefined
    }
    requests.push({
      entry: `trpc:${name}`,
      verdict: '',
      url: (to) => {
        const url = new URL(`${to.route.httpUrl}/trpc/${name}`)
        if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
        return url
      },
    })
  }
  for (const row of API_SURFACE) {
    if (row.kind !== 'http' || !row.entry.startsWith('http:GET ')) continue
    const path = row.entry
      .slice('http:GET '.length)
      .replace(/:[^/]+/g, 'x')
      .replace(/\*/g, 'x')
    requests.push({
      entry: row.entry,
      verdict: row.verdict,
      url: (to) => new URL(`${to.route.httpUrl}${path}`),
    })
  }
  const problems: string[] = []
  for (let start = 0; start < requests.length; start += SWEEP_BATCH) {
    const batch = requests.slice(start, start + SWEEP_BATCH)
    const answers = await Promise.all(
      batch.map(async (request): Promise<SweptAnswer & { verdict: string }> => {
        const [[a, body], [c]] = await Promise.all([
          sweptStatus(request.url(harness.a), harness.a.route.clientHeaders),
          sweptStatus(request.url(harness.c), harness.c.route.clientHeaders),
        ])
        return { entry: request.entry, verdict: request.verdict, a, c, body }
      }),
    )
    for (const answer of answers) {
      const failed = answer.a === 0 || answer.a >= 500
      if (failed && answer.a !== answer.c) {
        problems.push(`${answer.entry}: A answered ${answer.a}, C ${answer.c}: ${answer.body}`)
      }
      if (answer.verdict === 'e' && answer.a >= 200 && answer.a < 300) {
        problems.push(`${answer.entry}: live traffic of the machine process served by A`)
      }
    }
  }
  return { sent: requests.length, problems }
}

// ---------------------------------------------------------------------------
// Inputs of a read, from its schema
// ---------------------------------------------------------------------------

interface ProcedureLike {
  readonly _def: { readonly type: string; readonly inputs?: readonly unknown[] }
}

export { sampleOf } from './api-alone-schema'

function schemaCase(procedure: ProcedureLike): ApiAloneCase {
  return {
    name: 'from the input schema',
    input: (fixtures) => {
      const inputs = (procedure._def.inputs ?? []) as readonly ZodLike[]
      if (inputs.length === 0) return undefined
      const samples = inputs.map((schema) => sampleOf(schema, fixtures))
      if (samples.length === 1) return samples[0] === OPTIONAL ? undefined : samples[0]
      return Object.assign({}, ...samples.filter((sample) => sample !== OPTIONAL))
    },
  }
}

// ---------------------------------------------------------------------------
// Normalizing and comparing
// ---------------------------------------------------------------------------

const ISO_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/
const ID_LIKE = /^(?=.*\d)[A-Za-z0-9][A-Za-z0-9_:.-]{7,}$/
const ID_FIELD = /(?:^id$|Id$|_id$)/
const BRANDED_ID = /^[a-z][a-z0-9]{1,15}_[A-Za-z0-9_-]{7,}$/
/** Person-memory facts use seven readable characters, including all-letter ids. */
const MEMORY_FACT_ID = /^m[abcdefghjkmnpqrstuvwxyz23456789]{6}$/
const DAY_MS = 24 * 60 * 60 * 1000

/** A UUID and an ISO time inside a longer string. */
const ISO_TIME_IN_TEXT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const BRANDED_UUID_IN_TEXT =
  /[a-z][a-z0-9]{1,15}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
/** A Concertmaster entry's id, its time then its own minted part (`concertmasterEntryId`). */
const ENTRY_ID_IN_TEXT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z_[0-9A-Za-z-]+/g

/**
 * How {@link normalize} shows an id-like string: `undefined` keeps it (the process's database
 * held it before the request, and no request of the harness minted it); otherwise the name it is
 * compared under.
 */
export type IdNames = (text: string) => string | undefined

/**
 * THE IDS A WORLD MINTED, NAMED BY CREATION ORDER (POD-8364). A start mints a session id, an
 * issue id, an effect id, each world its own, and every later read shows them. Each world names
 * an id the first time a case shows it `<minted N.k>`: the case's number in the drive, and the
 * id's place in what the case showed, in this order: the answer, the change-log rows by log
 * number (the order the writes committed), then each table's added and removed rows (tables by
 * name, rows by their content with every new id as `<new>`). The two worlds run the same
 * requests in the same order, so their k-th id of case N is the same record, whatever its value;
 * a later case that shows it on A and on C shows the same name.
 */
export class MintedIds {
  private readonly names = new Map<string, string>()

  /** The names of `known`'s world for one case; `caseNo` names what this case mints. */
  namesFor(known: (text: string) => boolean, caseNo: number): IdNames {
    let next = 0
    return (text) => {
      const named = this.names.get(text)
      if (named !== undefined) return named
      if (known(text)) return undefined
      const name = `<minted ${caseNo}.${++next}>`
      this.names.set(text, name)
      return name
    }
  }

  /** The same names, minting none: a new id is `<new>` (a sort key). */
  static peek(names: MintedIds, known: (text: string) => boolean): IdNames {
    return (text) => names.names.get(text) ?? (known(text) ? undefined : '<new>')
  }
}

export function normalize(value: unknown, ids: IdNames, key = ''): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('{') || value.startsWith('[')) {
      try {
        return normalize(JSON.parse(value), ids, key)
      } catch {
        // Not JSON.
      }
    }
    // A sealed secret and a record's own id the process minted (a crash's short id): each
    // process draws its own.
    if (value.startsWith('vault:v1:') || key === 'wrapped_data_key') return '<sealed>'
    // Login hashes carry a fresh salt. The surface password fixture separately verifies the
    // expected password against each world's raw hash before this comparison.
    if (key === 'password' && isPasswordHash(value)) return '<salted password hash>'
    // A machine's attach epoch: each process that holds the daemon's link attached it itself
    // (M for A's database, C for its copy; POD-8162).
    if (key === 'epoch') return '<epoch>'
    // Compound feed keys contain the same identities as their payloads: e.g. owner/fact,
    // or session/owner/message. Keep the parts and order; name only actual new identities.
    if (key === 'entity_id' || key === 'entityId') {
      const parts = value.split('\n')
      if (parts.length > 1)
        return parts
          .map((part) =>
            ID_LIKE.test(part) || BRANDED_ID.test(part) || MEMORY_FACT_ID.test(part)
              ? (ids(part) ?? part)
              : part,
          )
          .join('\n')
    }
    // A real identity can have no digits or start with an underscore. Timestamp-prefixed
    // Concertmaster entry ids are identities too; existing ones must keep their identity.
    if (ID_FIELD.test(key) || key === 'token') return ids(value) ?? value
    if (ISO_TIME.test(value)) return '<time>'
    if (
      ID_LIKE.test(value) ||
      (MEMORY_FACT_ID.test(value) &&
        ['factId', 'fact_id', 'replacedBy', 'replaced_by'].includes(key))
    ) {
      const named = ids(value)
      if (named !== undefined) return named
    }
    // A fault's sentence names its log reference and the times of the row it tried, fresh in
    // each process (POD-7617).
    // A Concertmaster entry's id inside its record's id: its time and its minted part, each
    // process its own (POD-8408).
    return value
      .replace(ENTRY_ID_IN_TEXT, (id) => ids(id) ?? id)
      .replace(BRANDED_UUID_IN_TEXT, (id) => ids(id) ?? id)
      .replace(UUID_IN_TEXT, (id) => ids(id) ?? id)
      .replace(ISO_TIME_IN_TEXT, '<time>')
  }
  if (typeof value === 'number') {
    if (key === 'seq') return '<seq>'
    // A search hit's score weighs its age at the moment of the request (POD-8162).
    if (key === 'score') return Number(value.toFixed(4))
    if (/(At|_at)$/.test(key)) return '<time>'
    if (Math.abs(value - Date.now()) < DAY_MS) return '<time>'
    return value
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item, ids))
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(record)
        .filter(([field]) => field !== 'stack')
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([field, inner]) => {
          // A fade date can be months away, outside the ordinary clock window. Preserve
          // its exact interval from reinforcement instead of discarding the expiry rule.
          const base =
            field === 'fadesAtMs'
              ? record.reinforcedAtMs
              : field === 'fades_at_ms'
                ? record.reinforced_at_ms
                : undefined
          return [
            field,
            typeof inner === 'number' && typeof base === 'number'
              ? { afterReinforcedMs: inner - base }
              : normalize(inner, ids, field),
          ]
        }),
    )
  }
  return value
}

/** Values supplied by the request are operands, alongside the pre-request database values. */
export function knownIn(snapshot: CoreSnapshot, input?: unknown): (text: string) => boolean {
  const all = [JSON.stringify(input), ...Object.values(snapshot.tables).flat()].join('\n')
  return (text) => all.includes(text)
}

/** Each table's rows added and removed between two snapshots (as multisets of row JSON). */
export function rowChanges(
  before: CoreSnapshot,
  after: CoreSnapshot,
): Record<string, { added: string[]; removed: string[] }> {
  const changed: Record<string, { added: string[]; removed: string[] }> = {}
  const tables = new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])
  for (const table of tables) {
    if (table in BACKGROUND_TABLES) continue
    const compared = (rows: readonly string[] | undefined) =>
      (rows ?? []).flatMap((row) => comparedRow(table, row) ?? [])
    const left = compared(before.tables[table])
    const added: string[] = []
    for (const row of compared(after.tables[table])) {
      const at = left.indexOf(row)
      if (at >= 0) left.splice(at, 1)
      else added.push(row)
    }
    if (added.length > 0 || left.length > 0) changed[table] = { added, removed: left }
  }
  return changed
}

/**
 * Each table's changes, normalized. The rows are named in the order {@link MintedIds} says:
 * tables by name, rows by their content with every new id `<new>` (`sortKey`), so the k-th new
 * id is found at the same row in both worlds whatever the ids' values.
 */
function normalizedChanges(
  changes: Record<string, { added: string[]; removed: string[] }>,
  ids: IdNames,
  sortKey: IdNames,
): Record<string, { added: string[]; removed: string[] }> {
  const ordered = (rows: readonly string[]) =>
    rows
      .map((row) => ({ row, key: JSON.stringify(normalize(JSON.parse(row), sortKey)) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const norm = (rows: readonly string[]) =>
    ordered(rows)
      .map(({ row }) => JSON.stringify(normalize(JSON.parse(row), ids)))
      .sort()
  return Object.fromEntries(
    Object.entries(changes)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([table, { added, removed }]) => [
        table,
        { added: norm(added), removed: norm(removed) },
      ]),
  )
}

const show = (value: unknown): string => {
  // `undefined` (a side with no value at the first difference) has no JSON.
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 1500 ? `${text.slice(0, 1500)}…` : text
}

/** Where two answers first differ, and what each holds there: a long answer is clipped. */
export function firstDifference(a: unknown, c: unknown, path = ''): string {
  if (JSON.stringify(a) === JSON.stringify(c)) return ''
  if (
    typeof a === 'string' &&
    typeof c === 'string' &&
    (a.startsWith('{') || a.startsWith('[')) &&
    (c.startsWith('{') || c.startsWith('['))
  ) {
    try {
      const found = firstDifference(JSON.parse(a), JSON.parse(c), path)
      if (found) return found
    } catch {
      // A diagnostic string is not necessarily row JSON.
    }
  }
  if (Array.isArray(a) && Array.isArray(c)) {
    for (let i = 0; i < Math.min(a.length, c.length); i++) {
      const found = firstDifference(a[i], c[i], `${path}[${i}]`)
      if (found) return found
    }
    return `${path}: A has ${a.length} items, C ${c.length}`
  }
  if (a && c && typeof a === 'object' && typeof c === 'object' && !Array.isArray(a)) {
    const left = a as Record<string, unknown>
    const right = c as Record<string, unknown>
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      const found = firstDifference(left[key], right[key], `${path}.${key}`)
      if (found) return found
    }
  }
  return `${path}: A ${show(a)} | C ${show(c)}`
}

/**
 * The answer with its per-process values (the case's `perProcess` keys of the tRPC answer's data)
 * replaced by `<per-process>`: two processes cannot agree on them, and the comparison leaves
 * them out by name (POD-8164: `perf.*`).
 */
export function withoutPerProcess(answer: ApiAloneAnswer, which: ApiAloneCase): ApiAloneAnswer {
  const keys = which.perProcess?.keys
  if (keys === undefined) return answer
  const body = answer.body as { result?: { data?: unknown } } | null
  const data = body?.result?.data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return answer
  const masked = Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, keys.includes(key) ? '<per-process>' : value]),
  )
  return { status: answer.status, body: { ...body, result: { ...body?.result, data: masked } } }
}

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

export interface ApiAloneHarness {
  readonly fixtures: ApiAloneFixtures
  readonly a: ApiAloneProcess
  readonly c: ApiAloneProcess
  /** Process A's live census, as its diagnostics report it. */
  census(): Promise<LiveCensus>
  /** Process M's live census. */
  machineCensus(): Promise<LiveCensus>
  /** Every api process's live census, by name: A, and B behind the router (POD-8169). */
  apiCensuses(): Promise<Record<string, LiveCensus>>
  /** An op on an api process itself (POD-8169: its heap's class names). */
  apiOp(which: 'A' | 'B', op: CoreApiAloneOp): Promise<unknown>
  /** What the router counted (POD-8169); undefined without it. */
  routerCounts(): ReturnType<TestRouter['stats']> | undefined
  /** A process's own address, not the router's (POD-8169: a live path dialled at an api process). */
  directRoute(which: 'A' | 'B' | 'M'): CoreTestRoute
  /** Problems of a census of an api process: anything live built or armed. */
  liveProblems(census: LiveCensus): string[]
  /** Drive rows; every failure, by entry and case. */
  drive(rows: readonly DrivenRow[]): Promise<RowFailure[]>
  /** Advertise or withdraw the fake terminal driver in both worlds (the explicit refusal row). */
  terminalDriver(available: boolean): Promise<void>
  /** The last output of process A (its log). */
  apiOutput(): string
  /** Stop process M, the machine process (POD-8187 acceptance 6: A serves on). */
  stopMachine(): Promise<void>
  /** Start process M again, and link the daemon to it. */
  startMachine(): Promise<void>
  /** Stop process A, the api process (POD-8161 acceptance 2: M owns what A committed). */
  stopApi(): Promise<void>
  /**
   * Link the fixture daemon to M again, saying it holds `caps` (POD-8164: the machine settings
   * capability, to receive its log level). Replaces the link the harness made.
   */
  linkDaemon(caps: readonly string[]): Promise<WebSocket>
  /** A client app's request socket (`/client`) on M, signed in as the harness's person. */
  openClient(): Promise<FeedTestClient>
  /** Kill process M with SIGKILL: its `machine_links` rows stay behind (POD-8162). */
  killMachine(): Promise<void>
  /** Close the daemon's socket to M, M still running (POD-8162). */
  dropDaemon(): Promise<void>
  /** Link the daemon to M again, as the harness linked it. */
  relinkDaemon(): Promise<void>
  /** An op on the machine process (M), which holds every service: a fixture A cannot write. */
  machineOp(op: CoreApiAloneOp): Promise<unknown>
  /**
   * A session row written (or read) inside the machine process M or the second api process B,
   * committed with its change-log rows as every session write is (POD-8164: the turn end a wait
   * on A is woken by).
   */
  sessionRow(on: 'M' | 'B', op: CoreSessionRowOp): Promise<unknown>
  close(): Promise<void>
}

const apiName = (index: number): 'A' | 'B' => (index === A ? 'A' : 'B')

/** The holder id of a machine process, as its diagnostics report it (the router's table). */
async function holderIdOf(route: CoreTestRoute): Promise<string> {
  const response = await fetchCoreDiagnostics(route)
  const body = (await response.json()) as { process?: { holderId?: string } }
  const holderId = body.process?.holderId
  if (!holderId) throw new Error(`${route.httpUrl}/operator/version reports no holder id`)
  return holderId
}

async function censusOf(route: CoreTestRoute): Promise<LiveCensus> {
  const response = await fetchCoreDiagnostics(route)
  const body = (await response.json()) as { process?: { liveCensus?: LiveCensus } }
  const census = body.process?.liveCensus
  if (!census) throw new Error(`${route.httpUrl}/operator/version reports no live census`)
  return census
}

export function liveProblems(census: LiveCensus): string[] {
  const problems: string[] = []
  if ('loadedLiveCompositions' in census && census.loadedLiveCompositions !== 0)
    problems.push(
      `the api process holds ${String(census.loadedLiveCompositions)} live compositions`,
    )
  for (const name of LIVE_CONSTRUCTORS) {
    const count = census.constructed[name] ?? 0
    if (count !== 0) problems.push(`the api process built ${count} ${name}`)
  }
  for (const timer of census.armedTimers) problems.push(`the api process holds ${timer} armed`)
  return problems
}

/** A copy of A's database for C: a Postgres database from it as a template; none on SQLite. */
async function copyPgDatabase(url: string): Promise<string> {
  const name = new URL(url).pathname.slice(1)
  const copy = `${name}_c`
  const admin = connectPgTest(pgUrlForDatabase(url, 'postgres'))
  try {
    // A stopped process's connections may still be closing on the server's side.
    for (let attempt = 0; ; attempt++) {
      try {
        await admin.unsafe(
          `CREATE DATABASE ${quotePgIdentifier(copy)} TEMPLATE ${quotePgIdentifier(name)} STRATEGY FILE_COPY`,
        )
        break
      } catch (error) {
        if (attempt >= 50 || !String(error).includes('being accessed by other users')) throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  } finally {
    await admin.close({ timeout: 5 })
  }
  return pgUrlForDatabase(url, copy)
}

/** The fake daemon's link to process `index`, answering queries and running fake terminals. */
async function linkDaemon(
  cluster: Cluster,
  index: number,
  daemon: CoreTestDaemon,
  runtime: ReturnType<typeof apiAloneDaemon>,
  receiveCommands: boolean,
): Promise<WebSocket> {
  const socket = await cluster.connectDaemon(index, daemon, [
    CAP_MACHINE_QUERIES_V1,
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_REPORTS_V1,
    CAP_SESSION_ACCESS,
  ])
  answerMachineQueries(socket, runtime.simulatesUtilities)
  await runtime.attach(socket, receiveCommands, daemon.machineId)
  return socket
}

/** The shared secret of the processes' pipe on Postgres (the network adapter). */
const PIPE_SECRET = 'api-alone-internal-secret-0123456789abcdef'

/**
 * The pipe between A and M: none to set on SQLite (the local adapter); on Postgres, M's internal
 * listener and the secret both hold, so A asks a machine query through M (POD-8022).
 */
async function pipeEnv(
  engine: TestStoreEngine,
): Promise<Record<number, Record<string, string>> | undefined> {
  if (engine === 'sqlite') return undefined
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return {
    [A]: { PODIUM_INTERNAL_SECRET: PIPE_SECRET },
    [B]: { PODIUM_INTERNAL_SECRET: PIPE_SECRET },
    [M]: {
      PODIUM_INTERNAL_SECRET: PIPE_SECRET,
      PODIUM_INTERNAL_LISTEN: `127.0.0.1:${port}`,
      PODIUM_INTERNAL_URL: `http://127.0.0.1:${port}`,
    },
  }
}

/**
 * THE MACHINE'S ANSWERS (POD-8163): the fake daemon answers the machine queries the driven rows
 * ask, the same on M's link and C's, so A's answer through M and C's own can be compared byte
 * for byte. Every other kind is `unknown-kind`, as a daemon without it answers.
 */
export function answerMachineQueries(socket: WebSocket, simulateUtilities = false): void {
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type !== 'machineQuery') return
    // Explicit surface-only simulation of a stopped desktop; no real desktop work is claimed.
    const asset = frame.request as { path?: string; offset?: number; length?: number }
    const answer =
      // The server resolves the seeded session's relative path before sending it to the daemon.
      simulateUtilities && frame.kind === 'file.asset' && asset.path === '/core-test/README.md'
        ? {
            size: Buffer.byteLength(API_ALONE_ASSET_TEXT),
            contentType: 'text/plain',
            dataBase64: Buffer.from(API_ALONE_ASSET_TEXT)
              .subarray(asset.offset ?? 0, (asset.offset ?? 0) + (asset.length ?? 0))
              .toString('base64'),
          }
        : simulateUtilities &&
            frame.kind === 'desktop.act' &&
            (frame.request as { action?: { kind?: string } }).action?.kind === 'stop'
          ? { ok: true, desktop: { state: 'stopped' } }
          : machineAnswer(frame.kind, frame.request)
    const reply: DaemonMessage =
      answer === undefined
        ? { type: 'machineQueryAnswer', id: frame.id, ok: false, reason: 'unknown-kind' }
        : { type: 'machineQueryAnswer', id: frame.id, ok: true, answer }
    socket.send(JSON.stringify(reply))
  })
}

/** Explicit surface-only file bytes; installed daemon evidence uses actual files instead. */
export const API_ALONE_ASSET_TEXT = 'API process proof asset bytes\n'

function machineAnswer(kind: string, request: unknown): unknown {
  switch (kind) {
    case 'transcript.read': {
      const { sessionId } = request as { sessionId: string }
      return {
        items: [
          { id: 'api-alone-item-1', role: 'user', text: `asked in ${sessionId}` },
          { id: 'api-alone-item-2', role: 'assistant', text: 'answered by the machine' },
        ],
        head: 'api-alone-item-1',
        tail: 'api-alone-item-2',
        hasMore: false,
      }
    }
    case 'session.context-read': {
      const input = request as SessionContextReadInput
      return {
        sessionId: input.sessionId,
        result: contextReadFailure(input.read, 'unavailable', 'read-failed', 'No measurement yet'),
      }
    }
    case 'usage.read':
      return { hostname: 'api-alone-machine', buckets: [] }
    case 'machine.refresh':
      return { changed: true }
    case 'checkout.scan':
      return checkoutScanAnswer(request as { roots: string[]; maxDepth?: number })
    default:
      return undefined
  }
}

/** The folder the fake machine scans (POD-8196): a scan of any other root is refused. */
export const API_ALONE_SCANNED = '/srv/found'

/**
 * A `checkout.scan` of roots under {@link API_ALONE_SCANNED}: each root is a repository with an
 * origin; a walk below it (`maxDepth` above 0) also finds a repository without an origin, a
 * worktree's parent, and a folder it could not read. Any other root is `unknown-kind`, as a
 * machine that cannot scan answers, so the scans the connect-scan job and the discovery tiers
 * ask of the fixture's own paths stay refused as before.
 */
function checkoutScanAnswer(request: { roots: string[]; maxDepth?: number }): unknown {
  const under = (root: string) =>
    root === API_ALONE_SCANNED || root.startsWith(`${API_ALONE_SCANNED}/`)
  if (request.roots.length === 0 || !request.roots.every(under)) return undefined
  const repositories: unknown[] = []
  const diagnostics: unknown[] = []
  for (const root of request.roots) {
    repositories.push({
      path: root,
      kind: 'repository',
      branch: 'main',
      originUrl: `https://git.example.com/api-alone${root}.git`,
    })
    if ((request.maxDepth ?? 0) > 0) {
      repositories.push({
        path: `${root}/nested`,
        kind: 'repository',
        branch: 'develop',
        worktrees: [
          {
            path: `${root}/nested/.worktrees/one`,
            branch: 'issue/1',
            locked: false,
            prunable: false,
          },
        ],
      })
      diagnostics.push({
        severity: 'warning',
        path: `${root}/locked`,
        message: 'permission denied',
      })
    }
  }
  return { repositories, diagnostics }
}

/**
 * Boot the harness on `engine`: A (`api`) and M (`machine`) on one database with the fixtures,
 * then C (every role) on a copy of it.
 */
export async function startApiAlone(
  engine: TestStoreEngine,
  opts: {
    /** Withhold the daemon's mark so a test can take commands itself. */ machineCommandMark?: false
    /**
     * Send A's requests through the test router of the many-workspace harness (POD-8169):
     * every HTTP request to the api processes A and B in round robin, never sticky; the live
     * sockets to M. The live census and the settle step then cover both api processes.
     */
    router?: true
    /** One API on SQLite for the self-hosted surface proof; other callers keep B. */
    apiProcesses?: 1 | 2
    /** Simulated utility results for the surface proof; real-daemon evidence is separate. */
    simulateUtilities?: true
    /** Existing credentials, workflows, comments and mail for the complete surface requests. */
    surfaceFixtures?: true
  } = {},
): Promise<ApiAloneHarness> {
  const pipe = await pipeEnv(engine)
  const world = await startCoreTestCluster(engine, {
    postgresProcesses: opts.apiProcesses === 1 ? 2 : 3,
    sqliteProcesses: opts.apiProcesses === 1 ? 2 : 3,
    roles: { [A]: 'api', [M]: 'machine', [B]: 'api' },
    // The full surface stages artifact bytes through A and publishes them on M. The
    // shared local fixture directory stands in for the deployment's shared blob store.
    sharedStateDirectory: opts.surfaceFixtures === true,
    env: {
      [A]: { ...pipe?.[A] },
      [M]: { ...pipe?.[M] },
      [B]: { ...pipe?.[B] },
    },
  })
  let reference: Cluster | undefined
  const sockets: WebSocket[] = []
  const clients: FeedTestClient[] = []
  const machineDaemon = apiAloneDaemon({ simulateUtilities: opts.simulateUtilities })
  const referenceDaemon = apiAloneDaemon({ simulateUtilities: opts.simulateUtilities })
  const targetMachineDaemon = apiAloneDaemon({
    simulateUtilities: opts.simulateUtilities,
    databaseId: 'api-alone-target-daemon',
  })
  const targetReferenceDaemon = apiAloneDaemon({
    simulateUtilities: opts.simulateUtilities,
    databaseId: 'api-alone-target-daemon',
  })
  let targetDaemon: CoreTestDaemon | undefined
  let router: TestRouter | undefined
  const close = async () => {
    await router?.close()
    for (const client of clients) client.socket.terminate()
    for (const socket of sockets) socket.terminate()
    await reference?.close()
    await world.close()
  }
  try {
    // THE FIXTURES, seeded through the machine process: a paired machine and a live session on it.
    const { code } = (await world.session(M, { op: 'pairingCode' })) as { code: string }
    const daemon: CoreTestDaemon = await world.pairDaemon(M, code)
    if (opts.surfaceFixtures) {
      const { code: targetCode } = (await world.session(M, { op: 'pairingCode' })) as {
        code: string
      }
      targetDaemon = await world.pairDaemon(M, targetCode)
    }
    const sessionId = `sess-api-alone-${mintDeviceId('aa_').slice(3, 15)}`
    await world.sessionRow(M, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'live' },
    })
    // A second running session on it: an agent that asks for a lock the first one holds.
    const otherSessionId = `sess-api-alone-${mintDeviceId('ab_').slice(3, 15)}`
    await world.sessionRow(M, {
      op: 'seed',
      row: { sessionId: otherSessionId, machineId: daemon.machineId, status: 'live' },
    })
    const erroredShellId = `sess-api-alone-${mintDeviceId('as_').slice(3, 15)}`
    const parkedShellId = `sess-api-alone-${mintDeviceId('ps_').slice(3, 15)}`
    // A running claude-code agent whose turn errored (POD-8372).
    const erroredAgentId = `sess-api-alone-${mintDeviceId('ea_').slice(3, 15)}`
    for (const [id, status, agentKind] of [
      [erroredShellId, 'live', 'shell'],
      [parkedShellId, 'hibernated', 'shell'],
      [erroredAgentId, 'live', 'claude-code'],
    ] as const) {
      await world.sessionRow(M, {
        op: 'seed',
        row: {
          sessionId: id,
          machineId: daemon.machineId,
          status,
          agentKind,
          agentState: {
            phase: 'errored',
            since: '2026-12-01T00:00:00.000Z',
            nativeSubagentCount: 0,
          },
        },
      })
    }
    // The message targets (POD-8383): a running agent, a parked one with a conversation, and a
    // running and a parked plain-terminal shell.
    const mailAgentId = `sess-api-alone-${mintDeviceId('ma_').slice(3, 15)}`
    const parkedAgentId = `sess-api-alone-${mintDeviceId('pa_').slice(3, 15)}`
    const mailShellId = `sess-api-alone-${mintDeviceId('ms_').slice(3, 15)}`
    const parkedMailShellId = `sess-api-alone-${mintDeviceId('ps_').slice(3, 15)}`
    for (const [sessionId, status] of [
      [mailShellId, 'live'],
      [parkedMailShellId, 'hibernated'],
    ] as const) {
      await world.sessionRow(M, {
        op: 'seed',
        row: { sessionId, machineId: daemon.machineId, status, agentKind: 'shell' },
      })
    }
    await world.sessionRow(M, {
      op: 'seed',
      row: { sessionId: mailAgentId, machineId: daemon.machineId, status: 'live' },
    })
    await world.sessionRow(M, {
      op: 'seed',
      row: {
        sessionId: parkedAgentId,
        machineId: daemon.machineId,
        status: 'hibernated',
        agentKind: 'claude-code',
        resume: { kind: 'session-id', value: 'conv-api-alone-parked' },
      },
    })
    // A repository on it: the lock rows take their lock in it.
    await world.session(M, { op: 'addRepo', machineId: daemon.machineId, path: '/srv/repo' })
    // THE ISSUES AND SESSIONS OF THE ISSUE WRITES (POD-8156): one issue per case that consumes
    // it, a running session on each one whose write reaches its sessions, and a running session
    // of its own for the session-column cases.
    const live = async (tag: string, issueId?: string) => {
      const id = `sess-api-alone-${mintDeviceId(`${tag}_`).slice(3, 15)}`
      await world.sessionRow(M, {
        op: 'seed',
        row: {
          sessionId: id,
          machineId: daemon.machineId,
          status: 'live',
          ...(issueId ? { issueId } : {}),
        },
      })
      return id
    }
    const issue = async (
      title: string,
      extra: {
        stage?: 'proposed'
        parentId?: string
        suggestedStage?: 'backlog' | 'planning' | 'in_progress' | 'review' | 'done'
        suggestedReason?: string
      } = {},
    ) =>
      (await world.apiAlone(M, {
        op: 'issue',
        repoPath: '/srv/repo',
        machineId: daemon.machineId,
        title,
        ...extra,
      })) as string
    const issues: Record<ApiAloneIssue, string> = {} as Record<ApiAloneIssue, string>
    for (const name of API_ALONE_ISSUES) {
      const seed = API_ALONE_ISSUE_SEEDS[name]
      issues[name] = await issue(`api-alone ${name}`, {
        ...(name === 'proposed' || name === 'startProposed' ? { stage: 'proposed' } : {}),
        ...(seed?.parent ? { parentId: issues[seed.parent] } : {}),
        ...(seed?.suggestedStage ? { suggestedStage: seed.suggestedStage } : {}),
        ...(seed?.suggestedReason ? { suggestedReason: seed.suggestedReason } : {}),
      })
    }
    // A parked agent that lost its conversation, on its own task (POD-8388).
    const unresumableAgentId = `sess-api-alone-${mintDeviceId('ua_').slice(3, 15)}`
    await world.sessionRow(M, {
      op: 'seed',
      row: {
        sessionId: unresumableAgentId,
        machineId: daemon.machineId,
        status: 'hibernated',
        agentKind: 'claude-code',
        issueId: issues.wakeSpawn,
      },
    })
    // A one-off automation the harness fires through each process's api services (POD-8400).
    const automationId = (await world.apiAlone(M, {
      op: 'automation',
      repoPath: '/srv/repo',
      runAt: API_ALONE_AUTOMATION_RUN_AT,
    })) as string
    const columnSessionId = await live('ac')
    const onIssue = new Map<ApiAloneIssue, string>()
    for (const name of ISSUES_WITH_A_SESSION) onIssue.set(name, await live('ai', issues[name]))
    // The agent's offers a dismissal names and a close retires.
    for (const at of [columnSessionId, onIssue.get('close')]) {
      if (at === undefined) continue
      await world.apiAlone(M, { op: 'offer', sessionId: at, createdAt: API_ALONE_OFFER_AT })
    }
    // The restore's issue: deleted with its session before the copy.
    await world.apiAlone(M, { op: 'deleteIssue', issueId: issues.restore })
    // Its owner is the person the harness signs in: the per-person rows are theirs (POD-8157).
    const seeded = (await world.sessionRow(M, { op: 'read', sessionId })) as {
      ownerUserId?: string
    } | null
    if (!seeded?.ownerUserId) throw new Error('the seeded session has no owner')
    const userId = seeded.ownerUserId
    // A sign-in of that person, shared with a second member whose session runs on it on that
    // machine: an unshare stops it (POD-8188).
    const { memberId: granteeId } = await world.addMember(M, { role: 'member', name: 'grantee' })
    const { credentialId: sharedCredentialId } = await world.memberCredential(M, userId)
    await world.shareCredential(M, sharedCredentialId, granteeId, 'use')
    await world.giveMachineUse(M, granteeId, daemon.machineId)
    const granteeSessionId = `sess-api-alone-${mintDeviceId('ac_').slice(3, 15)}`
    await world.sessionRow(M, {
      op: 'seed',
      row: {
        sessionId: granteeSessionId,
        machineId: daemon.machineId,
        status: 'live',
        ownerUserId: granteeId,
        credentialId: sharedCredentialId,
      },
    })
    // THE ISSUE-WRITE FIXTURES (POD-8328): comments, mail, text revisions, workflow definitions,
    // assignment rows and edges, all committed before the copy so A and C start equal.
    const seedA = async <T>(
      name: string,
      input: unknown,
      type: 'mutation' | 'query' = 'mutation',
    ): Promise<T> => {
      const answer = await sendProcedure(
        { name: 'A', route: world.route(A), op: (op) => world.apiAlone(A, op) },
        name,
        type,
        input,
      )
      const body = answer.body as { result?: { data?: T }; error?: unknown }
      if (answer.status !== 200 || !body.result || body.error)
        throw new Error(`api-alone seed ${name}: ${JSON.stringify(answer)}`)
      return body.result.data as T
    }
    const seedUserIssueWrite = async <T>(
      userId: string,
      command: string,
      mutationId: string,
      input: unknown,
    ): Promise<T> =>
      (await world.apiAlone(M, {
        op: 'issueWrite',
        userId,
        command,
        mutationId,
        input,
      })) as T
    let seedMutation = 0
    const seedComment = async (
      issueId: string,
      body: string,
      as: 'admin' | 'grantee',
    ): Promise<void> => {
      const mutationId = `mut_api_alone_seed_comment_${++seedMutation}`
      if (as === 'admin') {
        await seedA('issues.addComment', { id: issueId, body, mutationId })
        return
      }
      await seedUserIssueWrite(granteeId, 'issues.addComment', mutationId, {
        id: issueId,
        body,
        mutationId,
      })
    }
    const seedComments = async (
      issueId: string,
      own: string,
      other: string,
    ): Promise<{ own: string; other: string }> => {
      await seedComment(issueId, own, 'admin')
      await seedComment(issueId, other, 'grantee')
      const comments = await seedA<{ id: string; body: string }[]>(
        'issues.comments',
        { id: issueId },
        'query',
      )
      const idOf = (body: string) => {
        const found = comments.find((comment) => comment.body === body)
        if (!found) throw new Error(`seeded comment '${body}' is missing`)
        return found.id
      }
      return { own: idOf(own), other: idOf(other) }
    }
    await seedComment(issues.add_comment, 'api-alone seeded add comment', 'admin')
    const editComments = await seedComments(
      issues.comments_edit,
      'api-alone edit own',
      'api-alone edit other',
    )
    const deleteComments = await seedComments(
      issues.comments_delete,
      'api-alone delete own',
      'api-alone delete other',
    )
    const syncDeleteComments = await seedComments(
      issues.comments_delete_sync,
      'api-alone sync delete own',
      'api-alone sync delete other',
    )
    await seedA('issues.update', {
      id: issues.restore_text,
      patch: { description: 'api-alone first description' },
      mutationId: 'mut_api_alone_seed_text_first',
    })
    await seedA('issues.update', {
      id: issues.restore_text,
      patch: { description: 'api-alone second description' },
      mutationId: 'mut_api_alone_seed_text_second',
    })
    const revisions = await seedA<{ id: number; body?: string }[]>(
      'issues.textRevisions',
      { id: issues.restore_text, field: 'description' },
      'query',
    )
    const textRevisionId =
      revisions.find((revision) => revision.body === 'api-alone first description')?.id ??
      revisions[0]?.id
    if (textRevisionId === undefined) throw new Error('the restore-text fixture has no revision')
    const firstMail = await seedA<{ id: string }>('issues.mailSend', {
      id: issues.mail_writes,
      body: 'api-alone mail to claim first',
    })
    const secondMail = await seedA<{ id: string }>('issues.mailSend', {
      id: issues.mail_writes,
      body: 'api-alone mail to claim second',
    })
    const workflows = {
      trpc: { workflowId: '', revisionId: '' },
      sync: { workflowId: '', revisionId: '' },
    }
    for (const via of ['trpc', 'sync'] as const) {
      const created = await seedA<{ workflow: { id: string }; revision: { id: string } }>(
        'workflows.create',
        {
          scope: 'global',
          name: API_ALONE_WORKFLOW_NAMES[via],
          instructions: `A workflow used only by the ${via} issue-write cases.`,
          steps: [{ id: 'one', title: 'The fixture step' }],
        },
      )
      workflows[via] = {
        workflowId: created.workflow.id,
        revisionId: created.revision.id,
      }
    }
    for (const issueId of [issues.dismiss_assignment, issues.dismiss_assignment_sync]) {
      await world.apiAlone(M, { op: 'issueAssigned', issueId, userId, assignedBy: granteeId })
    }
    await seedUserIssueWrite(granteeId, 'issues.join', 'mut_api_alone_seed_collab_join', {
      id: issues.collaborators,
      mutationId: 'mut_api_alone_seed_collab_join_inner',
    })
    for (const [name, issueId] of [
      ['mark_unread', issues.mark_unread],
      ['mark_unread_sync', issues.mark_unread_sync],
    ] as const) {
      await seedA('issues.markRead', {
        id: issueId,
        readAt: '2026-12-01T00:00:00.000Z',
        mutationId: `mut_api_alone_seed_read_${name}`,
      })
    }
    for (const [name, issueId] of [
      ['undefer', issues.undefer],
      ['undefer_sync', issues.undefer_sync],
    ] as const) {
      await seedA('issues.defer', {
        id: issueId,
        until: '2099-01-01T00:00:00.000Z',
        mutationId: `mut_api_alone_seed_defer_${name}`,
      })
    }
    for (const [name, issueId] of [
      ['needs_human', issues.needs_human],
      ['needs_human_sync', issues.needs_human_sync],
    ] as const) {
      await seedA('issues.setNeedsHuman', {
        id: issueId,
        question: `api-alone seeded question ${name}`,
        options: ['Continue'],
        askedBy: sessionId,
      })
    }
    for (const [name, issueId] of [
      ['set_tucked_closed', issues.set_tucked_closed],
      ['epic_child_done', issues.epic_child_done],
    ] as const) {
      await seedA('issues.close', {
        id: issueId,
        reason: 'done',
        mutationId: `mut_api_alone_seed_close_${name}`,
      })
    }
    await seedA('issues.depAdd', {
      fromId: issues.dep_cycle_b,
      toId: issues.dep_cycle_a,
      type: 'blocked-by',
    })
    for (const [fromId, toId] of [
      [issues.dep_remove_from, issues.dep_remove_to],
      [issues.dep_remove_from_sync, issues.dep_remove_to_sync],
    ] as const) {
      await seedA('issues.depAdd', { fromId, toId, type: 'related' })
    }
    for (const [fromId, toId] of [
      [issues.placement_mission, issues.placement_origin],
      [issues.placement_mission_sync, issues.placement_origin_sync],
    ] as const) {
      await seedA('issues.depAdd', { fromId, toId, type: 'discovered-from' })
    }
    const issueWrites: ApiAloneFixtures['issueWrites'] = {
      editCommentId: editComments.own,
      moderatedCommentId: editComments.other,
      deleteCommentId: deleteComments.own,
      moderatedDeleteCommentId: deleteComments.other,
      syncDeleteCommentId: syncDeleteComments.own,
      syncModeratedDeleteCommentId: syncDeleteComments.other,
      textRevisionId,
      mailClaimId: firstMail.id,
      syncMailClaimId: secondMail.id,
    }
    // An issue the session's agent creates, on that machine: the issue and deck reads read its
    // sessions (POD-8162).
    const created = (await world.apiAlone(M, {
      op: 'agent',
      sessionId,
      call: {
        kind: 'sync',
        command: 'issues.create',
        mutationId: 'mut_api_alone_fixture_issue',
        input: {
          title: 'an issue of the fixture session',
          repoPath: '/core-test',
          machineId: daemon.machineId,
          startNow: false,
        },
      },
    })) as { ok?: { outcome?: string; result?: unknown }; error?: unknown }
    const issueId = JSON.stringify(created.ok?.result ?? null).match(/"id":"([^"]+)"/)?.[1]
    if (created.ok?.outcome !== 'applied' || issueId === undefined)
      throw new Error(`the machine process created no issue: ${JSON.stringify(created)}`)
    // An agent attached to the fixture issue, for the agent issue-write branches (POD-8328).
    const writeAgentId = `sess-api-alone-${mintDeviceId('wa_').slice(3, 15)}`
    await world.sessionRow(M, {
      op: 'seed',
      row: {
        sessionId: writeAgentId,
        machineId: daemon.machineId,
        status: 'live',
        issueId,
      },
    })
    // The records `effects.wait` reads (POD-8164): a stop of the second session's turn, ended,
    // pending, and pending until a case ends it while it waits.
    for (const [effectId, ended] of [
      [WAIT_RECORDS.ended, true],
      [WAIT_RECORDS.pending, false],
      [WAIT_RECORDS.endsWhileWaiting, false],
    ] as const) {
      await world.apiAlone(M, {
        op: 'commandRecord',
        effectId,
        machineId: daemon.machineId,
        sessionId: otherSessionId,
        ended,
      })
    }
    // Two messages of the person queued for a running agent (POD-8408): the first held by the
    // machine's daemon, whose open delivery holds back the second, which no machine has had.
    const queueAgentId = `sess-api-alone-${mintDeviceId('qa_').slice(3, 15)}`
    await world.sessionRow(M, {
      op: 'seed',
      row: { sessionId: queueAgentId, machineId: daemon.machineId, status: 'live' },
    })
    const queued = async (body: string, held: boolean) =>
      (await world.apiAlone(M, {
        op: 'queuedMessage',
        sessionId: queueAgentId,
        body,
        held,
      })) as string
    const heldMessageId = await queued('api-alone held by the machine', true)
    const queuedMessageId = await queued('api-alone queued behind it', false)
    // A Concertmaster with two open asks, #1 and #2, its agent's (POD-8408).
    const concertmasterId = `sess-api-alone-${mintDeviceId('cm_').slice(3, 15)}`
    await world.sessionRow(M, {
      op: 'seed',
      row: {
        sessionId: concertmasterId,
        machineId: daemon.machineId,
        status: 'live',
        agentKind: 'claude-code',
      },
    })
    await world.apiAlone(M, { op: 'concertmaster', sessionId: concertmasterId })
    for (const title of ['api-alone: which branch?', 'api-alone: run the migration?']) {
      const asked = (await world.apiAlone(M, {
        op: 'agent',
        sessionId: concertmasterId,
        call: {
          kind: 'sync',
          command: 'concertmaster.ask',
          mutationId: `mut_api_alone_ask_${title.length}`,
          input: { title },
        },
      })) as { ok?: { outcome?: string } }
      if (asked.ok?.outcome !== 'applied')
        throw new Error(`the machine process opened no ask: ${JSON.stringify(asked)}`)
    }
    const cookie = world.route(A).clientHeaders.cookie
    if (cookie === undefined) throw new Error('the api process signed nobody in')
    const workspaceId = world.route(A).workspaceId
    const targetMachineId = targetDaemon?.machineId
    const surfaceFixtures =
      targetMachineId !== undefined
        ? await seedSurfaceFixtures({
            issueId,
            machineId: daemon.machineId,
            targetMachineId,
            askingSessionId: mailAgentId,
            send: async (name, input, type = 'mutation') =>
              await sendProcedure(
                { name: 'A', route: world.route(A), op: (op) => world.apiAlone(A, op) },
                name,
                type,
                input,
              ),
            workflowRun: async (name, revisionId) => {
              const id = `sess-api-proof-${name}-${mintDeviceId('wf_').slice(3, 15)}`
              await world.sessionRow(M, {
                op: 'seed',
                row: {
                  sessionId: id,
                  machineId: daemon.machineId,
                  status: 'live',
                  agentKind: 'claude-code',
                },
              })
              return (await world.apiAlone(M, {
                op: 'workflowRun',
                sessionId: id,
                revisionId,
              })) as { id: string }
            },
            replyMessage: async () => {
              const id = `sess-api-proof-reply-${mintDeviceId('rp_').slice(3, 15)}`
              await world.sessionRow(M, {
                op: 'seed',
                row: { sessionId: id, machineId: daemon.machineId, status: 'live' },
              })
              return (await world.apiAlone(M, {
                op: 'queuedMessage',
                sessionId: id,
                body: 'surface reply target',
                held: false,
              })) as string
            },
            memoryFact: async (name) => {
              const answer = (await world.apiAlone(M, {
                op: 'agent',
                sessionId: name === 'undo' ? concertmasterId : mailAgentId,
                call: {
                  kind: 'sync',
                  command: 'memory.write',
                  mutationId: `mut_api_proof_memory_seed_${name}`,
                  input: {
                    text: `The ${name} fixture fact belongs only to the API process proof.`,
                    tier: 'log',
                  },
                },
              })) as {
                ok?: {
                  outcome?: string
                  result?: { fact?: { id?: string }; receiptEntryId?: string | null }
                }
              }
              const fact = answer.ok?.result
              if (answer.ok?.outcome !== 'applied' || !fact?.fact?.id)
                throw new Error(`surface memory seed ${name}: ${JSON.stringify(answer)}`)
              return { id: fact.fact.id, receiptEntryId: fact.receiptEntryId ?? null }
            },
            records: async () => {
              // Legacy Concertmaster cases deliberately address asks #1, #2 and #3.
              // The new response target must not change their numbering or consume them.
              const responseId = 'sess-api-proof-response-8169'
              await world.sessionRow(M, {
                op: 'seed',
                row: {
                  sessionId: responseId,
                  machineId: daemon.machineId,
                  status: 'live',
                  agentKind: 'claude-code',
                },
              })
              await world.apiAlone(M, { op: 'concertmaster', sessionId: responseId })
              return (await world.apiAlone(M, {
                op: 'surfaceRecords',
                sessionId: mailAgentId,
                concertmasterId: responseId,
                machineId: daemon.machineId,
                targetMachineId,
              })) as StoredSurfaceRecords
            },
            continueAgent: async () => {
              const id = 'sess-api-proof-continue-8169'
              await world.sessionRow(M, {
                op: 'seed',
                row: {
                  sessionId: id,
                  machineId: daemon.machineId,
                  status: 'live',
                  agentKind: 'claude-code',
                  agentState: {
                    phase: 'errored',
                    since: '2026-12-01T00:00:00.000Z',
                    nativeSubagentCount: 0,
                  },
                },
              })
              return id
            },
          })
        : undefined

    // THE COPY: A, B and M stopped, so the database and the state folder are still.
    await world.stop(M)
    if (opts.apiProcesses !== 1) await world.stop(B)
    await world.stop(A)
    const databaseUrl = engine === 'pg' ? await copyPgDatabase(world.databaseLocation) : undefined
    reference = await startCoreTestCluster(engine, {
      postgresProcesses: 1,
      sqliteProcesses: 1,
      copyOf: { root: world.root, cookie, ...(databaseUrl ? { databaseUrl } : {}) },
    })
    await world.start(A)
    if (opts.apiProcesses !== 1) await world.start(B)
    await world.start(M)
    // The same daemon linked to the machine process and to the reference: a fake one, which
    // answers queries and runs each session.run through start material, bind and first output.
    const receiveCommands = opts.machineCommandMark !== false
    let machineSocket: WebSocket | undefined = await linkDaemon(
      world,
      M,
      daemon,
      machineDaemon,
      receiveCommands,
    )
    sockets.push(machineSocket)
    let referenceSocket = await linkDaemon(reference, 0, daemon, referenceDaemon, receiveCommands)
    sockets.push(referenceSocket)
    const linkTargetDaemon = async () => {
      if (targetDaemon)
        sockets.push(await linkDaemon(world, M, targetDaemon, targetMachineDaemon, receiveCommands))
    }
    await linkTargetDaemon()
    let targetReferenceSocket: WebSocket | undefined
    if (targetDaemon) {
      targetReferenceSocket = await linkDaemon(
        reference,
        0,
        targetDaemon,
        targetReferenceDaemon,
        receiveCommands,
      )
      sockets.push(targetReferenceSocket)
    }

    const rawFixtures: ApiAloneFixtures = {
      workspaceId,
      machineId: daemon.machineId,
      sessionId,
      otherSessionId,
      erroredShellId,
      parkedShellId,
      erroredAgentId,
      mailAgentId,
      parkedAgentId,
      mailShellId,
      parkedMailShellId,
      unresumableAgentId,
      heldMessageId,
      queuedMessageId,
      concertmasterId,
      automationId,
      columnSessionId,
      issues,
      userId,
      granteeId,
      sharedCredentialId,
      granteeSessionId,
      issueId,
      writeAgentId,
      issueWrites,
      workflows,
      ...(surfaceFixtures ? { surface: surfaceFixtures } : {}),
    }
    const fixtures: ApiAloneFixtures = opts.surfaceFixtures
      ? {
          ...rawFixtures,
          surfaceInputs: (await world.apiAlone(M, {
            op: 'surfaceInputs',
            fixtures: rawFixtures,
          })) as Record<string, unknown>,
        }
      : rawFixtures
    const ref = reference
    const apiIndexes = opts.router && opts.apiProcesses !== 1 ? [A, B] : [A]
    // THE TEST ROUTER (POD-8169): A's requests reach A or B, round robin; the live paths M.
    const routerPools = async () => ({
      apis: apiIndexes.map((index) => ({ name: apiName(index), url: world.route(index).httpUrl })),
      machines: [
        {
          name: 'M',
          url: world.route(M).httpUrl,
          holderId: await holderIdOf(world.route(M)),
        },
      ],
      syncs: [],
    })
    if (opts.router) {
      router = new TestRouter()
      router.setPools(await routerPools())
      router.listen()
    }
    const routed = (route: CoreTestRoute): CoreTestRoute => {
      if (router === undefined) return route
      const ws = router.url.replace(/^http/, 'ws')
      return {
        ...route,
        httpUrl: router.url,
        clientSocketUrl: route.clientSocketUrl.replace(/^ws:\/\/[^/]+/, ws),
        daemonSocketUrl: route.daemonSocketUrl.replace(/^ws:\/\/[^/]+/, ws),
      }
    }
    /** The api processes a request of A may reach: A alone, or A and B behind the router. */
    const a: ApiAloneProcess = {
      name: 'A',
      route: routed(world.route(A)),
      op: (op) => world.apiAlone(A, op),
    }
    const c: ApiAloneProcess = {
      name: 'C',
      get route() {
        return ref.route(0)
      },
      op: (op) => ref.apiAlone(0, op),
    }

    const machine = { op: (op: CoreApiAloneOp) => world.apiAlone(M, op) }
    const apiCensus = async (index: number) =>
      (await world.apiAlone(index, { op: 'liveCensus' })) as LiveCensus & {
        loadedLiveCompositions: number
      }
    const settle = async (to: Pick<ApiAloneProcess, 'op'>, receipts = false) => {
      // Separate IPC turns also drain work started by an after-commit step without awaiting it.
      // On M/C, cover each linked daemon's receipt commit as well as the offering effects.
      const receiptMachines =
        receipts && receiveCommands
          ? [daemon.machineId, targetDaemon?.machineId ?? daemon.machineId]
          : [undefined, undefined]
      for (const receiptsFor of receiptMachines)
        await to.op({ op: 'settle', ...(receiptsFor ? { receiptsFor } : {}) })
    }

    // The ids each world minted, by creation order, over every case driven (POD-8364).
    const mintedA = new MintedIds()
    const mintedC = new MintedIds()
    let cases = 0

    /** New runs of this case, whether or not the daemon has received them yet. */
    const newRuns = (before: CoreSnapshot, after: CoreSnapshot) => {
      const known = new Set(
        (before.tables.machine_commands ?? []).map((text) => JSON.parse(text).id as string),
      )
      return (after.tables.machine_commands ?? [])
        .map(
          (text) =>
            JSON.parse(text) as {
              id: string
              machine_id: string
              kind: string
              body_json: unknown
            },
        )
        .filter((row) => row.kind === 'session.run' && !known.has(row.id))
        .map((row) => ({
          id: row.id,
          machineId: row.machine_id,
          sessionId: (typeof row.body_json === 'string' ? JSON.parse(row.body_json) : row.body_json)
            .sessionId as string,
        }))
    }

    /** A real client on the socket holder receives the fake PTY's first bytes. */
    const firstOutput = async (route: CoreTestRoute, sessionId: string) => {
      const client = await openFeedClient(route.clientSocketUrl, route.clientHeaders)
      clients.push(client)
      try {
        await client.frame('welcome')
        client.socket.send(JSON.stringify({ type: 'attach', sessionId }))
        const attached = await client.frame('attached')
        if (attached.sessionId !== sessionId) throw new Error('attached to a different session')
        const output = await client.frame('outputFrame')
        const expected = Buffer.from(API_ALONE_FIRST_FRAMES.join('')).toString('base64')
        if (output.sessionId !== sessionId || output.data !== expected)
          throw new Error(`unexpected first terminal output: ${JSON.stringify(output)}`)
        return output
      } finally {
        await client.close()
        clients.splice(clients.indexOf(client), 1)
      }
    }

    async function driveCase(row: DrivenRow, which: ApiAloneCase): Promise<string[]> {
      const caseNo = ++cases
      const problems: string[] = []
      // Initial link/inventory commands and the previous case's receipts belong
      // before this case on both sides. A socket write is not its saved receipt.
      await Promise.all([settle(machine, true), settle(c, true)])
      for (const index of apiIndexes) {
        const census0 = await apiCensus(index)
        problems.push(
          ...liveProblems(census0).map((problem) => `before (${apiName(index)}): ${problem}`),
        )
      }
      const [beforeA, beforeC] = (await Promise.all([
        a.op({ op: 'snapshot' }),
        c.op({ op: 'snapshot' }),
      ])) as [CoreSnapshot, CoreSnapshot]
      const input = which.input(fixtures)
      const sent =
        row.entry.startsWith('sync:') && input !== undefined
          ? {
              mutationId: asMutationId(mintDeviceId('mut_')),
              input,
              ...(which.agent !== undefined ? { agent: which.agent(fixtures) } : {}),
            }
          : input
      const answerA = await row.send(a, sent, which)
      const answerC = await row.send(c, sent, which)
      // A's world runs what A wrote on M: settled there too, after A, and again for a record a
      // run wrote.
      await Promise.all([
        (async () => {
          for (const index of apiIndexes) await settle({ op: (op) => world.apiAlone(index, op) })
          await settle(machine, true)
        })(),
        settle(c, true),
      ])
      const [launchedA, launchedC] = (await Promise.all([
        a.op({ op: 'snapshot' }),
        c.op({ op: 'snapshot' }),
      ])) as [CoreSnapshot, CoreSnapshot]
      const runsA = newRuns(beforeA, launchedA)
      const runsC = newRuns(beforeC, launchedC)
      const hasRuns = runsA.length > 0 || runsC.length > 0
      if (which.starts !== undefined)
        console.info(
          `api-alone starts (${engine}, ${row.entry}, ${which.name}): following ${runsA.length} run(s) on M and ${runsC.length} on C; expected ${which.starts}`,
        )
      const outputs = await Promise.all(
        [
          {
            runtime: machineDaemon,
            targetRuntime: targetMachineDaemon,
            route: world.route(M),
            runs: runsA,
          },
          {
            runtime: referenceDaemon,
            targetRuntime: targetReferenceDaemon,
            route: c.route,
            runs: runsC,
          },
        ].map(async ({ runtime, targetRuntime, route, runs }) => {
          await Promise.all([
            runtime.completed(
              runs.filter((run) => run.machineId !== targetDaemon?.machineId).map((run) => run.id),
            ),
            targetRuntime.completed(
              runs.filter((run) => run.machineId === targetDaemon?.machineId).map((run) => run.id),
            ),
          ])
          const frames = []
          for (const run of runs) frames.push(await firstOutput(route, run.sessionId))
          return frames
        }),
      )
      // The command result's reactions and the bind have completed before the final snapshot.
      if (hasRuns) await Promise.all([settle(machine, true), settle(c, true)])
      for (const index of apiIndexes) {
        const census1 = await apiCensus(index)
        problems.push(
          ...liveProblems(census1).map((problem) => `after (${apiName(index)}): ${problem}`),
        )
      }
      // Only a run changed the database after the settled snapshots above.
      const [afterA, afterC] = hasRuns
        ? ((await Promise.all([a.op({ op: 'snapshot' }), c.op({ op: 'snapshot' })])) as [
            CoreSnapshot,
            CoreSnapshot,
          ])
        : [launchedA, launchedC]
      const [changesA, changesC] = (await Promise.all([
        a.op({ op: 'changes', after: beforeA.head }),
        c.op({ op: 'changes', after: beforeC.head }),
      ])) as [CoreChangeRow[], CoreChangeRow[]]
      // Named in each world's creation order (`MintedIds`): the answer, the log, the rows.
      const knownA = knownIn(beforeA, sent)
      const knownC = knownIn(beforeC, sent)
      const idsA = mintedA.namesFor(knownA, caseNo)
      const idsC = mintedC.namesFor(knownC, caseNo)
      const shownA = normalize(withoutPerProcess(answerA, which), idsA)
      const shownC = normalize(withoutPerProcess(answerC, which), idsC)
      const outputA = normalize(outputs[0], idsA)
      const outputC = normalize(outputs[1], idsC)
      if (JSON.stringify(outputA) !== JSON.stringify(outputC))
        problems.push(`the first terminal frames differ: A ${show(outputA)} | C ${show(outputC)}`)
      if (JSON.stringify(shownA) !== JSON.stringify(shownC)) {
        problems.push(
          `the answers differ: A ${show(shownA)} | C ${show(shownC)} (first at ${firstDifference(shownA, shownC)})`,
        )
      }
      const logA = changesA.map((change) => normalize(change, idsA))
      const logC = changesC.map((change) => normalize(change, idsC))
      if (JSON.stringify(logA) !== JSON.stringify(logC)) {
        problems.push(
          `the change-log entries differ: A ${show(logA)} | C ${show(logC)} (first at ${firstDifference(logA, logC)})`,
        )
      }
      const rowsA = normalizedChanges(
        rowChanges(beforeA, afterA),
        idsA,
        MintedIds.peek(mintedA, knownA),
      )
      const rowsC = normalizedChanges(
        rowChanges(beforeC, afterC),
        idsC,
        MintedIds.peek(mintedC, knownC),
      )
      for (const [name, runs, snapshot] of [
        ['A', runsA, afterA],
        ['C', runsC, afterC],
      ] as const) {
        if (which.starts !== undefined && runs.length !== which.starts)
          problems.push(`${name}: expected ${which.starts} started session(s), got ${runs.length}`)
        const sessions = (snapshot.tables.sessions ?? []).map((text) => JSON.parse(text))
        const commands = (snapshot.tables.machine_commands ?? []).map((text) => JSON.parse(text))
        for (const run of runs) {
          const session = sessions.find((row) => row.id === run.sessionId)
          if (session?.status !== 'live')
            problems.push(
              `${name}: started session ${run.sessionId} is ${session?.status ?? 'absent'}`,
            )
          if (commands.find((row) => row.id === run.id)?.state !== 'succeeded')
            problems.push(`${name}: run ${run.id} did not succeed`)
        }
      }
      if (which.expect !== undefined) {
        const addedIn = (changes: ReturnType<typeof rowChanges>) =>
          Object.fromEntries(Object.entries(changes).map(([table, { added }]) => [table, added]))
        for (const [world, answer, changes, tables] of [
          ['A', answerA, rowChanges(beforeA, afterA), afterA.tables],
          ['C', answerC, rowChanges(beforeC, afterC), afterC.tables],
        ] as const) {
          for (const problem of await which.expect({ answer, added: addedIn(changes), tables }))
            problems.push(`${world}: ${problem}`)
        }
      }
      for (const table of new Set([...Object.keys(rowsA), ...Object.keys(rowsC)])) {
        if (JSON.stringify(rowsA[table]) !== JSON.stringify(rowsC[table])) {
          problems.push(
            `the rows of ${table} differ: A ${show(rowsA[table] ?? 'none')} | C ${show(rowsC[table] ?? 'none')} (first at ${firstDifference(rowsA[table], rowsC[table])})`,
          )
        }
      }
      return problems
    }

    return {
      fixtures,
      a,
      c,
      terminalDriver: async (available) => {
        await machineDaemon.inventory(available)
        await referenceDaemon.inventory(available)
      },
      census: () => apiCensus(A),
      apiCensuses: async () =>
        Object.fromEntries(
          await Promise.all(
            apiIndexes.map(async (index) => [apiName(index), await apiCensus(index)]),
          ),
        ),
      apiOp: (which, op) => world.apiAlone(which === 'A' ? A : B, op),
      routerCounts: () => router?.stats(),
      machineCensus: () => censusOf(world.route(M)),
      apiOutput: () => world.output(A),
      async stopMachine() {
        await world.stop(M)
        if (opts.surfaceFixtures) {
          // Keep the combined reference's HTTP endpoint for the same offline requests,
          // with its daemons disconnected. Some domain commands legitimately save
          // metadata offline; replaying them only in A contaminates later comparisons.
          referenceSocket.terminate()
          targetReferenceSocket?.terminate()
          await ref.apiAlone(0, { op: 'settle' })
          await ref.apiAlone(0, { op: 'settle' })
        }
      },
      async startMachine() {
        await world.start(M)
        if (opts.surfaceFixtures) {
          await ref.stop(0)
          await ref.start(0)
        }
        // M's holder id is new: the router's table names the process that holds it now.
        if (router !== undefined) router.setPools(await routerPools())
        machineSocket = await linkDaemon(world, M, daemon, machineDaemon, receiveCommands)
        sockets.push(machineSocket)
        await linkTargetDaemon()
        if (opts.surfaceFixtures) {
          referenceSocket = await linkDaemon(ref, 0, daemon, referenceDaemon, receiveCommands)
          sockets.push(referenceSocket)
          if (targetDaemon) {
            targetReferenceSocket = await linkDaemon(
              ref,
              0,
              targetDaemon,
              targetReferenceDaemon,
              receiveCommands,
            )
            sockets.push(targetReferenceSocket)
          }
        }
      },
      directRoute: (which) => world.route(which === 'A' ? A : which === 'B' ? B : M),
      async stopApi() {
        await world.stop(A)
      },
      async linkDaemon(caps) {
        const socket = await world.connectDaemon(M, daemon, caps)
        machineSocket = socket
        sockets.push(socket)
        return socket
      },
      async killMachine() {
        await world.kill(M)
      },
      async dropDaemon() {
        machineSocket?.terminate()
      },
      async relinkDaemon() {
        machineSocket = await linkDaemon(world, M, daemon, machineDaemon, receiveCommands)
        sockets.push(machineSocket)
      },
      async openClient() {
        const route = world.route(M)
        // The person A signed in: one sign-in serves every process of the database.
        const client = await openFeedClient(route.clientSocketUrl, {
          ...route.clientHeaders,
          cookie,
        })
        clients.push(client)
        return client
      },
      machineOp: (op) => world.apiAlone(M, op),
      sessionRow: (on, op) => world.sessionRow(on === 'M' ? M : B, op),
      liveProblems,
      async drive(rows) {
        const failures: RowFailure[] = []
        for (const row of rows) {
          for (const which of row.cases) {
            // A case that throws (its input cannot be built, a request that never answers) fails
            // by name like any other, and the rows after it are still driven.
            const problems = await driveCase(row, which).catch((error: unknown) => [
              `the case threw: ${error instanceof Error ? error.message : String(error)}`,
            ])
            if (problems.length > 0) failures.push({ entry: row.entry, case: which.name, problems })
          }
        }
        return failures
      },
      close,
    }
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
}
