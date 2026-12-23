/**
 * A SERVER MOVE TO PODIUM CLOUD (POD-9041), against a fake hosted service that implements the
 * import routes (POD-9040's contract: begin, parts, status, vault-key, finish, abort) and runs
 * the real package import into a second database when the import is finished.
 *
 *   - FULL MOVE: the source's workspace arrives (every table's rows and digests equal), every
 *     machine is told the hosted address and the hosted workspace, the source is retired with the
 *     moved notice.
 *   - A CRASH AT EVERY STEP of the journal's own step list (`SERVER_MOVE_STEPS`), then
 *     `recover()`: before `finish` the move aborts (the source serves, the fake holds nothing);
 *     after it the move ends moved.
 *   - PREFLIGHT REFUSALS, each with a plain reason and no fence: the hosted address does not
 *     answer, another schema level, a bad grant, a machine that cannot reach the hosted address,
 *     a machine below the hosted wire version.
 *   - SECRETS: neither the grant nor the vault key is in any file of the state directory after
 *     the move and after each crash, nor in an outcome's error text.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { asMachineId, asWorkspaceId, type MachineId } from '@podium/model'
import { DAEMON_WIRE_VERSION } from '@podium/protocol'
import { verifyMoveStatement } from '@podium/runtime/move-statement'
import { movedNoticeResponse } from '@podium/runtime/moved-notice'
import { acceptsUpdateKeyRotation } from '@podium/runtime/update-key-trust'
import {
  mintUpdateSigningKey,
  signMoveStatement,
  signUpdateKeyRotation,
} from '@podium/runtime/update-signing-key'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import { newHandoverKey, openVaultKeyHandover } from '@podium/runtime/vault-key-handover'
import { MirrorService, PartedLake } from '@podium/sync'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionStore } from '../../store'
import { closeDeadLock, moveOperation, within } from '../../test-support/move-operation'
import { transferStoreOf } from '../../transfer-store-control'
import type { PersistedOperation } from '../operations/store'
import { ImportSpool } from '../workspace-import/spool'
import { TranscriptStage, transcriptPlan } from '../workspace-import/transcripts'
import { exportWorkspace } from '../workspace-package/exporter'
import {
  buildSchemaLevel,
  type PackageManifest,
  vaultCheckContext,
} from '../workspace-package/format'
import { importPackage } from '../workspace-package/importer'
import { MANIFEST_NAME, MemoryPackage, partName } from '../workspace-package/package-io'
import { AUTOINC_REFERENCES, AUTOINC_TABLES, RESET_COLUMNS } from '../workspace-package/tables'
import { type FetchLike, hostedImportClient } from './hosted-client'
import { HostedMoveCredentials, type MoveSecretSealer } from './hosted-credentials'
import { hostedTarget, type UpdateKeyHandover } from './hosted-target'
import { TransferJournal } from './journal'
import { type ServerTransferDeps, ServerTransferService } from './service'
import {
  HOSTED_TRANSFER_CONFIRMATION,
  SERVER_MOVE_STEPS,
  type ServerEndpointHandoff,
  type ServerEndpointLegResult,
  type ServerEndpointProbe,
  type ServerMoveStep,
  type ServerTransferInput,
} from './types'

const ORIGIN = 'https://api.example.test'
const APP = 'https://app.example.test'
const GRANT = `pwi_${'g'.repeat(20)}${'0123456789abcdefghijklm'}`
const WS = asWorkspaceId('ws_src')
const SOURCE = asMachineId('source-1')
const M1 = asMachineId('machine-1')
const M2 = asMachineId('machine-2')
const MOVER = 'user:mover'
const PART = 4096
const ARTIFACT = blobKey('artifacts/i1/a1/multipart.bin')
const TRANSCRIPT = blobKey('transcripts/m1/s1.jsonl')
const transcript = new Uint8Array(PART * 4 + 9).map((_, i) => i % 251)

let root: string
const opened: SessionStore[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'podium-hosted-move-'))
})

afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close().catch(() => undefined)
  await rm(root, { recursive: true, force: true })
})

async function openStore(workspace: string): Promise<SessionStore> {
  const store = await SessionStore.open(':memory:', undefined, {
    changeCapture: 'whenLogAttaches',
    workspace: asWorkspaceId(workspace),
  })
  opened.push(store)
  return store
}

/** A source workspace with a sealed secret (so it has a vault key) and files over many parts. */
async function source() {
  const store = await openStore(WS)
  await store.secrets.set('integrations.linearApiKey', 'lin_api_secret', '2026-12-01T00:00:00.000Z')
  const files = new MemoryBlobStorage().forWorkspace(WS)
  await files.put(TRANSCRIPT, transcript)
  await files.put(ARTIFACT, transcript)
  await files.put(blobKey('artifacts/i1/a1/index.html'), new TextEncoder().encode('<p>a</p>'))
  return { store, files }
}

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

/** A test install vault: AES-GCM under a key of its own, bound to the binding. */
function testSealer(): MoveSecretSealer {
  const key = randomBytes(32)
  return {
    state: () => 'ready',
    seal: async (binding, plaintext) => {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(Buffer.from(JSON.stringify(binding)))
      const ciphertext = Buffer.concat([
        cipher.update(plaintext),
        cipher.final(),
        cipher.getAuthTag(),
      ])
      return { ciphertext, nonce, keyId: 'test-install-key' }
    },
    open: (binding, sealed) => {
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.nonce)
      decipher.setAAD(Buffer.from(JSON.stringify(binding)))
      decipher.setAuthTag(sealed.ciphertext.subarray(sealed.ciphertext.length - 16))
      return Buffer.concat([
        decipher.update(sealed.ciphertext.subarray(0, sealed.ciphertext.length - 16)),
        decipher.final(),
      ])
    },
  }
}

const ranges = (indexes: Iterable<number>): [number, number][] => {
  const sorted = [...indexes].sort((a, b) => a - b)
  const out: [number, number][] = []
  for (const i of sorted) {
    const last = out[out.length - 1]
    if (last && last[1] === i - 1) last[1] = i
    else out.push([i, i])
  }
  return out
}

/** THE FAKE HOSTED SERVICE: POD-9040's routes over memory, the real import at `finish`. */
class FakeCloud {
  state: 'waiting' | 'receiving' | 'importing' | 'finished' | 'failed' | 'aborting' = 'waiting'
  grantKnown = true
  manifestText: string | undefined
  manifest: PackageManifest | undefined
  readonly parts = new Map<number, Uint8Array>()
  readonly handover = newHandoverKey()
  vaultKey: Buffer | null = null
  imported = false
  mover: string | undefined
  readonly calls: string[] = []

  constructor(
    private readonly target: { store: SessionStore; files: MemoryBlobStorage },
    readonly options: {
      down?: boolean
      version?: { appUrl?: string }
      schemaLevel?: string
      maxPackageBytes?: number
      minDaemonWireVersion?: number
      /** The update key the hosted deployment's machines pin (POD-9045). */
      updatePubkey?: string
      grant?: string
      /** A front's request size limit, answered as a front answers it: not an import refusal. */
      frontLimit?: number
    } = {},
  ) {}

  /** No bound package, vault key or workspace. A waiting grant can retain transcript files. */
  get empty(): boolean {
    return this.parts.size === 0 && this.vaultKey === null && !this.imported
  }

  private refuse(status: number, error: string, message: string, extra: object = {}) {
    return Response.json({ error, message, ...extra }, { status })
  }

  private async runImport(): Promise<void> {
    const pkg = new MemoryPackage()
    pkg.manifest = new TextEncoder().encode(this.manifestText ?? '')
    for (const [index, bytes] of this.parts) pkg.parts.set(index, bytes)
    await importPackage({
      database: this.target.store.database,
      reader: pkg,
      files: this.target.files.forWorkspace(WS),
      vaultKey: this.vaultKey,
      ...(this.manifest?.transcripts
        ? { verifiedTranscripts: this.manifest.transcripts.sha256 }
        : {}),
    })
    await new ImportSpool(this.target.files.forWorkspace(WS)).remove()
    this.imported = true
    this.state = 'finished'
  }

  readonly fetch: FetchLike = async (url, init) => {
    if (this.options.down) throw new TypeError('fetch failed')
    const { pathname } = new URL(url)
    const method = init.method ?? 'GET'
    if (pathname === '/version') {
      return Response.json(this.options.version ?? { appUrl: `${APP}/` })
    }
    const route = pathname.replace('/import/v1', '')
    this.calls.push(`${method} ${route}`)
    const bearer = new Headers(init.headers).get('authorization')
    if (bearer !== `Bearer ${this.options.grant ?? GRANT}` || !this.grantKnown) {
      return this.refuse(401, 'grant-invalid', 'The import grant is not known here.')
    }
    if (this.state === 'importing') await this.runImport()
    if (route === '/status') {
      const held =
        this.state === 'finished'
          ? (this.manifest?.parts.map((p) => p.index) ?? [])
          : [...this.parts.keys()]
      return Response.json({
        state: this.state,
        failure:
          this.state === 'failed'
            ? { code: 'mover-unknown', message: 'The mover is not an active member.' }
            : undefined,
        held: ranges(held),
        missing:
          this.manifest && this.state !== 'finished'
            ? this.manifest.parts.length - this.parts.size
            : 0,
        vaultKeyHeld: this.state === 'finished' || this.vaultKey !== null,
        schemaLevel: this.options.schemaLevel ?? buildSchemaLevel(),
        maxPackageBytes: this.options.maxPackageBytes ?? 1024 ** 3,
        minDaemonWireVersion: this.options.minDaemonWireVersion ?? DAEMON_WIRE_VERSION,
        ...(this.options.updatePubkey ? { updatePubkey: this.options.updatePubkey } : {}),
      })
    }
    if (this.state === 'finished') {
      return this.refuse(409, 'grant-used', 'The workspace has been imported.', {
        state: 'finished',
      })
    }
    const body = init.body
    const stage = new TranscriptStage(this.target.files.forWorkspace(WS))
    if (route === '/transcript-inventory')
      return Response.json(await stage.prepare(transcriptPlan(JSON.parse(String(body)))))
    if (route === '/transcripts/verify')
      return Response.json(await stage.verify(JSON.parse(String(body)).receipts))
    if (route.startsWith('/transcripts/')) {
      const headers = new Headers(init.headers)
      const version = headers.get('x-transcript-version') ?? ''
      const rangeStart = headers.get('x-transcript-range-start')
      const bytes =
        method === 'PUT'
          ? new Uint8Array(await new Response(body as BodyInit).arrayBuffer())
          : undefined
      return Response.json(
        await stage.file(
          Number(route.split('/').pop()),
          version,
          bytes,
          rangeStart === null ? undefined : Number(rangeStart),
        ),
      )
    }
    if (route === '/begin') {
      const parsed = JSON.parse(String(body)) as { manifest: string; figures: object }
      if (this.manifestText !== undefined && this.manifestText !== parsed.manifest) {
        return this.refuse(409, 'another-package', 'Another package was begun with this grant.')
      }
      const manifest = JSON.parse(parsed.manifest) as PackageManifest
      if (manifest.schemaLevel !== (this.options.schemaLevel ?? buildSchemaLevel())) {
        return this.refuse(422, 'schema-level', 'Another schema level.')
      }
      await stage.bind(manifest.transcripts)
      this.manifestText = parsed.manifest
      this.manifest = manifest
      this.state = 'receiving'
      return Response.json({
        workspaceId: WS,
        slug: 'acme',
        packageDigest: sha256(parsed.manifest),
        parts: { count: manifest.parts.length, maxBytes: 16 * 1024 * 1024 },
        held: ranges(this.parts.keys()),
        vaultKeyHeld: this.vaultKey !== null,
        handoverKey: {
          algorithm: 'X25519-HKDF-SHA256-A256GCM',
          publicKey: this.handover.publicKey,
        },
        rate: { partsPerMinute: 600 },
      })
    }
    if (route.startsWith('/parts/')) {
      const index = Number(route.slice('/parts/'.length))
      const limit = this.options.frontLimit
      if (limit !== undefined && new Blob([body as BlobPart]).size > limit) {
        return Response.json({ error: 'request_too_large', maxBytes: limit }, { status: 413 })
      }
      const entry = this.manifest?.parts.find((p) => p.index === index)
      if (!entry) return this.refuse(404, 'no-part', 'No such part.')
      const bytes = new Uint8Array(await new Response(body as BodyInit).arrayBuffer())
      if (bytes.byteLength !== entry.bytes || sha256(bytes) !== entry.sha256) {
        return this.refuse(422, 'part-digest', 'The part does not match the manifest.')
      }
      this.parts.set(index, bytes)
      return Response.json({ index, held: true })
    }
    if (route === '/vault-key') {
      const sealed = JSON.parse(String(body))
      const manifest = this.manifest
      if (!manifest?.vaultCheck || this.manifestText === undefined) {
        return this.refuse(409, 'no-vault', 'No vault.')
      }
      const key = openVaultKeyHandover(this.handover.privateKey, sealed, {
        workspaceId: WS,
        packageDigest: sha256(this.manifestText),
      })
      if (vaultCheckValue(key, vaultCheckContext(manifest.packageId)) !== manifest.vaultCheck) {
        return this.refuse(422, 'vault-key', 'Not the workspace key.')
      }
      this.vaultKey = key
      return Response.json({ held: true })
    }
    if (route === '/finish') {
      const missing = (this.manifest?.parts.length ?? 1) - this.parts.size
      if (missing > 0 || (this.manifest?.vaultCheck && !this.vaultKey)) {
        return this.refuse(409, 'incomplete', 'Parts or the vault key are missing.')
      }
      this.mover = (JSON.parse(String(body)) as { moverMemberId: string }).moverMemberId
      this.state = 'importing'
      return Response.json({ state: 'importing' }, { status: 202 })
    }
    if (route === '/abort') {
      this.state = 'aborting'
      this.grantKnown = false
      this.parts.clear()
      this.vaultKey = null
      const store = this.target.files.forWorkspace(WS)
      for (;;) {
        let listed = 0
        for await (const entry of store.list(undefined, { limit: 500 })) {
          await store.delete(entry.key)
          listed++
        }
        if (listed === 0) break
      }
      return Response.json({ state: 'aborting' }, { status: 202 })
    }
    return this.refuse(404, 'not-found', 'No such route.')
  }
}

/** Two machines besides the source; each records what it was told. */
function fleet(options: { unreachable?: MachineId; wireVersion?: number } = {}) {
  const probes: ServerEndpointProbe[] = []
  const commits: { machineId: MachineId; publicUrl: string; workspaceId?: string }[] = []
  const linked = new Set<MachineId>([SOURCE, M1, M2])
  const handoff: ServerEndpointHandoff = {
    registeredMachineIds: async () => [SOURCE, M1, M2],
    linkedHereIds: () => [...linked],
    linkedHere: (machineId) => linked.has(machineId),
    probeCandidate: async () => {},
    probeMachine: vi.fn(
      async (
        request: ServerEndpointProbe,
        machineId: MachineId,
      ): Promise<ServerEndpointLegResult> => {
        probes.push(request)
        if (machineId === options.unreachable) {
          return {
            ok: false as const,
            answer: 'refused' as const,
            error: 'Podium Cloud did not answer from here',
          }
        }
        const version = options.wireVersion ?? DAEMON_WIRE_VERSION
        if (request.minDaemonWireVersion !== undefined && version < request.minDaemonWireVersion) {
          return {
            ok: false as const,
            answer: 'refused' as const,
            error: `this machine's Podium speaks daemon wire version ${version}; the new server needs ${request.minDaemonWireVersion} or later. Update this machine first.`,
          }
        }
        return { ok: true as const }
      },
    ),
    commitMachine: vi.fn(async (request, machineId: MachineId) => {
      commits.push({
        machineId,
        publicUrl: request.publicUrl,
        ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
      })
      linked.delete(machineId)
      return { ok: true as const }
    }),
    resumeMachine: vi.fn(async () => ({ ok: true as const })),
    prepareClientRelocations: vi.fn(async () => {}),
    cancelClientRelocations: async () => {},
    relocateClients: vi.fn(),
  }
  return { handoff, probes, commits, linked }
}

interface Rig {
  cloud: FakeCloud
  source: Awaited<ReturnType<typeof source>>
  target: { store: SessionStore; files: MemoryBlobStorage }
  fleet: ReturnType<typeof fleet>
  credentials: HostedMoveCredentials
  grantSha256: string
  service(): ServerTransferService
  demoteSource: ReturnType<typeof vi.fn<ServerTransferDeps['demoteSource']>>
  fence: ReturnType<typeof vi.fn>
  releaseFence: ReturnType<typeof vi.fn>
  mirror: {
    pause: ReturnType<typeof vi.fn<() => Promise<void>>>
    resume: ReturnType<typeof vi.fn<() => Promise<void>>>
  }
  input: ServerTransferInput
}

async function rig(
  cloudOptions: ConstructorParameters<typeof FakeCloud>[1] = {},
  fleetOptions: Parameters<typeof fleet>[0] = {},
  sourceOptions: { availableBytes?: number; updateKey?: UpdateKeyHandover } = {},
): Promise<Rig> {
  const src = await source()
  const target = { store: await openStore('ws_boot'), files: new MemoryBlobStorage() }
  const cloud = new FakeCloud(target, cloudOptions)
  const machines = fleet(fleetOptions)
  const credentials = new HostedMoveCredentials(join(root, '.server-transfer'), testSealer())
  const grantSha256 = await credentials.holdGrant(GRANT)
  const demoteSource = vi.fn<ServerTransferDeps['demoteSource']>()
  const fence = vi.fn(async () => await src.store.beginTransferFence())
  const releaseFence = vi.fn(async () => await src.store.endTransferFence())
  const mirror = { pause: vi.fn(async () => {}), resume: vi.fn(async () => {}) }
  let counter = 0
  const service = () =>
    new ServerTransferService({
      stateRoot: root,
      sourceInstanceId: 'instance-1',
      hostMachine: { id: SOURCE },
      sourceApplicationVersion: 'test',
      sourceSchemaVersion: async () => 'schema-1',
      sourceWireSchemaDigest: 'wire-1',
      rpc: {} as never,
      targetState: () => ({ exists: false, online: false, capable: false, linkedHere: false }),
      targetStateResolver: async () => () => ({
        exists: false,
        online: false,
        capable: false,
        linkedHere: false,
      }),
      localPromotedTransfer: () => undefined,
      sourceHealthy: async () => {},
      checkpoint: async () => {},
      machinePackage: {
        schemaLevel: () => buildSchemaLevel(),
        files: src.files,
        exportPackage: async () => {
          throw new Error('a move to a machine is not part of this test')
        },
      },
      fence,
      releaseFence,
      demoteSource,
      endpointHandoff: machines.handoff,
      acknowledgementTimeoutMs: 1_000,
      ownLinkWaitMs: 1_500,
      uuid: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`,
      hostedTarget: (input) =>
        hostedTarget(
          {
            stateRoot: root,
            credentials,
            client: (origin) => hostedImportClient(origin, cloud.fetch),
            sourceHealthy: async () => {},
            schemaLevel: () => buildSchemaLevel(),
            files: src.files,
            ...(sourceOptions.availableBytes !== undefined
              ? { sourceAvailableBytes: async () => sourceOptions.availableBytes as number }
              : {}),
            figures: async () => ({ members: 1, machines: 3 }),
            mirror,
            exportPackage: async (writer, updateKey, transcripts) =>
              await exportWorkspace({
                database: src.store.database,
                workspaceId: WS,
                files: src.files,
                vault: src.store.vault,
                transcripts,
                writer,
                partBytes: PART,
                ...(updateKey === undefined ? {} : { updateKey }),
              }),
            ...(sourceOptions.updateKey ? { updateKey: sourceOptions.updateKey } : {}),
            vaultDataKey: () => src.store.vault.exportDataKey(),
            sleep: async () => {},
            finishPollMs: 0,
          },
          input,
        ),
    })
  return {
    cloud,
    mirror,
    source: src,
    target,
    fleet: machines,
    credentials,
    grantSha256,
    service,
    demoteSource,
    fence,
    releaseFence,
    input: {
      target: { kind: 'hosted', origin: ORIGIN, grantSha256, moverMemberId: MOVER },
      confirmation: HOSTED_TRANSFER_CONFIRMATION,
    },
  }
}

/** The source's update key, as the server's composition hands it to a move. */
const handover = (key: ReturnType<typeof mintUpdateSigningKey>): UpdateKeyHandover => ({
  publicKey: key.publicKey,
  signTo: (to) => signUpdateKeyRotation(key, to),
  signMove: (facts) => signMoveStatement(key, facts),
})

const allow = { reauthorize: vi.fn(async () => {}) }

/**
 * The process dies at the step: nothing after it runs, nothing is cleaned. Its open files close,
 * as the system closes a dead process's files; the lock file stays.
 */
async function crashAt(r: Rig, step: ServerMoveStep): Promise<void> {
  const dying = r.service()
  void dying.transfer(r.input, allow, {
    operationId: 'op-1',
    crash: async (point) => {
      if (point !== `step:${step}`) return
      const lock = (dying as unknown as { lock: { handle?: { close(): Promise<void> } } }).lock
      await lock.handle?.close()
      lock.handle = undefined
      await new Promise<void>(() => {})
    },
  })
  await vi.waitFor(
    () =>
      expect(new TransferJournal(join(root, '.server-transfer')).read()?.record.step).toBe(step),
    { timeout: 20_000 },
  )
}

/** Every file under the state directory, as text and bytes. */
async function stateFiles(dir: string): Promise<{ path: string; bytes: Buffer }[]> {
  const out: { path: string; bytes: Buffer }[] = []
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath ?? (entry as { path?: string }).path ?? dir, entry.name)
    out.push({ path, bytes: await readFile(path) })
  }
  return out
}

/** Neither the grant nor the vault key, in any spelling, in any state file. */
async function expectNoSecretsIn(dir: string, vaultKey: Buffer | null): Promise<void> {
  const needles: Buffer[] = [Buffer.from(GRANT)]
  if (vaultKey) {
    needles.push(vaultKey)
    for (const encoding of ['hex', 'base64', 'base64url'] as const) {
      needles.push(Buffer.from(vaultKey.toString(encoding)))
    }
  }
  const found: string[] = []
  for (const file of await stateFiles(dir)) {
    for (const needle of needles) if (file.bytes.includes(needle)) found.push(file.path)
  }
  expect(found).toEqual([])
}

const CHANGED = new Set<string>([
  ...AUTOINC_TABLES,
  ...AUTOINC_REFERENCES.map((ref) => ref.table),
  ...Object.keys(RESET_COLUMNS),
])

/** The hosted copy holds what the source held: every table's rows, and digests where unchanged. */
async function expectArrived(r: Rig): Promise<void> {
  expect(r.cloud.imported).toBe(true)
  // The imported workspace opens (its vault with the handed-over key), then is held still to
  // be read again, as the package's own round trip does.
  const workspace = await r.target.store.database.workspace(WS)
  expect(await workspace.secrets.get('integrations.linearApiKey')).toBe('lin_api_secret')
  await r.target.store.database.workspaceLifecycle.suspend(WS, {
    kind: 'billing',
    level: 'suspended',
    reason: 'compare',
    by: 'test',
  })
  const again = await exportWorkspace({
    database: r.target.store.database,
    workspaceId: WS,
    vault: workspace.vault,
    files: r.target.files.forWorkspace(WS),
    writer: new MemoryPackage(),
    partBytes: PART,
  })
  const sent = JSON.parse(r.cloud.manifestText ?? '{}') as PackageManifest
  const byName = new Map(again.manifest.tables.map((table) => [table.name, table]))
  const differing = sent.tables.flatMap((table) => {
    const got = byName.get(table.name)
    if (got?.rows !== table.rows) return [`${table.name}: ${got?.rows} of ${table.rows}`]
    if (!CHANGED.has(table.name) && got.digest !== table.digest) return [`${table.name}: digest`]
    return []
  })
  expect(differing).toEqual([])
  expect(again.manifest.files).toEqual(sent.files)
}

function expectMoved(r: Rig): void {
  const entry = new TransferJournal(join(root, '.server-transfer')).read()
  expect(entry?.state).toBe('committed')
  expect(entry?.record.partsSent).toBe(entry?.record.hosted?.package?.parts)
  expect(entry?.record.bytesCopied).toBe(entry?.record.hosted?.package?.bytes)
  // Every machine but the source was told the hosted address and the hosted workspace.
  expect(r.fleet.commits.map((c) => c.machineId).sort()).toEqual([M1, M2])
  for (const commit of r.fleet.commits) {
    expect(commit).toMatchObject({ publicUrl: ORIGIN, workspaceId: WS })
  }
  // Browsers go straight to the app. No operation id is supplied to look up a claim.
  expect(entry?.record.hosted?.appUrl).toBe(APP)
  expect(r.fleet.handoff.prepareClientRelocations).not.toHaveBeenCalled()
  // The app serves the workspace under its slug (POD-9045): browsers and the old address
  // name it, so a tab lands in the workspace and not at a path the app has no page for.
  expect(entry?.record.hosted?.slug).toBe('acme')
  expect(r.fleet.handoff.relocateClients).toHaveBeenCalledWith({
    publicUrl: APP,
    transferId: entry?.record.transferId,
    workspaceSlug: 'acme',
  })
  // The source's daemon dials the API while the old web address points to the app.
  expect(r.demoteSource).toHaveBeenCalledWith(
    expect.objectContaining({
      publicUrl: ORIGIN,
      workspaceId: WS,
      appUrl: APP,
      workspaceSlug: 'acme',
    }),
  )
  expect(r.cloud.mover).toBe(MOVER)
  // The move ended: the grant is no longer held.
  expect(r.credentials.holdsGrant(r.grantSha256)).toBe(false)
}

function expectAborted(r: Rig, options: { grantKept: boolean }): void {
  const entry = new TransferJournal(join(root, '.server-transfer')).read()
  expect(entry?.state).toBe('aborted')
  // The source serves: its fence is down, it was never demoted.
  expect(r.source.store.database.transferFenceActive).toBe(false)
  expect(r.demoteSource).not.toHaveBeenCalled()
  // The hosted side has no workspace or bound package.
  expect(r.cloud.empty).toBe(true)
  expect(r.credentials.holdsGrant(r.grantSha256)).toBe(options.grantKept)
}

describe('server move to Podium Cloud', () => {
  it('moves the workspace, every machine and the source to the hosted workspace', async () => {
    // Beyond the fixed reserve, room for metadata but less than one transcript.
    const r = await rig({}, {}, { availableBytes: 64 * 1024 ** 2 + PART })
    const vaultKey = r.source.store.vault.exportDataKey()
    expect(vaultKey).not.toBeNull()

    const outcome = await r.service().transfer(r.input, allow, { operationId: 'op-1' })

    expect(outcome).toMatchObject({ ok: true, state: 'committed', workspaceId: WS })
    expectMoved(r)
    await expectArrived(r)
    const spool = join(root, '.server-transfer', 'snapshots', 'op-1', 'package')
    const local = await stateFiles(spool)
    const rows = r.cloud.manifest?.parts.filter((p) => p.kind === 'rows') ?? []
    expect(local.map((file) => file.path).sort()).toEqual(
      [MANIFEST_NAME, ...rows.map((p) => partName(p.index))]
        .map((name) => join(spool, name))
        .sort(),
    )
    expect(local.reduce((sum, file) => sum + file.bytes.byteLength, 0)).toBe(
      Buffer.byteLength(r.cloud.manifestText ?? '') + rows.reduce((sum, p) => sum + p.bytes, 0),
    )
    const notice = r.demoteSource.mock.calls[0]?.[0]
    if (!notice?.appUrl) throw new Error('the old address has no moved notice')
    for (const accept of ['application/json', 'text/html']) {
      const request = new Request('https://old.example.test/', { headers: { accept } })
      const response = movedNoticeResponse(
        { movedTo: notice.publicUrl, appUrl: notice.appUrl, workspaceId: notice.workspaceId },
        request,
      )
      expect(response.status).toBe(410)
      if (accept === 'text/html') {
        expect(await response.text()).toContain(`<a href="${APP}">${APP}</a>`)
      } else {
        expect(await response.json()).toMatchObject({
          movedTo: ORIGIN,
          appUrl: APP,
          workspaceId: WS,
        })
      }
    }
    expect(
      r.cloud.manifest?.parts.some((part) => part.kind === 'file' && part.class === 'transcript'),
    ).toBe(false)
    expect(r.cloud.manifest?.transcripts).toEqual({
      files: 1,
      bytes: transcript.length,
      sha256: sha256(JSON.stringify([TRANSCRIPT, transcript.length, sha256(transcript)]) + '\n'),
    })
    // The package went up in parts; the vault key was handed over sealed and opened there.
    expect(r.cloud.calls.filter((call) => call.startsWith('PUT /parts/')).length).toBeGreaterThan(2)
    expect(r.cloud.calls).toContain('POST /vault-key')
    // Machines were probed before the fence without a workspace, at the commit with it.
    expect(r.fleet.probes[0]?.workspaceId).toBeUndefined()
    expect(r.fleet.probes.at(-1)?.workspaceId).toBe(WS)
    expect(r.fleet.probes.every((p) => p.minDaemonWireVersion === DAEMON_WIRE_VERSION)).toBe(true)
    await expectNoSecretsIn(root, vaultKey)
    expect(JSON.stringify(outcome)).not.toContain(GRANT)
  })

  it('reconciles rewritten, deleted and new lake objects before fencing, keeping chat files inside', async () => {
    const r = await rig()
    const { files, store } = r.source
    const gone = blobKey('transcripts/m1/gone')
    const added = blobKey('transcripts/m1/new')
    const pack = blobKey('chat/s1/pack')
    const body = blobKey('chat-bodies/long')
    await files.put(gone, Buffer.from('old'))
    await files.put(pack, Buffer.from('pack'))
    await files.put(body, Buffer.from('body'))
    const rewritten = new Uint8Array(transcript.length).fill(7)
    r.mirror.pause.mockImplementation(async () => {
      expect(store.database.transferFenceActive).toBe(false)
      expect(r.cloud.calls).toContain('PUT /transcripts/0')
      await files.put(TRANSCRIPT, rewritten)
      await files.delete(gone)
      await files.put(added, Buffer.from('new'))
    })
    const get = vi.spyOn(files, 'get')
    const atFence: string[] = []
    r.fence.mockImplementation(async () => {
      atFence.push(...r.cloud.calls)
      get.mockClear()
      await store.beginTransferFence()
    })
    const result = await r.service().transfer(r.input, allow)
    expect(result).toMatchObject({ state: 'committed' })
    expect(atFence.at(-2)).toBe('POST /transcripts/verify')
    expect(
      r.cloud.calls.slice(atFence.length).filter((call) => call.includes('/transcript')),
    ).toEqual([])
    expect(get.mock.calls.filter(([key]) => key.startsWith('transcripts/'))).toEqual([])
    const target = r.target.files.forWorkspace(WS)
    expect(await target.head(gone)).toBeUndefined()
    const expected = [
      [added, Buffer.from('new')],
      [TRANSCRIPT, rewritten],
    ] as const
    for (const [key, bytes] of expected) {
      expect(await new Response((await target.get(key))?.body).arrayBuffer()).toEqual(
        new Uint8Array(bytes).buffer,
      )
    }
    const proof = {
      files: 2,
      bytes: 3 + rewritten.length,
      sha256: sha256(
        expected
          .map(([key, bytes]) => JSON.stringify([key, bytes.length, sha256(bytes)]) + '\n')
          .join(''),
      ),
    }
    expect(r.service().status()?.record.hosted?.transcripts).toEqual(proof)
    expect(r.cloud.manifest?.transcripts).toEqual(proof)
    expect(r.cloud.manifest?.parts.filter((p) => p.kind === 'file').map((p) => p.class)).toEqual(
      expect.arrayContaining(['chat-pack', 'chat-body', 'artifact']),
    )
  })

  it('resumes an interrupted live copy on the waiting grant, rechecking held files without resending them', async () => {
    const r = await rig()
    const first = blobKey('transcripts/m1/a')
    await r.source.files.put(first, Buffer.from('kept'))
    const forward = r.cloud.fetch
    let offline = true
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      if (
        offline &&
        init.method === 'PUT' &&
        url.includes('/transcripts/') &&
        !url.endsWith('/0')
      ) {
        throw new TypeError('no connection')
      }
      return forward(url, init)
    })
    const interrupted = await r.service().transfer(r.input, allow)
    expect(interrupted).toMatchObject({ state: 'aborted', error: { code: 'target-unreachable' } })
    expect(r.fence).not.toHaveBeenCalled()
    expect(r.credentials.holdsGrant(r.grantSha256)).toBe(true)
    expect(r.cloud.calls).not.toContain('POST /abort')
    expect(await r.source.files.head(first)).toBeDefined()
    expect(r.cloud.state).toBe('waiting')
    offline = false
    const retry = await r.service().transfer(r.input, allow)
    expect(retry).toMatchObject({ state: 'committed' })
    expect(r.cloud.calls.filter((call) => call === 'PUT /transcripts/0')).toHaveLength(1)
    expect(r.cloud.calls).toContain('GET /transcripts/0')
    expect(r.fence).toHaveBeenCalledOnce()
  })

  it('cancels a staged hosted import when the source move is canceled before the fence', async () => {
    const r = await rig()
    const forward = r.cloud.fetch
    let canceled = false
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      const response = await forward(url, init)
      if (init.method === 'PUT' && new URL(url).pathname.includes('/transcripts/')) canceled = true
      return response
    })
    const outcome = await r.service().transfer(r.input, allow, {
      ended: () => (canceled ? 'canceled' : undefined),
    })
    expect(outcome).toMatchObject({
      ok: false,
      state: 'aborted',
      error: { code: 'internal', message: 'server move canceled' },
    })
    expect(r.cloud.calls).toContain('PUT /transcripts/0')
    expect(r.cloud.calls).toContain('POST /abort')
    expect(r.cloud.state).toBe('aborting')
    expectAborted(r, { grantKept: false })
    const staged: string[] = []
    for await (const entry of r.target.files.forWorkspace(WS).list()) staged.push(entry.key)
    expect(staged).toEqual([])
  })

  it('copies a 40 MiB transcript in resumable ranges and verifies the whole object', async () => {
    const r = await rig()
    const big = new Uint8Array(randomBytes(40 * 1024 * 1024))
    const key = blobKey('transcripts/m1/big.jsonl')
    await r.source.files.put(key, big)
    const forward = r.cloud.fetch
    let offline = true
    const rangeStarts: number[] = []
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      const headers = new Headers(init.headers)
      const raw = headers.get('x-transcript-range-start')
      if (
        init.method === 'PUT' &&
        raw !== null &&
        new URL(url).pathname.includes('/transcripts/')
      ) {
        const start = Number(raw)
        rangeStarts.push(start)
        if (offline && start >= 16 * 1024 * 1024) throw new TypeError('connection reset')
      }
      return forward(url, init)
    })
    const interrupted = await r.service().transfer(r.input, allow)
    expect(interrupted).toMatchObject({
      state: 'aborted',
      error: { code: 'target-unreachable' },
    })
    expect(r.credentials.holdsGrant(r.grantSha256)).toBe(true)
    expect(r.cloud.calls).not.toContain('POST /abort')
    expect(rangeStarts).toContain(0)
    expect(rangeStarts).toContain(16 * 1024 * 1024)
    offline = false
    const retry = await r.service().transfer(r.input, allow)
    expect(retry).toMatchObject({ ok: true, state: 'committed' })
    // The first range was already staged and is not sent again on resume.
    expect(rangeStarts.filter((start) => start === 0)).toHaveLength(1)
    expect(rangeStarts.filter((start) => start === 32 * 1024 * 1024).length).toBeGreaterThan(0)
    const got = await r.target.files.forWorkspace(WS).get(key)
    expect(got?.size).toBe(big.length)
    expect(sha256(new Uint8Array(await new Response(got?.body).arrayBuffer()))).toBe(sha256(big))
    expect(r.cloud.manifest?.transcripts).toEqual({
      files: 2,
      bytes: transcript.length + big.length,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
  }, 60_000)

  it('never fences on a false set proof and releases the mirror for the next attempt', async () => {
    const r = await rig()
    const forward = r.cloud.fetch
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      const response = await forward(url, init)
      return url.endsWith('/transcripts/verify')
        ? Response.json({ files: 1, bytes: transcript.length, sha256: '0'.repeat(64) })
        : response
    })
    expect(await r.service().transfer(r.input, allow)).toMatchObject({
      state: 'aborted',
      error: { code: 'target-proof-missing' },
    })
    expect(r.fence).not.toHaveBeenCalled()
    expect(r.mirror.resume).toHaveBeenCalledOnce()
    expect(await r.source.files.head(TRANSCRIPT)).toBeDefined()
  })

  it('the hosted mirror continues at the imported cursor for output produced while paused', async () => {
    const r = await rig()
    const segment = { machineId: M1, nativeId: 'live', incarnation: 1 }
    const before = Buffer.from('before\n')
    let content = before
    const address = {
      machineId: M1,
      nativeId: 'live',
      providerId: 'claude-code-jsonl',
      path: '/sessions/live.jsonl',
    }
    const source = r.source.store.conversations
    await source.registry.ensure({ ...address, sizeBytes: before.length })
    const part = new PartedLake(r.source.files, WS).partKey(segment, 0)
    await r.source.files.put(part, before)
    await source.mirror.setMirrorCursor(M1, 'live', 0, before.length, new Date().toISOString())
    r.mirror.pause.mockImplementation(async () => {
      content = Buffer.concat([before, Buffer.from('during the pause\n')])
      await source.registry.ensure({ ...address, sizeBytes: content.length })
    })
    expect(await r.service().transfer(r.input, allow)).toMatchObject({ state: 'committed' })
    const target = await r.target.store.database.workspace(WS)
    const files = r.target.files.forWorkspace(WS)
    const offsets: number[] = []
    const mirror = new MirrorService(
      target.conversations.mirror,
      new PartedLake(files, WS),
      async (_, request) => {
        offsets.push(request.offset)
        return {
          data: content.subarray(request.offset).toString('base64'),
          fileSize: content.length,
          eof: true,
        }
      },
      Date.now,
      { chunkDelayMs: 0 },
    )
    try {
      await mirror.enqueueDirty(M1)
      await mirror.settled(M1)
      expect(offsets).toEqual([before.length])
      expect(await new Response((await files.get(part))?.body).text()).toBe(content.toString())
    } finally {
      mirror.dispose()
    }
  })

  it('signs its machines over to the hosted update key in the package, never with its private key in it (POD-9045)', async () => {
    const sourceKey = mintUpdateSigningKey()
    const hostedKey = mintUpdateSigningKey()
    const signTo = vi.fn((to: string) => signUpdateKeyRotation(sourceKey, to))
    const r = await rig(
      { updatePubkey: hostedKey.publicKey },
      {},
      { updateKey: { ...handover(sourceKey), signTo } },
    )
    const outcome = await r.service().transfer(r.input, allow, { operationId: 'op-1' })
    expect(outcome).toMatchObject({ ok: true, state: 'committed' })
    // Signed once, fenced, to the key the hosted status stated.
    expect(signTo.mock.calls).toEqual([[hostedKey.publicKey]])
    expect(r.fence).toHaveBeenCalled()
    const carried = r.cloud.manifest?.updateKey
    expect(carried).toMatchObject({
      publicKey: sourceKey.publicKey,
      rotation: { from: sourceKey.publicKey, to: hostedKey.publicKey },
    })
    expect(
      acceptsUpdateKeyRotation(
        sourceKey.publicKey,
        hostedKey.publicKey,
        carried?.rotation ? [carried.rotation] : [],
      ),
    ).toBe(true)
    // The private key is in no package, journal or state file, and in no answer.
    const secret = Buffer.from(sourceKey.privateKey)
    const found = (await stateFiles(root)).filter((file) => file.bytes.includes(secret))
    expect(found.map((file) => file.path)).toEqual([])
    expect(r.cloud.manifestText).not.toContain(sourceKey.privateKey)
    expect(JSON.stringify(outcome)).not.toContain(sourceKey.privateKey)
  })

  it('signs where the workspace went before the commit, and retires with it (POD-9199)', async () => {
    const sourceKey = mintUpdateSigningKey()
    const r = await rig({}, {}, { updateKey: handover(sourceKey) })
    let signedAtPromote: unknown
    await r.service().transfer(r.input, allow, {
      operationId: 'op-1',
      crash: (point) => {
        if (point !== 'step:promote') return
        const entry = new TransferJournal(join(root, '.server-transfer')).read()
        signedAtPromote = entry?.record.moveStatement
      },
    })
    const statement = r.demoteSource.mock.calls[0]?.[0].statement
    if (!statement) throw new Error('the source retired without a move statement')
    expect(statement).toMatchObject({ kind: 'hosted', movedTo: ORIGIN, workspaceId: WS })
    expect(verifyMoveStatement(sourceKey.publicKey, statement)).toBe(true)
    // In the journal before the commit: a restart after it still has the statement to serve.
    expect(signedAtPromote).toEqual(statement)
  })

  it('a source that stopped right after the commit retires with the statement it signed (POD-9199)', async () => {
    const sourceKey = mintUpdateSigningKey()
    const r = await rig({}, {}, { updateKey: handover(sourceKey) })
    await crashAt(r, 'retire')
    expect(r.demoteSource).not.toHaveBeenCalled()
    expect(await r.service().recover()).toEqual({ outcome: 'resolved-committed' })
    const statement = r.demoteSource.mock.calls[0]?.[0].statement
    if (!statement) throw new Error('the source retired without a move statement')
    expect(verifyMoveStatement(sourceKey.publicKey, statement)).toBe(true)
  })

  it('moves as before when the hosted side publishes no update key, or the source has none (POD-9045)', async () => {
    const sourceKey = mintUpdateSigningKey()
    const signTo = vi.fn((to: string) => signUpdateKeyRotation(sourceKey, to))
    const keyless = await rig({}, {}, { updateKey: { ...handover(sourceKey), signTo } })
    expect(
      await keyless.service().transfer(keyless.input, allow, { operationId: 'op-1' }),
    ).toMatchObject({ ok: true, state: 'committed' })
    expect(signTo).not.toHaveBeenCalled()
    expect(keyless.cloud.manifest?.updateKey).toEqual({
      publicKey: sourceKey.publicKey,
      rotation: null,
    })
    await rm(root, { recursive: true, force: true })
    root = await mkdtemp(join(tmpdir(), 'podium-hosted-move-'))
    // A source without an update key: its machines pin nothing of it, the package says nothing.
    const unpinned = await rig({ updatePubkey: mintUpdateSigningKey().publicKey })
    expect(
      await unpinned.service().transfer(unpinned.input, allow, { operationId: 'op-2' }),
    ).toMatchObject({ ok: true, state: 'committed' })
    expect(unpinned.cloud.manifest).toBeDefined()
    expect(unpinned.cloud.manifest?.updateKey).toBeUndefined()
  })

  const before: readonly ServerMoveStep[] = [
    'open',
    'stage',
    'validate',
    'probe',
    'fence',
    'final-stage',
    'final-validate',
    'promote',
  ]
  // The step list is the journal's own: a step added there and not here fails this line.
  expect([...before, 'endpoint-commit', 'retire']).toEqual([...SERVER_MOVE_STEPS])

  for (const step of SERVER_MOVE_STEPS) {
    it(`a crash at step ${step}, then recovery, ends ${before.includes(step) ? 'aborted' : 'moved'}`, async () => {
      const r = await rig()
      const vaultKey = r.source.store.vault.exportDataKey()
      await crashAt(r, step)
      await expectNoSecretsIn(root, vaultKey)

      // A new process uses the address saved at preflight even if /version has changed.
      r.cloud.options.version = { appUrl: 'https://changed.example.test' }
      const recovered = await r.service().recover()

      if (before.includes(step)) {
        expect(recovered).toEqual({ outcome: 'resolved-aborted' })
        // A waiting grant (including any copied transcripts) stays available for another try.
        const begun = ['final-stage', 'final-validate', 'promote'].includes(step)
        expectAborted(r, { grantKept: !begun })
      } else {
        expect(recovered).toEqual({ outcome: 'resolved-committed' })
        expectMoved(r)
        await expectArrived(r)
      }
      await expectNoSecretsIn(root, vaultKey)
    }, 60_000)
  }

  describe('preflight refuses with a plain reason, and nothing is fenced', () => {
    it('when Podium Cloud does not answer', async () => {
      const r = await rig({ down: true })
      await expect(r.service().transfer(r.input, allow)).rejects.toMatchObject({
        code: 'target-unreachable',
        message: expect.stringContaining('did not answer'),
      })
      expect(r.fence).not.toHaveBeenCalled()
      expect(r.cloud.empty).toBe(true)
    })

    it.each([
      {},
      { appUrl: ORIGIN },
      { appUrl: 'http://app.example.test' },
      { appUrl: `${APP}/path` },
    ])('when /version has no usable app origin (%j)', async (version) => {
      const r = await rig({ version })
      await expect(r.service().transfer(r.input, allow)).rejects.toMatchObject({
        code: 'target-rejected',
        message: expect.stringContaining('app address'),
      })
      expect(r.fence).not.toHaveBeenCalled()
      expect(r.cloud.calls).toEqual([])
    })

    it('when Podium Cloud reads another schema level', async () => {
      const r = await rig({ schemaLevel: 'another-level' })
      await expect(r.service().transfer(r.input, allow)).rejects.toMatchObject({
        code: 'schema-level',
        message: expect.stringContaining('update this server first'),
      })
      expect(r.fence).not.toHaveBeenCalled()
    })

    it('when the hosted limit excludes the workspace files', async () => {
      const r = await rig({ maxPackageBytes: PART })
      await expect(r.service().transfer(r.input, allow)).rejects.toMatchObject({
        code: 'target-too-small',
      })
      expect(r.fence).not.toHaveBeenCalled()
    })

    it('when this server has no room for the rows and manifest', async () => {
      const r = await rig({}, {}, { availableBytes: 64 * 1024 })
      await expect(r.service().transfer(r.input, allow)).rejects.toMatchObject({
        code: 'disk-full',
        message: expect.stringContaining('free for the workspace package'),
      })
      expect(r.fence).not.toHaveBeenCalled()
      expect(r.cloud.empty).toBe(true)
    })

    it('when the grant is not good', async () => {
      const r = await rig({ grant: 'pwi_another_grant_entirely_000000000000000' })
      const refused = r.service().transfer(r.input, allow)
      await expect(refused).rejects.toMatchObject({ code: 'grant-refused' })
      await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining(GRANT) })
      expect(r.fence).not.toHaveBeenCalled()
    })

    it('when a machine cannot reach Podium Cloud', async () => {
      const r = await rig({}, { unreachable: M2 })
      const outcome = await r.service().transfer(r.input, allow)
      expect(outcome).toMatchObject({
        ok: false,
        state: 'aborted',
        error: { code: 'target-unreachable', message: expect.stringContaining(M2) },
      })
      expect(r.fence).not.toHaveBeenCalled()
      expectAborted(r, { grantKept: true })
    })

    it('when a machine is below the hosted daemon wire version', async () => {
      const r = await rig({ minDaemonWireVersion: DAEMON_WIRE_VERSION + 1 })
      const outcome = await r.service().transfer(r.input, allow)
      expect(outcome).toMatchObject({
        ok: false,
        state: 'aborted',
        error: { message: expect.stringContaining('Update this machine first') },
      })
      expect(r.fence).not.toHaveBeenCalled()
      expectAborted(r, { grantKept: true })
    })
  })

  it('aborts on the first failed status after finish and releases the source fence', async () => {
    const r = await rig()
    // The hosted import job fails (another mover would be needed): the move is refused.
    const runImport = vi
      .spyOn(r.cloud as unknown as { runImport(): Promise<void> }, 'runImport')
      .mockImplementation(async () => {
        r.cloud.state = 'failed'
      })
    const outcome = await r.service().transfer(r.input, allow)
    expect(outcome.error?.message).toContain('The mover is not an active member.')
    expect(runImport).toHaveBeenCalledTimes(1)
    expect(r.cloud.calls.slice(-3)).toEqual(['POST /finish', 'GET /status', 'POST /abort'])
    expect(outcome).toMatchObject({ ok: false, state: 'aborted' })
    expectAborted(r, { grantKept: false })
  })

  it('aborts when the owner cancels the move at the hosted side while it imports (POD-9044)', async () => {
    const r = await rig()
    // The import is running when the owner cancels it on the account page: the grant is revoked,
    // and the next status poll is refused as a grant the hosted side no longer knows.
    vi.spyOn(r.cloud as unknown as { runImport(): Promise<void> }, 'runImport').mockImplementation(
      async () => {
        r.cloud.grantKnown = false
        r.cloud.parts.clear()
        r.cloud.vaultKey = null
      },
    )
    const outcome = await r.service().transfer(r.input, allow)
    expect(outcome).toMatchObject({ ok: false, state: 'aborted' })
    expect(outcome.error?.message).toContain('aborted')
    const entry = new TransferJournal(join(root, '.server-transfer')).read()
    expect(entry?.state).toBe('aborted')
    expectAborted(r, { grantKept: false })
  })

  for (const route of ['/begin', '/finish']) {
    it(`replays the same ${route} after a reset, a lost gateway reply and a failed step`, async () => {
      const r = await rig()
      const forward = r.cloud.fetch
      const bodies: string[] = []
      vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
        if (!url.endsWith(route)) return forward(url, init)
        bodies.push(String(init.body))
        if (bodies.length === 1) throw new TypeError('connection reset')
        const response = await forward(url, init)
        if (bodies.length === 2) {
          return Response.json({ error: 'bad_gateway' }, { status: 502 })
        }
        if (bodies.length === 3) {
          return Response.json(
            { error: 'internal', message: 'The import step failed here. Try it again.' },
            { status: 500 },
          )
        }
        return response
      })

      const outcome = await r.service().transfer(r.input, allow)
      expect(outcome).toMatchObject({ ok: true, state: 'committed' })
      expect(bodies).toHaveLength(4)
      expect(new Set(bodies).size).toBe(1)
      expectMoved(r)
    })
  }

  it('keeps polling status through gateway failures, a reset and a failed step during import', async () => {
    const r = await rig()
    const forward = r.cloud.fetch
    // 500: the import route's own answer while its database restarts (POD-9045 run B3).
    const failures = [502, 503, 504, 0, 500, 502, 500, 503]
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      if (url.endsWith('/status') && r.cloud.state === 'importing') {
        const status = failures.shift()
        if (status === 0) throw new TypeError('connection reset')
        if (status === 500) {
          return Response.json(
            { error: 'internal', message: 'The import step failed here. Try it again.' },
            { status },
          )
        }
        if (status) return Response.json({ error: 'gateway', message: 'Unavailable' }, { status })
      }
      return forward(url, init)
    })

    const outcome = await r.service().transfer(r.input, allow)
    expect(outcome).toMatchObject({ ok: true, state: 'committed' })
    expect(failures).toEqual([])
    expect(r.cloud.calls.filter((call) => call === 'POST /finish')).toHaveLength(1)
    expectMoved(r)
  })

  it('preserves the import service plan lookup refusal on begin', async () => {
    const r = await rig()
    const forward = r.cloud.fetch
    let attempts = 0
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      if (!url.endsWith('/begin')) return forward(url, init)
      attempts += 1
      return Response.json(
        { error: 'limits-unavailable', message: 'Cannot read limits.' },
        { status: 503 },
      )
    })

    const outcome = await r.service().transfer(r.input, allow)
    expect(outcome).toMatchObject({ ok: false, state: 'aborted' })
    expect(outcome.error?.message).toContain('Cannot read limits.')
    expect(attempts).toBe(1)
  })

  it('fills a free upload slot while 15 PUTs are pending and retries a throttled part', async () => {
    const r = await rig()
    await r.source.files.put(blobKey('artifacts/i1/a1/many.bin'), new Uint8Array(PART * 32))
    const forward = r.cloud.fetch
    let release!: () => void
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    let active = 0
    let peak = 0
    const puts: string[] = []
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      if (!url.includes('/parts/')) return forward(url, init)
      const position = puts.push(url)
      peak = Math.max(peak, ++active)
      try {
        if (position <= 15) await paused
        if (position === 16) {
          return Response.json(
            { error: 'rate-limited', message: 'Wait and retry.' },
            { status: 429, headers: { 'retry-after': '1' } },
          )
        }
        return await forward(url, init)
      } finally {
        active--
      }
    })
    const move = r.service().transfer(r.input, allow)
    try {
      await vi.waitFor(() => expect(r.cloud.parts.size).toBeGreaterThan(16), { timeout: 10_000 })
      expect(peak).toBe(16)
      expect(puts[16]).toBe(puts[15])
      expect(r.cloud.calls).not.toContain('POST /finish')
    } finally {
      release()
    }
    expect(await move).toMatchObject({ ok: true, state: 'committed' })
    expect(puts.length).toBe(r.cloud.parts.size + 1)
    expectMoved(r)
    await expectArrived(r)
  })

  it('stops dispatch after a permanent refusal and drains outstanding PUTs before abort', async () => {
    const r = await rig()
    await r.source.files.put(blobKey('artifacts/i1/a1/many.bin'), new Uint8Array(PART * 32))
    const forward = r.cloud.fetch
    let release!: () => void
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = 0
    let drained = 0
    let drainedAtAbort: number | undefined
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      if (url.endsWith('/abort')) drainedAtAbort = drained
      if (!url.includes('/parts/')) return forward(url, init)
      if (++started === 16) {
        return Response.json({ error: 'part-digest', message: 'Bad part.' }, { status: 422 })
      }
      await paused
      const response = await forward(url, init)
      drained++
      return response
    })
    const move = r.service().transfer(r.input, allow)
    try {
      await vi.waitFor(() => expect(started).toBe(16), { timeout: 10_000 })
      expect(r.source.store.database.transferFenceActive).toBe(true)
      expect(drainedAtAbort).toBeUndefined()
    } finally {
      release()
    }
    expect(await move).toMatchObject({
      state: 'aborted',
      error: { code: 'target-rejected', message: expect.stringContaining('Bad part.') },
    })
    expect(started).toBe(16)
    expect(drainedAtAbort).toBe(15)
    expect(r.cloud.calls).not.toContain('POST /finish')
    expectAborted(r, { grantKept: false })
  })

  it('resumes a partially held batch and rereads only the missing range on a lost upload', async () => {
    const r = await rig()
    const get = vi.spyOn(r.source.files, 'get')
    const forward = r.cloud.fetch
    let held: number | undefined
    let retried = false
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      const path = new URL(url).pathname
      if (held !== undefined && path.endsWith(`/parts/${held + 1}`) && !retried) {
        retried = true
        return Response.json({ error: 'bad_gateway' }, { status: 502 })
      }
      const response = await forward(url, init)
      if (path.endsWith('/begin') && held === undefined) {
        const first = r.cloud.manifest?.parts.find((p) => p.kind === 'file' && p.key === ARTIFACT)
        if (!first) throw new Error('test artifact missing')
        held = first.index
        r.cloud.parts.set(held, transcript.slice(0, PART))
        r.cloud.parts.set(held + 2, transcript.slice(2 * PART, 3 * PART))
        // Begin again with two noncontiguous ranges already verified at the receiver.
        return Response.json({ error: 'bad_gateway' }, { status: 502 })
      }
      return response
    })
    const outcome = await r.service().transfer(r.input, allow)
    expect(outcome.state).toBe('committed')
    expect(r.cloud.calls).not.toContain(`PUT /parts/${held}`)
    expect(r.cloud.calls).not.toContain(`PUT /parts/${Number(held) + 2}`)
    expect(
      get.mock.calls
        .filter(([key, range]) => key === ARTIFACT && range)
        .map(([, range]) => range)
        .sort((a, b) => (a?.offset ?? 0) - (b?.offset ?? 0)),
    ).toEqual([
      { offset: PART, length: PART },
      { offset: PART, length: PART },
      { offset: 3 * PART, length: PART },
      { offset: 4 * PART, length: 9 },
    ])
    expectMoved(r)
    await expectArrived(r)
  })

  it.each([
    'changed',
    'grew',
    'disappeared',
  ])('aborts if a source file %s before upload', async (change) => {
    const r = await rig()
    const forward = r.cloud.fetch
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      const reply = await forward(url, init)
      if (new URL(url).pathname.endsWith('/begin')) {
        // Simulate an external write bypassing the portable file fence.
        if (change === 'disappeared') await r.source.files.delete(ARTIFACT)
        else if (change === 'grew')
          await r.source.files.put(ARTIFACT, Buffer.concat([transcript, Buffer.of(1)]))
        else await r.source.files.put(ARTIFACT, new Uint8Array(transcript.length))
      }
      return reply
    })
    const outcome = await r.service().transfer(r.input, allow)
    expect(outcome).toMatchObject({
      state: 'aborted',
      error: {
        code: 'snapshot-failed',
        message: expect.stringContaining(
          `source file ${ARTIFACT} ${change === 'disappeared' ? change : 'changed'}`,
        ),
      },
    })
    expect(r.cloud.calls).not.toContain('POST /finish')
    expectAborted(r, { grantKept: false })
  })

  it('checks held parts after gateway errors and resends only the missing part', async () => {
    const r = await rig()
    const forward = r.cloud.fetch
    const calls: string[] = []
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      const route = new URL(url).pathname.replace('/import/v1', '')
      const first = !calls.includes(route)
      calls.push(route)
      if (first && route === '/parts/0') {
        return Response.json({ error: 'bad_gateway' }, { status: 502 })
      }
      if (first && route === '/parts/2') {
        return Response.json({ error: 'unavailable' }, { status: 503 })
      }
      const response = await forward(url, init)
      if (first && route === '/parts/1') {
        return Response.json({ error: 'bad_gateway', message: 'Lost reply' }, { status: 502 })
      }
      return response
    })

    const outcome = await r.service().transfer(r.input, allow)
    expect(outcome).toMatchObject({ ok: true, state: 'committed' })
    // Order across parts is free. Each unanswered PUT checks status before replay.
    for (const route of ['/parts/0', '/parts/2']) {
      expect(calls.filter((call) => call === route)).toHaveLength(2)
      expect(calls.slice(calls.indexOf(route), calls.lastIndexOf(route))).toContain('/status')
    }
    expect(calls.filter((call) => call === '/parts/1')).toHaveLength(1)
    expectMoved(r)
    await expectArrived(r)
  })

  it('aborts on a part a front refuses for its size, once, and runs cleanup after the fence (POD-9044)', async () => {
    const r = await rig({ frontLimit: PART / 2 })
    // The machine child writes the same file through a second connection. A normal write on
    // that connection starts with BEGIN IMMEDIATE, which cannot lift its own query_only fence.
    const path = join(root, 'source.db')
    const owner = await SessionStore.open(path, { id: SOURCE }, { workspace: WS })
    opened.push(owner)
    const child = await SessionStore.open(
      path,
      { id: SOURCE },
      {
        workspace: WS,
        secondWriter: true,
        migrateAtBoot: false,
      },
    )
    opened.push(child)
    r.source.store = child
    const store = transferStoreOf(child, owner)
    const operation: PersistedOperation = {
      id: 'refused-upload',
      kind: 'server-move',
      exclusionGroup: 'lifecycle',
      state: 'running',
      createdAt: 1000,
      updatedAt: 1000,
      steps: [],
    }
    await child.operations.insert(operation)
    r.fence.mockImplementation(async () => {
      await store.beginTransferFence()
      await expect(child.operations.update(operation)).rejects.toThrow()
    })
    r.releaseFence.mockImplementation(() => store.endTransferFence())
    r.fleet.handoff.cancelClientRelocations = vi.fn(async () => {
      await child.operations.update(operation)
    })
    const outcome = await r.service().transfer(r.input, allow, { operationId: operation.id })
    expect(outcome).toMatchObject({ ok: false, state: 'aborted', cleanup: { result: 'cleaned' } })
    expect(outcome.error?.message).toContain('HTTP 413')
    // Whichever part the front refuses first, no PUT is repeated.
    const puts = r.cloud.calls.filter((call) => call.startsWith('PUT /parts/'))
    expect(puts.length).toBeGreaterThan(0)
    expect(new Set(puts).size).toBe(puts.length)
    expect(r.fleet.handoff.cancelClientRelocations).toHaveBeenCalledOnce()
    await child.operations.update({ ...operation, state: 'failed', finishedAt: 2000 })
    await child.operations.sweepRetention(operation.kind)
    expect((await owner.operations.get(operation.id))?.state).toBe('failed')
    const entry = new TransferJournal(join(root, '.server-transfer')).read()
    expect(entry).toMatchObject({ state: 'aborted', cleanup: { result: 'cleaned' } })
    const spool = join(root, '.server-transfer', 'snapshots', operation.id, 'package')
    expect(entry?.record.packageDir).toBe(spool)
    await expect(readdir(spool)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(owner.database.transferFenceActive).toBe(false)
    expect(r.source.store.database.transferFenceActive).toBe(false)
    expect(r.demoteSource).not.toHaveBeenCalled()
  })
})

describe('a hosted move whose operation ends before the seal (POD-9201)', () => {
  const journalOf = () => new TransferJournal(join(root, '.server-transfer')).read()

  /** Which machines hold their reports: probed, and neither resumed nor told the new address. */
  function heldBy(r: Rig): Set<MachineId> {
    const held = new Set<MachineId>()
    const { probeMachine, resumeMachine, commitMachine } = r.fleet.handoff
    r.fleet.handoff.probeMachine = async (request, machineId) => {
      const answer = await probeMachine(request, machineId)
      if (answer.ok) held.add(machineId)
      return answer
    }
    r.fleet.handoff.resumeMachine = async (transferId, machineId) => {
      held.delete(machineId)
      return await resumeMachine(transferId, machineId)
    }
    r.fleet.handoff.commitMachine = async (request, machineId) => {
      held.delete(machineId)
      return await commitMachine(request, machineId)
    }
    return held
  }

  async function expectNextMoveRuns(
    r: Rig,
    move: ReturnType<typeof moveOperation>,
    held: ReadonlySet<MachineId>,
  ) {
    await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'), { timeout: 10_000 })
    expect([...held]).toEqual([])
    expect(r.mirror.resume).toHaveBeenCalled()
    await move.start('op-2')
    await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
    expect(journalOf()?.record.operationId).toBe('op-2')
  }

  it('a cancel past the last check ends the import there, and a new move can start', async () => {
    const r = await rig()
    const held = heldBy(r)
    let reached!: () => void
    const probed = new Promise<void>((resolve) => {
      reached = resolve
    })
    let landed!: () => void
    const canceling = new Promise<void>((resolve) => {
      landed = resolve
    })
    const probe = r.fleet.handoff.probeMachine
    let first = true
    r.fleet.handoff.probeMachine = async (request, machineId) => {
      if (first) {
        first = false
        reached()
        await canceling
      }
      return await probe(request, machineId)
    }
    const move = moveOperation(r.service(), r.input, {
      onChanged: async (operation) => {
        if (operation.id !== 'op-1') return
        if (!operation.steps?.some((step) => step.detail === 'canceling')) return
        await probed
        setTimeout(landed, 20)
      },
    })
    let cancel: ReturnType<typeof move.engine.cancel> | undefined
    const forward = r.cloud.fetch
    vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
      if (init.method === 'PUT') cancel ??= move.engine.cancel('op-1')
      return await forward(url, init)
    })
    try {
      await move.start('op-1')
      await vi.waitFor(() => expect(cancel).toBeDefined(), { timeout: 10_000 })
      expect(await within(cancel as NonNullable<typeof cancel>, 'the cancel')).toMatchObject({
        canceled: true,
        operation: { state: 'canceled', details: { cleanup: { status: 'complete' } } },
      })
      expect(journalOf()).toMatchObject({
        state: 'aborted',
        error: { message: 'server move canceled' },
      })
      expect(r.fence).not.toHaveBeenCalled()
      // An explicit cancel spends the grant and removes the staged transcripts.
      expect(r.cloud.calls).toContain('POST /abort')
      expectAborted(r, { grantKept: false })
      // Podium Cloud gives the next move a grant of its own; the fake knows one spelling.
      r.cloud.state = 'waiting'
      r.cloud.grantKnown = true
      await r.credentials.holdGrant(GRANT)
      await expectNextMoveRuns(r, move, held)
    } finally {
      move.close()
    }
  }, 60_000)

  it('a failed operation aborts the move and keeps the waiting grant for a retry', async () => {
    const r = await rig()
    const held = heldBy(r)
    let refuse = true
    const move = moveOperation(r.service(), r.input, {
      store: (store) => {
        const update = store.update.bind(store)
        store.update = async (operation) => {
          if (refuse && operation.details?._handoff) throw new Error('database is locked')
          await update(operation)
        }
        return store
      },
    })
    try {
      await move.start('op-1')
      expect(await within(move.ended('op-1'), 'the failed operation', 20_000)).toMatchObject({
        state: 'failed',
        error: { code: 'step-threw' },
      })
      refuse = false
      await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'), { timeout: 10_000 })
      expect(r.cloud.calls).not.toContain('POST /abort')
      expectAborted(r, { grantKept: true })
      await expectNextMoveRuns(r, move, held)
    } finally {
      move.close()
    }
  }, 60_000)

  describe('that a restart interrupted before the fence', () => {
    async function interruptedAt(point: 'step:stage' | 'step:probe', r: Rig) {
      let reached!: () => void
      const there = new Promise<void>((resolve) => {
        reached = resolve
      })
      const service = r.service()
      const move = moveOperation(service, r.input)
      await move.start('op-1', {
        crash: async (at) => {
          if (at !== point) return
          await closeDeadLock(service)
          reached()
          await new Promise<void>(() => {})
        },
      })
      await within(there, point, 20_000)
      await new Promise((resolve) => setTimeout(resolve, 50))
      move.engine.stop()
      // The file names this very process here, which a dead server's never does.
      await rm(join(root, '.server-transfer', 'source.lock'), { force: true })
      return move
    }

    it.each([
      ['during the copy', 'step:stage'],
      ['after the validation', 'step:probe'],
    ] as const)(
      'goes on %s with the grant it kept, and ends moved',
      async (_when, point) => {
        const r = await rig()
        const before = await interruptedAt(point, r)
        const after = moveOperation(r.service(), r.input, { after: before })
        const interrupted = await after.adopt({ hostMachineId: SOURCE, linked: new Set([SOURCE]) })
        try {
          expect(after.engine.isAdoptionDeferred('op-1')).toBe(true)
          interrupted.start()
          await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
          expect(journalOf()?.record.operationId).toBe('op-1')
          expectMoved(r)
        } finally {
          interrupted.stop()
          after.close()
        }
      },
      60_000,
    )

    it('goes on when its server stopped in the middle of the copy, whatever fails meanwhile', async () => {
      const r = await rig()
      const before = moveOperation(r.service(), r.input)
      const forward = r.cloud.fetch
      let stopped = false
      const cloud = vi.spyOn(r.cloud, 'fetch').mockImplementation(async (url, init) => {
        if (!stopped && init.method === 'PUT') {
          stopped = true
          before.engine.stop()
        }
        // The process is on its way out: its files and its database are closing.
        if (stopped) throw new Error('the database is closed')
        return await forward(url, init)
      })
      await before.start('op-1')
      const lock = join(root, '.server-transfer', 'source.lock')
      await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 10_000 })
      await vi.waitFor(() => expect(existsSync(lock)).toBe(false), { timeout: 10_000 })
      expect(journalOf()?.state).toBe('preparing')
      expect((await before.operation('op-1'))?.state).toBe('running')
      expect(r.credentials.holdsGrant(r.grantSha256)).toBe(true)
      cloud.mockImplementation(forward)

      const after = moveOperation(r.service(), r.input, { after: before })
      const interrupted = await after.adopt({ hostMachineId: SOURCE, linked: new Set([SOURCE]) })
      try {
        interrupted.start()
        await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
        expectMoved(r)
      } finally {
        interrupted.stop()
        after.close()
      }
    }, 60_000)

    it.each([
      ['while it asks the machines', 'step:probe'],
      ['after they were asked', 'step:final-stage'],
    ] as const)(
      'stops, and leaves no machine behind, when every link closes %s',
      async (_when, at) => {
        const r = await rig()
        const held = heldBy(r)
        const move = moveOperation(r.service(), r.input)
        const links = [...r.fleet.linked]
        try {
          await move.start('op-1', {
            // An orderly stop: the links close first, the move hears of the stop seconds later.
            crash: async (point) => {
              if (point === at) r.fleet.linked.clear()
            },
          })
          expect(await within(move.ended('op-1'), 'the failed operation', 20_000)).toMatchObject({
            state: 'failed',
            error: {
              code: 'source-unhealthy',
              message: expect.stringContaining('Nothing was moved; start the move again'),
            },
          })
          await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'))
          expect(r.cloud.imported).toBe(false)
          expect(r.demoteSource).not.toHaveBeenCalled()
          expect(r.source.store.database.transferFenceActive).toBe(false)
          for (const id of links) r.fleet.linked.add(id)
          if (at === 'step:probe') await expectNextMoveRuns(r, move, held)
        } finally {
          move.close()
        }
      },
      60_000,
    )

    it('waits for the link to its own machine, and goes on when it returns', async () => {
      const r = await rig()
      const move = moveOperation(r.service(), r.input)
      try {
        await move.start('op-1', {
          crash: async (point) => {
            if (point !== 'step:probe') return
            r.fleet.linked.delete(SOURCE)
            setTimeout(() => r.fleet.linked.add(SOURCE), 400)
          },
        })
        await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
        expectMoved(r)
      } finally {
        move.close()
      }
    }, 60_000)

    it('a cancel ends that wait at once', async () => {
      const r = await rig()
      const service = r.service()
      // Longer than the test allows: only the cancel can end the wait.
      ;(service as unknown as { deps: ServerTransferDeps }).deps.ownLinkWaitMs = 120_000
      r.fleet.linked.delete(SOURCE)
      let canceled = false
      const outcome = service.transfer(r.input, allow, {
        ended: () => (canceled ? 'canceled' : undefined),
      })
      await vi.waitFor(() => expect(journalOf()?.record.step).toBe('probe'), { timeout: 20_000 })
      canceled = true
      expect(await within(outcome, 'the canceled move')).toMatchObject({
        state: 'aborted',
        error: { message: 'server move canceled' },
      })
      expect(r.fleet.probes).toEqual([])
      expectAborted(r, { grantKept: false })
    }, 60_000)

    it('a stop ends that wait at once, and the next start goes on with the move', async () => {
      const r = await rig()
      const service = r.service()
      ;(service as unknown as { deps: ServerTransferDeps }).deps.ownLinkWaitMs = 120_000
      const before = moveOperation(service, r.input)
      r.fleet.linked.delete(SOURCE)
      await before.start('op-1')
      await vi.waitFor(() => expect(journalOf()?.record.step).toBe('probe'), { timeout: 20_000 })
      before.engine.stop()
      const lock = join(root, '.server-transfer', 'source.lock')
      await vi.waitFor(() => expect(existsSync(lock)).toBe(false), { timeout: 10_000 })
      // Nothing was asked of a machine yet; the copy and the grant stay for the next start.
      expect(r.fleet.probes).toEqual([])
      expect(journalOf()?.state).toBe('validated')
      expect(r.credentials.holdsGrant(r.grantSha256)).toBe(true)

      r.fleet.linked.add(SOURCE)
      const after = moveOperation(r.service(), r.input, { after: before })
      const interrupted = await after.adopt({ hostMachineId: SOURCE, linked: new Set([SOURCE]) })
      try {
        interrupted.start()
        await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
        expectMoved(r)
      } finally {
        interrupted.stop()
        after.close()
      }
    }, 60_000)

    it('ends as failed with the reason when its grant is gone', async () => {
      const r = await rig()
      const held = heldBy(r)
      const before = await interruptedAt('step:probe', r)
      r.credentials.dropGrant(r.grantSha256)
      const after = moveOperation(r.service(), r.input, { after: before })
      const interrupted = await after.adopt({ hostMachineId: SOURCE, linked: new Set([SOURCE]) })
      try {
        interrupted.start()
        expect(await within(after.ended('op-1'), 'the failed operation', 20_000)).toMatchObject({
          state: 'failed',
          error: { code: 'grant-refused', message: expect.stringContaining('paste it again') },
        })
        await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'))
        await r.credentials.holdGrant(GRANT)
        await expectNextMoveRuns(r, after, held)
      } finally {
        interrupted.stop()
        after.close()
      }
    }, 60_000)
  })
})
