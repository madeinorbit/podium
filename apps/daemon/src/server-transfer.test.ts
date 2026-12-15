import { createHash, randomUUID } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  statfs,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ServerTransferManifest,
  ServerTransferManifestEntry,
  ServerTransferServingProof,
} from '@podium/protocol'
import { canonicalServerTransferManifest } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { loadConfig, saveConfig } from '@podium/runtime/config'
import {
  INSTALLATION_META_KEY,
  INSTALLATION_PRIVATE_KEY,
  type InstallationIdentity,
  mintInstallationIdentity,
} from '@podium/runtime/installation-identity'
import { openDatabase } from '@podium/runtime/sqlite'
import { fileKeyProvider, vaultCheckValue } from '@podium/runtime/vault-key'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryMarkers, SessionAccessStore } from './control/access'
import type { DaemonContext } from './control/context'

const targetMachineId = 'target-machine'
let stateRoot = ''
let previousStateDir: string | undefined
let handlers: typeof import('./server-transfer').serverTransferHandlers
let writeFully: typeof import('./server-transfer').writeFully

const transferManifest = (
  transferId: string,
  files: ServerTransferManifestEntry[],
): ServerTransferManifest => ({
  formatVersion: 1,
  operationId: 'operation-1',
  transferId,
  sourceInstanceId: 'source-instance',
  sourceMachineId: 'source-machine',
  targetMachineId,
  sourceFeedId: 'feed-1',
  sourceFeedEpoch: 'epoch-1',
  appVersion: 'test',
  schemaVersion: 'schema-1',
  packageBytes: files.reduce((sum, entry) => sum + entry.size, 0),
  files,
})

const digest = (manifest: ServerTransferManifest): string =>
  createHash('sha256').update(canonicalServerTransferManifest(manifest)).digest('hex')

const fileEntry = (path: string, content: Buffer | string): ServerTransferManifestEntry => ({
  path,
  size: Buffer.byteLength(content),
  mode: 0o644,
  sha256: createHash('sha256').update(content).digest('hex'),
})

/** The vault table as the credential-vault migration creates it, with the source's wrapped row. */
type CandidateVault = { keyId: string; wrapped: string } | 'empty'

async function candidateFiles(
  machineId = targetMachineId,
  identity?: InstallationIdentity,
  revoked = false,
  placement: 'same' | 'other' | 'wrong-epoch' | 'ambiguous' = 'same',
  vault?: CandidateVault,
): Promise<Record<string, Buffer>> {
  const path = join(stateRoot, `candidate-${randomUUID()}.db`)
  const db = openDatabase(path)
  try {
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE server_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE machines (workspace_id TEXT NOT NULL, id TEXT NOT NULL, revoked_at TEXT,
        PRIMARY KEY (workspace_id, id));
      CREATE TABLE sync_feed (
        workspace_id TEXT PRIMARY KEY,
        feed_id TEXT NOT NULL,
        epoch TEXT NOT NULL
      );
      CREATE TABLE __drizzle_migrations (name TEXT NOT NULL);
    `)
    if (identity) {
      const { privateKey, ...metadata } = identity
      db.prepare('INSERT INTO meta VALUES (?, ?)').run(
        INSTALLATION_META_KEY,
        JSON.stringify(metadata),
      )
      db.prepare('INSERT INTO server_secrets VALUES (?, ?, ?)').run(
        INSTALLATION_PRIVATE_KEY,
        privateKey,
        identity.createdAt,
      )
    }
    db.prepare('INSERT INTO machines (workspace_id, id, revoked_at) VALUES (?, ?, ?)').run(
      placement === 'other' ? 'other' : 'source',
      machineId,
      revoked ? 'now' : null,
    )
    db.prepare('INSERT INTO sync_feed (workspace_id, feed_id, epoch) VALUES (?, ?, ?)').run(
      'source',
      'feed-1',
      placement === 'wrong-epoch' ? 'another-epoch' : 'epoch-1',
    )
    if (placement === 'other')
      db.prepare('INSERT INTO sync_feed VALUES (?, ?, ?)').run('other', 'another-feed', 'epoch-1')
    if (placement === 'ambiguous') {
      db.prepare('INSERT INTO machines VALUES (?, ?, NULL)').run('duplicate', machineId)
      db.prepare('INSERT INTO sync_feed VALUES (?, ?, ?)').run('duplicate', 'feed-1', 'epoch-1')
    }
    db.prepare('INSERT INTO __drizzle_migrations (name) VALUES (?)').run('schema-1')
    if (vault) {
      // One row per workspace since the workspace store (POD-6959); a self-hosted file holds one.
      db.exec(`CREATE TABLE vault_key (
        id integer NOT NULL, key_id text NOT NULL, wrapped_data_key text NOT NULL,
        created_at text NOT NULL, workspace_id text NOT NULL,
        CONSTRAINT vault_key_pk PRIMARY KEY (workspace_id, id),
        CONSTRAINT "vault_key_one_row" CHECK(id = 1))`)
      if (vault !== 'empty')
        db.prepare(
          "INSERT INTO vault_key (id, key_id, wrapped_data_key, created_at, workspace_id) VALUES (1, ?, ?, ?, 'ws_self')",
        ).run(vault.keyId, vault.wrapped, 'then')
      // The install vault's key row (POD-8454); a hand-over that carries no install key leaves it.
      db.exec(`CREATE TABLE install_vault_key (
        id integer NOT NULL PRIMARY KEY CHECK (id = 1), key_id text NOT NULL,
        wrapped_data_key text NOT NULL, created_at text NOT NULL)`)
    }
  } finally {
    db.close()
  }
  const podiumDb = await readFile(path)
  await rm(path, { force: true })
  return { 'podium.db': podiumDb }
}

function readDatabaseIdentity(path: string): InstallationIdentity | undefined {
  const db = openDatabase(path)
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(INSTALLATION_META_KEY) as
      | { value: string }
      | undefined
    if (!row) return undefined
    const secret = db
      .prepare('SELECT value FROM server_secrets WHERE key = ?')
      .get(INSTALLATION_PRIVATE_KEY) as { value: string }
    return { ...JSON.parse(row.value), privateKey: secret.value }
  } finally {
    db.close()
  }
}

/** Files under `dir` holding `key` raw, in hex or in base64 (standard or url-safe). */
async function filesHolding(dir: string, key: Buffer): Promise<string[]> {
  const needles = [
    key,
    Buffer.from(key.toString('hex')),
    Buffer.from(key.toString('hex').toUpperCase()),
    Buffer.from(key.toString('base64')),
    Buffer.from(key.toString('base64url')),
  ]
  const found: string[] = []
  const walk = async (path: string): Promise<void> => {
    const info = await stat(path).catch(() => undefined)
    if (!info) return
    if (info.isDirectory()) {
      for (const name of await readdir(path)) await walk(join(path, name))
      return
    }
    const bytes = await readFile(path)
    if (needles.some((needle) => bytes.includes(needle))) found.push(path)
  }
  await walk(dir)
  return found
}

async function invoke(
  type:
    | 'serverTransferPrepareRequest'
    | 'serverTransferChunkRequest'
    | 'serverTransferValidateRequest'
    | 'serverTransferPromoteRequest'
    | 'serverTransferAbortRequest'
    | 'serverTransferInspectRequest'
    | 'serverTransferAcknowledgeRequest',
  message: Record<string, unknown>,
  restartAfterTransfer?: (
    expected: ServerTransferServingProof,
  ) => Promise<ServerTransferServingProof>,
  serverTransferCrashPoint?: DaemonContext['serverTransferCrashPoint'],
  retireAfterTransfer?: DaemonContext['retireAfterTransfer'],
): Promise<Extract<DaemonMessage, { type: 'serverTransferResult' }>> {
  return new Promise((resolve) => {
    const ctx = {
      machineId: targetMachineId,
      promoteMachineAssignment: async () => {},
      send: (response: DaemonMessage) => {
        if (response.type === 'serverTransferResult') resolve(response)
      },
      ...(restartAfterTransfer ? { restartAfterTransfer } : {}),
      ...(serverTransferCrashPoint ? { serverTransferCrashPoint } : {}),
      ...(retireAfterTransfer ? { retireAfterTransfer } : {}),
      access: new SessionAccessStore({ markers: memoryMarkers() }),
    } as unknown as DaemonContext
    handlers[type](
      ctx,
      (type === 'serverTransferPrepareRequest'
        ? {
            publicUrl: 'https://podium.example.com',
            bindHost: '0.0.0.0',
            port: 24_444,
            reachabilityToken: 'r'.repeat(64),
            ...message,
          }
        : message) as never,
    )
  })
}

async function prepareAndValidateCandidate(vault?: CandidateVault): Promise<{
  transferId: string
  files: Record<string, Buffer>
  manifestDigest: string
  promoteInput: Record<string, unknown>
  incomingIdentity: InstallationIdentity
}> {
  const transferId = randomUUID()
  const incomingIdentity = mintInstallationIdentity()
  const files: Record<string, Buffer> = {
    ...(await candidateFiles(targetMachineId, incomingIdentity, false, 'same', vault)),
    'transcripts/session.txt': Buffer.from('incoming-transcript'),
  }
  const entries = Object.entries(files)
    .map(([path, content]) => fileEntry(path, content))
    .sort((a, b) => a.path.localeCompare(b.path))
  const manifest = transferManifest(transferId, entries)
  const manifestDigest = digest(manifest)
  expect(
    await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: `prepare-${transferId}`,
      transferId,
      manifest,
      manifestDigest,
    }),
  ).toMatchObject({ ok: true, state: 'staging' })
  for (const [path, content] of Object.entries(files))
    expect(
      await invoke('serverTransferChunkRequest', {
        type: 'serverTransferChunkRequest',
        requestId: `chunk-${transferId}-${path}`,
        transferId,
        manifestDigest,
        path,
        offset: 0,
        data: content.toString('base64'),
        expectedLength: content.length,
      }),
    ).toMatchObject({ ok: true })
  expect(
    await invoke('serverTransferValidateRequest', {
      type: 'serverTransferValidateRequest',
      requestId: `validate-${transferId}`,
      transferId,
      manifestDigest,
    }),
  ).toMatchObject({ ok: true, state: 'validated' })
  return {
    transferId,
    files,
    incomingIdentity,
    manifestDigest,
    promoteInput: {
      type: 'serverTransferPromoteRequest',
      requestId: `promote-${transferId}`,
      transferId,
      manifestDigest,
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0',
      port: 24_444,
      targetMode: 'server',
      idempotencyKey: `promote-${transferId}`,
    },
  }
}

describe('server transfer target daemon', () => {
  beforeAll(async () => {
    previousStateDir = process.env.PODIUM_STATE_DIR
    stateRoot = await mkdtemp(join(tmpdir(), 'podium-daemon-transfer-'))
    process.env.PODIUM_STATE_DIR = stateRoot
    const module = await import('./server-transfer')
    ;({ serverTransferHandlers: handlers, writeFully } = module)
  })

  beforeEach(async () => {
    await rm(join(stateRoot, '.server-transfer'), { recursive: true, force: true })
    await rm(join(stateRoot, 'config.json'), { force: true })
    await rm(join(stateRoot, 'podium.db'), { force: true })
    await rm(join(stateRoot, 'enrollment.ledger'), { force: true })
    await rm(join(stateRoot, 'machine.id'), { force: true })
    await rm(join(stateRoot, 'machine.json'), { force: true })
    await rm(join(stateRoot, 'daemon.secret'), { force: true })
    await rm(join(stateRoot, 'installation.json'), { force: true })
    await rm(join(stateRoot, 'transcripts'), { recursive: true, force: true })
    await rm(join(stateRoot, 'outside'), { recursive: true, force: true })
  })

  afterAll(async () => {
    if (previousStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = previousStateDir
    await rm(stateRoot, { recursive: true, force: true })
  })

  it.each([
    '../config.json',
    'C:/state/config.json',
    String.raw`C:\state\config.json`,
    String.raw`transcripts\session.jsonl`,
  ])('machine paths: rejects nonportable transfer entry %s before creating a stage', async (path) => {
    const transferId = randomUUID()
    const manifest = [{ path, size: 1, mode: 0o644, sha256: '0'.repeat(64) }]
    const response = await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare-unsafe',
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest: digest(transferManifest(transferId, manifest)),
    })

    expect(response).toMatchObject({ ok: false, errorCode: 'unsafe-path' })
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId)).catch(() => undefined),
    ).toBeUndefined()
  })

  it('refuses prepare while a legacy source transfer journal is active', async () => {
    await mkdir(join(stateRoot, '.server-transfer'), { recursive: true })
    await writeFile(
      join(stateRoot, '.server-transfer', 'journal.json'),
      JSON.stringify({ state: 'validated' }),
    )
    const transferId = randomUUID()
    const manifest = transferManifest(transferId, [])

    const response = await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare-legacy-journal',
      transferId,
      manifest,
      manifestDigest: digest(manifest),
    })

    expect(response).toMatchObject({
      ok: false,
      errorCode: 'refused',
      error: 'finish or clear the previous transfer, then update this machine',
    })
  })

  it('durably validates, proves, promotes, and recovers idempotently without replacing target identity', async () => {
    const transferId = randomUUID()
    const files: Record<string, Buffer> = {
      ...(await candidateFiles()),
      'transcripts/session.txt': Buffer.from('new-transcript'),
      'transcripts/session.txt.part': Buffer.from('legitimate-part-file'),
    }
    const manifest = Object.entries(files)
      .map(([path, content]) => fileEntry(path, content))
      .sort((a, b) => a.path.localeCompare(b.path))
    const manifestDigest = digest(transferManifest(transferId, manifest))
    const prepare = await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare',
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest,
    })
    expect(prepare).toMatchObject({
      ok: true,
      state: 'staging',
      targetCapability: 'server-only',
      buildVersion: expect.any(String),
      wireSchemaDigest: expect.any(String),
      space: { sufficient: true },
    })

    for (const [path, content] of Object.entries(files)) {
      const response = await invoke('serverTransferChunkRequest', {
        type: 'serverTransferChunkRequest',
        requestId: `chunk-${path}`,
        transferId,
        manifestDigest,
        path,
        offset: 0,
        data: content.toString('base64'),
        expectedLength: content.length,
      })
      expect(response).toMatchObject({
        ok: true,
        state: 'staging',
        receivedBytes: content.length,
      })
    }

    const dbData = files['podium.db']!
    const retry = await invoke('serverTransferChunkRequest', {
      type: 'serverTransferChunkRequest',
      requestId: 'chunk-db-retry',
      transferId,
      manifestDigest,
      path: 'podium.db',
      offset: 0,
      data: dbData.toString('base64'),
      expectedLength: dbData.length,
    })
    expect(retry).toMatchObject({ ok: true, idempotent: true })
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId, 'parts', 'podium.db')),
    ).toBeDefined()
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId, 'files', 'podium.db')).catch(
        () => undefined,
      ),
    ).toBeUndefined()

    const validate = await invoke('serverTransferValidateRequest', {
      type: 'serverTransferValidateRequest',
      requestId: 'validate',
      transferId,
      manifestDigest,
    })
    expect(validate).toMatchObject({
      ok: true,
      state: 'validated',
      proof: {
        operationId: 'operation-1',
        transferId,
        manifestDigest,
        targetMachineId,
        feedId: 'feed-1',
        feedEpoch: 'epoch-1',
        schemaVersion: 'schema-1',
      },
    })
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId, 'files', 'podium.db')),
    ).toBeDefined()
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId, 'parts', 'podium.db')).catch(
        () => undefined,
      ),
    ).toBeUndefined()

    saveConfig({ mode: 'daemon', serverUrl: 'wss://source.example.com' })
    await writeFile(join(stateRoot, 'daemon.secret'), 'target-daemon-secret')
    let readinessObserved = false
    const promoteInput = {
      type: 'serverTransferPromoteRequest',
      requestId: 'promote',
      transferId,
      manifestDigest,
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0',
      port: 24_444,
      targetMode: 'server',
      idempotencyKey: 'promote-once',
    }
    const promote = await invoke('serverTransferPromoteRequest', promoteInput, async (expected) => {
      readinessObserved = true
      return expected
    })
    expect(readinessObserved).toBe(true)
    expect(promote).toMatchObject({
      ok: true,
      state: 'promoted',
      idempotent: false,
      servingProof: {
        operationId: 'operation-1',
        transferId,
        manifestDigest,
        targetMachineId,
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0',
        health: 'serving',
      },
    })

    const retryPromote = await invoke('serverTransferPromoteRequest', {
      ...promoteInput,
      requestId: 'promote-retry',
    })
    expect(retryPromote).toMatchObject({ ok: true, state: 'promoted', idempotent: true })

    const status = await invoke('serverTransferInspectRequest', {
      type: 'serverTransferInspectRequest',
      requestId: 'status',
      transferId,
      manifestDigest,
    })
    expect(status).toMatchObject({
      ok: true,
      state: 'promoted',
      publicUrl: 'https://podium.example.com',
      proof: { operationId: 'operation-1', transferId, manifestDigest, targetMachineId },
      servingProof: {
        transferId,
        operationId: 'operation-1',
        manifestDigest,
        targetMachineId,
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0',
        health: 'serving',
      },
    })
    expect(await readFile(join(stateRoot, 'podium.db'))).toEqual(files['podium.db'])
    expect(await readFile(join(stateRoot, 'transcripts', 'session.txt'), 'utf8')).toBe(
      'new-transcript',
    )
    expect(await readFile(join(stateRoot, 'transcripts', 'session.txt.part'), 'utf8')).toBe(
      'legitimate-part-file',
    )
    expect(JSON.parse(await readFile(join(stateRoot, 'machine.json'), 'utf8')).machineId).toBe(
      targetMachineId,
    )
    expect(await readFile(join(stateRoot, 'daemon.secret'), 'utf8')).toBe('target-daemon-secret')
    expect(JSON.parse(await readFile(join(stateRoot, 'config.json'), 'utf8'))).toMatchObject({
      mode: 'server',
      bindHost: '0.0.0.0',
      port: 24_444,
    })
    expect(
      JSON.parse(
        await readFile(join(stateRoot, '.server-transfer', transferId, 'state.json'), 'utf8'),
      ),
    ).toMatchObject({
      transferId,
      targetMachineId,
      manifestDigest,
      publicUrl: 'https://podium.example.com',
      state: 'promoted',
      proof: { operationId: 'operation-1', transferId, manifestDigest, targetMachineId },
      servingProof: {
        transferId,
        manifestDigest,
        operationId: 'operation-1',
        targetMachineId,
        publicUrl: 'https://podium.example.com',
        bindHost: '0.0.0.0',
        health: 'serving',
      },
    })
  })

  it('refuses promotion when machine.id conflicts with the paired daemon identity', async () => {
    const { promoteInput } = await prepareAndValidateCandidate()
    await writeFile(join(stateRoot, 'machine.id'), 'other-machine')
    const restartAfterTransfer = vi.fn(async (expected: ServerTransferServingProof) => expected)

    const response = await invoke(
      'serverTransferPromoteRequest',
      promoteInput,
      restartAfterTransfer,
    )

    expect(response).toMatchObject({
      ok: false,
      state: 'validated',
      errorCode: 'identity-mismatch',
      error: expect.stringContaining('refusing to replace it with transfer target target-machine'),
    })
    expect(restartAfterTransfer).not.toHaveBeenCalled()
    expect(await readFile(join(stateRoot, 'machine.id'), 'utf8')).toBe('other-machine')
    expect(await stat(join(stateRoot, 'config.json')).catch(() => undefined)).toBeUndefined()
    expect(await stat(join(stateRoot, 'podium.db')).catch(() => undefined)).toBeUndefined()
    expect(await stat(join(stateRoot, 'enrollment.ledger')).catch(() => undefined)).toBeUndefined()
    expect(await stat(join(stateRoot, 'transcripts')).catch(() => undefined)).toBeUndefined()
    expect(
      JSON.parse(
        await readFile(
          join(stateRoot, '.server-transfer', String(promoteInput.transferId), 'state.json'),
          'utf8',
        ),
      ),
    ).not.toHaveProperty('promotion')
  })

  it('uses stable offset errors and digest-owned idempotent abort cleanup', async () => {
    const transferId = randomUUID()
    const content = Buffer.from('db')
    const manifest = [fileEntry('podium.db', content)]
    const manifestDigest = digest(transferManifest(transferId, manifest))
    await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare',
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest,
    })
    const bad = await invoke('serverTransferChunkRequest', {
      type: 'serverTransferChunkRequest',
      requestId: 'chunk-bad',
      transferId,
      manifestDigest,
      path: 'podium.db',
      offset: 1,
      data: content.toString('base64'),
      expectedLength: content.length,
    })
    expect(bad).toMatchObject({ ok: false, errorCode: 'offset-gap' })

    const conflictingAbort = await invoke('serverTransferAbortRequest', {
      type: 'serverTransferAbortRequest',
      requestId: 'abort-conflict',
      transferId,
      manifestDigest: 'f'.repeat(64),
      reason: 'must not delete another digest',
    })
    expect(conflictingAbort).toMatchObject({ ok: false, errorCode: 'conflicting-digest' })
    expect(await stat(join(stateRoot, '.server-transfer', transferId))).toBeDefined()

    const otherId = randomUUID()
    const otherManifest = [fileEntry('podium.db', 'other')]
    const otherDigest = digest(transferManifest(otherId, otherManifest))
    const otherPrepare = await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare-other',
      transferId: otherId,
      manifest: transferManifest(otherId, otherManifest),
      manifestDigest: otherDigest,
    })
    expect(otherPrepare.ok).toBe(true)
    await invoke('serverTransferAbortRequest', {
      type: 'serverTransferAbortRequest',
      requestId: 'abort-other',
      transferId: otherId,
      manifestDigest: otherDigest,
      reason: 'probe cleanup',
    })

    const abort = await invoke('serverTransferAbortRequest', {
      type: 'serverTransferAbortRequest',
      requestId: 'abort',
      transferId,
      manifestDigest,
      reason: 'test cleanup',
    })
    expect(abort).toMatchObject({ ok: true, state: 'aborted', cleaned: true, idempotent: false })
    const retry = await invoke('serverTransferAbortRequest', {
      type: 'serverTransferAbortRequest',
      requestId: 'abort-retry',
      transferId,
      manifestDigest,
      reason: 'retry cleanup',
    })
    expect(retry).toMatchObject({ ok: true, state: 'aborted', cleaned: true, idempotent: true })
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId)).catch(() => undefined),
    ).toBeUndefined()
  })
  it('loops through partial writes and refuses a zero-byte short write', async () => {
    const partial = {
      write: vi.fn(async (_data: Buffer, _offset: number, length: number, _position: number) => ({
        bytesWritten: Math.min(2, length),
        buffer: Buffer.alloc(0),
      })),
    }
    await writeFully(partial as never, Buffer.alloc(5), 7)
    expect(partial.write.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
      [0, 5, 7],
      [2, 3, 9],
      [4, 1, 11],
    ])

    const stalled = {
      write: vi.fn(async () => ({ bytesWritten: 0, buffer: Buffer.alloc(0) })),
    }
    await expect(writeFully(stalled as never, Buffer.from('x'), 0)).rejects.toMatchObject({
      code: 'internal',
    })
  })

  it('refuses a symlinked target parent before staging any bytes outside the state root', async () => {
    const outside = join(stateRoot, 'outside')
    await mkdir(outside)
    await symlink(outside, join(stateRoot, 'transcripts'), 'dir')
    const transferId = randomUUID()
    const content = Buffer.from('must-stay-private')
    const manifest = [fileEntry('transcripts/session.txt', content)]
    const response = await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare-symlink-parent',
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest: digest(transferManifest(transferId, manifest)),
    })

    expect(response).toMatchObject({ ok: false, errorCode: 'unsafe-path' })
    expect(await stat(join(outside, 'session.txt')).catch(() => undefined)).toBeUndefined()
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId)).catch(() => undefined),
    ).toBeUndefined()
  })

  it('refuses insufficient backup capacity before creating a stage', async () => {
    await writeFile(join(stateRoot, 'podium.db'), '')
    const space = await statfs(stateRoot)
    const availableBytes = space.bavail * space.bsize
    await truncate(join(stateRoot, 'podium.db'), Math.floor(availableBytes / 1.1) + 1)
    const transferId = randomUUID()
    const content = Buffer.from('x')
    const manifest = [fileEntry('podium.db', content)]
    const response = await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare-capacity',
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest: digest(transferManifest(transferId, manifest)),
    })

    expect(response).toMatchObject({ ok: false, errorCode: 'capacity-exceeded' })
    expect(
      await stat(join(stateRoot, '.server-transfer', transferId)).catch(() => undefined),
    ).toBeUndefined()
  })

  it('rejects a staged candidate whose SQLite schema cannot produce proof', async () => {
    const files: Record<string, Buffer> = {
      'podium.db': Buffer.from('not-a-sqlite-database'),
    }
    const manifest = Object.entries(files)
      .map(([path, content]) => fileEntry(path, content))
      .sort((a, b) => a.path.localeCompare(b.path))
    const transferId = randomUUID()
    const manifestDigest = digest(transferManifest(transferId, manifest))
    await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare-invalid-candidate',
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest,
    })
    for (const [path, content] of Object.entries(files)) {
      const chunk = await invoke('serverTransferChunkRequest', {
        type: 'serverTransferChunkRequest',
        requestId: `chunk-invalid-${path}`,
        transferId,
        manifestDigest,
        path,
        offset: 0,
        data: content.toString('base64'),
        expectedLength: content.length,
      })
      expect(chunk.ok).toBe(true)
    }

    const validate = await invoke('serverTransferValidateRequest', {
      type: 'serverTransferValidateRequest',
      requestId: 'validate-invalid-candidate',
      transferId,
      manifestDigest,
    })
    expect(validate).toMatchObject({ ok: false, errorCode: 'candidate-invalid' })

    const conflictingStatus = await invoke('serverTransferInspectRequest', {
      type: 'serverTransferInspectRequest',
      requestId: 'status-conflicting-digest',
      transferId,
      manifestDigest: 'f'.repeat(64),
    })
    expect(conflictingStatus).toMatchObject({ ok: false, errorCode: 'conflicting-digest' })
  })

  it.each([
    ['revoked', true, 'same', false],
    ['active', false, 'same', true],
    ['another workspace', false, 'other', false],
    ['wrong feed epoch', false, 'wrong-epoch', false],
    ['ambiguous workspace identity', false, 'ambiguous', false],
  ] as const)('requires an active target enrollment in the source workspace: %s', async (_, revoked, placement, ok) => {
    const files = await candidateFiles(targetMachineId, undefined, revoked, placement)
    const manifest = Object.entries(files)
      .map(([path, content]) => fileEntry(path, content))
      .sort((a, b) => a.path.localeCompare(b.path))
    const transferId = randomUUID()
    const manifestDigest = digest(transferManifest(transferId, manifest))

    await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: `prepare-active-enrollment-${transferId}`,
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest,
    })
    for (const [path, content] of Object.entries(files)) {
      expect(
        await invoke('serverTransferChunkRequest', {
          type: 'serverTransferChunkRequest',
          requestId: `chunk-active-enrollment-${path}`,
          transferId,
          manifestDigest,
          path,
          offset: 0,
          data: content.toString('base64'),
          expectedLength: content.length,
        }),
      ).toMatchObject({ ok: true })
    }

    const validate = await invoke('serverTransferValidateRequest', {
      type: 'serverTransferValidateRequest',
      requestId: `validate-active-enrollment-${transferId}`,
      transferId,
      manifestDigest,
    })
    expect(validate).toMatchObject(
      ok ? { ok: true, state: 'validated' } : { ok: false, errorCode: 'identity-mismatch' },
    )
  })
  for (const point of [
    'before-backup',
    'after-backup',
    'after-install-before-config',
    'after-config-before-health',
    'after-health-before-proof',
  ] as const) {
    it(`recovers idempotently after a simulated process crash at ${point}`, async () => {
      const { transferId, files, manifestDigest, promoteInput, incomingIdentity } =
        await prepareAndValidateCandidate()
      await writeFile(join(stateRoot, 'podium.db'), 'original-target-db')
      await writeFile(join(stateRoot, 'enrollment.ledger'), 'original-target-ledger')
      await mkdir(join(stateRoot, 'transcripts'), { recursive: true })
      await writeFile(join(stateRoot, 'transcripts', 'session.txt'), 'original-transcript')
      await writeFile(
        join(stateRoot, 'config.json'),
        JSON.stringify({ mode: 'daemon', serverUrl: 'wss://old.example.com' }),
      )

      let healthCallbacks = 0
      let crashed = false
      const first = await invoke(
        'serverTransferPromoteRequest',
        promoteInput,
        async (expected) => {
          healthCallbacks += 1
          return expected
        },
        (observed) => {
          if (!crashed && observed === point) {
            crashed = true
            throw new Error(`simulated crash at ${point}`)
          }
        },
      )
      const crashAfterMutation =
        point === 'after-install-before-config' ||
        point === 'after-config-before-health' ||
        point === 'after-health-before-proof'
      expect(first).toMatchObject({
        ok: false,
        state: crashAfterMutation ? 'promoting' : 'validated',
      })

      const journalPath = join(stateRoot, '.server-transfer', transferId, 'state.json')
      const crashedJournal = JSON.parse(await readFile(journalPath, 'utf8')) as Record<
        string,
        unknown
      >
      expect(crashedJournal).toMatchObject({
        state: crashAfterMutation ? 'promoting' : 'validated',
        promotionPlan: expect.arrayContaining([
          expect.objectContaining({
            path: 'podium.db',
            kind: 'portable',
            hadOriginal: true,
          }),
          expect.objectContaining({
            path: 'config.json',
            kind: 'config',
            hadOriginal: true,
          }),
        ]),
      })
      expect(crashedJournal).not.toHaveProperty('servingProof')

      const backupDb = join(
        stateRoot,
        '.server-transfer',
        transferId,
        'backup',
        'originals',
        'portable',
        'podium.db',
      )
      const backupConfig = join(
        stateRoot,
        '.server-transfer',
        transferId,
        'backup',
        'originals',
        'config.json',
      )
      if (point === 'before-backup') {
        expect(await stat(backupDb).catch(() => undefined)).toBeUndefined()
      } else {
        expect(await readFile(backupDb, 'utf8')).toBe('original-target-db')
        expect(JSON.parse(await readFile(backupConfig, 'utf8'))).toMatchObject({
          mode: 'daemon',
          serverUrl: 'wss://old.example.com',
        })
      }

      const status = await invoke('serverTransferInspectRequest', {
        type: 'serverTransferInspectRequest',
        requestId: `status-crashed-${point}`,
        transferId,
        manifestDigest,
      })
      expect(status).toMatchObject({
        ok: !crashAfterMutation,
        state: crashAfterMutation ? 'promoting' : 'validated',
        ...(crashAfterMutation ? { errorCode: 'uncertain-commit' } : {}),
      })

      const retry = await invoke(
        'serverTransferPromoteRequest',
        { ...promoteInput, requestId: `retry-${point}` },
        async (expected) => {
          healthCallbacks += 1
          return expected
        },
      )
      expect(retry).toMatchObject({
        ok: true,
        state: 'promoted',
        servingProof: {
          transferId,
          manifestDigest,
          targetMachineId,
          publicUrl: 'https://podium.example.com',
          bindHost: '0.0.0.0',
          health: 'serving',
        },
      })
      const incoming = incomingIdentity
      expect(readDatabaseIdentity(join(stateRoot, 'podium.db'))).toEqual({
        ...incoming,
        generation: incoming.generation + 1,
      })
      expect(await invoke('serverTransferPromoteRequest', promoteInput)).toMatchObject({
        ok: true,
        idempotent: true,
      })
      expect(readDatabaseIdentity(join(stateRoot, 'podium.db'))?.generation).toBe(
        incoming.generation + 1,
      )
      expect(await readFile(backupDb, 'utf8')).toBe('original-target-db')
      expect(JSON.parse(await readFile(backupConfig, 'utf8'))).toMatchObject({
        mode: 'daemon',
        serverUrl: 'wss://old.example.com',
      })
      expect(healthCallbacks).toBe(point === 'after-health-before-proof' ? 2 : 1)
    })
  }

  it('never persists serving proof when the health callback does not echo the bound proof', async () => {
    const { transferId, manifestDigest, promoteInput } = await prepareAndValidateCandidate()
    const response = await invoke(
      'serverTransferPromoteRequest',
      promoteInput,
      async (expected) => ({ ...expected, publicUrl: 'https://wrong.example.com' }),
    )
    expect(response).toMatchObject({
      ok: false,
      state: 'uncertain',
      errorCode: 'uncertain-commit',
    })
    const journal = JSON.parse(
      await readFile(join(stateRoot, '.server-transfer', transferId, 'state.json'), 'utf8'),
    )
    expect(journal).toMatchObject({
      state: 'uncertain',
      manifestDigest,
    })
    expect(journal).not.toHaveProperty('servingProof')
  })

  it('acknowledges promoted proof durably and retires only after each idempotent reply', async () => {
    saveConfig({ mode: 'daemon', serverUrl: 'wss://source.example', persistence: 'systemd' })
    const { transferId, manifestDigest, promoteInput } = await prepareAndValidateCandidate()
    const acknowledgeInput = {
      type: 'serverTransferAcknowledgeRequest',
      requestId: 'ack-before-promote',
      transferId,
      manifestDigest,
    }

    const beforePromote = await invoke(
      'serverTransferAcknowledgeRequest',
      acknowledgeInput,
      undefined,
      undefined,
      () => {
        throw new Error('must not retire before promotion')
      },
    )
    expect(beforePromote).toMatchObject({ ok: false, state: 'validated', errorCode: 'refused' })

    expect(
      await invoke('serverTransferPromoteRequest', promoteInput, async (expected) => expected),
    ).toMatchObject({ ok: true, state: 'promoted', servingProof: { health: 'serving' } })
    expect(loadConfig()).toMatchObject({
      mode: 'server',
      bindHost: '0.0.0.0',
      serverUrl: 'wss://source.example',
    })

    const wrongDigest = await invoke(
      'serverTransferAcknowledgeRequest',
      { ...acknowledgeInput, requestId: 'ack-wrong-digest', manifestDigest: 'f'.repeat(64) },
      undefined,
      undefined,
      () => {
        throw new Error('must not retire another digest')
      },
    )
    expect(wrongDigest).toMatchObject({
      ok: false,
      state: 'promoted',
      errorCode: 'conflicting-digest',
    })

    const missingRetire = await invoke('serverTransferAcknowledgeRequest', {
      ...acknowledgeInput,
      requestId: 'ack-missing-retire',
    })
    expect(missingRetire).toMatchObject({ ok: false, state: 'promoted', errorCode: 'refused' })

    const events: string[] = []
    const acknowledged = await invoke(
      'serverTransferAcknowledgeRequest',
      { ...acknowledgeInput, requestId: 'ack-success' },
      undefined,
      undefined,
      () => {
        events.push('retire')
      },
    )
    events.push('reply')
    expect(acknowledged).toMatchObject({
      ok: true,
      operation: 'acknowledge',
      state: 'promoted',
      manifestDigest,
      acknowledged: true,
      idempotent: false,
      servingProof: { transferId, manifestDigest, health: 'serving' },
    })
    expect(events).toEqual(['reply'])
    expect(loadConfig()).not.toHaveProperty('serverUrl')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events).toEqual(['reply', 'retire'])

    const retry = await invoke(
      'serverTransferAcknowledgeRequest',
      { ...acknowledgeInput, requestId: 'ack-retry' },
      undefined,
      undefined,
      () => {
        events.push('retire-retry')
      },
    )
    expect(retry).toMatchObject({
      ok: true,
      acknowledged: true,
      idempotent: true,
      servingProof: { transferId, manifestDigest, health: 'serving' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events).toEqual(['reply', 'retire', 'retire-retry'])

    expect(
      await invoke('serverTransferInspectRequest', {
        type: 'serverTransferInspectRequest',
        requestId: 'status-acknowledged',
        transferId,
        manifestDigest,
      }),
    ).toMatchObject({
      ok: true,
      state: 'promoted',
      acknowledged: true,
      servingProof: { transferId, manifestDigest, health: 'serving' },
    })
    expect(
      JSON.parse(
        await readFile(join(stateRoot, '.server-transfer', transferId, 'state.json'), 'utf8'),
      ),
    ).toMatchObject({ state: 'promoted', acknowledged: true })
  })

  it('rollback never deletes originals that promotion did not touch', async () => {
    const transferId = randomUUID()
    const files: Record<string, Buffer> = {
      ...(await candidateFiles()),
      'transcripts/session.txt': Buffer.from('incoming-transcript'),
    }
    const manifest = Object.entries(files)
      .map(([path, content]) => fileEntry(path, content))
      .sort((a, b) => a.path.localeCompare(b.path))
    const manifestDigest = digest(transferManifest(transferId, manifest))
    await invoke('serverTransferPrepareRequest', {
      type: 'serverTransferPrepareRequest',
      requestId: 'prepare-rollback',
      transferId,
      manifest: transferManifest(transferId, manifest),
      manifestDigest,
    })
    for (const [path, content] of Object.entries(files)) {
      const chunk = await invoke('serverTransferChunkRequest', {
        type: 'serverTransferChunkRequest',
        requestId: `chunk-rollback-${path}`,
        transferId,
        manifestDigest,
        path,
        offset: 0,
        data: content.toString('base64'),
        expectedLength: content.length,
      })
      expect(chunk.ok).toBe(true)
    }
    expect(
      await invoke('serverTransferValidateRequest', {
        type: 'serverTransferValidateRequest',
        requestId: 'validate-rollback',
        transferId,
        manifestDigest,
      }),
    ).toMatchObject({ ok: true, state: 'validated' })

    await writeFile(join(stateRoot, 'enrollment.ledger'), 'original-target-ledger')
    await writeFile(join(stateRoot, 'podium.db'), 'original-target-db')
    const outside = join(stateRoot, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'session.txt'), 'untouched-original')
    await symlink(outside, join(stateRoot, 'transcripts'), 'dir')

    const promote = await invoke('serverTransferPromoteRequest', {
      type: 'serverTransferPromoteRequest',
      requestId: 'promote-rollback',
      transferId,
      manifestDigest,
      publicUrl: 'https://podium.example.com',
      bindHost: '0.0.0.0',
      targetMode: 'server',
      idempotencyKey: 'rollback-once',
    })
    expect(promote).toMatchObject({ ok: false, state: 'validated', errorCode: 'unsafe-path' })
    expect(await readFile(join(stateRoot, 'enrollment.ledger'), 'utf8')).toBe(
      'original-target-ledger',
    )
    expect(await readFile(join(stateRoot, 'podium.db'), 'utf8')).toBe('original-target-db')
    expect(await readFile(join(outside, 'session.txt'), 'utf8')).toBe('untouched-original')
    expect(
      JSON.parse(
        await readFile(join(stateRoot, '.server-transfer', transferId, 'state.json'), 'utf8'),
      ),
    ).toMatchObject({ state: 'validated' })
    const rolledBackJournal = JSON.parse(
      await readFile(join(stateRoot, '.server-transfer', transferId, 'state.json'), 'utf8'),
    )
    expect(rolledBackJournal).not.toHaveProperty('promotion')
    // The reachability endpoint was already persisted by prepare, before promotion.
    expect(rolledBackJournal.publicUrl).toBe('https://podium.example.com')
  })

  describe('vault data key hand-over', () => {
    let keyRoot = ''
    let targetKeyPath = ''
    let previousKeyFile: string | undefined
    // Obviously fake: a fixed pattern, never a real key.
    const dataKey = Buffer.alloc(32, 0x5a)
    let sourceRow: { keyId: string; wrapped: string }

    const liveVaultRow = ():
      | { workspace_id: string; key_id: string; wrapped_data_key: string }
      | undefined => {
      const db = openDatabase(join(stateRoot, 'podium.db'))
      try {
        return db
          .prepare('SELECT workspace_id, key_id, wrapped_data_key FROM vault_key WHERE id = 1')
          .get() as { workspace_id: string; key_id: string; wrapped_data_key: string } | undefined
      } finally {
        db.close()
      }
    }
    const vaultRowCount = (): number => {
      const db = openDatabase(join(stateRoot, 'podium.db'))
      try {
        return (db.prepare('SELECT count(*) AS n FROM vault_key').get() as { n: number }).n
      } finally {
        db.close()
      }
    }
    const withKey = (
      input: Record<string, unknown>,
      transferId: string,
      key: Buffer = dataKey,
    ): Record<string, unknown> => ({
      ...input,
      vaultDataKey: key.toString('base64'),
      vaultCheck: vaultCheckValue(dataKey, transferId),
    })

    beforeAll(async () => {
      keyRoot = await mkdtemp(join(tmpdir(), 'podium-daemon-vault-key-'))
      const source = await fileKeyProvider(join(keyRoot, 'source', 'vault-source.key'))
      const wrapped = await source.wrap(dataKey)
      sourceRow = { keyId: source.keyId, wrapped: wrapped.toString('base64') }
    })

    beforeEach(async () => {
      previousKeyFile = process.env.PODIUM_VAULT_KEY_FILE
      targetKeyPath = join(keyRoot, `target-${randomUUID()}`, 'vault-target.key')
      process.env.PODIUM_VAULT_KEY_FILE = targetKeyPath
      // Only a paired daemon can become the server.
      saveConfig({ mode: 'daemon', serverUrl: 'wss://source.example.com' })
    })

    afterEach(() => {
      if (previousKeyFile === undefined) delete process.env.PODIUM_VAULT_KEY_FILE
      else process.env.PODIUM_VAULT_KEY_FILE = previousKeyFile
    })

    afterAll(async () => {
      await rm(keyRoot, { recursive: true, force: true })
    })

    it('wraps the data key under its own key file, proves it, and gives one row on a repeat', async () => {
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      const first = await invoke(
        'serverTransferPromoteRequest',
        withKey(promoteInput, transferId),
        async (e) => e,
      )
      expect(first, first.error).toMatchObject({
        ok: true,
        state: 'promoted',
        vaultCheck: vaultCheckValue(dataKey, transferId),
      })

      const target = await fileKeyProvider(targetKeyPath)
      const row = liveVaultRow()
      expect(row?.key_id).toBe(target.keyId)
      expect(row?.key_id).not.toBe(sourceRow.keyId)
      expect(
        await target.unwrap(
          Buffer.from(row?.wrapped_data_key ?? '', 'base64'),
          row?.key_id,
          row?.workspace_id,
        ),
      ).toEqual(dataKey)
      expect((await stat(targetKeyPath)).mode & 0o777).toBe(0o600)

      const again = await invoke(
        'serverTransferPromoteRequest',
        { ...withKey(promoteInput, transferId), requestId: `again-${transferId}` },
        async (e) => e,
      )
      expect(again).toMatchObject({
        ok: true,
        state: 'promoted',
        idempotent: true,
        vaultCheck: first.vaultCheck,
      })
      expect(vaultRowCount()).toBe(1)
      expect(liveVaultRow()).toEqual(row)
    })

    it("wraps the install vault's data key under its own key file too (POD-8454)", async () => {
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      // Obviously fake: a fixed pattern, never a real key.
      const installKey = Buffer.alloc(32, 0x6b)
      const promoted = await invoke(
        'serverTransferPromoteRequest',
        {
          ...withKey(promoteInput, transferId),
          installVaultDataKey: installKey.toString('base64'),
          installVaultCheck: vaultCheckValue(installKey, transferId),
        },
        async (e) => e,
      )
      expect(promoted, promoted.error).toMatchObject({ ok: true, state: 'promoted' })
      const target = await fileKeyProvider(targetKeyPath)
      const db = openDatabase(join(stateRoot, 'podium.db'))
      try {
        const row = db
          .prepare('SELECT key_id, wrapped_data_key FROM install_vault_key WHERE id = 1')
          .get() as { key_id: string; wrapped_data_key: string } | undefined
        expect(row?.key_id).toBe(target.keyId)
        expect(await target.unwrap(Buffer.from(row?.wrapped_data_key ?? '', 'base64'))).toEqual(
          installKey,
        )
      } finally {
        db.close()
      }
      expect(await filesHolding(stateRoot, installKey)).toEqual([])
    })

    it('refuses an install vault key that does not match its check before changing anything (POD-8454)', async () => {
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      await writeFile(join(stateRoot, 'podium.db'), 'original-target-db')
      const refused = await invoke(
        'serverTransferPromoteRequest',
        {
          ...withKey(promoteInput, transferId),
          installVaultDataKey: Buffer.alloc(32, 0x6b).toString('base64'),
          installVaultCheck: vaultCheckValue(Buffer.alloc(32, 0x6c), transferId),
        },
        async (e) => e,
      )
      expect(refused).toMatchObject({ ok: false, state: 'validated', errorCode: 'refused' })
      expect(await readFile(join(stateRoot, 'podium.db'), 'utf8')).toBe('original-target-db')
      expect(await stat(targetKeyPath).catch(() => undefined)).toBeUndefined()
    })

    it('keeps the key out of the stage: no raw, hex or base64 copy, and the search finds a canary', async () => {
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      const canary = Buffer.alloc(32, 0x3c)
      const stage = join(stateRoot, '.server-transfer', transferId)
      await writeFile(join(stage, 'canary.bin'), canary.toString('hex'))
      expect(await filesHolding(stage, canary)).toEqual([join(stage, 'canary.bin')])
      await rm(join(stage, 'canary.bin'))

      const promoted = await invoke(
        'serverTransferPromoteRequest',
        withKey(promoteInput, transferId),
        async (e) => e,
      )
      expect(promoted, promoted.error).toMatchObject({ ok: true, state: 'promoted' })
      expect(await filesHolding(stage, dataKey)).toEqual([])
      expect(await filesHolding(stateRoot, dataKey)).toEqual([])
    })

    it('refuses a key that does not match the check before changing anything', async () => {
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      await writeFile(join(stateRoot, 'podium.db'), 'original-target-db')
      const corrupted = Buffer.from(dataKey)
      corrupted[0] = (corrupted[0] ?? 0) ^ 0xff

      const refused = await invoke(
        'serverTransferPromoteRequest',
        withKey(promoteInput, transferId, corrupted),
        async (e) => e,
      )
      expect(refused).toMatchObject({
        ok: false,
        state: 'validated',
        errorCode: 'refused',
        vaultCheck: vaultCheckValue(corrupted, transferId),
      })
      expect(refused.vaultCheck).not.toBe(vaultCheckValue(dataKey, transferId))
      expect(await readFile(join(stateRoot, 'podium.db'), 'utf8')).toBe('original-target-db')
      expect(await stat(targetKeyPath).catch(() => undefined)).toBeUndefined()
      expect(
        JSON.parse(
          await readFile(join(stateRoot, '.server-transfer', transferId, 'state.json'), 'utf8'),
        ),
      ).toMatchObject({ state: 'validated' })
    })

    it('refuses a key sent without its check value', async () => {
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      expect(
        await invoke(
          'serverTransferPromoteRequest',
          { ...promoteInput, vaultDataKey: dataKey.toString('base64') },
          async (e) => e,
        ),
      ).toMatchObject({ ok: false, state: 'validated', errorCode: 'invalid-request' })
      expect(await stat(targetKeyPath).catch(() => undefined)).toBeUndefined()
    })

    it('rolls the vault back when promotion fails after the hand-over', async () => {
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      const failed = await invoke(
        'serverTransferPromoteRequest',
        withKey(promoteInput, transferId),
        async () => {
          throw new Error('the promoted server did not come up')
        },
      )
      expect(failed).toMatchObject({ ok: false, state: 'uncertain' })
      // The copied row is back; nothing wrapped by this transfer remains.
      expect(liveVaultRow()).toEqual({
        workspace_id: 'ws_self',
        key_id: sourceRow.keyId,
        wrapped_data_key: sourceRow.wrapped,
      })
      expect(await stat(targetKeyPath).catch(() => undefined)).toBeUndefined()
    })

    it('never deletes a key file the target had before the transfer', async () => {
      const own = await fileKeyProvider(targetKeyPath)
      await own.wrap(Buffer.alloc(32, 0x11))
      const before = await readFile(targetKeyPath)
      const { transferId, promoteInput } = await prepareAndValidateCandidate(sourceRow)
      const failed = await invoke(
        'serverTransferPromoteRequest',
        withKey(promoteInput, transferId),
        async () => {
          throw new Error('the promoted server did not come up')
        },
      )
      expect(failed).toMatchObject({ ok: false, state: 'uncertain' })
      expect(await readFile(targetKeyPath)).toEqual(before)
      expect(liveVaultRow()?.key_id).toBe(sourceRow.keyId)
    })

    it('removes a key file it created when the transfer is aborted', async () => {
      const { transferId, manifestDigest, promoteInput } =
        await prepareAndValidateCandidate(sourceRow)
      const crashed = await invoke(
        'serverTransferPromoteRequest',
        withKey(promoteInput, transferId),
        async (e) => e,
        (point) => {
          if (point === 'before-backup') throw new Error('simulated crash before backup')
        },
      )
      expect(crashed).toMatchObject({ ok: false, state: 'validated' })
      expect((await stat(targetKeyPath)).isFile()).toBe(true)

      expect(
        await invoke('serverTransferAbortRequest', {
          type: 'serverTransferAbortRequest',
          requestId: `abort-${transferId}`,
          transferId,
          manifestDigest,
        }),
      ).toMatchObject({ ok: true, state: 'aborted', cleaned: true })
      expect(await stat(targetKeyPath).catch(() => undefined)).toBeUndefined()
    })

    it('transfers an empty vault without creating a key', async () => {
      const { promoteInput } = await prepareAndValidateCandidate('empty')
      const promoted = await invoke(
        'serverTransferPromoteRequest',
        { ...promoteInput, vaultDataKey: null },
        async (e) => e,
      )
      expect(promoted, promoted.error).toMatchObject({ ok: true, state: 'promoted' })
      expect(promoted).not.toHaveProperty('vaultCheck')
      expect(vaultRowCount()).toBe(0)
      expect(await stat(targetKeyPath).catch(() => undefined)).toBeUndefined()
    })
  })
})
