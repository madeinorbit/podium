/**
 * THE TARGET DAEMON OF A SERVER MOVE TO A MACHINE (POD-9043). It receives the workspace package
 * over the move's chunk leg, has the server's importer build a candidate state folder from it,
 * and on promote moves the candidate's files into place one at a time. These tests drive the
 * handlers with a synthetic package and an injected importer; the real importer's round trip is
 * `apps/server/src/modules/server-transfer/target-import.test.ts`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canonicalServerTransferManifest,
  MACHINE_PROOF_HEADER,
  SERVER_TRANSFER_FORMAT_VERSION,
  SERVER_TRANSFER_MAX_CHUNK_BYTES,
  type ServerStartReport,
  type ServerTransferManifest,
  type ServerTransferPart,
  type ServerTransferServingProof,
} from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { forgetConfig, loadConfig, saveConfig } from '@podium/runtime/config'
import { pauseMovedNotice, startMovedNotice } from '@podium/runtime/moved-notice'
import { mintUpdateSigningKey, signMoveStatement } from '@podium/runtime/update-signing-key'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryMarkers, SessionAccessStore } from './control/access'
import type { DaemonContext } from './control/context'

const targetMachineId = 'target-machine'
let stateRoot = ''
let previousStateDir: string | undefined
let previousVaultKey: string | undefined
let handlers: typeof import('./server-transfer').serverTransferHandlers
let writeFully: typeof import('./server-transfer').writeFully

type ImportInput = Parameters<NonNullable<DaemonContext['importServerMove']>>[0]
type Result = Extract<DaemonMessage, { type: 'serverTransferResult' }>

/** A synthetic package: a manifest naming its parts, as the server's exporter lays it out. */
function syntheticPackage(parts: Buffer[]) {
  const manifest = Buffer.from(
    JSON.stringify({
      workspaceId: 'local',
      parts: parts.map((bytes, index) => ({ index, bytes: bytes.length })),
    }),
  )
  return {
    manifest,
    parts,
    pkg: {
      digest: createHash('sha256').update(manifest).digest('hex'),
      manifestBytes: manifest.length,
      parts: parts.length,
      partBytes: parts.reduce((sum, part) => sum + part.length, 0),
      workspaceId: 'local',
    },
  }
}

type Package = ReturnType<typeof syntheticPackage>

const moveManifest = (
  transferId: string,
  pkg: Package['pkg'] | null,
  requiredBytes = 4096,
): ServerTransferManifest => ({
  formatVersion: SERVER_TRANSFER_FORMAT_VERSION,
  operationId: 'operation-1',
  transferId,
  sourceInstanceId: 'source-instance',
  sourceMachineId: 'source-machine',
  targetMachineId,
  appVersion: 'test',
  schemaLevel: 'level-1/schema-1',
  package: pkg,
  requiredBytes,
})

const digest = (manifest: ServerTransferManifest): string =>
  createHash('sha256').update(canonicalServerTransferManifest(manifest)).digest('hex')

/** What the injected importer writes into the candidate folder. */
const CANDIDATE: Record<string, string> = {
  'podium.db': 'candidate-database',
  'transcripts/session.txt': 'candidate-transcript',
  'artifacts/ab/cd.bin': 'candidate-artifact',
}

const FACTS = { feedId: 'feed-candidate', feedEpoch: 'epoch-candidate', schemaVersion: 'schema-1' }

/** An importer that reads the received package and writes the candidate, recording its input. */
function fakeImporter(
  options: { fail?: string; hold?: Promise<void>; seen?: ImportInput[]; keys?: Buffer[] } = {},
) {
  return async (input: ImportInput) => {
    options.seen?.push(input)
    // Copies: the daemon wipes the buffers once the import settles.
    if (input.vaultDataKey) options.keys?.push(Buffer.from(input.vaultDataKey))
    expect(existsSync(join(input.packageDir, 'manifest.json'))).toBe(true)
    await options.hold
    input.progress?.()
    if (options.fail) throw new Error(options.fail)
    for (const [path, content] of Object.entries(CANDIDATE)) {
      const file = join(input.candidateDir, path)
      await mkdir(join(file, '..'), { recursive: true })
      await writeFile(file, content)
    }
    return FACTS
  }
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
  options: {
    importServerMove?: DaemonContext['importServerMove']
    restartAfterTransfer?: (
      expected: ServerTransferServingProof,
      report: (start: ServerStartReport) => void,
    ) => Promise<ServerTransferServingProof>
    serverTransferCrashPoint?: DaemonContext['serverTransferCrashPoint']
    retireAfterTransfer?: DaemonContext['retireAfterTransfer']
    answerWaitMs?: number
  } = {},
): Promise<Result> {
  return new Promise((resolve) => {
    const ctx = {
      machineId: targetMachineId,
      importServerMove: options.importServerMove ?? fakeImporter(),
      serverTransferAnswerWaitMs: options.answerWaitMs ?? 30_000,
      send: (response: DaemonMessage) => {
        if (response.type === 'serverTransferResult') resolve(response)
      },
      ...(options.restartAfterTransfer
        ? { restartAfterTransfer: options.restartAfterTransfer }
        : {}),
      ...(options.serverTransferCrashPoint
        ? { serverTransferCrashPoint: options.serverTransferCrashPoint }
        : {}),
      ...(options.retireAfterTransfer ? { retireAfterTransfer: options.retireAfterTransfer } : {}),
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

async function prepare(transferId: string, manifest: ServerTransferManifest): Promise<Result> {
  return await invoke('serverTransferPrepareRequest', {
    type: 'serverTransferPrepareRequest',
    requestId: `prepare-${transferId}`,
    transferId,
    manifest,
    manifestDigest: digest(manifest),
  })
}

async function sendChunk(
  transferId: string,
  manifestDigest: string,
  part: ServerTransferPart,
  offset: number,
  data: Buffer,
): Promise<Result> {
  return await invoke('serverTransferChunkRequest', {
    type: 'serverTransferChunkRequest',
    requestId: `chunk-${transferId}-${part}-${offset}`,
    transferId,
    manifestDigest,
    part,
    offset,
    data: data.toString('base64'),
    expectedLength: data.length,
  })
}

/** The whole stream: the manifest, then every part with bytes, in chunks no larger than allowed. */
async function stream(transferId: string, manifestDigest: string, pkg: Package): Promise<void> {
  const items: [ServerTransferPart, Buffer][] = [
    ['manifest', pkg.manifest],
    ...pkg.parts.map((bytes, index): [ServerTransferPart, Buffer] => [index, bytes]),
  ]
  for (const [part, bytes] of items) {
    for (let offset = 0; offset < bytes.length; offset += SERVER_TRANSFER_MAX_CHUNK_BYTES) {
      const data = bytes.subarray(offset, offset + SERVER_TRANSFER_MAX_CHUNK_BYTES)
      expect(await sendChunk(transferId, manifestDigest, part, offset, data)).toMatchObject({
        ok: true,
        state: 'staging',
        part,
        offset,
      })
    }
  }
}

async function validate(
  transferId: string,
  manifestDigest: string,
  extra: Record<string, unknown> = {},
  options: Parameters<typeof invoke>[2] = {},
): Promise<Result> {
  return await invoke(
    'serverTransferValidateRequest',
    {
      type: 'serverTransferValidateRequest',
      requestId: `validate-${transferId}-${randomUUID()}`,
      transferId,
      manifestDigest,
      ...extra,
    },
    options,
  )
}

const promoteInput = (transferId: string, manifestDigest: string) => ({
  type: 'serverTransferPromoteRequest',
  requestId: `promote-${transferId}`,
  transferId,
  manifestDigest,
  publicUrl: 'https://podium.example.com',
  bindHost: '0.0.0.0',
  port: 24_444,
  targetMode: 'server',
  idempotencyKey: `promote-${transferId}`,
})

const echo = async (expected: ServerTransferServingProof) => expected

/** A package received and imported: ready to promote. */
async function staged(
  parts = [Buffer.from('rows-part'), Buffer.alloc(0), Buffer.from('file-part')],
): Promise<{ transferId: string; manifestDigest: string; pkg: Package }> {
  const transferId = randomUUID()
  const pkg = syntheticPackage(parts)
  const manifest = moveManifest(transferId, pkg.pkg)
  const manifestDigest = digest(manifest)
  expect(await prepare(transferId, manifest)).toMatchObject({ ok: true, state: 'staging' })
  await stream(transferId, manifestDigest, pkg)
  expect(await validate(transferId, manifestDigest)).toMatchObject({
    ok: true,
    state: 'validated',
  })
  return { transferId, manifestDigest, pkg }
}

const stage = (transferId: string, ...path: string[]) =>
  join(stateRoot, '.server-transfer', transferId, ...path)

/** Files under `dir` holding `key` raw, in hex or in base64 (standard or url-safe). */
async function filesHolding(dir: string, key: Buffer): Promise<string[]> {
  const needles = [
    key,
    Buffer.from(key.toString('hex')),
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

describe('server move target daemon (POD-9043)', () => {
  beforeAll(async () => {
    previousStateDir = process.env.PODIUM_STATE_DIR
    previousVaultKey = process.env.PODIUM_VAULT_KEY_FILE
    stateRoot = await mkdtemp(join(tmpdir(), 'podium-daemon-transfer-'))
    process.env.PODIUM_STATE_DIR = stateRoot
    process.env.PODIUM_VAULT_KEY_FILE = join(stateRoot, 'keys', 'vault.key')
    const module = await import('./server-transfer')
    ;({ serverTransferHandlers: handlers, writeFully } = module)
  })

  beforeEach(async () => {
    for (const name of await readdir(stateRoot)) {
      await rm(join(stateRoot, name), { recursive: true, force: true })
    }
  })

  afterAll(async () => {
    if (previousStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = previousStateDir
    if (previousVaultKey === undefined) delete process.env.PODIUM_VAULT_KEY_FILE
    else process.env.PODIUM_VAULT_KEY_FILE = previousVaultKey
    await rm(stateRoot, { recursive: true, force: true })
  })

  describe('prepare', () => {
    it('refuses another format, another target or a wrong digest before creating a stage', async () => {
      const transferId = randomUUID()
      const good = moveManifest(transferId, null)
      for (const [manifest, code] of [
        [{ ...good, formatVersion: 1 }, 'invalid-request'],
        [{ ...good, targetMachineId: 'another-machine' }, 'identity-mismatch'],
        [{ ...good, sourceMachineId: targetMachineId }, 'identity-mismatch'],
      ] as const) {
        const response = await prepare(transferId, manifest as ServerTransferManifest)
        expect(response).toMatchObject({ ok: false, errorCode: code })
      }
      const wrongDigest = await invoke('serverTransferPrepareRequest', {
        type: 'serverTransferPrepareRequest',
        requestId: 'prepare-wrong-digest',
        transferId,
        manifest: good,
        manifestDigest: 'f'.repeat(64),
      })
      expect(wrongDigest).toMatchObject({ ok: false, errorCode: 'digest-mismatch' })
      expect(existsSync(stage(transferId))).toBe(false)
    })

    it('refuses a move that does not fit, naming both figures, before creating a stage', async () => {
      const transferId = randomUUID()
      const response = await prepare(transferId, moveManifest(transferId, null, 2 ** 52))
      expect(response).toMatchObject({ ok: false, errorCode: 'capacity-exceeded' })
      expect(response.error).toMatch(/this machine has \d+ bytes free; the move needs \d+/)
      expect(response.error).toContain(String(2 ** 52))
      expect(existsSync(stage(transferId))).toBe(false)
    })

    it('answers the space a preflight asks for, with no stage at all', async () => {
      const status = await invoke('serverTransferInspectRequest', {
        type: 'serverTransferInspectRequest',
        requestId: 'preflight',
        requiredBytes: 1234,
      })
      expect(status).toMatchObject({
        ok: true,
        state: 'idle',
        space: { requiredBytes: 1234, sufficient: true },
      })
      expect(status.space?.availableBytes).toBeGreaterThan(1234)
    })

    it('refuses prepare while a legacy source transfer journal is active', async () => {
      await mkdir(join(stateRoot, '.server-transfer'), { recursive: true })
      await writeFile(
        join(stateRoot, '.server-transfer', 'journal.json'),
        JSON.stringify({ state: 'validated' }),
      )
      const transferId = randomUUID()
      expect(await prepare(transferId, moveManifest(transferId, null))).toMatchObject({
        ok: false,
        errorCode: 'refused',
        error: 'finish or clear the previous transfer, then update this machine',
      })
    })

    it('a reservation takes no bytes and its abort leaves nothing', async () => {
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, null)
      const manifestDigest = digest(manifest)
      expect(await prepare(transferId, manifest)).toMatchObject({
        ok: true,
        state: 'staging',
        receivedBytes: 0,
        space: { sufficient: true },
      })
      expect(
        await sendChunk(transferId, manifestDigest, 'manifest', 0, Buffer.from('x')),
      ).toMatchObject({ ok: false, errorCode: 'invalid-request' })
      expect(await validate(transferId, manifestDigest)).toMatchObject({ ok: false })
      expect(
        await invoke('serverTransferAbortRequest', {
          type: 'serverTransferAbortRequest',
          requestId: 'abort-reservation',
          transferId,
          manifestDigest,
          reason: 'final-package',
        }),
      ).toMatchObject({ ok: true, state: 'aborted', cleaned: true })
      expect(existsSync(stage(transferId))).toBe(false)
    })
  })

  /**
   * THE SERVER MOVES BACK (POD-9199): this machine was the server, its old address says where the
   * server went, and the move needs that same address. Real sockets on both sides of the handover.
   */
  describe('on a machine whose old address says the server moved', () => {
    const PORT = 24_444
    const old = {
      bindHost: '0.0.0.0',
      port: PORT,
      statement: signMoveStatement(mintUpdateSigningKey(), {
        kind: 'machine',
        movedTo: 'http://192.0.2.10:18787',
        at: '2026-12-22T09:00:00.000Z',
      }),
    }
    /** Who answers at the address: the notice, the move's candidate listener, or nobody. */
    const answering = async (): Promise<'notice' | 'candidate' | 'nobody'> => {
      try {
        const answer = await fetch(`http://127.0.0.1:${PORT}/live/where?use=daemon`, {
          headers: { [MACHINE_PROOF_HEADER]: 'token m1 t1', connection: 'close' },
        })
        const body = (await answer.json()) as { error?: string; moving?: boolean }
        if (body.error === 'server-moved') return 'notice'
        return body.moving ? 'candidate' : 'nobody'
      } catch {
        return 'nobody'
      }
    }
    beforeEach(async () => {
      // The candidate listener is off in a test runner, except here.
      vi.stubEnv('VITEST', '')
      saveConfig({ mode: 'daemon', serverUrl: 'ws://192.0.2.10:18787', serverMovedTo: old })
      expect(await startMovedNotice(loadConfig())).toBe(true)
      expect(await answering()).toBe('notice')
    })
    afterEach(async () => {
      vi.unstubAllEnvs()
      await pauseMovedNotice()
      await startMovedNotice({})
    })

    it('the move gets the address, and a move that stops gives it back to the notice', async () => {
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, null)
      expect(await prepare(transferId, manifest)).toMatchObject({ ok: true })
      expect(await answering()).toBe('candidate')
      expect(
        await invoke('serverTransferAbortRequest', {
          type: 'serverTransferAbortRequest',
          requestId: 'abort-move-back',
          transferId,
          manifestDigest: digest(manifest),
        }),
      ).toMatchObject({ ok: true, state: 'aborted' })
      expect(await answering()).toBe('notice')
    })

    it('the promoted server finds the address free, and nothing says it moved any more', async () => {
      const { transferId, manifestDigest } = await staged()
      let atRestart: string | undefined
      expect(
        await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
          restartAfterTransfer: async (expected) => {
            atRestart = await answering()
            return expected
          },
        }),
      ).toMatchObject({ ok: true, state: 'promoted' })
      expect(atRestart).toBe('nobody')
      forgetConfig()
      expect(loadConfig()).toMatchObject({ mode: 'server', port: PORT })
      expect(loadConfig().serverMovedTo).toBeUndefined()
      expect(await answering()).toBe('nobody')
    })

    it('a daemon that crashed and started again gives the address up when it promotes', async () => {
      // As after the crash: no candidate listener in this process, and the notice answers.
      vi.stubEnv('VITEST', 'true')
      const { transferId, manifestDigest } = await staged()
      await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
        serverTransferCrashPoint: (point) => {
          if (point === 'after-install-before-config') throw new Error('crash')
        },
      })
      expect(await answering()).toBe('notice')
      let atRestart: string | undefined
      expect(
        await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
          restartAfterTransfer: async (expected) => {
            atRestart = await answering()
            return expected
          },
        }),
      ).toMatchObject({ ok: true, state: 'promoted' })
      expect(atRestart).toBe('nobody')
    })
  })

  describe('the stream', () => {
    it('takes the manifest, then every part in order; a part of no bytes is made, not sent', async () => {
      const big = Buffer.alloc(SERVER_TRANSFER_MAX_CHUNK_BYTES + 17, 3)
      const pkg = syntheticPackage([Buffer.from('rows'), Buffer.alloc(0), big])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      await stream(transferId, manifestDigest, pkg)
      expect(await readFile(stage(transferId, 'package', 'manifest.json'))).toEqual(pkg.manifest)
      expect(await readFile(stage(transferId, 'package', 'parts', '000000'), 'utf8')).toBe('rows')
      expect((await readFile(stage(transferId, 'package', 'parts', '000001'))).length).toBe(0)
      expect(await readFile(stage(transferId, 'package', 'parts', '000002'))).toEqual(big)
      const status = await invoke('serverTransferInspectRequest', {
        type: 'serverTransferInspectRequest',
        requestId: 'status-stream',
        transferId,
        manifestDigest,
      })
      expect(status).toMatchObject({
        state: 'staging',
        receivedBytes: pkg.manifest.length + 4 + big.length,
      })
    })

    it('compares a chunk sent again, refuses a gap, an overrun and a different resend', async () => {
      const pkg = syntheticPackage([Buffer.from('abcdef'), Buffer.from('ghij')])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      // A part before the manifest is a gap.
      expect(await sendChunk(transferId, manifestDigest, 0, 0, Buffer.from('abc'))).toMatchObject({
        ok: false,
        errorCode: 'offset-gap',
      })
      await sendChunk(transferId, manifestDigest, 'manifest', 0, pkg.manifest)
      await sendChunk(transferId, manifestDigest, 0, 0, Buffer.from('abc'))
      expect(await sendChunk(transferId, manifestDigest, 0, 0, Buffer.from('abc'))).toMatchObject({
        ok: true,
        idempotent: true,
      })
      expect(await sendChunk(transferId, manifestDigest, 0, 0, Buffer.from('abX'))).toMatchObject({
        ok: false,
        errorCode: 'conflicting-digest',
      })
      expect(await sendChunk(transferId, manifestDigest, 0, 3, Buffer.from('defgh'))).toMatchObject(
        { ok: false, errorCode: 'size-mismatch' },
      )
      expect(await sendChunk(transferId, manifestDigest, 1, 0, Buffer.from('ghij'))).toMatchObject({
        ok: false,
        errorCode: 'offset-gap',
      })
      // Not received whole: no import.
      expect(await validate(transferId, manifestDigest)).toMatchObject({
        ok: false,
        errorCode: 'size-mismatch',
      })
      // A resume from the target's count.
      const prepared = await prepare(transferId, manifest)
      expect(prepared).toMatchObject({
        ok: true,
        idempotent: true,
        receivedBytes: pkg.manifest.length + 3,
      })
    })

    it("refuses a package manifest that does not match the move's", async () => {
      const pkg = syntheticPackage([Buffer.from('rows')])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      const forged = Buffer.from(pkg.manifest)
      forged[5] = (forged[5] ?? 0) ^ 1
      expect(await sendChunk(transferId, manifestDigest, 'manifest', 0, forged)).toMatchObject({
        ok: false,
        errorCode: 'digest-mismatch',
      })
      // Nothing past it was taken: the manifest is still the next thing expected.
      expect(await sendChunk(transferId, manifestDigest, 0, 0, Buffer.from('rows'))).toMatchObject({
        ok: false,
        errorCode: 'offset-gap',
      })
    })

    it('loops through partial writes and refuses a zero-byte short write', async () => {
      const writes: number[] = []
      const handle = {
        write: async (_data: Buffer, _at: number, length: number) => {
          const bytesWritten = Math.min(length, 2)
          writes.push(bytesWritten)
          return { bytesWritten }
        },
      }
      await writeFully(handle as never, Buffer.from('abcde'), 0)
      expect(writes).toEqual([2, 2, 1])
      const stuck = { write: async () => ({ bytesWritten: 0 }) }
      await expect(writeFully(stuck as never, Buffer.from('a'), 0)).rejects.toThrow(
        'short transfer write',
      )
    })
  })

  describe('the import', () => {
    it("runs the server's importer on the received package and proves the candidate", async () => {
      const seen: ImportInput[] = []
      const pkg = syntheticPackage([Buffer.from('rows')])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      await stream(transferId, manifestDigest, pkg)
      const result = await validate(
        transferId,
        manifestDigest,
        {},
        {
          importServerMove: fakeImporter({ seen }),
        },
      )
      expect(result).toMatchObject({
        ok: true,
        state: 'validated',
        proof: {
          operationId: 'operation-1',
          transferId,
          manifestDigest,
          targetMachineId,
          ...FACTS,
        },
      })
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({
        candidateDir: stage(transferId, 'server'),
        packageDir: stage(transferId, 'package'),
        sourceMachineId: 'source-machine',
        targetMachineId,
        transferId,
        vaultDataKey: null,
        installVaultDataKey: null,
      })
      // A validate again answers from the stage; it imports nothing twice.
      expect(
        await validate(
          transferId,
          manifestDigest,
          {},
          { importServerMove: fakeImporter({ seen }) },
        ),
      ).toMatchObject({ ok: true, state: 'validated', idempotent: true })
      expect(seen).toHaveLength(1)
      // The live state folder is untouched until promote.
      expect(existsSync(join(stateRoot, 'podium.db'))).toBe(false)
    })

    it('answers `importing` while a large import runs, then the proof', async () => {
      let release = () => {}
      const hold = new Promise<void>((resolve) => {
        release = resolve
      })
      const importer = fakeImporter({ hold })
      const pkg = syntheticPackage([Buffer.from('rows')])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      await stream(transferId, manifestDigest, pkg)
      expect(
        await validate(
          transferId,
          manifestDigest,
          {},
          { importServerMove: importer, answerWaitMs: 10 },
        ),
      ).toMatchObject({ ok: true, state: 'importing' })
      expect(
        await invoke('serverTransferInspectRequest', {
          type: 'serverTransferInspectRequest',
          requestId: 'status-importing',
          transferId,
          manifestDigest,
        }),
      ).toMatchObject({ ok: true, state: 'importing' })
      release()
      expect(
        await validate(
          transferId,
          manifestDigest,
          {},
          { importServerMove: importer, answerWaitMs: 2_000 },
        ),
      ).toMatchObject({ ok: true, state: 'validated', proof: FACTS })
    })

    it('reports a refused import to every validate, and the abort clears the stage', async () => {
      const pkg = syntheticPackage([Buffer.from('rows')])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      await stream(transferId, manifestDigest, pkg)
      const importer = fakeImporter({
        fail: 'server transfer requires both enrolled machines',
      })
      for (let i = 0; i < 2; i += 1) {
        expect(
          await validate(transferId, manifestDigest, {}, { importServerMove: importer }),
        ).toMatchObject({
          ok: false,
          state: 'staging',
          errorCode: 'import-failed',
          error: 'server transfer requires both enrolled machines',
        })
      }
      expect(
        await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
          restartAfterTransfer: echo,
        }),
      ).toMatchObject({ ok: false, errorCode: 'invalid-request' })
      expect(
        await invoke('serverTransferAbortRequest', {
          type: 'serverTransferAbortRequest',
          requestId: 'abort-failed-import',
          transferId,
          manifestDigest,
        }),
      ).toMatchObject({ ok: true, cleaned: true })
      expect(existsSync(stage(transferId))).toBe(false)
    })

    it('an abort stops a running import and leaves nothing', async () => {
      let release = () => {}
      const hold = new Promise<void>((resolve) => {
        release = resolve
      })
      const pkg = syntheticPackage([Buffer.from('rows')])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      await stream(transferId, manifestDigest, pkg)
      expect(
        await validate(
          transferId,
          manifestDigest,
          {},
          { importServerMove: fakeImporter({ hold }), answerWaitMs: 10 },
        ),
      ).toMatchObject({ state: 'importing' })
      const aborted = invoke('serverTransferAbortRequest', {
        type: 'serverTransferAbortRequest',
        requestId: 'abort-running-import',
        transferId,
        manifestDigest,
      })
      release()
      expect(await aborted).toMatchObject({ ok: true, cleaned: true })
      expect(existsSync(stage(transferId))).toBe(false)
      expect(existsSync(join(stateRoot, 'podium.db'))).toBe(false)
    })
  })

  describe('the vault keys', () => {
    // Obviously fake: fixed patterns, never a real key.
    const dataKey = Buffer.alloc(32, 0x5a)
    const installKey = Buffer.alloc(32, 0x6b)

    async function received(): Promise<{ transferId: string; manifestDigest: string }> {
      await mkdir(join(stateRoot, 'keys'), { recursive: true })
      const pkg = syntheticPackage([Buffer.from('rows')])
      const transferId = randomUUID()
      const manifest = moveManifest(transferId, pkg.pkg)
      const manifestDigest = digest(manifest)
      await prepare(transferId, manifest)
      await stream(transferId, manifestDigest, pkg)
      return { transferId, manifestDigest }
    }

    it('hands both keys to the import, creates the key file, and never writes a key to the stage', async () => {
      const { transferId, manifestDigest } = await received()
      const seen: ImportInput[] = []
      const keys: Buffer[] = []
      const result = await validate(
        transferId,
        manifestDigest,
        {
          vaultDataKey: dataKey.toString('base64'),
          vaultCheck: vaultCheckValue(dataKey, transferId),
          installVaultDataKey: installKey.toString('base64'),
          installVaultCheck: vaultCheckValue(installKey, transferId),
        },
        { importServerMove: fakeImporter({ seen, keys }) },
      )
      expect(result).toMatchObject({
        ok: true,
        state: 'validated',
        vaultCheck: vaultCheckValue(dataKey, transferId),
      })
      expect(keys[0]).toEqual(dataKey)
      expect(seen[0]?.vaultKeyFile).toBe(process.env.PODIUM_VAULT_KEY_FILE)
      expect(existsSync(process.env.PODIUM_VAULT_KEY_FILE!)).toBe(true)
      // The import has settled: the daemon wiped what it was handed.
      expect(seen[0]?.vaultDataKey?.equals(Buffer.alloc(32))).toBe(true)
      expect(seen[0]?.installVaultDataKey?.equals(Buffer.alloc(32))).toBe(true)
      for (const key of [dataKey, installKey]) {
        expect(await filesHolding(join(stateRoot, '.server-transfer'), key)).toEqual([])
      }
      // The abort removes the key file this move created.
      await invoke('serverTransferAbortRequest', {
        type: 'serverTransferAbortRequest',
        requestId: 'abort-keys',
        transferId,
        manifestDigest,
      })
      expect(existsSync(process.env.PODIUM_VAULT_KEY_FILE!)).toBe(false)
    })

    it('refuses a key whose check value differs, with its own check value, before importing', async () => {
      const { transferId, manifestDigest } = await received()
      const seen: ImportInput[] = []
      const result = await validate(
        transferId,
        manifestDigest,
        {
          vaultDataKey: dataKey.toString('base64'),
          vaultCheck: vaultCheckValue(Buffer.alloc(32, 1), transferId),
        },
        { importServerMove: fakeImporter({ seen }) },
      )
      expect(result).toMatchObject({
        ok: false,
        errorCode: 'refused',
        vaultCheck: vaultCheckValue(dataKey, transferId),
      })
      expect(seen).toEqual([])
    })

    it('keeps a key file this machine already had when the move is aborted', async () => {
      const keyFile = process.env.PODIUM_VAULT_KEY_FILE!
      await mkdir(join(keyFile, '..'), { recursive: true })
      await writeFile(keyFile, `${Buffer.alloc(32, 0x11).toString('base64')}\n`, { mode: 0o600 })
      const { transferId, manifestDigest } = await received()
      await validate(transferId, manifestDigest, {
        vaultDataKey: dataKey.toString('base64'),
        vaultCheck: vaultCheckValue(dataKey, transferId),
      })
      await invoke('serverTransferAbortRequest', {
        type: 'serverTransferAbortRequest',
        requestId: 'abort-kept-key',
        transferId,
        manifestDigest,
      })
      expect(existsSync(keyFile)).toBe(true)
    })
  })

  describe('promote', () => {
    async function liveOriginals(): Promise<void> {
      await writeFile(join(stateRoot, 'podium.db'), 'original-database')
      await writeFile(join(stateRoot, 'podium.db-wal'), 'original-wal')
      await mkdir(join(stateRoot, 'transcripts'), { recursive: true })
      await writeFile(join(stateRoot, 'transcripts', 'session.txt'), 'original-transcript')
      await writeFile(join(stateRoot, 'transcripts', 'daemon-own.jsonl'), 'daemon-transcript')
      await writeFile(join(stateRoot, 'daemon.secret'), 'target-daemon-secret')
      saveConfig({ mode: 'daemon', serverUrl: 'wss://source.example.com' })
    }

    async function expectPromoted(transferId: string): Promise<void> {
      for (const [path, content] of Object.entries(CANDIDATE)) {
        expect(await readFile(join(stateRoot, path), 'utf8')).toBe(content)
      }
      // An old journal never meets the new database: the live companion moved aside with it.
      expect(existsSync(join(stateRoot, 'podium.db-wal'))).toBe(false)
      expect(await readFile(stage(transferId, 'backup', 'podium.db'), 'utf8')).toBe(
        'original-database',
      )
      expect(await readFile(stage(transferId, 'backup', 'podium.db-wal'), 'utf8')).toBe(
        'original-wal',
      )
      expect(
        await readFile(stage(transferId, 'backup', 'transcripts', 'session.txt'), 'utf8'),
      ).toBe('original-transcript')
      // The daemon's own files under the same folder names stay: files move, never folders.
      expect(await readFile(join(stateRoot, 'transcripts', 'daemon-own.jsonl'), 'utf8')).toBe(
        'daemon-transcript',
      )
      expect(await readFile(join(stateRoot, 'daemon.secret'), 'utf8')).toBe('target-daemon-secret')
      expect(JSON.parse(await readFile(join(stateRoot, 'config.json'), 'utf8'))).toMatchObject({
        mode: 'server',
        bindHost: '0.0.0.0',
        port: 24_444,
      })
    }

    it('moves the candidate into place, proves serving, and answers again idempotently', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      let served = 0
      const promote = await invoke(
        'serverTransferPromoteRequest',
        promoteInput(transferId, manifestDigest),
        {
          restartAfterTransfer: async (expected) => {
            served += 1
            return expected
          },
        },
      )
      expect(promote).toMatchObject({
        ok: true,
        state: 'promoted',
        idempotent: false,
        servingProof: {
          operationId: 'operation-1',
          transferId,
          manifestDigest,
          targetMachineId,
          ...FACTS,
          publicUrl: 'https://podium.example.com',
          bindHost: '0.0.0.0',
          health: 'serving',
        },
      })
      await expectPromoted(transferId)
      expect(
        await invoke('serverTransferPromoteRequest', {
          ...promoteInput(transferId, manifestDigest),
          requestId: 'promote-again',
        }),
      ).toMatchObject({ ok: true, state: 'promoted', idempotent: true })
      expect(served).toBe(1)
      expect(
        await invoke('serverTransferInspectRequest', {
          type: 'serverTransferInspectRequest',
          requestId: 'status-promoted',
          transferId,
          manifestDigest,
        }),
      ).toMatchObject({ ok: true, state: 'promoted', publicUrl: 'https://podium.example.com' })
      expect(JSON.parse(await readFile(stage(transferId, 'state.json'), 'utf8'))).toMatchObject({
        state: 'promoted',
        servingProof: { health: 'serving' },
      })
    })

    it('a promote asked again while the first one runs waits for it, and starts nothing twice', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      let served = 0
      let serve!: () => void
      const serving = new Promise<void>((resolve) => {
        serve = resolve
      })
      const options = {
        restartAfterTransfer: async (expected: ServerTransferServingProof) => {
          served += 1
          await serving
          return expected
        },
      }
      const input = promoteInput(transferId, manifestDigest)
      const first = invoke('serverTransferPromoteRequest', input, options)
      await vi.waitFor(() => expect(served).toBe(1))
      const second = invoke(
        'serverTransferPromoteRequest',
        { ...input, requestId: 'promote-meanwhile' },
        options,
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(served).toBe(1)
      serve()
      expect(await first).toMatchObject({ ok: true, state: 'promoted', idempotent: false })
      expect(await second).toMatchObject({ ok: true, state: 'promoted', idempotent: true })
      expect(served).toBe(1)
    })

    /** A server that starts when `serve` is called and never by itself. */
    function slowServer() {
      let serve!: () => void
      const serving = new Promise<void>((resolve) => {
        serve = resolve
      })
      const starts: number[] = []
      const report: ServerStartReport = {
        state: 'starting',
        runningMs: 70_000,
        quietMs: 5_000,
        failedStarts: 0,
        step: 'backfill',
      }
      return {
        serve: () => serve(),
        starts,
        report,
        restartAfterTransfer: async (
          expected: ServerTransferServingProof,
          tell: (start: ServerStartReport) => void,
        ) => {
          starts.push(1)
          tell(report)
          await serving
          return expected
        },
      }
    }

    it('a server that starts slowly is waited for: each answer says how far it is, the last one that it serves', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      const server = slowServer()
      const ask = async (answerWaitMs = 20) =>
        await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
          restartAfterTransfer: server.restartAfterTransfer,
          answerWaitMs,
        })
      await vi.waitFor(async () =>
        expect(await ask()).toMatchObject({
          ok: true,
          state: 'promoting',
          serverStart: server.report,
        }),
      )
      expect(await ask()).toMatchObject({ ok: true, state: 'promoting' })
      // Nothing else may take the machine meanwhile, and nothing may drop the move.
      const other = randomUUID()
      expect(await prepare(other, moveManifest(other, null))).toMatchObject({ ok: false })
      expect(
        await invoke('serverTransferPromoteRequest', {
          ...promoteInput(transferId, manifestDigest),
          port: 24_445,
        }),
      ).toMatchObject({ ok: false, errorCode: 'uncertain-commit' })
      server.serve()
      expect(await ask(30_000)).toMatchObject({ ok: true, state: 'promoted' })
      expect(server.starts).toHaveLength(1)
      await expectPromoted(transferId)
    })

    it('a server that does not start is reported with its reason, and the promotion can run again', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      const input = promoteInput(transferId, manifestDigest)
      expect(
        await invoke('serverTransferPromoteRequest', input, {
          restartAfterTransfer: async () => {
            throw new Error('the port is taken')
          },
        }),
      ).toMatchObject({ ok: false, state: 'promoting', error: 'the port is taken' })
      // Still `promoting` on disk: a server that comes up later serves nobody before its proof.
      expect(JSON.parse(await readFile(stage(transferId, 'state.json'), 'utf8')).state).toBe(
        'promoting',
      )
      expect(
        await invoke('serverTransferInspectRequest', {
          type: 'serverTransferInspectRequest',
          requestId: 'status-failed',
          transferId,
          manifestDigest,
        }),
      ).toMatchObject({ ok: false, state: 'promoting', error: 'the port is taken' })
      expect(
        await invoke('serverTransferPromoteRequest', input, { restartAfterTransfer: echo }),
      ).toMatchObject({ ok: true, state: 'promoted' })
      await expectPromoted(transferId)
    })

    it('a move an earlier daemon left `uncertain` can be finished', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      const input = promoteInput(transferId, manifestDigest)
      await invoke('serverTransferPromoteRequest', input, {
        restartAfterTransfer: async () => {
          throw new Error('topology health gate timed out')
        },
      })
      const file = stage(transferId, 'state.json')
      const meta = JSON.parse(await readFile(file, 'utf8'))
      await writeFile(file, JSON.stringify({ ...meta, state: 'uncertain' }))
      expect(
        await invoke('serverTransferInspectRequest', {
          type: 'serverTransferInspectRequest',
          requestId: 'status-uncertain',
          transferId,
          manifestDigest,
        }),
      ).toMatchObject({ state: 'promoting' })
      expect(
        await invoke('serverTransferPromoteRequest', input, { restartAfterTransfer: echo }),
      ).toMatchObject({ ok: true, state: 'promoted' })
      await expectPromoted(transferId)
    })

    it('a promote with another idempotency key or endpoint is refused', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
        restartAfterTransfer: echo,
      })
      expect(
        await invoke('serverTransferPromoteRequest', {
          ...promoteInput(transferId, manifestDigest),
          port: 24_445,
        }),
      ).toMatchObject({ ok: false, errorCode: 'conflicting-digest' })
    })

    it('never persists serving proof when the health callback does not echo the bound proof', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      const response = await invoke(
        'serverTransferPromoteRequest',
        promoteInput(transferId, manifestDigest),
        {
          restartAfterTransfer: async (expected) => ({
            ...expected,
            publicUrl: 'https://wrong.example.com',
          }),
        },
      )
      expect(response).toMatchObject({
        ok: false,
        state: 'promoting',
        errorCode: 'uncertain-commit',
      })
      const journal = JSON.parse(await readFile(stage(transferId, 'state.json'), 'utf8'))
      expect(journal).toMatchObject({ state: 'promoting', manifestDigest })
      expect(journal).not.toHaveProperty('servingProof')
    })

    it('refuses a live path behind a link before any file moves', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      await rm(join(stateRoot, 'artifacts'), { recursive: true, force: true })
      await mkdir(join(stateRoot, 'outside'), { recursive: true })
      await symlink(join(stateRoot, 'outside'), join(stateRoot, 'artifacts'))
      const response = await invoke(
        'serverTransferPromoteRequest',
        promoteInput(transferId, manifestDigest),
        { restartAfterTransfer: echo },
      )
      expect(response).toMatchObject({ ok: false })
      expect(await readFile(join(stateRoot, 'podium.db'), 'utf8')).toBe('original-database')
      expect(await readdir(join(stateRoot, 'outside'))).toEqual([])
    })

    for (const point of [
      'before-backup',
      'after-backup',
      'after-promoting-journal',
      'after-install-before-config',
      'after-config-before-health',
      'after-health-before-proof',
    ] as const) {
      it(`recovers idempotently after a simulated process crash at ${point}`, async () => {
        const { transferId, manifestDigest } = await staged()
        await liveOriginals()
        let crashed = false
        let served = 0
        const serve = async (expected: ServerTransferServingProof) => {
          served += 1
          return expected
        }
        const first = await invoke(
          'serverTransferPromoteRequest',
          promoteInput(transferId, manifestDigest),
          {
            restartAfterTransfer: serve,
            serverTransferCrashPoint: (observed) => {
              if (!crashed && observed === point) {
                crashed = true
                throw new Error(`simulated crash at ${point}`)
              }
            },
          },
        )
        const moved = point !== 'before-backup' && point !== 'after-backup'
        expect(first).toMatchObject({ ok: false, state: moved ? 'promoting' : 'validated' })
        expect(
          JSON.parse(await readFile(stage(transferId, 'state.json'), 'utf8')),
        ).not.toHaveProperty('servingProof')

        const retry = await invoke(
          'serverTransferPromoteRequest',
          { ...promoteInput(transferId, manifestDigest), requestId: `retry-${point}` },
          { restartAfterTransfer: serve },
        )
        expect(retry).toMatchObject({ ok: true, state: 'promoted' })
        await expectPromoted(transferId)
        expect(served).toBe(point === 'after-health-before-proof' ? 2 : 1)
      })
    }

    /**
     * THE SERVER MOVES BACK (POD-9212): this machine still holds the journal of its own move away,
     * which refuses every start of the server it retired. The server that arrives must start, and
     * the retired one never may.
     */
    describe('on a machine the server once moved away from', () => {
      const journalPath = () => join(stateRoot, '.server-transfer', 'journal.json')
      const sourceJournal = (state: string) =>
        `${JSON.stringify({ formatVersion: 2, state, record: { transferId: 'the-move-away' } })}\n`
      async function movedAway(state = 'committed'): Promise<void> {
        await liveOriginals()
        await mkdir(join(stateRoot, '.server-transfer'), { recursive: true })
        await writeFile(journalPath(), sourceJournal(state))
      }

      it('the arriving server starts without that journal, which stays beside the old database', async () => {
        await movedAway()
        const { transferId, manifestDigest } = await staged()
        let heldAtStart: boolean | undefined
        expect(
          await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
            restartAfterTransfer: async (expected) => {
              heldAtStart = existsSync(journalPath())
              return expected
            },
          }),
        ).toMatchObject({ ok: true, state: 'promoted' })
        expect(heldAtStart).toBe(false)
        await expectPromoted(transferId)
        expect(
          await readFile(stage(transferId, 'backup', '.server-transfer', 'journal.json'), 'utf8'),
        ).toBe(sourceJournal('committed'))
      })

      for (const point of [
        'before-backup',
        'after-backup',
        'after-promoting-journal',
        'after-install-before-journal',
        'after-install-before-config',
        'after-config-before-health',
      ] as const) {
        it(`a crash at ${point} never leaves the retired database free to start`, async () => {
          await movedAway()
          const { transferId, manifestDigest } = await staged()
          await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
            restartAfterTransfer: echo,
            serverTransferCrashPoint: (observed) => {
              if (observed === point) throw new Error(`simulated crash at ${point}`)
            },
          })
          const database = await readFile(join(stateRoot, 'podium.db'), 'utf8')
          const arrived =
            point === 'after-install-before-config' || point.startsWith('after-config')
          expect(existsSync(journalPath())).toBe(!arrived)
          if (arrived) expect(database).toBe('candidate-database')

          expect(
            await invoke(
              'serverTransferPromoteRequest',
              { ...promoteInput(transferId, manifestDigest), requestId: `again-${point}` },
              { restartAfterTransfer: echo },
            ),
          ).toMatchObject({ ok: true, state: 'promoted' })
          await expectPromoted(transferId)
          expect(existsSync(journalPath())).toBe(false)
        })
      }

      it('a move back that stops before the switch leaves the journal in force', async () => {
        await movedAway()
        const { transferId, manifestDigest } = await staged()
        expect(
          await invoke('serverTransferAbortRequest', {
            type: 'serverTransferAbortRequest',
            requestId: 'abort-move-back',
            transferId,
            manifestDigest,
          }),
        ).toMatchObject({ ok: true, state: 'aborted' })
        expect(await readFile(journalPath(), 'utf8')).toBe(sourceJournal('committed'))
        expect(await readFile(join(stateRoot, 'podium.db'), 'utf8')).toBe('original-database')
      })

      it('a journal of a move that has not ended is never moved aside', async () => {
        await liveOriginals()
        const { transferId, manifestDigest } = await staged()
        await writeFile(journalPath(), sourceJournal('commit-uncertain'))
        await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
          restartAfterTransfer: echo,
        })
        expect(await readFile(journalPath(), 'utf8')).toBe(sourceJournal('commit-uncertain'))
      })
    })

    it('acknowledges promoted proof durably and retires only after the reply', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
        restartAfterTransfer: echo,
      })
      let retired = 0
      const ack = {
        type: 'serverTransferAcknowledgeRequest',
        requestId: 'ack',
        transferId,
        manifestDigest,
      }
      expect(
        await invoke('serverTransferAcknowledgeRequest', ack, {
          retireAfterTransfer: () => {
            retired += 1
          },
        }),
      ).toMatchObject({ ok: true, acknowledged: true, idempotent: false })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(retired).toBe(1)
      expect(
        await invoke(
          'serverTransferAcknowledgeRequest',
          { ...ack, requestId: 'ack-again' },
          {
            retireAfterTransfer: () => {
              retired += 1
            },
          },
        ),
      ).toMatchObject({ ok: true, idempotent: true })
    })

    it('a promoted move cannot be aborted', async () => {
      const { transferId, manifestDigest } = await staged()
      await liveOriginals()
      await invoke('serverTransferPromoteRequest', promoteInput(transferId, manifestDigest), {
        restartAfterTransfer: echo,
      })
      expect(
        await invoke('serverTransferAbortRequest', {
          type: 'serverTransferAbortRequest',
          requestId: 'abort-promoted',
          transferId,
          manifestDigest,
        }),
      ).toMatchObject({ ok: false, errorCode: 'committed' })
      expect(await readFile(join(stateRoot, 'podium.db'), 'utf8')).toBe('candidate-database')
    })

    // POD-9229: a stage of 0.4.0 (version 1) that had begun to take over keeps the originals too.
    it.each([
      ['validated', true],
      ['promoting', false],
      ['uncertain', false],
      ['promoted', false],
    ])('the abort of a %s stage that 0.4.0 wrote clears it: %s', async (state, cleared) => {
      const transferId = randomUUID()
      const original = join(stage(transferId), 'backup', 'originals', 'portable', 'podium.db')
      await mkdir(join(original, '..'), { recursive: true })
      await writeFile(original, 'the original')
      await writeFile(
        join(stage(transferId), 'state.json'),
        JSON.stringify({ version: 1, transferId, manifestDigest: 'digest-1', state }),
      )
      expect(
        await invoke('serverTransferAbortRequest', {
          type: 'serverTransferAbortRequest',
          requestId: 'abort-old-stage',
          transferId,
          manifestDigest: 'digest-1',
          reason: 'boot-recovery',
        }),
      ).toMatchObject({ ok: cleared })
      expect(existsSync(original)).toBe(!cleared)
    })
  })
})
