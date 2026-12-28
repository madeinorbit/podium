/**
 * THE HOSTED IMPORT, THROUGH ITS ROUTES (POD-9040; docs/design/hosted-workspace-import.md).
 *
 * A self-hosted workspace (SQLite, `local`) is exported as a package; a script standing in for
 * the source server calls the import routes with a grant; the import job runs on the target. The
 * store shard runs it on SQLite; the `server-store-pg` leg with a Postgres target.
 *
 *   - THE MOVE: begin, every part, the sealed vault key, finish, the job: the workspace opens
 *     under the grant's id beside a native workspace, rows and files equal, the vault key opens,
 *     the members handed to the platform, the source login ids and machine presence reset, the
 *     machine with its id and credential, the spool gone.
 *   - REFUSALS: a wrong, expired, revoked and used grant on every route; another schema level and
 *     a plan limit at begin, with the reason recorded for the account page; a wrong part, a wrong
 *     vault key, a rate limit; a finish before every part is in.
 *   - KILLS: an import stopped at a part resumes to the same rows; a repeated run changes nothing.
 *   - ABORTS: at begin, mid-import and before finish: no row of the workspace in any table, no
 *     object under its prefix, and the platform told.
 *   - SECRETS: neither the grant nor the vault key in a job row, an answer or a refusal.
 */

import { randomBytes } from 'node:crypto'
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { applyMembership } from '@podium/identity'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import {
  MIN_ADMITTED_DAEMON_WIRE_VERSION,
  type TranscriptProof,
  UpdateKeyRotation,
} from '@podium/protocol'
import { acceptsUpdateKeyRotation } from '@podium/runtime/update-key-trust'
import { mintUpdateSigningKey, signUpdateKeyRotation } from '@podium/runtime/update-signing-key'
import { sealVaultKeyHandover } from '@podium/runtime/vault-key-handover'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { SessionStore } from '../../store'
import { hostedTransactionBudget, PgWriteTimeoutError } from '../../store/executor/pg-driver'
import { INSTALL_JOB_SCOPE } from '../../store/jobs'
import { MOVE_ROTATION_KEY, WorkspacePackageStatements } from '../../store/workspace-package'
import { WorkspaceUsageStatements } from '../../store/workspace-usage'
import { runJobNow } from '../../test-support/jobs'
import {
  clonePgTestDatabase,
  closeBeforeDrop,
  type TestStoreEngine,
  testStoreEngine,
} from '../../test-support/pg-test-database'
import { useRealMigrationChain } from '../../test-support/pre-migrated-store'
import { storeSql } from '../../test-support/store-sql'
import { countRows } from '../../test-support/workspace-package-fill'
import { bindFileJobStorage } from '../files/job-storage'
import { jobKinds } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { loadServerJobKinds } from '../jobs/server-kinds'
import { USAGE_MEASURE_JOB } from '../usage/measure-ref'
import { exportWorkspace } from '../workspace-package/exporter'
import {
  buildSchemaLevel,
  type ManifestUpdateKey,
  type PackageManifest,
  sha256Hex,
} from '../workspace-package/format'
import { importPackage } from '../workspace-package/importer'
import { MemoryPackage } from '../workspace-package/package-io'
import { exportedTables, leftOut } from '../workspace-package/tables'
import { MemoryImportGrants } from './grants'
import { bindWorkspaceImport, HOSTED_RESETS } from './job'
import { WORKSPACE_IMPORT } from './refs'
import { registerWorkspaceImportRoutes } from './routes'
import { grantHash, WorkspaceImportService } from './service'
import { ImportSpool, PART_RECORD_BYTES } from './spool'
import { moveUpdateKeyRefusal, rotationsWithMove } from './update-key'

const engine = testStoreEngine()
if (engine === 'pg') useRealMigrationChain()

const PART = 4096
const TARGET = asWorkspaceId('ws_2aaaaaaaaaaaaaaaaaaaaaaaaaa')
const NATIVE = asWorkspaceId('ws_2bbbbbbbbbbbbbbbbbbbbbbbbbb')
const SOURCE = asWorkspaceId(SELF_HOSTED_WORKSPACE_ID)

const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
})

beforeAll(async () => {
  await loadServerJobKinds()
})

async function openStore(
  on: TestStoreEngine,
  workspace: WorkspaceId,
  hostedWrites = false,
): Promise<SessionStore> {
  const clone = on === 'pg' ? await clonePgTestDatabase() : undefined
  const store = await SessionStore.open(clone?.url ?? ':memory:', undefined, {
    changeCapture: 'whenLogAttaches',
    hostedWrites,
    workspace,
    ...(clone === undefined ? {} : { poolSize: 3 }),
  })
  if (clone !== undefined) closeBeforeDrop(clone.name, async () => await store.close())
  opened.push(store)
  return store
}

const FILES: Readonly<Record<string, Uint8Array>> = {
  'artifacts/i1/a1/index.html': new TextEncoder().encode('<p>artifact</p>'),
  'transcripts/m1/s1.jsonl': new Uint8Array(PART * 3 + 17).map((_, i) => (i * 7) % 251),
}

const at = '2026-12-01T10:00:00.000Z'

/** The source: five members (two invitable, one without e-mail, one removed, one disabled). */
async function sourceWorkspace(
  options: { updateKey?: ManifestUpdateKey; transcripts?: TranscriptProof } = {},
): Promise<{
  pkg: MemoryPackage
  manifest: PackageManifest
  manifestText: string
  digest: string
  dataKey: Buffer
  files: BlobStorage
}> {
  const store = await openStore('sqlite', SOURCE)
  const run = storeSql(store, 'sqlite')
  const member = (id: string, email: string | null, extra: Partial<Record<string, string>> = {}) =>
    run.run(sql`INSERT INTO users (workspace_id, id, display_name, email, account_id, role, created_at, disabled_at, removed_at, membership_version)
      VALUES (${SOURCE}, ${id}, ${`Member ${id}`}, ${email}, ${`acct-${id}`}, ${extra.role ?? 'member'}, ${at}, ${extra.disabledAt ?? null}, ${extra.removedAt ?? null}, ${7})`)
  await member('m-owner', 'owner@example.com', { role: 'admin' })
  await member('m-two', 'two@example.com')
  await member('m-three', 'three@example.com')
  await member('m-nomail', null)
  await member('m-gone', 'gone@example.com', { removedAt: at })
  await member('m-off', 'off@example.com', { disabledAt: at })
  await store.machines.upsertMachine({
    id: 'machine-1',
    name: 'laptop',
    hostname: 'laptop.local',
    tokenHash: 'a'.repeat(64),
    ownerUserId: null,
  })
  await store.machines.setServiceAssignment('machine-1', { server: true, agentExecution: true })
  await store.machines.setAvailability('machine-1', {
    epoch: 'source-process',
    server: true,
    daemon: true,
    supervisor: true,
  })
  const files = new MemoryBlobStorage()
  for (const [key, bytes] of Object.entries(FILES)) {
    await files.forWorkspace(SOURCE).put(blobKey(key), bytes)
  }
  // A sealed secret makes the workspace's vault data key.
  await store.vault.seal(
    { credentialId: 'credential-1', type: 'anthropic.api-key', version: 1 },
    Buffer.from('FAKE-secret'),
  )
  const workspace = await store.database.workspace(SOURCE)
  const dataKey = workspace.vault.exportDataKey()
  if (dataKey === null) throw new Error('the source has no vault key')
  await store.database.workspaceLifecycle.suspend(SOURCE, {
    kind: 'billing',
    level: 'suspended',
    reason: 'export',
    by: 'test',
  })
  const pkg = new MemoryPackage()
  const result = await exportWorkspace({
    database: store.database,
    workspaceId: SOURCE,
    files: files.forWorkspace(SOURCE),
    vault: workspace.vault,
    writer: pkg,
    partBytes: PART,
    ...(options.transcripts ? { transcripts: options.transcripts } : {}),
    ...(options.updateKey === undefined ? {} : { updateKey: options.updateKey }),
  })
  return {
    pkg,
    manifest: result.manifest,
    manifestText: new TextDecoder().decode(pkg.manifest),
    digest: result.digest,
    dataKey: Buffer.from(dataKey),
    files,
  }
}

const TOKEN = `pwi_${randomBytes(32).toString('base64url')}`

/** The hosted side: a database with a native workspace, the routes, a grant. */
async function hostedSide(
  options: {
    partsPerSecond?: number
    now?: () => number
    limits?: object | null
    hostedWrites?: boolean
    updatePubkey?: () => string | undefined
  } = {},
) {
  const target = await openStore(engine, NATIVE, options.hostedWrites)
  const files = new MemoryBlobStorage()
  const grants = new MemoryImportGrants()
  grants.add({
    grantId: 'grant-1',
    workspaceId: TARGET,
    slug: 'moved-team',
    accountId: 'acct-hosted-owner',
    expiresAt: Date.now() + 3_600_000,
    state: 'waiting',
    packageDigest: null,
    moverMemberId: null,
    failure: null,
    tokenHash: grantHash(TOKEN),
  })
  const limits = async () => (options.limits === undefined ? null : (options.limits as never))
  bindWorkspaceImport(target.database, { grants, files, limits })
  const scheduled: string[] = []
  const app = new Hono()
  registerWorkspaceImportRoutes(
    app,
    new WorkspaceImportService({
      database: target.database,
      files,
      grants,
      limits,
      schedule: async (workspaceId, grantId) => {
        scheduled.push(workspaceId)
        await scheduleJob(target.database, WORKSPACE_IMPORT, {
          key: workspaceId,
          payload: { workspaceId, grantId },
        })
      },
      maxPackageBytes: 64 * 1024 * 1024,
      partsPerSecond: options.partsPerSecond,
      now: options.now,
      ...(options.updatePubkey === undefined ? {} : { updatePubkey: options.updatePubkey }),
    }),
  )
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    token = TOKEN,
    version?: string,
    extraHeaders: Record<string, string> = {},
  ) => {
    const init: RequestInit = {
      method,
      headers: { authorization: `Bearer ${token}`, ...extraHeaders },
    }
    if (version) (init.headers as Record<string, string>)['x-transcript-version'] = version
    if (body instanceof Uint8Array) init.body = new Blob([new Uint8Array(body)])
    else if (body !== undefined) {
      init.body = JSON.stringify(body)
      ;(init.headers as Record<string, string>)['content-type'] = 'application/json'
    }
    const response = await app.request(`http://hosted.test/import/v1/${path}`, init)
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  const runImport = async () =>
    await runJobNow(target.database, jobKinds, { kind: WORKSPACE_IMPORT.kind, key: TARGET })
  return { target, files, grants, call, scheduled, runImport }
}

type Source = Awaited<ReturnType<typeof sourceWorkspace>>
type Hosted = Awaited<ReturnType<typeof hostedSide>>

const figures = { members: 4, machines: 1 }

/** The source's side of a move: begin, parts, the sealed key. */
async function send(source: Source, hosted: Hosted, options: { parts?: number } = {}) {
  // Before anything is sent, status says what this server takes, so the source can refuse the
  // move before it fences its workspace.
  const before = await hosted.call('GET', 'status')
  expect(before.body).toMatchObject({
    state: 'waiting',
    schemaLevel: buildSchemaLevel(),
    maxPackageBytes: expect.any(Number),
    minDaemonWireVersion: MIN_ADMITTED_DAEMON_WIRE_VERSION,
  })
  const begun = await hosted.call('POST', 'begin', { manifest: source.manifestText, figures })
  expect(begun.status).toBe(200)
  const count = options.parts ?? source.manifest.parts.length
  for (const entry of source.manifest.parts.slice(0, count)) {
    const put = await hosted.call(
      'PUT',
      `parts/${entry.index}`,
      source.pkg.parts.get(entry.index) as Uint8Array,
    )
    expect(put.status).toBe(200)
  }
  const handover = begun.body.handoverKey as { publicKey: string }
  const sealed = sealVaultKeyHandover(handover.publicKey, source.dataKey, {
    workspaceId: TARGET,
    packageDigest: source.digest,
  })
  expect((await hosted.call('POST', 'vault-key', sealed)).status).toBe(200)
  return begun.body
}

async function rowsOf(store: SessionStore, id: WorkspaceId): Promise<Record<string, number>> {
  const run = storeSql(store, engine)
  const out: Record<string, number> = {}
  for (const table of exportedTables()) {
    const [row] = await run.all<{ n: number | string }>(countRows(table, id))
    const n = Number(row?.n ?? 0)
    if (n > 0) out[table] = n
  }
  return out
}

async function objectsOf(files: BlobStorage, id: WorkspaceId): Promise<string[]> {
  const keys: string[] = []
  for await (const entry of files.forWorkspace(id).list()) keys.push(entry.key)
  return keys
}

describe('the hosted import', () => {
  const lakeKey = 'transcripts/m1/s1.jsonl'
  const lakeFile = FILES[lakeKey] as Uint8Array
  const inventory = [[lakeKey, lakeFile.length, sha256Hex(lakeFile)]]
  const proof = {
    files: 1,
    bytes: lakeFile.length,
    sha256: sha256Hex(JSON.stringify(inventory[0]) + '\n'),
  }

  it('pre-copies verified transcripts on the waiting grant, then opens the rows and all other files', async () => {
    const hosted = await hostedSide()
    const source = await sourceWorkspace({ transcripts: proof })
    expect(source.manifest.parts.some((p) => p.kind === 'file' && p.class === 'transcript')).toBe(
      false,
    )
    const begin = (manifest = source.manifest) =>
      hosted.call('POST', 'begin', { manifest: JSON.stringify(manifest), figures })
    expect((await begin()).body.error).toBe('transcript-incomplete')
    const plan = await hosted.call('POST', 'transcript-inventory', inventory)
    expect(plan.body).toMatchObject({ sha256: proof.sha256, held: [] })
    const version = String(plan.body.version)
    const put = (bytes: Uint8Array) => hosted.call('PUT', 'transcripts/0', bytes, TOKEN, version)
    expect((await put(new Uint8Array(lakeFile.length))).body.error).toBe('transcript-digest')
    const verify = (receipt: unknown) =>
      hosted.call('POST', 'transcripts/verify', { receipts: sha256Hex(String(receipt)) })
    expect((await verify('missing')).body.error).toBe('transcript-incomplete')
    expect((await put(lakeFile)).body.sha256).toBe(sha256Hex(lakeFile))
    const retry = await hosted.call('POST', 'transcript-inventory', inventory)
    expect(retry.body.held).toEqual([[0, 0]])
    const held = await hosted.call(
      'GET',
      'transcripts/0',
      undefined,
      TOKEN,
      String(retry.body.version),
    )
    expect(held.body.sha256).toBe(sha256Hex(lakeFile))
    // Same size, different bytes after the read-back: the version check must catch it.
    await hosted.files.forWorkspace(TARGET).put(blobKey(lakeKey), new Uint8Array(lakeFile.length))
    expect((await verify(held.body.receipt)).body.error).toBe('transcript-incomplete')
    const repaired = await hosted.call(
      'PUT',
      'transcripts/0',
      lakeFile,
      TOKEN,
      String(retry.body.version),
    )
    expect((await verify(repaired.body.receipt)).body).toEqual(proof)
    expect(
      (await begin({ ...source.manifest, transcripts: { ...proof, sha256: '0'.repeat(64) } })).body
        .error,
    ).toBe('transcript-incomplete')
    expect(hosted.grants.grants.get('grant-1')?.state).toBe('waiting')
    await send(source, hosted)
    expect((await put(lakeFile)).body.error).toBe('not-waiting')
    expect((await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })).status).toBe(202)
    await hosted.runImport()
    expect(hosted.grants.grants.get('grant-1')?.state).toBe('finished')
    expect(await objectsOf(hosted.files, TARGET)).toEqual(Object.keys(FILES).sort())
    const file = await hosted.files.forWorkspace(TARGET).get(blobKey(lakeKey))
    expect(sha256Hex(new Uint8Array(await new Response(file?.body).arrayBuffer()))).toBe(
      sha256Hex(lakeFile),
    )
  })

  it('copies a 40 MiB transcript in resumable ranges and verifies the whole object', async () => {
    const hosted = await hostedSide()
    const bigKey = 'transcripts/m1/big.jsonl'
    const big = new Uint8Array(randomBytes(40 * 1024 * 1024))
    const bigInventory = [[bigKey, big.length, sha256Hex(big)]]
    const plan = await hosted.call('POST', 'transcript-inventory', bigInventory)
    expect(plan.body.held).toEqual([])
    const version = String(plan.body.version)
    const putRange = (start: number, bytes: Uint8Array) =>
      hosted.call('PUT', 'transcripts/0', bytes, TOKEN, version, {
        'x-transcript-range-start': String(start),
      })
    const first = await putRange(0, big.subarray(0, 16 * 1024 * 1024))
    expect(first.body).toMatchObject({ sha256: null, receipt: null, staged: 16 * 1024 * 1024 })
    // An interrupted upload resumes from the staged prefix instead of resending range 0.
    const progress = await hosted.call('GET', 'transcripts/0', undefined, TOKEN, version)
    expect(progress.body).toMatchObject({ staged: 16 * 1024 * 1024 })
    await putRange(16 * 1024 * 1024, big.subarray(16 * 1024 * 1024, 32 * 1024 * 1024))
    const last = await putRange(32 * 1024 * 1024, big.subarray(32 * 1024 * 1024))
    expect(last.body).toMatchObject({ sha256: sha256Hex(big), staged: big.length })
    const receipt = String(last.body.receipt)
    const verified = await hosted.call('POST', 'transcripts/verify', {
      receipts: sha256Hex(receipt),
    })
    expect(verified.body).toEqual({
      files: 1,
      bytes: big.length,
      sha256: sha256Hex(`${JSON.stringify(bigInventory[0])}\n`),
    })
    expect((await hosted.files.forWorkspace(TARGET).head(blobKey(bigKey)))?.size).toBe(big.length)
  }, 60_000)

  it('fails the whole-object check for a tampered range and clears the staged bytes', async () => {
    const hosted = await hostedSide()
    const key = 'transcripts/m1/tampered.jsonl'
    const bytes = new Uint8Array(randomBytes(20 * 1024 * 1024))
    const plan = await hosted.call('POST', 'transcript-inventory', [
      [key, bytes.length, sha256Hex(bytes)],
    ])
    const version = String(plan.body.version)
    const tampered = bytes.slice(0, 16 * 1024 * 1024)
    tampered[1234] = (tampered[1234] ?? 0) ^ 0xff
    expect(
      (
        await hosted.call('PUT', 'transcripts/0', tampered, TOKEN, version, {
          'x-transcript-range-start': '0',
        })
      ).status,
    ).toBe(200)
    const last = await hosted.call(
      'PUT',
      'transcripts/0',
      bytes.subarray(16 * 1024 * 1024),
      TOKEN,
      version,
      { 'x-transcript-range-start': String(16 * 1024 * 1024) },
    )
    expect(last.status).toBe(422)
    expect(last.body.error).toBe('transcript-digest')
    expect(await hosted.files.forWorkspace(TARGET).head(blobKey(key))).toBeUndefined()
    const left: string[] = []
    for await (const entry of hosted.files.forWorkspace(TARGET).list()) left.push(entry.key)
    expect(left.filter((name) => name.startsWith('import-spool/transcript-ranges/'))).toEqual([])
  }, 60_000)

  it('refuses an inventory that cannot fit even at the grant request rate before expiry', async () => {
    let now = Date.now()
    const hosted = await hostedSide({ partsPerSecond: 1, now: () => now })
    const grant = hosted.grants.grants.get('grant-1')
    if (!grant) throw new Error('no grant')
    now = grant.expiresAt - 500
    const files = ['a', 'b', 'c'].map((key) => [`transcripts/${key}`, 1, '0'.repeat(64)])
    expect((await hosted.call('POST', 'transcript-inventory', files)).body.error).toBe(
      'grant-too-short',
    )
    expect(await objectsOf(hosted.files, TARGET)).toEqual([])
  })

  it('cleans up an in-flight transcript PUT that lands after a waiting grant was purged', async () => {
    const hosted = await hostedSide()
    const plan = await hosted.call('POST', 'transcript-inventory', inventory)
    const store = hosted.files.forWorkspace(TARGET)
    const put = store.put.bind(store)
    vi.spyOn(hosted.files, 'forWorkspace').mockReturnValue(store)
    vi.spyOn(store, 'put').mockImplementationOnce(async (key, body, options) => {
      // The owner cancelled after this PUT passed the waiting check.
      expect((await hosted.call('POST', 'abort')).status).toBe(202)
      await hosted.runImport()
      expect(hosted.grants.grants.size).toBe(0)
      return put(key, body, options)
    })
    const late = await hosted.call(
      'PUT',
      'transcripts/0',
      lakeFile,
      TOKEN,
      String(plan.body.version),
    )
    expect(late.body.error).toBe('grant-invalid')
    expect(await objectsOf(hosted.files, TARGET)).toEqual([lakeKey])
    expect(hosted.scheduled).toEqual([TARGET, TARGET])
    await hosted.runImport()
    expect(await objectsOf(hosted.files, TARGET)).toEqual([])
  })

  it('bounds a waiting grant to the transcript root and plan, and removes an abandoned stage on expiry', async () => {
    const limited = await hostedSide({ limits: { storedBytes: 1 } })
    expect((await limited.call('POST', 'transcript-inventory', inventory)).body.error).toBe(
      'plan-limit',
    )
    let now = Date.now()
    const hosted = await hostedSide({ now: () => now })
    for (const key of ['artifacts/a', 'import-spool/manifest.json', 'transcripts/../x']) {
      expect(
        (await hosted.call('POST', 'transcript-inventory', [[key, 1, '0'.repeat(64)]])).status,
      ).toBe(400)
    }
    const plan = await hosted.call('POST', 'transcript-inventory', inventory)
    expect(
      (await hosted.call('PUT', 'transcripts/0', lakeFile, TOKEN, String(plan.body.version)))
        .status,
    ).toBe(200)
    now += 2 * 60 * 60_000
    expect((await hosted.call('POST', 'transcripts/verify')).body.error).toBe('grant-expired')
    // The edition expires a waiting grant by requesting abort and scheduling the pool job.
    await hosted.grants.requestAbort('grant-1')
    await scheduleJob(hosted.target.database, WORKSPACE_IMPORT, {
      key: TARGET,
      payload: { workspaceId: TARGET, grantId: 'grant-1' },
    })
    await hosted.runImport()
    expect(await objectsOf(hosted.files, TARGET)).toEqual([])
    expect(hosted.grants.grants.size).toBe(0)
  })

  it('moves a self-hosted workspace in through the routes and opens it', async () => {
    const source = await sourceWorkspace()
    const hosted = await hostedSide()
    const nativeBefore = await rowsOf(hosted.target, NATIVE)
    const begun = await send(source, hosted)
    expect(begun).toMatchObject({ workspaceId: TARGET, slug: 'moved-team', vaultKeyHeld: false })
    // A repeated begin resumes: every part held, the key held.
    const again = await hosted.call('POST', 'begin', { manifest: source.manifestText, figures })
    expect(again.body.held).toEqual([[0, source.manifest.parts.length - 1]])
    expect(again.body.vaultKeyHeld).toBe(true)
    const status = await hosted.call('GET', 'status')
    expect(status.body).toMatchObject({ state: 'receiving', missing: 0, vaultKeyHeld: true })

    const finish = await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
    expect(finish).toEqual({ status: 202, body: { state: 'importing' } })
    const listing = vi.spyOn(ImportSpool.prototype, 'heldParts')
    const head = vi.spyOn(ImportSpool.prototype, 'hasPart')
    try {
      expect((await hosted.call('GET', 'status')).body).toMatchObject({
        state: 'importing',
        held: [[0, source.manifest.parts.length - 1]],
        missing: 0,
      })
      expect(listing).not.toHaveBeenCalled()
      await hosted.runImport()
      expect(listing).toHaveBeenCalledOnce()
      expect(head).not.toHaveBeenCalled()
    } finally {
      listing.mockRestore()
      head.mockRestore()
    }

    const lifecycle = await hosted.target.database.workspaceLifecycle.stateOf(TARGET)
    expect(lifecycle.exists).toBe(true)
    expect(lifecycle.suspensions).toEqual([])
    const grant = hosted.grants.grants.get('grant-1')
    expect(grant?.state).toBe('finished')
    // The image's own administrator (no e-mail) travels too, as an active member to invite by hand.
    expect(grant?.members?.filter((m) => !m.memberId.startsWith('m-'))).toMatchObject([
      { state: 'active', email: null },
    ])
    expect(
      grant?.members
        ?.filter((m) => m.memberId.startsWith('m-'))
        .map((m) => [m.memberId, m.state, m.email]),
    ).toEqual([
      ['m-gone', 'removed', 'gone@example.com'],
      ['m-nomail', 'active', null],
      ['m-off', 'disabled', 'off@example.com'],
      ['m-owner', 'active', 'owner@example.com'],
      ['m-three', 'active', 'three@example.com'],
      ['m-two', 'active', 'two@example.com'],
    ])
    expect(hosted.grants.calls).toEqual([
      'bind grant-1',
      'bind grant-1',
      'open grant-1',
      'finished grant-1',
    ])

    // The rows: the package's tables, under the grant's id; the source's login ids and machine
    // presence reset; the machine with its credential.
    const run = storeSql(hosted.target, engine)
    const accounts = await run.all<{ id: string; account_id: string | null; version: number }>(
      sql`SELECT id, account_id, membership_version AS version FROM users
          WHERE workspace_id = ${TARGET} ORDER BY id`,
    )
    expect(accounts.every((row) => row.account_id === null && Number(row.version) === 0)).toBe(true)
    const [machine] = await run.all<{ id: string; token_hash: string }>(
      sql`SELECT id, token_hash FROM machines WHERE workspace_id = ${TARGET}`,
    )
    expect(machine).toEqual({ id: 'machine-1', token_hash: 'a'.repeat(64) })
    // The source's own machine ran its server; here no machine does, and agents still run on it.
    // It was linked to the source; it is not linked here until it connects.
    const [facts] = await run.all<{ assignment: string; availability: string }>(
      sql`SELECT service_assignment_json AS assignment, availability_json AS availability
          FROM machines WHERE workspace_id = ${TARGET}`,
    )
    expect(JSON.parse(facts?.assignment ?? 'null')).toEqual({ server: false, agentExecution: true })
    expect(JSON.parse(facts?.availability ?? 'null')).toEqual({
      epoch: 'source-process',
      server: false,
      daemon: false,
      supervisor: false,
    })
    const rows = await rowsOf(hosted.target, TARGET)
    for (const table of source.manifest.tables) {
      if (table.rows > 0) expect([table.name, rows[table.name]]).toEqual([table.name, table.rows])
    }
    // The native workspace beside it is as it was.
    expect(await rowsOf(hosted.target, NATIVE)).toEqual(nativeBefore)
    // The files, and no spool left.
    expect((await objectsOf(hosted.files, TARGET)).sort()).toEqual(Object.keys(FILES).sort())
    // The vault opens with the source's key.
    const workspace = await hosted.target.database.workspace(TARGET)
    expect(workspace.vault.exportDataKey()?.equals(source.dataKey)).toBe(true)

    // Used: every route refuses, saying it finished.
    for (const [method, path] of ROUTES) {
      const answer = await hosted.call(method, path, BODIES[path])
      expect([path, answer.status, answer.body.error, answer.body.state]).toEqual([
        path,
        409,
        'grant-used',
        'finished',
      ])
    }
    // A repeated run changes nothing.
    await scheduleJob(hosted.target.database, WORKSPACE_IMPORT, {
      key: TARGET,
      payload: { workspaceId: TARGET, grantId: 'grant-1' },
    })
    await hosted.runImport()
    expect(await rowsOf(hosted.target, TARGET)).toEqual(rows)

    // The platform's first membership change, version 1, writes the mover's account onto the row
    // (POD-9311): the source's own count of changes must not hide it.
    await applyMembership(workspace.users.memberRows, {
      memberId: 'm-owner',
      version: 1,
      authorizationVersion: 0,
      status: 'active',
      role: 'admin',
      accountId: 'acct-hosted-owner',
      profile: { name: 'Owner', email: 'owner@example.com', image: null },
      actor: { system: 'organisation' },
    })
    expect((await workspace.users.findMemberByAccount('acct-hosted-owner'))?.id).toBe('m-owner')

    // No secret in a job row or an answer.
    const jobs = await run.all<{ payload_json: string | null }>(
      sql`SELECT payload_json FROM jobs WHERE kind = ${WORKSPACE_IMPORT.kind}`,
    )
    const leaked = [TOKEN, source.dataKey.toString('base64'), source.dataKey.toString('hex')]
    for (const job of jobs)
      for (const secret of leaked) expect(job.payload_json).not.toContain(secret)
  })

  it("carries the machines' update pin: a source-signed rotation to the current key opens, others are refused (POD-9045)", async () => {
    const sourceKey = mintUpdateSigningKey()
    const hostedKey = mintUpdateSigningKey()
    const earlierHosted = mintUpdateSigningKey()
    const foreign = mintUpdateSigningKey()
    const move = signUpdateKeyRotation(sourceKey, hostedKey.publicKey)
    const source = await sourceWorkspace({
      updateKey: { publicKey: sourceKey.publicKey, rotation: move },
    })
    expect(source.manifest.updateKey).toEqual({ publicKey: sourceKey.publicKey, rotation: move })
    let current = hostedKey.publicKey
    const hosted = await hostedSide({ updatePubkey: () => current })
    expect((await hosted.call('GET', 'status')).body.updatePubkey).toBe(hostedKey.publicKey)

    // Before anything is bound: a missing, a foreign and a stale rotation are refused.
    const withKey = (updateKey: ManifestUpdateKey) =>
      JSON.stringify({ ...(JSON.parse(source.manifestText) as object), updateKey })
    const forged = signUpdateKeyRotation(foreign, hostedKey.publicKey)
    for (const [updateKey, code] of [
      [{ publicKey: sourceKey.publicKey, rotation: null }, 'update-key-rotation-missing'],
      [
        { publicKey: sourceKey.publicKey, rotation: { ...forged, from: sourceKey.publicKey } },
        'update-key-rotation-invalid',
      ],
      [{ publicKey: sourceKey.publicKey, rotation: forged }, 'update-key-rotation-invalid'],
      [
        {
          publicKey: sourceKey.publicKey,
          rotation: signUpdateKeyRotation(sourceKey, earlierHosted.publicKey),
        },
        'update-key-changed',
      ],
    ] as const) {
      const refused = await hosted.call('POST', 'begin', { manifest: withKey(updateKey), figures })
      expect([code, refused.status, refused.body.error]).toEqual([code, 409, code])
    }
    expect(await objectsOf(hosted.files, TARGET)).toEqual([])

    await send(source, hosted)
    // The hosted key changes after begin: finish refuses, so the source goes back to serving.
    current = earlierHosted.publicKey
    const stale = await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
    expect([stale.status, stale.body.error]).toEqual([409, 'update-key-changed'])
    current = hostedKey.publicKey
    expect((await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })).status).toBe(202)
    await hosted.runImport()
    expect(hosted.grants.grants.get('grant-1')?.state).toBe('finished')

    // Stored for the workspace, and only for it; a later export leaves it out.
    const run = storeSql(hosted.target, engine)
    const stored = await run.all<{ workspace_id: string; value: string }>(
      sql`SELECT workspace_id, value FROM workspace_meta WHERE key = ${MOVE_ROTATION_KEY}`,
    )
    expect(stored).toEqual([{ workspace_id: TARGET, value: JSON.stringify(move) }])
    expect(leftOut('workspace_meta', { key: MOVE_ROTATION_KEY })).toBe(true)

    // A machine that still pins the source's key follows to the hosted key, and through later
    // rotations of it while it was offline; a machine paired here keeps its walk.
    const moved = UpdateKeyRotation.parse(JSON.parse(stored[0]?.value ?? ''))
    expect(
      acceptsUpdateKeyRotation(
        sourceKey.publicKey,
        hostedKey.publicKey,
        rotationsWithMove([], moved),
      ),
    ).toBe(true)
    const next = mintUpdateSigningKey()
    const last = mintUpdateSigningKey()
    const chain = [
      signUpdateKeyRotation(earlierHosted, hostedKey.publicKey),
      signUpdateKeyRotation(hostedKey, next.publicKey),
      signUpdateKeyRotation(next, last.publicKey),
    ]
    for (const pin of [sourceKey, earlierHosted, hostedKey, next]) {
      expect(
        acceptsUpdateKeyRotation(pin.publicKey, last.publicKey, rotationsWithMove(chain, moved)),
      ).toBe(true)
    }
    expect(
      acceptsUpdateKeyRotation(foreign.publicKey, last.publicKey, rotationsWithMove(chain, moved)),
    ).toBe(false)
    // Without the move's rotation the source's pin has no way.
    expect(acceptsUpdateKeyRotation(sourceKey.publicKey, last.publicKey, chain)).toBe(false)
  })

  it('refuses no package for its update key where neither side has one, or both have the same', () => {
    const key = mintUpdateSigningKey()
    expect(moveUpdateKeyRefusal({}, key.publicKey)).toBeNull()
    expect(moveUpdateKeyRefusal({}, undefined)).toBeNull()
    expect(
      moveUpdateKeyRefusal({ updateKey: { publicKey: key.publicKey, rotation: null } }, undefined),
    ).toBeNull()
    expect(
      moveUpdateKeyRefusal(
        { updateKey: { publicKey: key.publicKey, rotation: null } },
        key.publicKey,
      ),
    ).toBeNull()
    // A rotation where the deployment now publishes no key: its key changed after the check.
    const other = mintUpdateSigningKey()
    expect(
      moveUpdateKeyRefusal(
        {
          updateKey: {
            publicKey: key.publicKey,
            rotation: signUpdateKeyRotation(key, other.publicKey),
          },
        },
        undefined,
      )?.code,
    ).toBe('update-key-changed')
  })

  it('refuses a wrong, expired and revoked grant on every route', async () => {
    const hosted = await hostedSide()
    for (const [method, path] of ROUTES) {
      const wrong = await hosted.call(method, path, BODIES[path], `pwi_${'x'.repeat(43)}`)
      expect([path, wrong.status, wrong.body.error]).toEqual([path, 401, 'grant-invalid'])
      const none = await hosted.call(method, path, BODIES[path], '')
      expect([path, none.status]).toEqual([path, 401])
    }
    const row = hosted.grants.grants.get('grant-1')
    if (!row) throw new Error('no grant')
    row.expiresAt = Date.now() - 1
    for (const [method, path] of ROUTES) {
      const answer = await hosted.call(method, path, BODIES[path])
      expect([path, answer.status, answer.body.error]).toEqual([path, 401, 'grant-expired'])
    }
    row.expiresAt = Date.now() + 60_000
    row.state = 'aborting'
    for (const [method, path] of ROUTES) {
      const answer = await hosted.call(method, path, BODIES[path])
      expect([path, answer.status, answer.body.error]).toEqual([path, 401, 'grant-revoked'])
    }
  })

  it('refuses another schema level and a plan limit at begin, with the reason for the owner', async () => {
    const source = await sourceWorkspace()
    const limited = await hostedSide({ limits: { members: 3 } })
    const over = await limited.call('POST', 'begin', { manifest: source.manifestText, figures })
    expect(over.status).toBe(409)
    expect(over.body).toMatchObject({ error: 'plan-limit', figure: 4, allowed: 3 })
    expect(over.body.message).toBe(
      'The workspace has 4 members; the plan allows 3. Upgrade the plan, then start the move again.',
    )
    expect(limited.grants.grants.get('grant-1')?.failure?.code).toBe('plan-limit')

    const hosted = await hostedSide()
    const manifest = JSON.parse(source.manifestText) as { schemaLevel: string }
    manifest.schemaLevel = '1/0000_another'
    const level = await hosted.call('POST', 'begin', {
      manifest: JSON.stringify(manifest),
      figures,
    })
    expect([level.status, level.body.error]).toEqual([422, 'schema-level'])
    expect(String(level.body.message)).toContain('1/0000_another')
    expect(hosted.grants.grants.get('grant-1')?.failure?.code).toBe('schema-level')
    expect(await objectsOf(hosted.files, TARGET)).toEqual([])
  })

  it('refuses a wrong part, a wrong vault key, a fast sender and an early finish', async () => {
    const source = await sourceWorkspace()
    let now = Date.now()
    const hosted = await hostedSide({ partsPerSecond: 3, now: () => now })
    const begun = await hosted.call('POST', 'begin', { manifest: source.manifestText, figures })
    const first = source.pkg.parts.get(0) as Uint8Array
    const bent = new Uint8Array(first)
    bent[0] = (bent[0] ?? 0) ^ 1
    expect((await hosted.call('PUT', 'parts/0', bent)).body.error).toBe('part-digest')
    expect((await hosted.call('PUT', 'parts/0', first)).status).toBe(200)
    expect((await hosted.call('PUT', 'parts/0', first)).status).toBe(200)
    const limited = await hosted.call('PUT', 'parts/0', first)
    expect([limited.status, limited.body.error, limited.body.retryAfterSeconds]).toEqual([
      429,
      'rate-limited',
      1,
    ])
    now += 1_000
    expect((await hosted.call('PUT', 'parts/0', first)).status).toBe(200)
    const handover = begun.body.handoverKey as { publicKey: string }
    const wrong = sealVaultKeyHandover(handover.publicKey, randomBytes(32), {
      workspaceId: TARGET,
      packageDigest: source.digest,
    })
    const refused = await hosted.call('POST', 'vault-key', wrong)
    expect([refused.status, refused.body.error]).toEqual([422, 'vault-key'])
    const early = await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
    expect([early.status, early.body.error]).toEqual([409, 'incomplete'])
    for (const answer of [refused, early, limited]) {
      expect(JSON.stringify(answer.body)).not.toContain(TOKEN)
    }
  })

  it('accepts concurrent parts and replays with one ranged read and conditional write each', async () => {
    const source = await sourceWorkspace()
    const hosted = await hostedSide()
    const begun = await hosted.call('POST', 'begin', { manifest: source.manifestText, figures })
    expect(begun.body.rate).toEqual({ partsPerMinute: 12_000 })
    const store = hosted.files.forWorkspace(TARGET)
    vi.spyOn(hosted.files, 'forWorkspace').mockReturnValue(store)
    const get = vi.spyOn(store, 'get')
    const put = vi.spyOn(store, 'put')
    const indexes = Array.from({ length: 16 }, (_, i) => (i % 3) * 2)
    const results = await Promise.all(
      indexes.map((i) => hosted.call('PUT', `parts/${i}`, source.pkg.parts.get(i))),
    )
    expect(results.map((r) => r.status)).toEqual(indexes.map(() => 200))
    expect(get).toHaveBeenCalledTimes(indexes.length)
    expect(put).toHaveBeenCalledTimes(indexes.length)
    for (const [key, range] of get.mock.calls) {
      expect(key).toBe(`import-spool/part-index-${source.digest}`)
      expect(range?.length).toBe(PART_RECORD_BYTES)
    }
    for (const [, , options] of put.mock.calls) expect(options).toEqual({ ifAbsent: true })
    expect((await hosted.call('GET', 'status')).body.held).toEqual([
      [0, 0],
      [2, 2],
      [4, 4],
    ])
  })

  it('bounds large requests separately and still accepts a small part in the same window', async () => {
    const source = await sourceWorkspace()
    const now = Date.now()
    const hosted = await hostedSide({ now: () => now })
    await hosted.call('POST', 'begin', { manifest: source.manifestText, figures })
    // Even invalid and repeated bodies spend the grant's budget before the index is read.
    const large = new Uint8Array(1024 * 1024)
    for (let i = 0; i < 32; i++) {
      expect((await hosted.call('PUT', 'parts/0', large)).body.error).toBe('part-digest')
    }
    expect((await hosted.call('PUT', 'parts/0', large)).status).toBe(429)
    expect((await hosted.call('PUT', 'parts/0', source.pkg.parts.get(0))).status).toBe(200)
  })

  it('checks a part against its part index, not the whole manifest (POD-9045)', async () => {
    const source = await sourceWorkspace()
    const hosted = await hostedSide()
    const begun = await hosted.call('POST', 'begin', { manifest: source.manifestText, figures })
    expect(begun.status).toBe(200)
    const store = hosted.files.forWorkspace(TARGET)
    const index = blobKey(`import-spool/part-index-${source.digest}`)
    expect((await store.head(index))?.size).toBe(source.manifest.parts.length * PART_RECORD_BYTES)
    // Without the manifest object a part is still checked and taken: it is not read per part.
    await store.delete(blobKey('import-spool/manifest.json'))
    const first = source.pkg.parts.get(0) as Uint8Array
    const bent = new Uint8Array(first)
    bent[0] = (bent[0] ?? 0) ^ 1
    expect((await hosted.call('PUT', 'parts/0', bent)).body.error).toBe('part-digest')
    expect((await hosted.call('PUT', 'parts/0', first)).status).toBe(200)
    const last = source.manifest.parts.length
    expect((await hosted.call('PUT', `parts/${last}`, first)).body.error).toBe('no-part')
    // Begin stopped before the index: the first part writes it from the bound manifest.
    await store.put(
      blobKey('import-spool/manifest.json'),
      new TextEncoder().encode(source.manifestText),
    )
    await store.delete(index)
    const second = source.pkg.parts.get(1) as Uint8Array
    expect((await hosted.call('PUT', 'parts/1', second)).status).toBe(200)
    expect((await store.head(index))?.size).toBe(source.manifest.parts.length * PART_RECORD_BYTES)
  })

  it('resumes promptly after repeated database restarts and a wrapped write timeout', async () => {
    const source = await sourceWorkspace()
    const hosted = await hostedSide()
    await send(source, hosted)
    await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
    const insert = vi.spyOn(WorkspacePackageStatements.prototype, 'insert')
    try {
      for (const cause of [
        ...Array.from({ length: 5 }, () => Object.assign(new Error('restart'), { code: '57P01' })),
        new PgWriteTimeoutError('job.workspace-import.run', TARGET, 60_000, new Error('timeout')),
      ]) {
        insert.mockRejectedValueOnce(new Error('query failed', { cause }))
        expect((await hosted.runImport())?.outcome).toBe('again')
        const job = await hosted.target.database.jobs.get(
          INSTALL_JOB_SCOPE,
          WORKSPACE_IMPORT.kind,
          TARGET,
        )
        expect(job?.attempt).toBe(0)
        expect(job?.dueAt).toBeLessThanOrEqual(Date.now() + 6_000)
      }
      expect((await hosted.runImport())?.outcome).toBe('done')
      expect(hosted.grants.grants.get('grant-1')?.state).toBe('finished')
    } finally {
      insert.mockRestore()
    }
  })

  it('commits a rows part slower than the ordinary hosted write budget', async () => {
    const source = await sourceWorkspace()
    vi.stubEnv('PODIUM_WRITE_BUDGET_MS', '500')
    const original = WorkspacePackageStatements.prototype.insert
    const insert = vi.spyOn(WorkspacePackageStatements.prototype, 'insert')
    try {
      const hosted = await hostedSide({ hostedWrites: true })
      await send(source, hosted)
      await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
      insert.mockImplementationOnce(async function (this: WorkspacePackageStatements, table, rows) {
        expect(hostedTransactionBudget(500)).toBe(60_000)
        expect(hostedTransactionBudget(90_000)).toBe(90_000)
        if (engine === 'pg') await new Promise((resolve) => setTimeout(resolve, 750))
        return await original.call(this, table, rows)
      })
      expect((await hosted.runImport())?.outcome).toBe('done')
      expect(insert).toHaveBeenCalled()
      expect(hostedTransactionBudget(500)).toBe(500)
      expect(hosted.grants.grants.get('grant-1')?.state).toBe('finished')
    } finally {
      insert.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('retries a serialization failure but stops on a wrapped duplicate key', async () => {
    const source = await sourceWorkspace()
    const hosted = await hostedSide()
    await send(source, hosted)
    await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
    const insert = vi.spyOn(WorkspacePackageStatements.prototype, 'insert')
    try {
      insert.mockRejectedValueOnce(
        Object.assign(new Error('serialization failure'), { code: '40001' }),
      )
      expect((await hosted.runImport())?.outcome).toBe('failed')
      expect((await hosted.call('GET', 'status')).body.state).toBe('importing')

      const cause = Object.assign(new Error('duplicate key with private row data'), {
        code: '23505',
      })
      insert.mockRejectedValueOnce(new Error('query failed', { cause }))
      expect((await hosted.runImport())?.outcome).toBe('done')
      const status = await hosted.call('GET', 'status')
      expect(status.body.state).toBe('failed')
      expect(status.body.failure).toEqual({
        code: 'constraint-violation',
        message: 'A row in the workspace package violates a database constraint.',
      })
      expect((await hosted.call('POST', 'abort')).status).toBe(202)
    } finally {
      insert.mockRestore()
    }
  })

  for (const code of ['schema-level', 'another-package'] as const) {
    it(`reports a manifest refusal (${code}) on the first run even while the manifest is invalid`, async () => {
      const source = await sourceWorkspace()
      const hosted = await hostedSide()
      await send(source, hosted)
      await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
      const text =
        code === 'schema-level'
          ? JSON.stringify({ ...source.manifest, schemaLevel: '1/0000_another' })
          : `${source.manifestText} `
      const manifest = vi
        .spyOn(ImportSpool.prototype, 'readManifest')
        .mockResolvedValue(new TextEncoder().encode(text))
      try {
        expect((await hosted.runImport())?.outcome).toBe('done')
        expect(hosted.grants.grants.get('grant-1')?.failure?.code).toBe(code)
        expect((await hosted.call('GET', 'status')).body.state).toBe('failed')
      } finally {
        manifest.mockRestore()
      }
    })
  }

  it('counts the stored files once the workspace is open, without the spool', async () => {
    const source = await sourceWorkspace()
    const hosted = await hostedSide()
    const { database } = hosted.target
    bindFileJobStorage(database, hosted.files, { runWriter: async (fn) => await fn() })
    await send(source, hosted)
    await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })
    const count = async () =>
      await runJobNow(database, jobKinds, {
        kind: USAGE_MEASURE_JOB.kind,
        workspace: TARGET,
        key: TARGET,
      })
    const usage = new WorkspaceUsageStatements(database.queries.db)
    const job = async () => await database.jobs.get(TARGET, USAGE_MEASURE_JOB.kind, TARGET)
    const stored = Object.values(FILES).reduce((sum, bytes) => sum + bytes.length, 0)
    // Just before it opens: a count then sees the spool, and the next is a cadence away.
    const open = hosted.grants.open.bind(hosted.grants)
    vi.spyOn(hosted.grants, 'open').mockImplementation(async (grant) => {
      expect(await objectsOf(hosted.files, TARGET)).toContain('import-spool/manifest.json')
      expect((await count())?.error).toBeUndefined()
      expect((await usage.read(TARGET))?.storedBlobBytes).toBe(stored)
      expect((await job())?.dueAt).toBeGreaterThan(Date.now() + 5 * 3_600_000)
      return await open(grant)
    })
    const late = blobKey('artifacts/i1/a1/late')
    const finished = hosted.grants.finished.bind(hosted.grants)
    vi.spyOn(hosted.grants, 'finished').mockImplementation(async (grant, members) => {
      await hosted.files.forWorkspace(TARGET).put(late, new Uint8Array(5))
      return await finished(grant, members)
    })
    expect((await hosted.runImport())?.error).toBeUndefined()
    // Open: a count is due now.
    expect(await job()).toMatchObject({ payloadJson: null })
    expect((await job())?.dueAt).toBeLessThanOrEqual(Date.now())
    expect((await database.workspaceLifecycle.usageOf(TARGET)).measuredAt).toBeNull()
    expect((await count())?.error).toBeUndefined()
    expect((await usage.read(TARGET))?.storedBlobBytes).toBe(stored + 5)
    // A repeated finish owes no other.
    const after = await job()
    expect(after?.dueAt).toBeGreaterThan(Date.now() + 5 * 3_600_000)
    await scheduleJob(database, WORKSPACE_IMPORT, {
      key: TARGET,
      payload: { workspaceId: TARGET, grantId: 'grant-1' },
    })
    await hosted.runImport()
    expect(await job()).toEqual(after)
  })

  it('resumes an import stopped at a part, and fails a mover who is not an active member', async () => {
    const source = await sourceWorkspace()
    const hosted = await hostedSide()
    await send(source, hosted)
    // The worker was killed at a part: the importer ran as the job runs it, and stopped.
    const spool = new ImportSpool(hosted.files.forWorkspace(TARGET))
    const stopAt = Math.floor(source.manifest.parts.length / 2)
    await expect(
      importPackage({
        database: hosted.target.database,
        reader: spool,
        files: hosted.files.forWorkspace(TARGET),
        vaultKey: source.dataKey,
        workspaceId: TARGET,
        accounts: () => null,
        resetColumns: HOSTED_RESETS,
        check: 'sizes',
        hooks: {
          afterPart: (index) => {
            if (index === stopAt) throw new Error('killed')
          },
        },
      }),
    ).rejects.toThrow('killed')
    expect(
      (await hosted.target.database.workspaceLifecycle.stateOf(TARGET)).suspensions.map(
        (s) => s.kind,
      ),
    ).toEqual(['importing'])
    // A removed member cannot move the workspace: the import stops before it opens.
    await hosted.call('POST', 'finish', { moverMemberId: 'm-gone' })
    await hosted.runImport()
    const failed = hosted.grants.grants.get('grant-1')
    expect([failed?.state, failed?.failure?.code]).toEqual(['failed', 'mover-unknown'])
    const status = await hosted.call('GET', 'status')
    expect(status.body.state).toBe('failed')
    expect(status.body.failure).toEqual(failed?.failure)
    // Finish again with the right mover: it resumes and opens.
    expect((await hosted.call('POST', 'finish', { moverMemberId: 'm-owner' })).status).toBe(202)
    expect((await hosted.call('GET', 'status')).body).not.toHaveProperty('failure')
    await hosted.runImport()
    expect(hosted.grants.grants.get('grant-1')?.state).toBe('finished')
    const rows = await rowsOf(hosted.target, TARGET)
    for (const table of source.manifest.tables) {
      if (table.rows > 0) expect([table.name, rows[table.name]]).toEqual([table.name, table.rows])
    }
  })

  for (const stage of ['begun', 'mid-import', 'before-finish'] as const) {
    it(`aborts ${stage}: no row, no object, the platform told`, async () => {
      const source = await sourceWorkspace()
      const hosted = await hostedSide()
      const nativeBefore = await rowsOf(hosted.target, NATIVE)
      if (stage === 'begun') {
        await hosted.call('POST', 'begin', { manifest: source.manifestText, figures })
        await hosted.call('PUT', 'parts/0', source.pkg.parts.get(0) as Uint8Array)
      } else {
        await send(source, hosted)
      }
      if (stage === 'mid-import') {
        await importPackage({
          database: hosted.target.database,
          reader: new ImportSpool(hosted.files.forWorkspace(TARGET)),
          files: hosted.files.forWorkspace(TARGET),
          vaultKey: source.dataKey,
          workspaceId: TARGET,
          accounts: () => null,
          resetColumns: HOSTED_RESETS,
          check: 'sizes',
          hooks: {
            afterPart: (index) => {
              if (index === 2) throw new Error('killed')
            },
          },
        }).catch(() => undefined)
        expect(Object.keys(await rowsOf(hosted.target, TARGET)).length).toBeGreaterThan(0)
      }
      const aborted = await hosted.call('POST', 'abort')
      expect(aborted).toEqual({ status: 202, body: { state: 'aborting' } })
      await hosted.runImport()
      expect(await rowsOf(hosted.target, TARGET)).toEqual({})
      expect(await objectsOf(hosted.files, TARGET)).toEqual([])
      expect((await hosted.target.database.workspaceLifecycle.stateOf(TARGET)).exists).toBe(false)
      expect(hosted.grants.grants.has('grant-1')).toBe(false)
      expect(hosted.grants.calls.at(-1)).toBe('aborted grant-1')
      expect(await rowsOf(hosted.target, NATIVE)).toEqual(nativeBefore)
      // The grant is gone: every route refuses it.
      const status = await hosted.call('GET', 'status')
      expect([status.status, status.body.error]).toEqual([401, 'grant-invalid'])
    })
  }
})

const ROUTES: readonly [string, string][] = [
  ['POST', 'transcript-inventory'],
  ['GET', 'transcripts/0'],
  ['PUT', 'transcripts/0'],
  ['POST', 'transcripts/verify'],
  ['POST', 'begin'],
  ['PUT', 'parts/0'],
  ['GET', 'status'],
  ['POST', 'vault-key'],
  ['POST', 'finish'],
  ['POST', 'abort'],
]

const BODIES: Readonly<Record<string, unknown>> = {
  begin: { manifest: '{}', figures },
  'parts/0': new Uint8Array([1, 2, 3]),
  'vault-key': { ephemeralPublicKey: 'a', nonce: 'b', ciphertext: 'c' },
  finish: { moverMemberId: 'm-owner' },
}
