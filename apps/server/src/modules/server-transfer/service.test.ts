import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asIssueId,
  asMachineId,
  asWorkspaceId,
  type MachineId,
  type MachineWire,
} from '@podium/model'
import { SERVER_MOVE_CAPABILITY, wireSchemaDigest } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { verifyMoveStatement } from '@podium/runtime/move-statement'
import {
  mintUpdateSigningKey,
  signMoveStatement,
  signUpdateKeyRotation,
} from '@podium/runtime/update-signing-key'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyLocalRefreshStore } from '../../test-support/local-refresh'
import {
  closeDeadLock,
  manualClock,
  moveOperation,
  within,
} from '../../test-support/move-operation'
import { openTestStore } from '../../test-support/open-test-store'
import { type MachinesDeps, MachinesService } from '../machines/service'
import { type PackageManifest, sha256Hex } from '../workspace-package/format'
import type { PackageWriter } from '../workspace-package/package-io'
import { assertWritableServerBoot, TransferJournal } from './journal'
import { serverMoveLegs } from './legs'
import { machineMoveState } from './machine-state'
import { SERVER_MOVE_RECOVERY_ACTION, serverMoveOperationKind } from './operation'
import { ServerTransferService } from './service'
import {
  SERVER_MOVE_STEPS,
  SERVER_TRANSFER_CONFIRMATION,
  type ServerEndpointHandoff,
  type ServerMoveStep,
  type ServerTransferManifest,
  type ServerTransferRpc,
} from './types'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'podium-server-transfer-'))
  await mkdir(join(root, 'transcripts'))
})

/** The candidate's feed: an import starts a new one, never the source's (ADR 13). */
const CANDIDATE_FEED = { feedId: 'feed-candidate', feedEpoch: 'epoch-candidate' }

/**
 * A synthetic workspace package (POD-9043): what the exporter writes, without a database. Its
 * first part holds `content` as it is when the export runs; a part of no bytes and one larger
 * than a chunk are there so the stream skips the one and splits the other.
 */
function fakePackage(order?: string[]) {
  const state = { content: 'rows-v1', parts: [] as Buffer[], manifest: Buffer.alloc(0) }
  const files = new MemoryBlobStorage().forWorkspace(asWorkspaceId('local'))
  const machinePackage = {
    schemaLevel: () => 'level-1/schema-1',
    files,
    sourceAvailableBytes: () => 2_000_000_000,
    validatePollMs: 0,
    promotePollMs: 0,
    exportPackage: async (writer: PackageWriter) => {
      order?.push('export')
      const parts = [Buffer.from(state.content), Buffer.alloc(0), Buffer.alloc(700_000, 7)]
      const manifest = {
        workspaceId: 'local',
        parts: parts.map((body, index) => {
          const entry = { index, bytes: body.length, sha256: sha256Hex(body) }
          return index === 0
            ? { ...entry, kind: 'rows' as const }
            : {
                ...entry,
                kind: 'file' as const,
                key: blobKey(`artifacts/f${index}`),
                class: 'artifact' as const,
                offset: 0,
                size: body.length,
                fileSha256: entry.sha256,
              }
        }),
      }
      for (const part of manifest.parts) {
        const body = parts[part.index] as Buffer
        if (part.kind === 'rows') await writer.writePart(part.index, body)
        else await files.put(part.key, body)
      }
      const bytes = Buffer.from(JSON.stringify(manifest))
      await writer.writeManifest(bytes)
      state.parts = parts
      state.manifest = bytes
      return {
        manifest: manifest as unknown as PackageManifest,
        digest: createHash('sha256').update(bytes).digest('hex'),
      }
    },
  }
  return { state, machinePackage }
}

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function fakeRpc(
  options: {
    onFirstChunk?: () => Promise<void>
    validateOk?: boolean
    /** How many validate requests answer `importing` before the proof. */
    importing?: number
    promote?: 'ok' | 'throw' | 'throw-once' | 'throw-before-once'
    /** What the first promotes answer, before the switch succeeds. */
    promoteFirst?: Awaited<ReturnType<ServerTransferRpc['serverTransferPromote']>>[]
    acknowledge?: 'ok' | 'throw' | 'never'
    onAcknowledge?: () => void | Promise<void>
  } = {},
) {
  const operations: string[] = []
  const manifests = new Map<string, ServerTransferManifest>()
  const chunks = new Map<string, Map<string, Buffer>>()
  let importing = options.importing ?? 0
  const endpoints = new Map<string, { publicUrl: string; port: number }>()
  let firstChunk = true
  let promotion:
    | {
        transferId: string
        targetMachineId: string
        publicUrl: string
        bindHost: '127.0.0.1' | '0.0.0.0'
        port: number
      }
    | undefined
  let promoteReplyLost = false
  const rpc: ServerTransferRpc = {
    serverTransferPrepare: vi.fn(async (input, targetMachineId) => {
      operations.push(`prepare:${input.transferId}`)
      manifests.set(input.transferId, input.manifest)
      endpoints.set(input.transferId, { publicUrl: input.publicUrl, port: input.port })
      chunks.set(input.transferId, new Map())
      return {
        ok: true as const,
        state: 'prepared' as const,
        manifestDigest: input.manifest.digest,
        targetMachineId,
        targetCapability: 'server-only' as const,
        buildVersion: 'test',
        wireSchemaDigest: 'wire-1',
        receivedBytes: 0,
        space: { availableBytes: 2_000_000_000, requiredBytes: 1, sufficient: true },
      }
    }),
    serverTransferChunk: vi.fn(async (input) => {
      operations.push(`chunk:${input.transferId}:${input.part}`)
      const byPart = chunks.get(input.transferId)
      if (!byPart) throw new Error('chunk before prepare')
      const previous = byPart.get(String(input.part)) ?? Buffer.alloc(0)
      expect(input.offset).toBe(previous.length)
      byPart.set(String(input.part), Buffer.concat([previous, input.data]))
      if (firstChunk && options.onFirstChunk) {
        firstChunk = false
        await options.onFirstChunk()
      }
      return {
        ok: true as const,
        state: 'staging' as const,
        manifestDigest: input.manifestDigest,
        part: input.part,
        offset: input.offset,
        receivedBytes: input.data.length,
      }
    }),
    serverTransferValidate: vi.fn(async (input, targetMachineId) => {
      operations.push(`validate:${input.transferId}`)
      const manifest = manifests.get(input.transferId)
      if (!manifest || options.validateOk === false) {
        return {
          ok: false as const,
          state: 'staging' as const,
          error: { code: 'digest-mismatch', detail: 'candidate validation failed' },
        }
      }
      if (importing > 0) {
        importing -= 1
        return { ok: true as const, state: 'importing' as const }
      }
      return {
        ok: true as const,
        state: 'validated' as const,
        proof: {
          operationId: manifest.operationId,
          transferId: input.transferId,
          manifestDigest: input.manifestDigest,
          targetMachineId,
          ...CANDIDATE_FEED,
          schemaVersion: 'schema-1',
          buildVersion: 'test',
        },
      }
    }),
    serverTransferPromote: vi.fn(async (input, targetMachineId) => {
      operations.push(`promote:${input.transferId}`)
      const early = options.promoteFirst?.shift()
      if (early) return early
      if (options.promote === 'throw') throw new Error('promotion reply lost')
      if (options.promote === 'throw-before-once' && !promoteReplyLost) {
        promoteReplyLost = true
        throw new Error('promotion request dropped')
      }
      const manifest = manifests.get(input.transferId)
      if (!manifest) throw new Error('promotion before prepare')
      promotion = {
        transferId: input.transferId,
        targetMachineId,
        publicUrl: input.publicUrl,
        bindHost: input.bindHost,
        port: input.port,
      }
      if (options.promote === 'throw-once' && !promoteReplyLost) {
        promoteReplyLost = true
        throw new Error('promotion reply lost')
      }
      return {
        ok: true as const,
        state: 'promoted' as const,
        proof: {
          operationId: manifest.operationId,
          transferId: input.transferId,
          manifestDigest: input.manifestDigest,
          targetMachineId,
          ...CANDIDATE_FEED,
          schemaVersion: 'schema-1',
          buildVersion: 'test',
          health: 'serving' as const,
          publicUrl: input.publicUrl,
          bindHost: input.bindHost,
          port: input.port,
        },
      }
    }),
    serverTransferAcknowledge: vi.fn(async (input) => {
      operations.push(`acknowledge:${input.transferId}`)
      await options.onAcknowledge?.()
      if (options.acknowledge === 'never') await new Promise<never>(() => {})
      if (options.acknowledge === 'throw') throw new Error('acknowledgement reply lost')
      return {
        ok: true as const,
        state: 'promoted' as const,
        transferId: input.transferId,
        manifestDigest: input.manifestDigest,
        acknowledged: true as const,
      }
    }),
    serverTransferAbort: vi.fn(async (input) => {
      operations.push(`abort:${input.transferId}`)
      return {
        ok: true as const,
        state: 'aborted' as const,
        transferId: input.transferId,
        manifestDigest: input.manifestDigest,
        cleanup: 'cleaned' as const,
      }
    }),
    inspectServerTransfer: vi.fn(async (statusInput) => {
      if (statusInput.transferId === undefined) {
        // The preflight: the target's free space for the bytes asked.
        return {
          ok: true as const,
          state: 'idle' as const,
          sourceConnected: true,
          space: {
            availableBytes: 2_000_000_000,
            requiredBytes: statusInput.requiredBytes ?? 0,
            sufficient: true,
          },
        }
      }
      const manifest = manifests.get(statusInput.transferId)
      if (!manifest) {
        return {
          ok: false as const,
          state: 'uncertain' as const,
          error: { code: 'unknown', detail: 'no proof' },
        }
      }
      if (!promotion || promotion.transferId !== statusInput.transferId) {
        return {
          ok: true as const,
          state: 'validated' as const,
          transferId: statusInput.transferId,
          manifestDigest: manifest.digest,
          publicUrl: endpoints.get(manifest.transferId)!.publicUrl,
          port: endpoints.get(manifest.transferId)!.port,
          sourceConnected: true,
        }
      }
      return {
        ok: true as const,
        state: 'promoted' as const,
        transferId: promotion.transferId,
        manifestDigest: manifest.digest,
        proof: {
          operationId: manifest.operationId,
          transferId: promotion.transferId,
          manifestDigest: manifest.digest,
          targetMachineId: promotion.targetMachineId,
          ...CANDIDATE_FEED,
          schemaVersion: 'schema-1',
          buildVersion: 'test',
          health: 'serving' as const,
          publicUrl: promotion.publicUrl,
          bindHost: promotion.bindHost,
          port: promotion.port,
        },
        sourceConnected: true,
      }
    }),
  }
  return { rpc, operations, manifests, chunks }
}

function makeService(
  rpc: ServerTransferRpc,
  overrides: Partial<ConstructorParameters<typeof ServerTransferService>[0]> = {},
) {
  let counter = 0
  const deps = {
    stateRoot: root,
    sourceInstanceId: 'instance-1',
    hostMachine: { id: asMachineId('source-1') },
    sourceApplicationVersion: 'test',
    sourceSchemaVersion: async () => 'schema-1',
    sourceWireSchemaDigest: 'wire-1',
    rpc,
    targetState: () => ({ exists: true, online: true, capable: true, runsDaemon: true }),
    localPromotedTransfer: () => undefined,
    sourceHealthy: vi.fn(async () => undefined),
    checkpoint: vi.fn(async () => undefined),
    machinePackage: fakePackage().machinePackage,
    fence: vi.fn(),
    releaseFence: vi.fn(),
    demoteSource: vi.fn(),
    uuid: () => `transfer-${++counter}`,
    ...overrides,
  }
  return new ServerTransferService({
    // SETUP ONLY (POD-3257): the batched resolver defaults to whichever
    // single-machine stub is in effect, so a test that overrides `targetState`
    // still controls both paths and no case had to be respelled.
    targetStateResolver: () => deps.targetState,
    ...deps,
  })
}

const TARGET = asMachineId('target-1')
const input = {
  target: { kind: 'machine' as const, machineId: TARGET },
  publicUrl: 'https://podium.example.com',
  bindHost: '0.0.0.0' as const,
  confirmation: SERVER_TRANSFER_CONFIRMATION,
}
const allow = { reauthorize: vi.fn() }

describe('ServerTransferService final-fence flow', () => {
  it('exports the package only once fenced and streams all of it: manifest, then every part', async () => {
    const fake = fakeRpc({ importing: 2 })
    const order: string[] = []
    const pkg = fakePackage(order)
    const fence = vi.fn(() => {
      order.push('fence')
    })
    const service = makeService(fake.rpc, { fence, machinePackage: pkg.machinePackage })

    const result = await service.transfer(input, {
      reauthorize: (phase) => {
        // The source still changes while the reservation is staged: the package is cut later.
        if (phase === 'stage' && order.length === 0) pkg.state.content = 'rows-v2'
      },
    })

    expect(result).toMatchObject({ ok: true, state: 'committed' })
    expect(service.status()?.record.partsSent).toBe(3)
    expect(order).toEqual(['fence', 'export'])
    // The reservation carries no package and gives way to the package's stage.
    const prepared = vi.mocked(fake.rpc.serverTransferPrepare).mock.calls.map(([p]) => p.manifest)
    expect(prepared).toHaveLength(2)
    expect(prepared[0]?.package).toBeNull()
    expect(prepared[1]?.package).toMatchObject({
      digest: createHash('sha256').update(pkg.state.manifest).digest('hex'),
      manifestBytes: pkg.state.manifest.length,
      parts: 3,
      partBytes: 'rows-v2'.length + 700_000,
      workspaceId: 'local',
    })
    expect(fake.rpc.serverTransferAbort).toHaveBeenCalledWith(
      expect.objectContaining({ transferId: prepared[0]?.transferId }),
      TARGET,
    )
    // Every byte arrived once and in order; the empty part was not sent.
    const streamed = fake.chunks.get(result.transferId)
    expect(streamed?.get('manifest')).toEqual(pkg.state.manifest)
    expect(streamed?.get('0')?.toString()).toBe('rows-v2')
    expect(streamed?.has('1')).toBe(false)
    expect(streamed?.get('2')).toEqual(pkg.state.parts[2])
    expect(
      fake.operations.filter((operation) => operation === `chunk:${result.transferId}:2`),
    ).toHaveLength(2)
    // The import was asked about until its candidate was proven.
    expect(fake.rpc.serverTransferValidate).toHaveBeenCalledTimes(3)
    // Nothing of the old file copy: no database file was read or sent.
    expect(fake.operations.some((operation) => operation.includes('podium.db'))).toBe(false)
  })

  it('resumes inside a file part by verifying its source range and sending only the tail', async () => {
    const fake = fakeRpc()
    const pkg = fakePackage()
    const get = vi.spyOn(pkg.machinePackage.files, 'get')
    const prepare = fake.rpc.serverTransferPrepare
    const offset = 123
    fake.rpc.serverTransferPrepare = async (request, machineId) => {
      const answer = await prepare(request, machineId)
      if (!answer.ok || !request.manifest.package) return answer
      const [rows, , file] = pkg.state.parts
      if (!rows || !file) throw new Error('missing test parts')
      fake.chunks.get(request.transferId)?.set('2', file.subarray(0, offset))
      return { ...answer, receivedBytes: pkg.state.manifest.length + rows.length + offset }
    }
    const service = makeService(fake.rpc, { machinePackage: pkg.machinePackage })
    const result = await service.transfer(input, allow)
    expect(result.state).toBe('committed')
    expect(get).toHaveBeenCalledWith('artifacts/f2', { offset: 0, length: 700_000 })
    const calls = vi.mocked(fake.rpc.serverTransferChunk).mock.calls
    expect(calls[0]?.[0]).toMatchObject({ part: 2, offset })
    expect(fake.chunks.get(result.transferId)?.get('2')).toEqual(pkg.state.parts[2])
  })

  it('refuses in preflight when the target lacks the room, naming both figures', async () => {
    const fake = fakeRpc()
    const fence = vi.fn()
    fake.rpc.inspectServerTransfer = vi.fn(async (request) => ({
      ok: true as const,
      state: 'idle' as const,
      sourceConnected: true,
      space: {
        availableBytes: 1_000,
        requiredBytes: request.requiredBytes ?? 0,
        sufficient: false,
      },
    }))
    const service = makeService(fake.rpc, { fence })

    await expect(service.transfer(input, allow)).rejects.toMatchObject({
      code: 'disk-full',
      message: expect.stringMatching(/1000 bytes free.*needs \d+/),
    })
    expect(fake.rpc.serverTransferPrepare).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
  })

  describe('what a preflight says of a machine that is not ready for a move (POD-9201)', () => {
    const SOURCE = asMachineId('source-1')
    /** A machine as the server lists it. */
    const row = (id: MachineId, over: Partial<MachineWire> = {}): MachineWire => ({
      id,
      name: id === TARGET ? 'Target box' : 'Old server',
      hostname: id,
      online: true,
      lastSeenAt: '2026-12-23T00:00:00.000Z',
      serviceAssignment: { server: id !== TARGET, agentExecution: true },
      wireSchemaDigest: wireSchemaDigest(),
      deliveryCaps: [SERVER_MOVE_CAPABILITY],
      serverMoveEligibility: { eligible: true },
      ...over,
    })
    const links = (daemon: boolean, supervisor: boolean): Partial<MachineWire> => ({
      online: daemon || supervisor,
      availability: { epoch: 'epoch-1', server: false, daemon, supervisor },
    })
    const oldVersion: Partial<MachineWire> = {
      wireSchemaDigest: 'another-build',
      serverMoveEligibility: { eligible: false, reason: 'unsupported' },
    }
    const NOT_YET =
      /^the machine (Target box|Old server) is not connected yet\. Nothing was moved; try again in a moment\.$/

    const cases: readonly {
      what: string
      over: Partial<MachineWire>
      /** Its daemon's link here; the list's `online` also counts its supervisor's. */
      linked: boolean
      /** What is said when it is the target, and when it is this server's own; null: it moves. */
      target: RegExp | null
      source: RegExp | null
    }[] = [
      {
        what: 'no link',
        over: links(false, false),
        linked: false,
        target: NOT_YET,
        source: NOT_YET,
      },
      {
        what: 'no link, and an old version on record',
        over: { ...links(false, false), ...oldVersion },
        linked: false,
        target: NOT_YET,
        source: NOT_YET,
      },
      {
        what: 'its supervisor link only',
        over: links(false, true),
        linked: false,
        target: NOT_YET,
        source: NOT_YET,
      },
      {
        // Pending for as long as the machine is newer than its server: no reason to refuse.
        what: 'a daemon link whose sessions still recover',
        over: {
          ...links(true, true),
          daemonReadiness: { state: 'recovering', reason: 'x', quarantinedBindings: 0 },
        },
        linked: true,
        target: null,
        source: null,
      },
      {
        what: 'an old version',
        over: { ...links(true, true), ...oldVersion },
        linked: true,
        target: /does not support server transfer/,
        source: /same Podium version/,
      },
      {
        what: 'no move capability',
        over: {
          ...links(true, true),
          deliveryCaps: [],
          serverMoveEligibility: { eligible: false, reason: 'unsupported' },
        },
        linked: true,
        target: /does not support server transfer/,
        source: /same Podium version/,
      },
      {
        what: 'a role that runs no daemon',
        over: { ...links(false, true), serviceAssignment: { server: true, agentExecution: false } },
        linked: false,
        target: /runs no Podium daemon/,
        source: /runs no Podium daemon/,
      },
    ]
    it.each(
      cases.flatMap((entry) => [
        { ...entry, subject: TARGET, who: 'the target', said: entry.target },
        { ...entry, subject: SOURCE, who: "this server's own machine", said: entry.source },
      ]),
    )('$who with $what', async ({ over, linked, subject, said }) => {
      const fake = fakeRpc()
      const rows = new Map(
        [TARGET, SOURCE].map((id) => [id, row(id, id === subject ? over : {})] as const),
      )
      const own = rows.get(SOURCE)
      const service = makeService(fake.rpc, {
        targetState: (id) => machineMoveState(rows.get(id), id === subject ? linked : true),
        sourceCapable: async () =>
          own?.wireSchemaDigest === wireSchemaDigest() &&
          own.deliveryCaps?.includes(SERVER_MOVE_CAPABILITY) === true,
      })
      const move = service.transfer(input, allow)
      if (said === null) {
        expect((await move).state).toBe('committed')
        return
      }
      await expect(move).rejects.toMatchObject({ message: expect.stringMatching(said) })
      expect(fake.rpc.serverTransferPrepare).not.toHaveBeenCalled()
    })
  })

  it('refuses in preflight when the source lacks the room for the package', async () => {
    const fake = fakeRpc()
    const service = makeService(fake.rpc, {
      machinePackage: { ...fakePackage().machinePackage, sourceAvailableBytes: () => 10 },
    })

    await expect(service.transfer(input, allow)).rejects.toMatchObject({
      code: 'disk-full',
      message: expect.stringContaining('10 bytes free'),
    })
    expect(fake.rpc.serverTransferPrepare).not.toHaveBeenCalled()
  })

  it('reauthorizes every apply phase and safely aborts when commit authorization is revoked', async () => {
    const fake = fakeRpc()
    const releaseFence = vi.fn()
    const phases: string[] = []
    const result = await makeService(fake.rpc, { releaseFence }).transfer(input, {
      reauthorize: (phase) => {
        phases.push(phase)
        if (phase === 'commit') throw new Error('grant revoked')
      },
    })

    expect(result).toMatchObject({ ok: false, state: 'aborted' })
    // The reservation and the package under the fence are each authorized again.
    expect(phases).toEqual(['prepare', 'stage', 'validate', 'fence', 'stage', 'validate', 'commit'])
    expect(releaseFence).toHaveBeenCalledOnce()
    // The reservation gave way to the package's stage; the package's stage is dropped.
    expect(fake.rpc.serverTransferAbort).toHaveBeenCalledTimes(2)
    expect(fake.rpc.serverTransferPromote).not.toHaveBeenCalled()
  })

  it('fails preflight before journal, target mutation, or fencing', async () => {
    const fake = fakeRpc()
    const fence = vi.fn()
    const service = makeService(fake.rpc, {
      fence,
      targetState: (id) => ({
        exists: true,
        online: id !== TARGET,
        capable: true,
        runsDaemon: true,
      }),
    })

    await expect(service.transfer(input, allow)).rejects.toMatchObject({ code: 'target-offline' })
    expect(fake.rpc.serverTransferPrepare).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    await expect(readFile(join(root, '.server-transfer', 'journal.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('is idempotent after commit and does not promote a second time', async () => {
    const fake = fakeRpc()
    const service = makeService(fake.rpc)

    const first = await service.transfer(input, allow)
    const second = await service.transfer(input, allow)

    expect(second).toEqual(first)
    expect(fake.rpc.serverTransferPromote).toHaveBeenCalledOnce()
  })

  it('commits after serving proof when target acknowledgement is cleanup-degraded', async () => {
    const fake = fakeRpc({ acknowledge: 'throw' })
    const demoteSource = vi.fn()
    const service = makeService(fake.rpc, { demoteSource })

    const result = await service.transfer(input, allow)

    expect(result).toMatchObject({
      ok: true,
      state: 'committed',
      cleanup: { result: 'pending', detail: 'acknowledgement reply lost' },
    })
    expect(service.status()).toMatchObject({
      state: 'committed',
      cleanup: { result: 'pending' },
    })
    expect(fake.rpc.serverTransferAcknowledge).toHaveBeenCalledOnce()
    expect(demoteSource).toHaveBeenCalledOnce()
  })

  it('signs where the server went before the commit, for the machines that are offline (POD-9199)', async () => {
    const key = mintUpdateSigningKey()
    const demoteSource = vi.fn()
    const fake = fakeRpc()
    let journaled: unknown
    const service = makeService(fake.rpc, {
      demoteSource,
      updateKey: {
        publicKey: key.publicKey,
        signTo: (to) => signUpdateKeyRotation(key, to),
        signMove: (facts) => signMoveStatement(key, facts),
      },
    })
    await service.transfer(input, allow, {
      crash: (point) => {
        if (point === 'step:promote') journaled = service.status()?.record.moveStatement
      },
    })
    const statement = demoteSource.mock.calls[0]?.[0].statement
    expect(statement).toMatchObject({ kind: 'machine', movedTo: 'https://podium.example.com' })
    expect(verifyMoveStatement(key.publicKey, statement)).toBe(true)
    expect(journaled).toEqual(statement)
  })

  it('commits durably before acknowledging target retirement', async () => {
    let service!: ServerTransferService
    const demoteSource = vi.fn()
    const afterJournalCommitted = vi.fn(() => {
      expect(service.status()?.state).toBe('committed')
    })
    const fake = fakeRpc({
      onAcknowledge: () => {
        expect(demoteSource).toHaveBeenCalledOnce()
        expect(afterJournalCommitted).toHaveBeenCalledOnce()
        expect(service.status()?.state).toBe('committed')
      },
    })
    service = makeService(fake.rpc, { demoteSource, afterJournalCommitted })

    await expect(service.transfer(input, allow)).resolves.toMatchObject({
      ok: true,
      state: 'committed',
    })
    expect(fake.rpc.serverTransferAcknowledge).toHaveBeenCalledOnce()
  })

  it('seals plain-text secrets before the fence, and checkpoints under it before the export', async () => {
    const order: string[] = []
    const fake = fakeRpc()
    const { machinePackage } = fakePackage()
    const service = makeService(fake.rpc, {
      sealSecrets: vi.fn(async () => {
        order.push('seal')
      }),
      fence: vi.fn(() => {
        order.push('fence')
      }),
      checkpoint: vi.fn(async () => {
        order.push('checkpoint')
      }),
      machinePackage: {
        ...machinePackage,
        exportPackage: async (writer) => {
          order.push('export')
          return await machinePackage.exportPackage(writer)
        },
      },
    })
    await expect(service.transfer(input, allow)).resolves.toMatchObject({ state: 'committed' })
    // POD-7368, condition 2: every writer fenced, then the owner's checkpoint, then the export.
    expect(order).toEqual(['seal', 'fence', 'checkpoint', 'export'])
  })

  it('retires a committed source when target acknowledgement never settles', async () => {
    let service!: ServerTransferService
    const afterCommitted = vi.fn()
    const fake = fakeRpc({
      acknowledge: 'never',
      onAcknowledge: () => {
        expect(service.status()?.state).toBe('committed')
        expect(afterCommitted).not.toHaveBeenCalled()
      },
    })
    service = makeService(fake.rpc, { afterCommitted, acknowledgementTimeoutMs: 0 })

    await expect(service.transfer(input, allow)).resolves.toMatchObject({
      ok: true,
      state: 'committed',
      cleanup: {
        result: 'pending',
        detail: 'target acknowledgement did not settle within 0ms',
      },
    })
    expect(afterCommitted).toHaveBeenCalledOnce()
    expect(service.status()).toMatchObject({
      state: 'committed',
      cleanup: {
        result: 'pending',
        detail: 'target acknowledgement did not settle within 0ms',
      },
    })
    expect(makeService(fake.rpc).status()).toMatchObject({
      state: 'committed',
      cleanup: { result: 'pending' },
    })
  })

  it('retains the target recovery channel when source demotion is not durable', async () => {
    const fake = fakeRpc()
    const service = makeService(fake.rpc, {
      demoteSource: vi.fn(() => {
        throw new Error('source config fsync failed')
      }),
    })

    await expect(service.transfer(input, allow)).resolves.toMatchObject({
      ok: false,
      state: 'commit-uncertain',
    })
    expect(fake.rpc.serverTransferAcknowledge).not.toHaveBeenCalled()
  })

  it('keeps the source fenced and records commit-uncertain after a lost promotion reply', async () => {
    const fake = fakeRpc({ promote: 'throw' })
    const releaseFence = vi.fn()
    const service = makeService(fake.rpc, { releaseFence })

    const result = await service.transfer(input, allow)

    expect(result).toMatchObject({ ok: false, state: 'commit-uncertain' })
    expect(releaseFence).not.toHaveBeenCalled()
    expect(service.status()?.state).toBe('commit-uncertain')
    expect(() => assertWritableServerBoot(root)).toThrow(/refusing writable server boot/)
  })

  it('resolves a lost promotion reply only from a fully bound serving proof', async () => {
    const fake = fakeRpc({ promote: 'throw-once' })
    const demoteSource = vi.fn()
    const afterCommitted = vi.fn()
    const service = makeService(fake.rpc, { demoteSource, afterCommitted })

    const first = await service.transfer(input, allow)
    expect(first.state).toBe('commit-uncertain')
    expect(demoteSource).not.toHaveBeenCalled()

    const second = await service.transfer(input, allow)
    expect(second).toMatchObject({ ok: true, state: 'committed' })
    expect(fake.rpc.serverTransferPromote).toHaveBeenCalledOnce()
    // Once for the preflight (no transfer yet), once for the lost reply's proof.
    const inspections = vi.mocked(fake.rpc.inspectServerTransfer).mock.calls
    expect(inspections.filter(([request]) => request.transferId !== undefined)).toHaveLength(1)
    expect(demoteSource).toHaveBeenCalledOnce()
    expect(service.status()?.state).toBe('committed')
    expect(afterCommitted).toHaveBeenCalledOnce()
  })

  it.each([
    { publicUrl: 'https://podium.example.com', port: 443 },
    { publicUrl: 'https://other.example.test:8443', port: 8443 },
  ])('replays the same idempotent promotion after a dropped request ($publicUrl)', async (endpoint) => {
    const fake = fakeRpc({ promote: 'throw-before-once' })
    const demoteSource = vi.fn()
    const service = makeService(fake.rpc, { demoteSource })

    const replayInput = { ...input, ...endpoint }
    const first = await service.transfer(replayInput, allow)
    expect(first.state).toBe('commit-uncertain')
    expect(demoteSource).not.toHaveBeenCalled()

    const second = await service.transfer(replayInput, allow)
    expect(second).toMatchObject({ ok: true, state: 'committed' })
    expect(fake.rpc.serverTransferPromote).toHaveBeenCalledTimes(2)
    const promoteCalls = vi.mocked(fake.rpc.serverTransferPromote).mock.calls
    expect(promoteCalls[1]?.[0]).toEqual(promoteCalls[0]?.[0])
    expect(demoteSource).toHaveBeenCalledOnce()
  })

  describe('a new server that starts slowly (POD-9224)', () => {
    const starting = (over = {}) => ({
      ok: true as const,
      state: 'promoting' as const,
      serverStart: {
        state: 'starting' as const,
        runningMs: 90_000,
        quietMs: 1_000,
        failedStarts: 0,
        step: 'backfill',
        ...over,
      },
    })
    const unanswered = {
      ok: false as const,
      state: 'uncertain',
      unanswered: true as const,
      error: { code: 'commit-uncertain', detail: 'the link closed' },
    }
    const failed = {
      ok: false as const,
      state: 'promoting',
      error: { code: 'uncertain-commit', detail: 'the port is taken' },
    }

    it('is asked until it serves, also across a lost link, and the move finishes', async () => {
      const facts: (string | undefined)[] = []
      const fake = fakeRpc({
        promoteFirst: [...Array(30).fill(starting()), unanswered, unanswered, starting()],
      })
      const service = makeService(fake.rpc)
      const result = await service.transfer(input, allow, {
        onRecord: async (record) => {
          if (record.newServer?.state !== facts.at(-1)) facts.push(record.newServer?.state)
        },
      })
      expect(result).toMatchObject({ ok: true, state: 'committed' })
      expect(facts.filter(Boolean)).toEqual(['starting', 'unreachable', 'starting'])
      expect(fake.rpc.serverTransferPromote).toHaveBeenCalledTimes(34)
    })

    it('one that failed stops the move, still open, with the reason; a check starts it again', async () => {
      const fake = fakeRpc({ promoteFirst: [starting(), failed] })
      const service = makeService(fake.rpc)
      expect(await service.transfer(input, allow)).toMatchObject({
        state: 'commit-uncertain',
        error: { message: 'the port is taken' },
      })
      expect(service.status()?.record.newServer).toMatchObject({
        state: 'failed',
        error: 'the port is taken',
      })
      await expect(service.check()).resolves.toEqual({ outcome: 'resolved-committed' })
      expect(service.status()?.state).toBe('committed')
    })

    it('a check answers while the new server still starts, and finishes the move later', async () => {
      const promoteFirst = [failed, starting()]
      const fake = fakeRpc({ promoteFirst })
      const machinePackage = { ...fakePackage().machinePackage, promotePollMs: 60 }
      const service = makeService(fake.rpc, { machinePackage })
      await service.transfer(input, allow)
      await expect(service.check(20)).resolves.toEqual({ outcome: 'checking' })
      expect(service.checking).toBe(true)
      expect(service.status()?.record.newServer).toMatchObject({ state: 'starting' })
      await vi.waitFor(() => expect(service.status()?.state).toBe('committed'))
      expect(service.checking).toBe(false)
    })

    it('a new computer that connects while the switch is open is asked by itself', async () => {
      const fake = fakeRpc({ promoteFirst: [failed] })
      const service = makeService(fake.rpc)
      await service.transfer(input, allow)
      await service.machineConnected(asMachineId('another'))
      expect(service.status()?.state).toBe('commit-uncertain')
      await service.machineConnected(TARGET)
      expect(service.status()?.state).toBe('committed')
    })

    it('a check says when the new computer gives no answer', async () => {
      const fake = fakeRpc({ promoteFirst: [failed] })
      const service = makeService(fake.rpc)
      await service.transfer(input, allow)
      vi.mocked(fake.rpc.inspectServerTransfer).mockResolvedValue({
        ok: false,
        state: 'idle',
        error: { code: 'target-unreachable', detail: 'not connected' },
      })
      await expect(service.check()).resolves.toEqual({
        outcome: 'still-uncertain',
        detail: 'not connected',
      })
      expect(service.status()?.record.newServer).toMatchObject({ state: 'unreachable' })
    })
  })

  // An update with a migration can reach the paused source, never the package it cut (POD-9233).
  it.each([
    { switched: 'the new server serves', promote: 'throw-once' as const },
    { switched: 'the new server never got the switch', promote: 'throw-before-once' as const },
  ])('a source updated to a later schema while the move is open finishes it ($switched)', async ({
    promote,
  }) => {
    const target = fakeRpc({ promote })
    expect((await makeService(target.rpc).transfer(input, allow)).state).toBe('commit-uncertain')

    const demoteSource = vi.fn()
    const updated = makeService(target.rpc, {
      demoteSource,
      sourceSchemaVersion: async () => 'schema-2',
      machinePackage: { ...fakePackage().machinePackage, schemaLevel: () => 'level-1/schema-2' },
    })
    expect(await updated.recover()).toEqual({ outcome: 'resolved-committed' })
    expect(demoteSource).toHaveBeenCalledOnce()
  })

  it('refuses a candidate of another schema than its package', async () => {
    const target = fakeRpc()
    const service = makeService(target.rpc, {
      machinePackage: { ...fakePackage().machinePackage, schemaLevel: () => 'level-1/schema-0' },
    })
    expect(await service.transfer(input, allow)).toMatchObject({
      ok: false,
      state: 'aborted',
      error: { message: 'target candidate proof is invalid' },
    })
  })

  it('drops the staged package and lifts the fence when the candidate fails its validation', async () => {
    // The reservation carries nothing to validate; the package is validated under the fence.
    const fake = fakeRpc({ validateOk: false })
    const fence = vi.fn()
    const releaseFence = vi.fn()
    const result = await makeService(fake.rpc, { fence, releaseFence }).transfer(input, allow)

    expect(result).toMatchObject({
      ok: false,
      state: 'aborted',
      cleanup: { result: 'cleaned' },
    })
    expect(fence).toHaveBeenCalledOnce()
    expect(releaseFence).toHaveBeenCalledOnce()
    expect(fake.rpc.serverTransferPromote).not.toHaveBeenCalled()
    // The reservation gave way to the package's stage, and the package's stage is dropped.
    const aborts = vi.mocked(fake.rpc.serverTransferAbort).mock.calls.map(([call]) => call)
    expect(aborts).toHaveLength(2)
    expect(aborts[1]?.transferId).not.toBe(aborts[0]?.transferId)
    expect(aborts[1]?.transferId).toBe(
      vi.mocked(fake.rpc.serverTransferValidate).mock.calls.at(-1)?.[0].transferId,
    )
  })
})

/**
 * `onRecord` USED TO BE TYPED `=> void` (POD-3820).
 *
 * The operation wiring behind it persists the journal record and reports
 * progress through the operations engine — two store writes, both fired with a
 * bare `void` because the hook's return type said there was nothing to wait
 * for. Under the async store executor an unawaited nested transaction JOINS
 * whatever span the transfer is running inside, as a savepoint: the span's next
 * statement addresses a frame with an open child and is refused, and the
 * savepoint dies when the span closes. That is the lock bug (POD-3802).
 *
 * The hook now returns `Promise<void>` and the service hands it to
 * `afterCommit`, which is the honest middle for a PER-CHUNK tick: deferred past
 * the commit and run at the root, so it neither blocks the copy loop nor joins
 * the caller's span. The hook below is production-shaped — it opens a REAL
 * store transaction — which is what a `vi.fn()` stub cannot show.
 */
describe('ServerTransferService under the async store (POD-3820)', () => {
  it('a record hook that opens its own transaction leaves the span it was called in usable', async () => {
    const store = await openTestStore(':memory:')
    try {
      const ticks: number[] = []
      const fake = fakeRpc()
      const service = makeService(fake.rpc)

      let ticksInsideTheSpan = -1

      await store.transact(async () => {
        const result = await service.transfer(input, allow, {
          operationId: 'op-async-store',
          onRecord: async (record) => {
            ticks.push(record.bytesCopied)
            await store.transact(async () => {
              await store.issues.getIssue(asIssueId('iss_transfer'))
            })
          },
        })
        expect(result).toMatchObject({ ok: true, state: 'committed' })
        ticksInsideTheSpan = ticks.length
        // The statement the lock bug died on: the same span, after the progress
        // ticks were registered.
        await store.issues.getIssue(asIssueId('iss_after'))
      })

      // NOT ONE tick ran inside the span. This is the assertion that fails if
      // the hand-off goes back to firing the hook where it stands: a store
      // write that runs there is a savepoint on the caller's frame, and whether
      // it is REFUSED depends on how soon the caller's next statement lands —
      // which is why the production symptom was intermittent and why an
      // end-state assertion alone cannot see this.
      expect(ticksInsideTheSpan).toBe(0)
      // Deferred, not discarded: the ticks ran on the far side of the commit.
      expect(ticks.length).toBeGreaterThan(0)
    } finally {
      await store.close()
    }
  })
})

describe('ServerTransferService vault key hand-over', () => {
  // Obviously fake: a fixed pattern, never a real key.
  const dataKey = Buffer.alloc(32, 0x5a)
  let keyDir: string
  let keyPath: string

  beforeEach(async () => {
    keyDir = await mkdtemp(join(tmpdir(), 'podium-source-vault-key-'))
    keyPath = join(keyDir, 'vault-source.key')
    await writeFile(keyPath, `${Buffer.alloc(32, 0x11).toString('base64')}\n`, { mode: 0o600 })
  })

  afterEach(async () => {
    await rm(keyDir, { recursive: true, force: true })
  })

  const vault = (state: 'ready' | 'empty' | 'locked' = 'ready') => ({
    state: () => state,
    loadedStatus: () => ({ keyPath }),
    exportDataKey: () => (state === 'ready' ? Buffer.from(dataKey) : null),
    // The install vault's key (POD-8454): none here, so the validate carries `null`.
    exportInstallDataKey: () => null,
  })
  const capableTarget = () => ({
    exists: true,
    online: true,
    capable: true,
    runsDaemon: true,
    vaultKeyHandover: true,
  })

  /** The target's import opens what it was given and answers with that key's check value. */
  function handingOver(fake: ReturnType<typeof fakeRpc>, given?: (key: Buffer) => Buffer) {
    const validate = fake.rpc.serverTransferValidate
    const inputs: Parameters<ServerTransferRpc['serverTransferValidate']>[0][] = []
    fake.rpc.serverTransferValidate = vi.fn(async (request, target) => {
      inputs.push(request)
      const reply = await validate(request, target)
      if (!reply.ok || reply.state !== 'validated' || typeof request.vaultDataKey !== 'string') {
        return reply
      }
      const received = Buffer.from(request.vaultDataKey, 'base64')
      return {
        ...reply,
        vaultCheck: vaultCheckValue(given ? given(received) : received, request.transferId),
      }
    })
    return inputs
  }

  /** Files under `dir` holding `key` raw, in hex or in base64. */
  async function filesHolding(dir: string, key: Buffer): Promise<string[]> {
    const needles = [
      key,
      Buffer.from(key.toString('hex')),
      Buffer.from(key.toString('base64')),
      Buffer.from(key.toString('base64url')),
    ]
    const found: string[] = []
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = join(entry.parentPath, entry.name)
      if (needles.some((needle) => readFileSync(path).includes(needle))) found.push(path)
    }
    return found
  }

  it("hands the install vault's data key over with the workspace's (POD-8454)", async () => {
    const fake = fakeRpc()
    const inputs = handingOver(fake)
    const installKey = Buffer.alloc(32, 0x5a)
    const result = await makeService(fake.rpc, {
      vault: { ...vault(), exportInstallDataKey: () => Buffer.from(installKey) },
      targetState: capableTarget,
      targetLinkKind: async () => 'encrypted',
    }).transfer(input, allow)

    expect(result).toMatchObject({ ok: true, state: 'committed' })
    expect(inputs.at(-1)).toMatchObject({
      vaultDataKey: dataKey.toString('base64'),
      installVaultDataKey: installKey.toString('base64'),
      installVaultCheck: vaultCheckValue(installKey, result.transferId),
    })
    expect(await filesHolding(join(root, '.server-transfer'), installKey)).toEqual([])
  })

  it('hands the data key over for the import and deletes its own key file at finalize', async () => {
    const fake = fakeRpc()
    const inputs = handingOver(fake)
    const result = await makeService(fake.rpc, {
      vault: vault(),
      targetState: capableTarget,
      targetLinkKind: async () => 'encrypted',
    }).transfer(input, allow)

    expect(result).toMatchObject({ ok: true, state: 'committed' })
    expect(inputs.at(-1)).toMatchObject({
      vaultDataKey: dataKey.toString('base64'),
      vaultCheck: vaultCheckValue(dataKey, result.transferId),
    })
    expect(existsSync(keyPath)).toBe(false)

    // The journal and the package never held the key; the search does find a canary.
    const canary = Buffer.alloc(32, 0x3c)
    await writeFile(join(root, '.server-transfer', 'canary.txt'), canary.toString('base64'))
    expect(await filesHolding(join(root, '.server-transfer'), canary)).toHaveLength(1)
    expect(await filesHolding(join(root, '.server-transfer'), dataKey)).toEqual([])
  })

  it('refuses a target on a plain connection before anything is copied or staged', async () => {
    const fake = fakeRpc()
    const fence = vi.fn()
    const service = makeService(fake.rpc, {
      fence,
      vault: vault(),
      targetState: capableTarget,
      targetLinkKind: async () => 'plain',
    })

    await expect(service.transfer(input, allow)).rejects.toMatchObject({
      code: 'target-link-not-encrypted',
    })
    expect(fake.rpc.serverTransferPrepare).not.toHaveBeenCalled()
    expect(fake.rpc.serverTransferChunk).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    expect(service.status()).toBeUndefined()
    expect(existsSync(join(root, '.server-transfer', 'snapshots'))).toBe(false)
    expect(existsSync(keyPath)).toBe(true)
  })

  it('refuses a target that cannot take the key before the snapshot, when the vault holds one', async () => {
    const fake = fakeRpc()
    const service = makeService(fake.rpc, {
      vault: vault('ready'),
      targetState: () => ({ ...capableTarget(), vaultKeyHandover: false }),
      targetLinkKind: async () => 'encrypted',
    })

    await expect(service.transfer(input, allow)).rejects.toMatchObject({
      code: 'target-unsupported',
    })
    expect(fake.rpc.serverTransferPrepare).not.toHaveBeenCalled()
    expect(service.status()).toBeUndefined()
    expect(existsSync(join(root, '.server-transfer', 'snapshots'))).toBe(false)
  })

  it('moves an empty vault to a target without the capability, sending no key', async () => {
    const fake = fakeRpc()
    const inputs = handingOver(fake)
    const result = await makeService(fake.rpc, {
      vault: vault('empty'),
      targetState: () => ({ ...capableTarget(), vaultKeyHandover: false }),
      targetLinkKind: async () => 'local',
    }).transfer(input, allow)

    expect(result).toMatchObject({ ok: true, state: 'committed' })
    expect(inputs.at(-1)?.vaultDataKey).toBeNull()
    expect(inputs.at(-1)).not.toHaveProperty('vaultCheck')
  })

  it('aborts on a wrong check value from a target that refused: source writable with its key, target cleaned', async () => {
    const fake = fakeRpc()
    const wrong = vaultCheckValue(Buffer.alloc(32, 0x01), 'transfer-x')
    fake.rpc.serverTransferValidate = vi.fn(async () => ({
      ok: false as const,
      state: 'staging',
      error: { code: 'refused', detail: 'the vault data key does not open to the check value' },
      vaultCheck: wrong,
    }))
    const releaseFence = vi.fn()
    const demoteSource = vi.fn()
    const service = makeService(fake.rpc, {
      releaseFence,
      demoteSource,
      vault: vault(),
      targetState: capableTarget,
      targetLinkKind: async () => 'trusted',
    })

    const result = await service.transfer(input, allow)

    expect(result).toMatchObject({
      ok: false,
      state: 'aborted',
      error: { code: 'vault-check-failed' },
      cleanup: { result: 'cleaned' },
    })
    expect(releaseFence).toHaveBeenCalledOnce()
    expect(demoteSource).not.toHaveBeenCalled()
    expect(fake.rpc.serverTransferAbort).toHaveBeenCalledWith(
      expect.objectContaining({ transferId: result.transferId }),
      input.target.machineId,
    )
    expect(service.status()?.state).toBe('aborted')
    expect(() => assertWritableServerBoot(root)).not.toThrow()
    expect(existsSync(keyPath)).toBe(true)
  })

  it('aborts when the validate holding the key is refused at the send; a later attach gets no key', async () => {
    // The real chain from the legs down: the server move's transport and
    // MachinesService.toMachine, with the target's daemon gone since the preflight.
    const machines = new MachinesService({
      instanceId: 'default',
      daemonLinkKind: async () => 'encrypted',
      store: {
        ...emptyLocalRefreshStore(),
        machines: {
          getMachine: async () => ({ revokedAt: null }),
          addMachineComponent: () => false,
          setAvailability: async () => {},
          setPresenceSource: () => {},
          committed: { subscribe: () => () => {} },
        },
      } as unknown as MachinesDeps['store'],
      hostMachine: { id: asMachineId('source-1') },
    } satisfies MachinesDeps)
    const legs = serverMoveLegs({
      send: machines.toMachine,
      linked: (machineId: MachineId) => machines.linkedHere(machineId),
      sourceMachineId: () => asMachineId('source-1'),
    })
    const fake = fakeRpc()
    fake.rpc.serverTransferValidate = vi.fn(legs.rpc.serverTransferValidate)
    const releaseFence = vi.fn()
    const demoteSource = vi.fn()
    const service = makeService(fake.rpc, {
      releaseFence,
      demoteSource,
      vault: vault(),
      targetState: capableTarget,
      targetLinkKind: async () => 'encrypted',
    })

    const result = await service.transfer(input, allow)

    // The key was really in the request: the refusal, not an empty vault, kept it home.
    expect(fake.rpc.serverTransferValidate).toHaveBeenCalledWith(
      expect.objectContaining({ vaultDataKey: dataKey.toString('base64') }),
      input.target.machineId,
    )
    expect(result).toMatchObject({
      ok: false,
      state: 'aborted',
      error: { code: 'target-unreachable' },
    })
    expect(JSON.stringify(result)).not.toContain(dataKey.toString('base64'))
    expect(releaseFence).toHaveBeenCalledOnce()
    expect(demoteSource).not.toHaveBeenCalled()
    expect(fake.rpc.serverTransferAbort).toHaveBeenCalledWith(
      expect.objectContaining({ transferId: result.transferId }),
      input.target.machineId,
    )
    expect(service.status()?.state).toBe('aborted')
    expect(() => assertWritableServerBoot(root)).not.toThrow()
    expect(existsSync(keyPath)).toBe(true)

    // The target's daemon comes back: nothing was parked for it.
    const got: ControlMessage[] = []
    await machines.attach(input.target.machineId, (m) => got.push(m), [])
    await machines.flushQueued(input.target.machineId)
    expect(got.map((m) => m.type)).not.toContain('serverTransferValidateRequest')
    expect(fake.rpc.serverTransferPromote).not.toHaveBeenCalled()
    expect(JSON.stringify(got)).not.toContain(dataKey.toString('base64'))
  })

  it('aborts before the commit when the candidate stored another key, and keeps the key file', async () => {
    const fake = fakeRpc()
    handingOver(fake, (key) => Buffer.alloc(key.length, 0x02))
    const demoteSource = vi.fn()
    const service = makeService(fake.rpc, {
      demoteSource,
      vault: vault(),
      targetState: capableTarget,
      targetLinkKind: async () => 'encrypted',
    })

    const result = await service.transfer(input, allow)

    expect(result).toMatchObject({ ok: false, state: 'aborted' })
    expect(fake.rpc.serverTransferPromote).not.toHaveBeenCalled()
    expect(demoteSource).not.toHaveBeenCalled()
    expect(existsSync(keyPath)).toBe(true)
  })

  it('reports a key file it cannot delete and still commits', async () => {
    const fake = fakeRpc()
    handingOver(fake)
    const result = await makeService(fake.rpc, {
      vault: vault(),
      targetState: capableTarget,
      targetLinkKind: async () => 'encrypted',
      removeVaultKeyFile: async () => {
        throw Object.assign(new Error('read-only file system'), { code: 'EROFS' })
      },
    }).transfer(input, allow)

    expect(result).toMatchObject({
      ok: true,
      state: 'committed',
      cleanup: { result: 'pending', detail: expect.stringContaining(keyPath) },
    })
    expect(existsSync(keyPath)).toBe(true)
  })

  it('keeps the key file of a locked vault and sends no key', async () => {
    const fake = fakeRpc()
    const inputs = handingOver(fake)
    const result = await makeService(fake.rpc, {
      vault: vault('locked'),
      targetState: capableTarget,
      targetLinkKind: async () => 'encrypted',
    }).transfer(input, allow)

    expect(result).toMatchObject({ ok: true, state: 'committed' })
    expect(inputs.at(-1)?.vaultDataKey).toBeNull()
    expect(existsSync(keyPath)).toBe(true)
  })
})

describe('the endpoint switch of the other machines (POD-8122)', () => {
  const M1 = asMachineId('machine-1')
  const M2 = asMachineId('machine-2')

  /**
   * Two more machines on this server. A daemon that commits leaves this server's link at once;
   * the commit to `lose` loses its answer once, and the daemon then has left (`left`) or is
   * still here without having switched (`stays`).
   */
  function twoMachines(lose: MachineId | undefined, after: 'left' | 'stays') {
    const calls: string[] = []
    const linked = new Set<MachineId>([asMachineId('source-1'), M1, M2])
    let lost = false
    const handoff: ServerEndpointHandoff = {
      registeredMachineIds: async () => [asMachineId('source-1'), input.target.machineId, M1, M2],
      linkedHereIds: () => [...linked],
      linkedHere: (machineId) => linked.has(machineId),
      probeCandidate: async () => {},
      probeMachine: vi.fn(async (_request, machineId) => {
        calls.push(`probe:${machineId}`)
        return { ok: true as const }
      }),
      commitMachine: vi.fn(async (_request, machineId) => {
        calls.push(`commit:${machineId}`)
        if (machineId === lose && !lost) {
          lost = true
          if (after === 'left') linked.delete(machineId)
          return {
            ok: false as const,
            answer: 'unknown' as const,
            error: 'no answer within 20000 ms',
          }
        }
        linked.delete(machineId)
        return { ok: true as const }
      }),
      resumeMachine: vi.fn(async (_transferId, machineId) => {
        calls.push(`resume:${machineId}`)
        return { ok: true as const }
      }),
      prepareClientRelocations: vi.fn(async () => {}),
      cancelClientRelocations: async () => {},
      relocateClients: vi.fn(),
    }
    return { handoff, calls, linked }
  }

  it('prepares browser claims and delivers them at the new machine address', async () => {
    const { handoff } = twoMachines(undefined, 'left')
    const demoteSource = vi.fn()
    const service = makeService(fakeRpc().rpc, { endpointHandoff: handoff, demoteSource })
    const operationId = 'machine-move'
    const outcome = await service.transfer(input, allow, { operationId })

    expect(outcome.state).toBe('committed')
    expect(handoff.prepareClientRelocations).toHaveBeenCalledWith(operationId)
    expect(handoff.relocateClients).toHaveBeenCalledWith({
      transferId: outcome.transferId,
      publicUrl: input.publicUrl,
      operationId,
    })
    expect(demoteSource).toHaveBeenCalledWith({
      transferId: outcome.transferId,
      targetMachineId: TARGET,
      publicUrl: input.publicUrl,
    })
  })

  it('a lost commit answer stops the move uncertain, the journal naming the machine commit-sent', async () => {
    const fleet = twoMachines(M1, 'left')
    const service = makeService(fakeRpc().rpc, { endpointHandoff: fleet.handoff })

    const outcome = await service.transfer(input, allow)

    expect(outcome).toMatchObject({ ok: false, state: 'commit-uncertain' })
    expect(fleet.calls.filter((call) => call.startsWith('commit:'))).toEqual([`commit:${M1}`])
    const record = service.status()?.record
    expect(service.status()?.state).toBe('commit-uncertain')
    expect(record?.endpointCommitSentMachineIds).toEqual([M1])
    expect(record?.endpointCommittedMachineIds).toEqual([])
  })

  it('after a restart, a machine whose commit answer was lost and that left gets nothing more', async () => {
    const fleet = twoMachines(M1, 'left')
    await makeService(fakeRpc().rpc, { endpointHandoff: fleet.handoff }).transfer(input, allow)
    const before = fleet.calls.length

    // A new process over the same journal: the operator's recovery. Its target knows the
    // promotion from its inspect only.
    const fresh = fakeRpc()
    fresh.rpc.inspectServerTransfer = vi.fn(async (request: { transferId: string }) => {
      const record = new TransferJournal(join(root, '.server-transfer')).read()?.record
      const manifest = record?.manifest
      if (!record || !manifest) throw new Error('no journal')
      return {
        ok: true as const,
        state: 'promoted' as const,
        transferId: request.transferId,
        manifestDigest: manifest.digest,
        proof: {
          operationId: manifest.operationId,
          transferId: record.transferId,
          manifestDigest: manifest.digest,
          targetMachineId: TARGET,
          ...CANDIDATE_FEED,
          schemaVersion: 'schema-1',
          buildVersion: 'test',
          health: 'serving' as const,
          publicUrl: record.publicUrl,
          bindHost: record.bindHost,
          port: record.port,
        },
        sourceConnected: false,
      }
    })
    const restarted = makeService(fresh.rpc, { endpointHandoff: fleet.handoff })
    const check = restarted.recover()
    expect(restarted.recover()).toBe(check)
    await expect(check).resolves.toEqual({ outcome: 'resolved-committed' })

    // No second commit to M1, and nothing else sent to it: M2 is committed once.
    expect(fleet.calls.slice(before)).toEqual([`commit:${M2}`])
    expect(restarted.status()?.state).toBe('committed')
    expect(restarted.status()?.record).toMatchObject({
      endpointCommitSentMachineIds: [],
      endpointCommittedMachineIds: [M2],
      endpointLeftMachineIds: [M1],
    })
  })

  it('a machine still here after its lost commit is resumed and probed before a fresh commit', async () => {
    const fleet = twoMachines(M1, 'stays')
    const fake = fakeRpc()
    const service = makeService(fake.rpc, { endpointHandoff: fleet.handoff })
    await service.transfer(input, allow)
    const before = fleet.calls.length

    await expect(service.recover()).resolves.toEqual({ outcome: 'resolved-committed' })

    // Never a commit straight after the lost one: resume, then probe, then the new commit.
    expect(fleet.calls.slice(before)).toEqual([
      `resume:${M1}`,
      `probe:${M1}`,
      `commit:${M1}`,
      `commit:${M2}`,
    ])
    expect(service.status()?.record).toMatchObject({
      endpointCommitSentMachineIds: [],
      endpointCommittedMachineIds: [M1, M2],
      endpointLeftMachineIds: [],
    })
    expect([...fleet.linked]).toEqual([asMachineId('source-1')])
  })

  it('a machine that committed and is still on the link answers its resume "already committed": it left', async () => {
    const fleet = twoMachines(M1, 'stays')
    vi.mocked(fleet.handoff.resumeMachine).mockImplementationOnce(
      async (_transferId, machineId) => {
        fleet.calls.push(`resume:${machineId}`)
        return {
          ok: false,
          answer: 'committed',
          publicUrl: input.publicUrl,
          error: `already committed to ${input.publicUrl}; not resumed`,
        }
      },
    )
    const service = makeService(fakeRpc().rpc, { endpointHandoff: fleet.handoff })
    await service.transfer(input, allow)
    const before = fleet.calls.length

    await expect(service.recover()).resolves.toEqual({ outcome: 'resolved-committed' })

    // No probe and no second commit to M1: its resume said it already switched.
    expect(fleet.calls.slice(before)).toEqual([`resume:${M1}`, `commit:${M2}`])
    expect(service.status()?.record).toMatchObject({
      endpointCommitSentMachineIds: [],
      endpointCommittedMachineIds: [M2],
      endpointLeftMachineIds: [M1],
    })
  })

  it('a resume answered "already committed" to another URL leaves the move uncertain', async () => {
    const fleet = twoMachines(M1, 'stays')
    vi.mocked(fleet.handoff.resumeMachine).mockImplementationOnce(
      async (_transferId, machineId) => {
        fleet.calls.push(`resume:${machineId}`)
        return {
          ok: false,
          answer: 'committed',
          publicUrl: 'https://elsewhere.example.test',
          error: 'already committed to https://elsewhere.example.test; not resumed',
        }
      },
    )
    const service = makeService(fakeRpc().rpc, { endpointHandoff: fleet.handoff })
    await service.transfer(input, allow)
    const before = fleet.calls.length

    await expect(service.recover()).resolves.toEqual({ outcome: 'still-uncertain' })
    expect(fleet.calls.slice(before)).toEqual([`resume:${M1}`])
    expect(service.status()?.record.endpointCommitSentMachineIds).toEqual([M1])
  })

  it('a commit the daemon refused may be asked again; it was never sent blind', async () => {
    const fleet = twoMachines(undefined, 'stays')
    vi.mocked(fleet.handoff.commitMachine).mockImplementationOnce(async (_request, machineId) => {
      fleet.calls.push(`commit:${machineId}`)
      return {
        ok: false,
        answer: 'refused',
        error: 'endpoint commit does not own this daemon quiesce',
      }
    })
    const service = makeService(fakeRpc().rpc, { endpointHandoff: fleet.handoff })
    await expect(service.transfer(input, allow)).resolves.toMatchObject({
      state: 'commit-uncertain',
    })
    expect(service.status()?.record.endpointCommitSentMachineIds).toEqual([])
    const before = fleet.calls.length
    await expect(service.recover()).resolves.toEqual({ outcome: 'resolved-committed' })
    expect(fleet.calls.slice(before)).toEqual([`commit:${M1}`, `commit:${M2}`])
  })
})

describe('a machine move survives a crash at every journal step', () => {
  // Before the target is promoted the move aborts and the source serves; after it, it ends moved.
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
      // One target machine for both processes: what it staged survives the source's crash.
      const target = fakeRpc()
      // The process dies at the step: nothing after it runs, nothing is cleaned. Its open
      // files close, as the system closes a dead process's files; the lock file stays.
      const dying = makeService(target.rpc)
      void dying.transfer(input, allow, {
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
          expect(new TransferJournal(join(root, '.server-transfer')).read()?.record.step).toBe(
            step,
          ),
        { timeout: 20_000 },
      )

      // A new process over the same state directory, the same target.
      const releaseFence = vi.fn()
      const demoteSource = vi.fn()
      const recovered = await makeService(target.rpc, { releaseFence, demoteSource }).recover()

      if (before.includes(step)) {
        expect(recovered).toEqual({ outcome: 'resolved-aborted' })
        // The source serves again, and the target holds nothing of the move.
        expect(() => assertWritableServerBoot(root)).not.toThrow()
        expect(demoteSource).not.toHaveBeenCalled()
        expect(target.operations.some((op) => op.startsWith('promote:'))).toBe(false)
      } else {
        expect(recovered).toEqual({ outcome: 'resolved-committed' })
        expect(new TransferJournal(join(root, '.server-transfer')).read()?.state).toBe('committed')
      }
    }, 60_000)
  }
})

describe('recovery of a fenced move before its target is connected again (POD-9201)', () => {
  it('changes nothing, says so, and works when it is asked again', async () => {
    const target = fakeRpc()
    const dying = makeService(target.rpc)
    void dying.transfer(input, allow, {
      operationId: 'op-1',
      crash: async (point) => {
        if (point !== 'step:final-validate') return
        const lock = (dying as unknown as { lock: { handle?: { close(): Promise<void> } } }).lock
        await lock.handle?.close()
        lock.handle = undefined
        await new Promise<void>(() => {})
      },
    })
    const journal = new TransferJournal(join(root, '.server-transfer'))
    await vi.waitFor(() => expect(journal.read()?.record.step).toBe('final-validate'), {
      timeout: 20_000,
    })
    const fenced = journal.read()

    const releaseFence = vi.fn()
    const service = makeService(target.rpc, { releaseFence })
    vi.mocked(target.rpc.serverTransferAbort).mockImplementationOnce(async () => ({
      ok: false as const,
      state: 'aborted',
      error: { code: 'target-unreachable', detail: 'no daemon of target-1 is connected here' },
    }))
    const recover = serverMoveOperationKind(service).onAction?.({
      operation: { id: 'op-1', kind: 'server-move', state: 'running' },
      actionId: SERVER_MOVE_RECOVERY_ACTION,
      principal: {} as never,
      mode: 'sealed',
    })
    await expect(recover).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringMatching(/not connected yet.*Try again/),
    })
    expect(journal.read()).toEqual(fenced)
    expect(releaseFence).not.toHaveBeenCalled()

    expect(await service.recover()).toEqual({ outcome: 'resolved-aborted' })
    expect(releaseFence).toHaveBeenCalledTimes(1)
    // The dead server's lock names this very process here, which a real one never does.
    await rm(join(root, '.server-transfer/source.lock'), { force: true })
    expect((await service.transfer(input, allow)).state).toBe('committed')
  })
})

// Whole moves over real files: a busy machine takes several seconds for one.
describe('a machine move whose operation ends before the seal (POD-9201)', {
  timeout: 60_000,
}, () => {
  const M1 = asMachineId('machine-1')
  const M2 = asMachineId('machine-2')

  /**
   * Two more machines, and which of them hold their reports for a move: a probed one does until
   * it is resumed or told the new address. `at` runs inside the first probe of each move.
   */
  function heldMachines(at: { probe?: (machineId: MachineId) => Promise<void> } = {}) {
    const held = new Set<MachineId>()
    const linked = new Set<MachineId>([asMachineId('source-1'), M1, M2])
    const handoff: ServerEndpointHandoff = {
      registeredMachineIds: async () => [asMachineId('source-1'), TARGET, M1, M2],
      linkedHereIds: () => [...linked],
      linkedHere: (machineId) => linked.has(machineId),
      probeCandidate: async () => {},
      probeMachine: vi.fn(async (_request, machineId) => {
        await at.probe?.(machineId)
        held.add(machineId)
        return { ok: true as const }
      }),
      commitMachine: vi.fn(async (_request, machineId) => {
        held.delete(machineId)
        linked.delete(machineId)
        return { ok: true as const }
      }),
      resumeMachine: vi.fn(async (_transferId, machineId) => {
        held.delete(machineId)
        return { ok: true as const }
      }),
      prepareClientRelocations: vi.fn(async () => {}),
      cancelClientRelocations: async () => {},
      relocateClients: vi.fn(),
    }
    return { handoff, held, linked }
  }

  const journalOf = () => new TransferJournal(join(root, '.server-transfer')).read()
  const gate = () => {
    let open!: () => void
    const passed = new Promise<void>((resolve) => {
      open = resolve
    })
    return { open, passed }
  }

  /** Nothing of the first move is left, and a second one runs to its end on the same server. */
  async function expectNextMoveRuns(
    move: ReturnType<typeof moveOperation>,
    fake: ReturnType<typeof fakeRpc>,
    held: ReadonlySet<MachineId>,
  ) {
    await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'), { timeout: 20_000 })
    expect([...held]).toEqual([])
    const staged = journalOf()?.record.manifest?.transferId
    expect(fake.operations).toContain(`abort:${staged}`)
    await vi.waitFor(() =>
      expect(existsSync(join(root, '.server-transfer/source.lock'))).toBe(false),
    )
    await move.start('op-2')
    await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
    expect(journalOf()?.record.operationId).toBe('op-2')
  }

  /**
   * G6: the cancel is accepted in step `stage` and reaches the move only once the move is past
   * its last check. The operation then never runs its fence step.
   */
  it.each([
    'probe',
    'sealSecrets',
    'reauthorize',
    'seal wait',
  ] as const)('a cancel that lands at %s aborts the move at once', async (lands) => {
    const reached = gate()
    const canceling = gate()
    const fake = fakeRpc()
    const fleet = heldMachines({
      probe: async (machineId) => {
        if (lands !== 'probe' || machineId !== M1) return
        reached.open()
        await canceling.passed
      },
    })
    const fence = vi.fn()
    let first = true
    const service = makeService(fake.rpc, {
      endpointHandoff: fleet.handoff,
      fence,
      sealSecrets: async () => {
        if (lands !== 'sealSecrets' || !first) return
        reached.open()
        await canceling.passed
      },
    })
    const move = moveOperation(service, input, {
      onChanged: async (operation) => {
        if (operation.id !== 'op-1') return
        if (!operation.steps?.some((step) => step.detail === 'canceling')) return
        // The engine takes the cancel now and hands it to the move when the move is there.
        await reached.passed
        setTimeout(canceling.open, 20)
      },
    })
    let cancel: ReturnType<typeof move.engine.cancel> | undefined
    const prepare = fake.rpc.serverTransferPrepare
    fake.rpc.serverTransferPrepare = async (request, machineId) => {
      cancel ??= move.engine.cancel('op-1')
      return await prepare(request, machineId)
    }
    try {
      await move.start('op-1', {
        authorization: {
          reauthorize: async (phase) => {
            if (phase !== 'fence' || !first) return
            if (lands === 'reauthorize') {
              reached.open()
              await canceling.passed
            }
            // The move is at its wait for the seal a few turns after this answer.
            if (lands === 'seal wait') setTimeout(reached.open, 20)
          },
        },
      })
      await vi.waitFor(() => expect(cancel).toBeDefined(), { timeout: 20_000 })
      const answer = await within(cancel as NonNullable<typeof cancel>, 'the cancel')
      expect(answer).toMatchObject({
        canceled: true,
        operation: { state: 'canceled', details: { cleanup: { status: 'complete' } } },
      })
      first = false
      expect(journalOf()).toMatchObject({
        state: 'aborted',
        error: { code: 'internal', message: 'server move canceled' },
      })
      expect(fence).not.toHaveBeenCalled()
      // Noticed at the first machine: the second one is never asked.
      if (lands === 'probe') expect(fleet.handoff.probeMachine).toHaveBeenCalledTimes(1)
      await expectNextMoveRuns(move, fake, fleet.held)
    } finally {
      move.close()
    }
  })

  it('a cancel asked for once the seal is durable is refused, and the move goes on', async () => {
    const fleet = heldMachines()
    const fake = fakeRpc()
    const move = moveOperation(makeService(fake.rpc, { endpointHandoff: fleet.handoff }), input)
    const answers: unknown[] = []
    try {
      await move.start('op-1', {
        authorization: {
          // Asked for while the fence step runs and its seal is not written yet.
          reauthorize: async (phase) => {
            if (phase !== 'fence') return
            await vi.waitFor(async () =>
              expect(
                (await move.operation('op-1'))?.steps?.find((step) => step.id === 'fence')?.state,
              ).toBe('running'),
            )
            void move.engine.cancel('op-1').then((answer) => answers.push(answer))
          },
        },
        crash: async (point) => {
          if (point === 'after-seal') answers.push(await move.engine.cancel('op-1'))
        },
      })
      await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
      await vi.waitFor(() => expect(answers).toHaveLength(2))
      for (const answer of answers) expect(answer).toMatchObject({ canceled: false })
      expect(answers[0]).toEqual({ canceled: false, refused: 'handed-off' })
    } finally {
      move.close()
    }
  })

  it('an operation that fails on its deadline ends the move that still probes', async () => {
    const clock = manualClock()
    const slow = gate()
    const probing = gate()
    const fake = fakeRpc()
    let first = true
    const fleet = heldMachines({
      probe: async (machineId) => {
        if (!first || machineId !== M2) return
        probing.open()
        await slow.passed
      },
    })
    const move = moveOperation(makeService(fake.rpc, { endpointHandoff: fleet.handoff }), input, {
      clock,
    })
    try {
      await move.start('op-1')
      await within(probing.passed, 'the second probe')
      // The fence step is silent for its limit twice: the engine fails the operation.
      const fence = async () =>
        (await move.operation('op-1'))?.steps?.find((step) => step.id === 'fence')
      await vi.waitFor(async () => expect((await fence())?.attempts).toBe(1))
      // The step's own timer is armed a few turns after its attempt is written.
      await new Promise((resolve) => setTimeout(resolve, 20))
      clock.advance(120_000)
      await vi.waitFor(async () => expect((await fence())?.attempts).toBe(2))
      // The step's own timer is armed a few turns after its attempt is written.
      await new Promise((resolve) => setTimeout(resolve, 20))
      clock.advance(120_000)
      expect(await within(move.ended('op-1'), 'the failed operation')).toMatchObject({
        state: 'failed',
        error: { code: 'stalled' },
      })
      first = false
      slow.open()
      await expectNextMoveRuns(move, fake, fleet.held)
    } finally {
      move.close()
    }
  })

  it('a move started while the last one still cleans up waits for it, and runs', async () => {
    const cleaning = gate()
    const cleaned = gate()
    const fake = fakeRpc()
    const fleet = heldMachines()
    let refuse = true
    const abort = fake.rpc.serverTransferAbort
    fake.rpc.serverTransferAbort = async (request, machineId) => {
      if (refuse) {
        cleaning.open()
        await cleaned.passed
      }
      return await abort(request, machineId)
    }
    const move = moveOperation(makeService(fake.rpc, { endpointHandoff: fleet.handoff }), input, {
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
      // The operation has ended: the person may start again, and the move is not done undoing.
      await within(move.ended('op-1'), 'the failed operation')
      await within(cleaning.passed, 'the cleanup')
      expect(existsSync(join(root, '.server-transfer/source.lock'))).toBe(true)
      refuse = false
      await move.start('op-2')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect((await move.operation('op-2'))?.state).toBe('running')
      cleaned.open()
      await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
      expect(journalOf()?.record.operationId).toBe('op-2')
    } finally {
      cleaned.open()
      move.close()
    }
  })

  it.each([
    'canceled',
    'failed',
    'stopped',
  ] as const)('a move %s while it waits for the last cleanup ends at once and does nothing', async (how) => {
    const cleaning = gate()
    const cleaned = gate()
    const fake = fakeRpc()
    const fleet = heldMachines()
    let refuse = true
    const abort = fake.rpc.serverTransferAbort
    fake.rpc.serverTransferAbort = async (request, machineId) => {
      if (refuse) {
        cleaning.open()
        await cleaned.passed
      }
      return await abort(request, machineId)
    }
    const service = makeService(fake.rpc, { endpointHandoff: fleet.handoff })
    const move = moveOperation(service, input, {
      store: (store) => {
        const update = store.update.bind(store)
        store.update = async (operation) => {
          if (refuse && operation.details?._handoff) throw new Error('database is locked')
          await update(operation)
        }
        return store
      },
    })
    const transfer = vi.spyOn(service, 'transfer')
    const reauthorize = vi.fn(async () => {})
    try {
      await move.start('op-1')
      await within(move.ended('op-1'), 'the failed operation')
      await within(cleaning.passed, 'the cleanup')
      await move.start('op-2', { authorization: { reauthorize } })
      await vi.waitFor(() => expect(transfer).toHaveBeenCalledTimes(2))
      const waiting = transfer.mock.results[1]?.value as Promise<unknown>
      const before = [...fake.operations]

      if (how === 'canceled') {
        expect(await within(move.engine.cancel('op-2'), 'the cancel')).toMatchObject({
          canceled: true,
          operation: { state: 'canceled', details: { cleanup: { status: 'complete' } } },
        })
      } else if (how === 'failed') {
        await move.engine.recordProgress('op-2', 'preflight', {
          state: 'failed',
          error: { code: 'stalled' },
        })
        expect((await move.operation('op-2'))?.state).toBe('failed')
      } else move.engine.stop()
      // The cleanup of the first move is still held: this one ended without waiting for it.
      await within(expect(waiting).rejects.toThrow(/canceled|ended|stopped/), 'the waiting move')
      expect(journalOf()?.state).not.toBe('aborted')

      refuse = false
      cleaned.open()
      await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'))
      await vi.waitFor(() =>
        expect(existsSync(join(root, '.server-transfer/source.lock'))).toBe(false),
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      // Its turn came and went: no journal, no call to the target or for its permission.
      expect(journalOf()?.record.operationId).toBe('op-1')
      expect(fake.operations.slice(before.length)).toEqual([expect.stringMatching(/^abort:/)])
      expect(reauthorize).not.toHaveBeenCalled()
      if (how !== 'stopped') {
        await move.start('op-3')
        await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
      }
    } finally {
      cleaned.open()
      move.close()
    }
  })

  it('a machine that cannot reach the target fails the operation at once, with that reason', async () => {
    const fake = fakeRpc()
    const fleet = heldMachines()
    const probe = vi.mocked(fleet.handoff.probeMachine)
    const answer = probe.getMockImplementation()
    probe.mockImplementation(async (request, machineId) =>
      machineId === M2
        ? { ok: false as const, answer: 'refused' as const, error: 'no route' }
        : ((await answer?.(request, machineId)) ?? { ok: true as const }),
    )
    const move = moveOperation(makeService(fake.rpc, { endpointHandoff: fleet.handoff }), input)
    try {
      await move.start('op-1')
      expect(await within(move.ended('op-1'), 'the failed operation')).toMatchObject({
        state: 'failed',
        error: { code: 'target-unreachable', message: expect.stringContaining('no route') },
      })
      if (answer) probe.mockImplementation(answer)
      await expectNextMoveRuns(move, fake, fleet.held)
    } finally {
      move.close()
    }
  })

  it('a seal that cannot be written fails the operation and aborts the move', async () => {
    const fake = fakeRpc()
    const fleet = heldMachines()
    let refuse = true
    const move = moveOperation(makeService(fake.rpc, { endpointHandoff: fleet.handoff }), input, {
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
      expect(await within(move.ended('op-1'), 'the failed operation')).toMatchObject({
        state: 'failed',
        error: { code: 'step-threw' },
      })
      refuse = false
      await expectNextMoveRuns(move, fake, fleet.held)
    } finally {
      move.close()
    }
  })

  it('a stopped engine ends the wait for the seal: the move aborts and releases everything', async () => {
    const fake = fakeRpc()
    const fleet = heldMachines()
    const fence = vi.fn()
    const service = makeService(fake.rpc, { endpointHandoff: fleet.handoff, fence })
    const move = moveOperation(service, input)
    try {
      await move.start('op-1', {
        authorization: {
          reauthorize: async (phase) => {
            if (phase === 'fence') move.engine.stop()
          },
        },
      })
      await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'), { timeout: 20_000 })
      expect([...fleet.held]).toEqual([])
      expect(fence).not.toHaveBeenCalled()
      await vi.waitFor(() =>
        expect(existsSync(join(root, '.server-transfer/source.lock'))).toBe(false),
      )
    } finally {
      move.close()
    }
  })

  /** The server's process is gone: nothing of it runs on, and its lock file stays behind. */
  const died = async (move: ReturnType<typeof moveOperation>) => {
    move.engine.stop()
    // The file names this very process here, which a dead server's never does.
    await rm(join(root, '.server-transfer/source.lock'), { force: true })
  }
  const SOURCE = asMachineId('source-1')

  describe('a move that a restart interrupted before the fence', () => {
    /** One move up to `point`, where its server dies. */
    async function interruptedAt(
      point: 'step:stage' | 'step:probe' | 'after-seal',
      fake: ReturnType<typeof fakeRpc>,
      fleet: ReturnType<typeof heldMachines>,
    ) {
      const reached = gate()
      const service = makeService(fake.rpc, { endpointHandoff: fleet.handoff })
      const move = moveOperation(service, input)
      await move.start('op-1', {
        crash: async (at) => {
          if (at !== point) return
          await closeDeadLock(service)
          reached.open()
          await new Promise<void>(() => {})
        },
      })
      await within(reached.passed, point)
      // What the engine still writes about it is written: the operation is at that step.
      await new Promise((resolve) => setTimeout(resolve, 50))
      await died(move)
      return move
    }

    it.each([
      ['during the copy', 'step:stage'],
      ['after the validation', 'step:probe'],
      ['after the seal', 'after-seal'],
    ] as const)('goes on %s once the target is back, and ends moved', async (_when, point) => {
      const fake = fakeRpc()
      const fleet = heldMachines()
      const before = await interruptedAt(point, fake, fleet)
      // Machine 1 stays away: it held its reports for the move, and is not here to be told.
      fleet.linked.delete(M1)
      const probed = vi.mocked(fleet.handoff.probeMachine).mock.calls.length
      const linked = new Set<MachineId>()
      const after = moveOperation(
        makeService(fake.rpc, { endpointHandoff: fleet.handoff }),
        input,
        { after: before },
      )
      const interrupted = await after.adopt({ hostMachineId: SOURCE, linked })
      try {
        // The first look, at once, finds the target back but not this server's own machine.
        linked.add(TARGET)
        interrupted.start()
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(after.engine.isAdoptionDeferred('op-1')).toBe(true)
        expect(fleet.handoff.probeMachine).toHaveBeenCalledTimes(probed)
        linked.add(SOURCE)
        await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
        expect(journalOf()?.record.operationId).toBe('op-1')
        const committed = vi.mocked(fleet.handoff.commitMachine).mock.calls.map(([, id]) => id)
        expect(committed).toEqual([M2])
        expect(journalOf()?.record.offlineMachineIds).toEqual([M1])
      } finally {
        interrupted.stop()
        after.close()
      }
    })

    it('ends as failed with the reason when the mover may not move it any more', async () => {
      const fake = fakeRpc()
      const fleet = heldMachines()
      const before = await interruptedAt('after-seal', fake, fleet)
      expect(fleet.held.size).toBe(2)
      const linked = new Set<MachineId>([TARGET, SOURCE])
      const after = moveOperation(
        makeService(fake.rpc, { endpointHandoff: fleet.handoff }),
        input,
        { after: before },
      )
      const interrupted = await after.adopt({
        hostMachineId: SOURCE,
        linked,
        roleOf: async () => 'member',
      })
      try {
        interrupted.start()
        expect(await within(after.ended('op-1'), 'the failed operation')).toMatchObject({
          state: 'failed',
          error: {
            code: 'reauthorization-denied',
            message: 'the recorded administrator is unavailable',
          },
        })
        await expectNextMoveRuns(after, fake, fleet.held)
      } finally {
        interrupted.stop()
        after.close()
      }
    })

    it('ends when its operation is unreadable, and releases each machine as it comes back', async () => {
      const fake = fakeRpc()
      const fleet = heldMachines()
      const before = await interruptedAt('after-seal', fake, fleet)
      const row = (await before.store.get('op-1'))?.operation
      await before.store.update({
        ...(row as NonNullable<typeof row>),
        details: { ...row?.details, intent: undefined },
      } as Parameters<typeof before.store.update>[0])
      // Nothing is connected yet: no machine can be released, and the target cannot be cleaned.
      const { resumeMachine, linkedHere } = fleet.handoff
      let away = true
      fleet.handoff.linkedHere = (id) => !away && linkedHere(id)
      fleet.handoff.resumeMachine = async (transferId, id) =>
        away
          ? { ok: false, answer: 'not-sent', error: 'not connected' }
          : await resumeMachine(transferId, id)
      vi.mocked(fake.rpc.serverTransferAbort).mockImplementationOnce(async () => ({
        ok: false as const,
        state: 'aborted',
        error: { code: 'target-unreachable', detail: 'not connected' },
      }))
      const service = makeService(fake.rpc, { endpointHandoff: fleet.handoff })
      const after = moveOperation(service, input, { after: before })
      const interrupted = await after.adopt({ hostMachineId: SOURCE, linked: new Set() })
      try {
        expect(await after.operation('op-1')).toMatchObject({
          state: 'failed',
          error: { code: 'handoff-orphaned' },
        })
        interrupted.start()
        await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'))
        expect(journalOf()).toMatchObject({
          cleanup: { result: 'pending' },
          record: { quiescedMachineIds: [M1, M2] },
        })
        // At once, also while the move that ended still holds its lock: then its end lets go.
        away = false
        await service.machineConnected(M1)
        await vi.waitFor(() => expect([...fleet.held]).toEqual([]))
        await vi.waitFor(() => expect(journalOf()?.cleanup?.result).toBe('cleaned'))
        expect(journalOf()).toMatchObject({
          cleanup: { result: 'cleaned' },
          record: { quiescedMachineIds: [] },
        })
        await expectNextMoveRuns(after, fake, fleet.held)
      } finally {
        interrupted.stop()
        after.close()
      }
    })

    it.each([
      ['its target', SOURCE],
      ["this server's own machine", TARGET],
    ] as const)('can be canceled while %s stays away', async (_away, back) => {
      const fake = fakeRpc()
      const fleet = heldMachines()
      const before = await interruptedAt('step:stage', fake, fleet)
      const after = moveOperation(
        makeService(fake.rpc, { endpointHandoff: fleet.handoff }),
        input,
        { after: before },
      )
      const interrupted = await after.adopt({ hostMachineId: SOURCE, linked: new Set([back]) })
      try {
        interrupted.start()
        // It waits, with no step running that a deadline could fail.
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(after.engine.isAdoptionDeferred('op-1')).toBe(true)
        expect(journalOf()?.state).toBe('preparing')
        expect(await within(after.engine.cancel('op-1'), 'the cancel')).toMatchObject({
          canceled: true,
        })
        expect(journalOf()).toMatchObject({
          state: 'aborted',
          error: { message: 'server move canceled' },
        })
        await after.start('op-2')
        await vi.waitFor(() => expect(journalOf()?.state).toBe('committed'), { timeout: 20_000 })
      } finally {
        interrupted.stop()
        after.close()
      }
    })

    it.each([
      ['before the seal is written', false],
      ['as the seal is written', true],
    ] as const)('a server that stops %s leaves a move that the next start ends', async (_when, sealed) => {
      const fake = fakeRpc()
      const fleet = heldMachines()
      let stop = () => {}
      const before = moveOperation(
        makeService(fake.rpc, { endpointHandoff: fleet.handoff }),
        input,
        {
          store: (store) => {
            const update = store.update.bind(store)
            store.update = async (operation) => {
              await update(operation)
              if (sealed && operation.details?._handoff) stop()
            }
            return store
          },
        },
      )
      stop = () => before.engine.stop()
      await before.start('op-1', {
        authorization: {
          reauthorize: async (phase) => {
            if (phase === 'fence' && !sealed) stop()
          },
        },
      })
      await vi.waitFor(() => expect(journalOf()?.state).toBe('aborted'), { timeout: 20_000 })
      const row = await before.operation('op-1')
      expect(row?.state).toBe('running')
      expect(row?.details?._handoff !== undefined).toBe(sealed)

      const after = moveOperation(
        makeService(fake.rpc, { endpointHandoff: fleet.handoff }),
        input,
        { after: before },
      )
      const interrupted = await after.adopt({ hostMachineId: SOURCE, linked: new Set() })
      try {
        expect(await after.operation('op-1')).toMatchObject({
          state: 'failed',
          error: { message: 'this server stopped before the move paused it' },
        })
        expect((await after.operation('op-1'))?.details).not.toHaveProperty('_handoff')
        interrupted.start()
        await expectNextMoveRuns(after, fake, fleet.held)
      } finally {
        interrupted.stop()
        after.close()
      }
    })
  })
})
