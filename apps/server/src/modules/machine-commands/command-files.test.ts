/**
 * COMMAND FILES, THE READ SIDE (POD-8060), over a real store on both engines and a memory bucket:
 * staging outside any transaction, rows at creation, the two removal rules in every place a
 * command ends, `handedOver`, `scrubOnEnd`, a resolved file, the daemon's read frames and the
 * orphan audit's protection of a file whose command waits a day.
 *
 * The test kind is `test.probe`, declared here with the files each case needs. The daemon is
 * played by the test through the machine command service, as `machine-commands.test.ts` does.
 */
import { createHash } from 'node:crypto'
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { asMachineId, firstAdminMemberId, type MachineId } from '@podium/model'
import type {
  ControlMessage,
  MachineCommandFileDataMessage,
  MachineCommandMessage,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import { currentStoreContext } from '../../store/executor/context'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { bindFileJobStorage } from '../files/job-storage'
import { OrphanAudit } from '../files/orphan-audit'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { MachineNudges } from '../machine-nudges'
import { answerCommandFileRead } from './command-file-reads'
import { answerCommandFileWrite, commandFileDigest } from './command-file-writes'
import {
  COMMAND_FILES_ROOT,
  deleteCommandFiles,
  type StagedFile,
  shareCommandFile,
  stageCommandFile,
} from './command-files'
import {
  cancelMachineCommand,
  createMachineCommand,
  getMachineCommand,
  MACHINE_COMMAND_RETENTION_MS,
  MachineCommandRefusedError,
} from './commands'
import {
  createMachineCommandKinds,
  type MachineCommandKinds,
  type MachineCommandView,
} from './kinds'
import { MachineCommandService } from './service'
import { defineMachineCommandSweepJobs } from './sweep-job-kinds'
import { MACHINE_COMMAND_EXPIRE_JOB, MACHINE_COMMAND_PURGE_JOB } from './sweep-jobs'

const M1 = asMachineId('machine-one')
const M2 = asMachineId('machine-two')
const DB1 = 'db-one'
const START = Date.parse('2026-12-01T10:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

/** Storage that throws when called inside a database transaction (rule 9, acceptance 2). */
function guarded(inner: BlobStorage, calls: string[]): BlobStorage {
  return {
    forWorkspace(workspace) {
      const store = inner.forWorkspace(workspace)
      const guard =
        <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
        (...args: A): R => {
          if (currentStoreContext() !== undefined) {
            throw new Error(`storage ${name} inside a database transaction`)
          }
          calls.push(name)
          return fn(...args)
        }
      return {
        conditionalWrites: store.conditionalWrites,
        put: guard('put', store.put.bind(store)),
        get: guard('get', store.get.bind(store)),
        head: guard('head', store.head.bind(store)),
        delete: guard('delete', store.delete.bind(store)),
        copy: guard('copy', store.copy.bind(store)),
        list: guard('list', store.list.bind(store)),
      }
    },
  }
}

interface Harness {
  readonly store: SessionStore
  readonly kinds: MachineCommandKinds
  readonly jobs: JobKinds
  readonly bucket: MemoryBucket
  readonly storage: BlobStorage
  readonly calls: string[]
  readonly links: Set<MachineId>
  readonly frames: Map<MachineId, ControlMessage[]>
  /** What each end handler saw, in order. */
  readonly ended: MachineCommandView[]
  service: MachineCommandService
  nudges: MachineNudges
  clock: number
}

let h: Harness

const files = () => h.storage.forWorkspace(h.store.workspaceId)
const objectKeys = () =>
  h.bucket
    .names()
    .map((name) => name.slice(name.indexOf('/') + 1))
    .filter((key) => key.startsWith(`${COMMAND_FILES_ROOT}/`))

const newService = (): MachineCommandService => {
  h.nudges = new MachineNudges({ store: h.store, connectedHere: () => [...h.links], poll: false })
  h.nudges.start()
  const service = new MachineCommandService({
    store: h.store,
    nudges: h.nudges,
    kinds: h.kinds,
    send: (machineId, message) => {
      if (!h.links.has(machineId)) return false
      const list = h.frames.get(machineId) ?? []
      list.push(message)
      h.frames.set(machineId, list)
      return true
    },
    linkSupports: (machineId) => h.links.has(machineId),
    mayUseMachine: async () => true,
    mayManageMachine: async () => true,
    now: () => h.clock,
  })
  service.start()
  return service
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  for (const id of [M1, M2]) {
    await store.machines.upsertMachine({
      id,
      name: id,
      hostname: id,
      tokenHash: `token-${id}`,
      ownerUserId: firstAdminMemberId(),
    })
  }
  const bucket = new MemoryBucket({ now: () => h.clock })
  const calls: string[] = []
  const storage = guarded(new MemoryBlobStorage(bucket), calls)
  // As every server role binds it: the worker's expiry deletes what an api process staged.
  bindFileJobStorage(store.database, storage, { runWriter: async (run) => await run() })
  const kinds = createMachineCommandKinds()
  const jobs = createJobKinds()
  h = {
    store,
    kinds,
    jobs,
    bucket,
    storage,
    calls,
    links: new Set(),
    frames: new Map(),
    ended: [],
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
    clock: START,
  }
  kinds.define({
    kind: 'test.probe',
    schema: z.object({ n: z.number(), secret: z.string().optional() }),
    files: {
      out: {
        bundle: { maxBytes: 64 * 1024 * 1024, removeAt: 'flow-end' },
        small: { maxBytes: 1024 * 1024, removeAt: 'flow-end' },
      },
      in: {
        text: { maxBytes: 4 * 1024 * 1024 },
        bundle: { maxBytes: 64 * 1024 * 1024, removeAt: 'flow-end' },
        small: { maxBytes: 1024 * 1024, removeAt: 'flow-end' },
        pkg: { maxBytes: 1024, removeAt: 'flow-end' },
        // A resolved file: the bytes of another command's `pkg`, named in the body's `n`.
        src: {
          maxBytes: 1024,
          from: async (s, command) => {
            const body = command.body as { n: number }
            const row = await s.machineCommandFiles.get(`c${body.n}`, 'pkg')
            if (row === undefined) return undefined
            const object = files()
            return {
              size: row.size,
              sha256: row.sha256 ?? undefined,
              read: async (offset, length) => {
                const got = await object.get(blobKey(row.storageKey), { offset, length })
                if (got === undefined) throw new Error('gone')
                return new Uint8Array(await new Response(got.body).arrayBuffer())
              },
            }
          },
        },
      },
    },
    scrubOnEnd: true,
  })
  kinds.onEnded('test.probe', async (command) => {
    h.ended.push(command)
  })
  defineMachineCommandSweepJobs(jobs, { kinds, now: () => h.clock })
  h.service = newService()
})

afterEach(async () => {
  await h.service.close()
  await h.nudges.close()
  await h.store.close()
})

const flush = async (): Promise<void> => {
  for (let round = 0; round < 3; round++) {
    await h.store.database.wakeUps.settled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await h.nudges.settled()
    await h.service.settled()
  }
}

/** Let the after-commit deletes run. */
const settle = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  await flush()
}

/** The command-file objects in the bucket become `keys` (deletes run after the commit). */
const objectsBecome = async (keys: readonly string[]): Promise<void> => {
  await vi.waitFor(() => expect(objectKeys()).toEqual(keys), { timeout: 5000, interval: 20 })
}

const bytes = (size: number, seed = 7): Uint8Array => {
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i++) out[i] = (i * 13 + seed) % 256
  return out
}

/** Stage, outside any transaction, as a request's stage step does. */
const stage = async (data: Uint8Array): Promise<StagedFile> =>
  await stageCommandFile(h.store, files(), data)

const create = async (
  id: string,
  staged: Record<string, StagedFile> = {},
  extra: { machineId?: MachineId; startBy?: number; body?: unknown } = {},
) =>
  await createMachineCommand(
    h.store,
    {
      id,
      machineId: extra.machineId ?? M1,
      kind: 'test.probe',
      partition: `p:${id}`,
      body: extra.body ?? { n: 1, secret: 'a person’s text' },
      ...(extra.startBy === undefined ? {} : { startBy: extra.startBy }),
      files: staged,
    },
    { kinds: h.kinds, now: h.clock },
  )

/** The daemon states its mark on a socket here: what waits is handed over. */
const mark = async (machineId: MachineId, value = 0): Promise<void> => {
  h.links.add(machineId)
  await h.service.onCommandsReceived(machineId, {
    type: 'machineCommandsReceived',
    databaseId: DB1,
    epoch: 0,
    mark: value,
  })
  await flush()
}

const handedTo = (machineId: MachineId) =>
  (h.frames.get(machineId) ?? []).filter(
    (m): m is MachineCommandMessage => m.type === 'machineCommand',
  )

/** The machine's start and result, in one report batch's transaction. */
const result = async (
  machineId: MachineId,
  id: string,
  state: 'succeeded' | 'failed' = 'succeeded',
) => {
  await h.store.transact(async () => {
    await h.service.reportStarted(machineId, { epoch: 0, id })
    await h.service.reportResult(machineId, { epoch: 0, id, state })
  })
  await settle()
}

let requests = 0
const read = async (
  machineId: MachineId,
  commandId: string,
  name: string,
  offset = 0,
  length = 1024 * 1024,
): Promise<MachineCommandFileDataMessage> =>
  await answerCommandFileRead({ store: h.store, files: files(), kinds: h.kinds }, machineId, {
    type: 'machineCommandFileRead',
    requestId: `r${++requests}`,
    commandId,
    name,
    offset,
    length,
  })

/** The whole file, chunk by chunk, as the daemon reads it. */
const readAll = async (
  machineId: MachineId,
  commandId: string,
  name: string,
  chunk = 1024 * 1024,
) => {
  const parts: Buffer[] = []
  let offset = 0
  for (;;) {
    const got = await read(machineId, commandId, name, offset, chunk)
    if (!got.ok) return got
    const data = Buffer.from(got.dataBase64 ?? '', 'base64')
    parts.push(data)
    offset += data.byteLength
    if (offset >= (got.size ?? 0)) return { ...got, bytes: Buffer.concat(parts) }
  }
}

describe('staging and creation', () => {
  it('stores the bytes before the transaction and only a row in it; the body holds no bytes', async () => {
    const data = bytes(5 * 1024)
    const staged = await stage(data)
    expect(staged).toMatchObject({
      size: data.byteLength,
      sha256: createHash('sha256').update(data).digest('hex'),
    })
    expect(staged.storageKey).toMatch(/^machine-command-files\/[0-9a-f-]{36}$/)
    // The audit is owed before the object exists.
    expect(
      await h.store.database.jobs.get(h.store.workspaceId, 'files.orphan-audit', ''),
    ).toBeDefined()
    await create('c1', { text: staged })
    expect(await h.store.machineCommandFiles.get('c1', 'text')).toMatchObject({
      size: data.byteLength,
      storageKey: staged.storageKey,
    })
    expect(JSON.stringify((await h.store.machineCommands.get('c1'))?.bodyJson)).not.toContain(
      Buffer.from(data).toString('base64').slice(0, 20),
    )
  })

  it('refuses a file its kind does not declare, or one larger than declared', async () => {
    const staged = await stage(bytes(2048))
    await expect(create('c1', { other: staged })).rejects.toMatchObject({ refusal: 'invalid-body' })
    await expect(create('c3', { other: staged })).rejects.toBeInstanceOf(MachineCommandRefusedError)
    await expect(create('c2', { pkg: staged })).rejects.toMatchObject({ refusal: 'body-too-large' })
    expect(await getMachineCommand(h.store, 'c1')).toBeUndefined()
    expect(await h.store.machineCommandFiles.get('c2', 'pkg')).toBeUndefined()
  })

  it('no storage call runs inside a database transaction (the guard throws there)', async () => {
    const staged = await stage(bytes(100))
    await create('c1', { text: staged })
    await mark(M1)
    expect((await readAll(M1, 'c1', 'text')).ok).toBe(true)
    await result(M1, 'c1')
    expect(h.calls).toContain('put')
    expect(h.calls).toContain('get')
    // The object is deleted after the commit, outside it: the guard would have thrown inside.
    await objectsBecome([])
    expect(h.calls).toContain('delete')
  })
})

describe('handedOver (rule 21)', () => {
  it('is false for a command that expired, was cancelled waiting, true once the daemon has it', async () => {
    await create('waits', {}, { startBy: START + 1000 })
    await create('cancelled')
    await cancelMachineCommand(h.store, 'cancelled', { kinds: h.kinds, now: h.clock })
    h.clock = START + 2000
    await runJobNow(h.store.database, h.jobs, {
      kind: MACHINE_COMMAND_EXPIRE_JOB.kind,
      workspace: h.store.workspaceId,
    })
    expect(await getMachineCommand(h.store, 'waits')).toMatchObject({
      state: 'expired',
      handedOver: false,
    })
    expect(await getMachineCommand(h.store, 'cancelled')).toMatchObject({
      state: 'cancelled',
      handedOver: false,
    })
    await create('sent')
    expect((await getMachineCommand(h.store, 'sent'))?.handedOver).toBe(false)
    await mark(M1)
    expect((await getMachineCommand(h.store, 'sent'))?.handedOver).toBe(true)
  })
})

describe('removeAt: command-end', () => {
  const ends: Array<[string, (id: string) => Promise<void>]> = [
    [
      'the machine’s result',
      async (id) => {
        await mark(M1)
        await result(M1, id)
      },
    ],
    [
      'a cancel while it waits',
      async (id) => {
        await cancelMachineCommand(h.store, id, { kinds: h.kinds, now: h.clock })
        await settle()
      },
    ],
    [
      'the background worker’s expiry',
      async (id) => {
        h.clock = START + 2 * 60_000
        await runJobNow(h.store.database, h.jobs, {
          kind: MACHINE_COMMAND_EXPIRE_JOB.kind,
          workspace: h.store.workspaceId,
        })
        await settle()
      },
    ],
    [
      'a deleted machine',
      async (id) => {
        await mark(M1)
        expect((await getMachineCommand(h.store, id))?.handedOver).toBe(true)
        await h.service.onMachineDeleted(M1)
        await settle()
      },
    ],
  ]
  for (const [how, end] of ends) {
    it(`the rows go in the ending transaction and the object after it: ${how}`, async () => {
      const staged = await stage(bytes(300))
      await create('c1', { text: staged }, { startBy: START + 60_000 })
      expect(objectKeys()).toEqual([staged.storageKey])
      await end('c1')
      expect((await getMachineCommand(h.store, 'c1'))?.state).not.toBe('waiting')
      expect(await h.store.machineCommandFiles.get('c1', 'text')).toBeUndefined()
      await objectsBecome([])
      // The end handler ran before the body was emptied, and saw it whole (scrubOnEnd).
      expect(h.ended.at(-1)?.body).toEqual({ n: 1, secret: 'a person’s text' })
      expect(JSON.parse((await h.store.machineCommands.get('c1'))!.bodyJson)).toEqual({})
    })
  }

  it('an object still named by another command’s row is kept', async () => {
    const staged = await stage(bytes(10))
    await create('c1', { text: staged })
    await create('c2', { text: staged })
    await cancelMachineCommand(h.store, 'c1', { kinds: h.kinds, now: h.clock })
    await settle()
    expect(objectKeys()).toEqual([staged.storageKey])
    await cancelMachineCommand(h.store, 'c2', { kinds: h.kinds, now: h.clock })
    await settle()
    await objectsBecome([])
  })
})

describe('removeAt: flow-end', () => {
  it('survives its command’s end, is read by the next command, and goes with deleteCommandFiles', async () => {
    const data = bytes(700, 3)
    await create('c1', { pkg: await stage(data) })
    await mark(M1)
    await result(M1, 'c1')
    expect(await h.store.machineCommandFiles.get('c1', 'pkg')).toBeDefined()
    expect(objectKeys()).toHaveLength(1)
    // Command 2 reads command 1's package as its resolved file `src`: no row, no copy.
    await create('c2', {}, { body: { n: 1 } })
    await mark(M1, 1)
    const got = await readAll(M1, 'c2', 'src', 256)
    expect(got.ok && 'bytes' in got && Buffer.compare(got.bytes, Buffer.from(data))).toBe(0)
    expect(await h.store.machineCommandFiles.get('c2', 'src')).toBeUndefined()
    expect(objectKeys()).toHaveLength(1)
    // The flow ends: in its transaction.
    await h.store.transact(async () => await deleteCommandFiles(h.store, ['c1']))
    await settle()
    expect(await h.store.machineCommandFiles.get('c1', 'pkg')).toBeUndefined()
    await objectsBecome([])
    expect(await read(M1, 'c2', 'src')).toMatchObject({ ok: false, reason: 'no-such-file' })
  })

  it('one never deleted goes with its command at the purge after retention', async () => {
    await create('c1', { pkg: await stage(bytes(5)) })
    await cancelMachineCommand(h.store, 'c1', { kinds: h.kinds, now: h.clock })
    await settle()
    expect(objectKeys()).toHaveLength(1)
    h.clock = START + MACHINE_COMMAND_RETENTION_MS + 1000
    await runJobNow(h.store.database, h.jobs, {
      kind: MACHINE_COMMAND_PURGE_JOB.kind,
      workspace: h.store.workspaceId,
    })
    await settle()
    expect(await h.store.machineCommandFiles.get('c1', 'pkg')).toBeUndefined()
    await objectsBecome([])
  })
})

describe('the daemon reads a file (the machine process answers)', () => {
  it('a staged file in chunks, with its size and hash', async () => {
    const data = bytes(2500)
    await create('c1', { text: await stage(data) })
    await mark(M1)
    const first = await read(M1, 'c1', 'text', 0, 1000)
    expect(first).toMatchObject({
      ok: true,
      size: 2500,
      sha256: createHash('sha256').update(data).digest('hex'),
    })
    expect(Buffer.from(first.dataBase64!, 'base64').byteLength).toBe(1000)
    const all = await readAll(M1, 'c1', 'text', 1000)
    expect('bytes' in all && Buffer.compare(all.bytes, Buffer.from(data))).toBe(0)
  })

  it('refuses another machine’s command, an undeclared name, an unsent or ended command', async () => {
    await create('c1', { text: await stage(bytes(10)) })
    expect(await read(M1, 'c1', 'text')).toMatchObject({ ok: false, reason: 'command-ended' })
    await mark(M1)
    expect(await read(M2, 'c1', 'text')).toMatchObject({ ok: false, reason: 'not-yours' })
    expect(await read(M1, 'c1', 'nope')).toMatchObject({ ok: false, reason: 'not-declared' })
    expect(await read(M1, 'c1', 'pkg')).toMatchObject({ ok: false, reason: 'no-such-file' })
    expect(await read(M1, 'missing', 'text')).toMatchObject({ ok: false, reason: 'no-such-file' })
    await result(M1, 'c1')
    expect(await read(M1, 'c1', 'text')).toMatchObject({ ok: false, reason: 'command-ended' })
  })

  it('a command ended unknown by a new epoch answers command-ended', async () => {
    await create('c1', { text: await stage(bytes(10)) })
    await mark(M1)
    // Another database on the machine: the server starts a new epoch.
    await h.service.onCommandsReceived(M1, {
      type: 'machineCommandsReceived',
      databaseId: 'db-two',
      epoch: 0,
      mark: 0,
    })
    await settle()
    expect((await getMachineCommand(h.store, 'c1'))?.state).toBe('unknown')
    expect(await read(M1, 'c1', 'text')).toMatchObject({ ok: false, reason: 'command-ended' })
    await objectsBecome([])
  })

  it('a reader in another process, which staged nothing, reads the same storage', async () => {
    const data = bytes(64)
    await create('c1', { text: await stage(data) })
    await mark(M1)
    // Another process: its own handle on the same bucket.
    const other = new MemoryBlobStorage(h.bucket).forWorkspace(h.store.workspaceId)
    const got = await answerCommandFileRead({ store: h.store, files: other, kinds: h.kinds }, M1, {
      type: 'machineCommandFileRead',
      requestId: 'x',
      commandId: 'c1',
      name: 'text',
      offset: 0,
      length: 1024,
    })
    expect(Buffer.from(got.dataBase64!, 'base64')).toEqual(Buffer.from(data))
  })
})

describe('a server restart', () => {
  it('3: before the hand-over, the next process hands the command over once and the file is read', async () => {
    const data = bytes(3000)
    await create('c1', { text: await stage(data) })
    // The process ends before the machine took it.
    await h.service.close()
    await h.nudges.close()
    h.service = newService()
    await mark(M1)
    // The daemon has it: its next mark asks for nothing again.
    await mark(M1, 1)
    expect(handedTo(M1).map((m) => m.id)).toEqual(['c1'])
    // A restart during the read: the daemon asks again, from any process.
    const first = await read(M1, 'c1', 'text', 0, 1000)
    await h.service.close()
    await h.nudges.close()
    h.service = newService()
    const again = await read(M1, 'c1', 'text', 0, 1000)
    expect(again.dataBase64).toBe(first.dataBase64)
    await result(M1, 'c1')
    expect((await getMachineCommand(h.store, 'c1'))?.state).toBe('succeeded')
    expect(h.ended.map((c) => c.id)).toEqual(['c1'])
    await objectsBecome([])
  })
})

describe('the orphan audit and command files', () => {
  const audit = async () =>
    await new OrphanAudit(
      files(),
      h.store.workspaceId,
      {
        references: h.store.fileAudit,
        lake: false,
      },
      { now: () => h.clock },
    ).run()

  it('keeps the file of a command that waits a day for its machine, and it is still readable', async () => {
    const data = bytes(40)
    await create('c1', { text: await stage(data) })
    h.clock = START + DAY + 60_000
    const report = await audit()
    expect(report.roots['machine-command-files']).toMatchObject({
      listed: 1,
      referenced: 1,
      deleted: 0,
    })
    await mark(M1)
    const got = await readAll(M1, 'c1', 'text')
    expect('bytes' in got && got.bytes.byteLength).toBe(40)
  })

  it('removes an object a crash left without a row', async () => {
    // Staged, then the process died before the command's transaction.
    await stage(bytes(8))
    h.clock = START + DAY + 60_000
    const report = await audit()
    expect(report.roots['machine-command-files']).toMatchObject({
      listed: 1,
      orphans: 1,
      deleted: 1,
    })
    await objectsBecome([])
  })
})

const CHUNK = 1024 * 1024
const writePart = async (
  commandId: string,
  data: Uint8Array,
  part: number,
  extra: Partial<import('@podium/protocol/daemon').MachineCommandFileWriteMessage> = {},
  storage = files(),
  machineId = M1,
) =>
  await answerCommandFileWrite({ store: h.store, files: storage, kinds: h.kinds }, machineId, {
    type: 'machineCommandFileWrite',
    requestId: `w${++requests}`,
    commandId,
    name: 'bundle',
    generation: 1,
    restart: part === 0,
    part,
    dataBase64: Buffer.from(data).toString('base64'),
    partSha256: createHash('sha256').update(data).digest('hex'),
    last: false,
    ...extra,
  })
const writeAll = async (id: string, data: Uint8Array, generation = 1) => {
  const digests: string[] = []
  const count = Math.max(1, Math.ceil(data.length / CHUNK))
  for (let part = 0; part < count; part++) {
    const chunk = data.subarray(part * CHUNK, (part + 1) * CHUNK)
    digests.push(createHash('sha256').update(chunk).digest('hex'))
    expect(
      await writePart(id, chunk, part, {
        generation,
        last: part === count - 1,
        fileSize: data.length,
      }),
    ).toMatchObject({ ok: true, generation, parts: part + 1 })
  }
  return commandFileDigest(digests)
}

describe('written command files', () => {
  it('can replace a staged file with a new output generation, and refuses a stale row advance', async () => {
    await create('writer', { bundle: await stage(bytes(4)) })
    await mark(M1)
    await writeAll('writer', bytes(5))
    const row = (await h.store.machineCommandFiles.get('writer', 'bundle'))!
    expect(row).toMatchObject({ generation: 1, parts: 1, size: 5 })
    expect(
      await h.store.machineCommandFiles.saveWritten(
        { ...row, size: 9 },
        { ...row, generation: 99 },
      ),
    ).toBe(false)
    expect((await h.store.machineCommandFiles.get('writer', 'bundle'))?.size).toBe(5)
    await settle()
    expect(objectKeys()).toHaveLength(1)
  })

  it('sharing refuses a later command that already ended', async () => {
    await create('writer')
    await mark(M1)
    await writeAll('writer', bytes(5))
    await create('reader')
    await mark(M1, 1)
    await result(M1, 'reader')
    expect(
      await shareCommandFile(h.store, {
        from: { commandId: 'writer', name: 'bundle' },
        to: { commandId: 'reader', name: 'bundle' },
      }),
    ).toBe(false)
  })

  it('20 MiB: write, share in the ending transaction, read whole with no write-side storage reads', async () => {
    await create('writer')
    await mark(M1)
    const data = bytes(20 * CHUNK)
    const digest = await writeAll('writer', data)
    expect(h.calls.filter((call) => call === 'get')).toHaveLength(0)
    expect(await h.store.machineCommandFiles.get('writer', 'bundle')).toMatchObject({
      parts: 20,
      sha256: digest,
    })
    h.kinds.onEnded('test.probe', async (command, { store }) => {
      if (command.id !== 'writer') return
      await createMachineCommand(
        store,
        { id: 'reader', machineId: M1, kind: 'test.probe', partition: 'read', body: { n: 2 } },
        { kinds: h.kinds },
      )
      expect(
        await shareCommandFile(store, {
          from: { commandId: 'writer', name: 'bundle' },
          to: { commandId: 'reader', name: 'bundle' },
        }),
      ).toBe(true)
      await deleteCommandFiles(store, ['writer'])
    })
    await result(M1, 'writer')
    await mark(M1, 1)
    const got = await readAll(M1, 'reader', 'bundle')
    expect(got.ok && 'bytes' in got && Buffer.compare(got.bytes, Buffer.from(data))).toBe(0)
    expect(got).toMatchObject({ sha256: digest })
    expect(h.calls.filter((call) => call === 'get')).toHaveLength(20)
    expect(objectKeys()).toHaveLength(20)
    // Arbitrary ranges crossing two parts are still bounded by the read chunk size.
    const cross = await read(M1, 'reader', 'bundle', CHUNK - 10, 40)
    expect(Buffer.from(cross.dataBase64!, 'base64')).toEqual(
      Buffer.from(data.subarray(CHUNK - 10, CHUNK + 30)),
    )
    await h.store.transact(async () => await deleteCommandFiles(h.store, ['reader']))
    await objectsBecome([])
  })

  it('duplicates and out-of-order parts answer the committed cursor; wrong digests are bad-part', async () => {
    await create('writer')
    await mark(M1)
    const data = bytes(CHUNK)
    expect(await writePart('writer', data, 0)).toMatchObject({ ok: true, parts: 1 })
    expect(await writePart('writer', data, 0)).toMatchObject({ ok: true, parts: 1 })
    expect(await writePart('writer', data, 3)).toMatchObject({ ok: true, parts: 1 })
    expect(h.calls.filter((call) => call === 'put')).toHaveLength(1)
    expect(await writePart('writer', data, 1, { partSha256: '0'.repeat(64) })).toMatchObject({
      ok: false,
      reason: 'bad-part',
    })
    expect(await writePart('writer', bytes(5), 1, { last: true })).toMatchObject({
      ok: true,
      parts: 2,
    })
  })

  it('a restart with different bytes uses a new generation and deletes old objects', async () => {
    await create('writer')
    await mark(M1)
    for (let part = 0; part < 10; part++) await writePart('writer', bytes(CHUNK, 3), part)
    const old = (await h.store.machineCommandFiles.get('writer', 'bundle'))!.storageKey
    expect(await read(M1, 'writer', 'bundle')).toMatchObject({ ok: false, reason: 'no-such-file' })
    const data = bytes(20 * CHUNK, 9)
    await writeAll('writer', data, 2)
    await settle()
    expect(objectKeys().filter((key) => key.startsWith(old))).toHaveLength(0)
    expect(await writePart('writer', bytes(CHUNK), 1, { generation: 1 })).toMatchObject({
      ok: false,
      reason: 'stale-generation',
    })
    const got = await readAll(M1, 'writer', 'bundle')
    expect(got.ok && 'bytes' in got && Buffer.compare(got.bytes, Buffer.from(data))).toBe(0)
  })

  it('counts bytes itself, refuses oversize or malformed parts, and keeps incomplete bytes unreadable', async () => {
    await create('writer')
    await mark(M1)
    expect(await writePart('writer', bytes(CHUNK), 0, { name: 'small' })).toMatchObject({
      ok: true,
    })
    expect(
      await writePart('writer', bytes(1), 1, { name: 'small', last: true, fileSize: 1 }),
    ).toMatchObject({ ok: false, reason: 'too-large' })
    expect(await read(M1, 'writer', 'small')).toMatchObject({ ok: false, reason: 'no-such-file' })
    expect(await writePart('writer', bytes(1), 0)).toMatchObject({ reason: 'bad-part' })
    expect(await writePart('writer', bytes(CHUNK), 0, { last: true, fileSize: 1 })).toMatchObject({
      reason: 'bad-part',
    })
    await result(M1, 'writer', 'failed')
    await objectsBecome([])
  })

  it('cancel refuses the next part, and the end deletes flow-end bytes', async () => {
    await create('writer')
    await mark(M1)
    await writePart('writer', bytes(CHUNK), 0)
    await cancelMachineCommand(h.store, 'writer', { kinds: h.kinds })
    const puts = h.calls.filter((call) => call === 'put').length
    expect(await writePart('writer', bytes(10), 1, { last: true })).toMatchObject({
      ok: false,
      reason: 'cancel-requested',
    })
    expect(h.calls.filter((call) => call === 'put')).toHaveLength(puts)
    await result(M1, 'writer', 'failed')
    expect(await h.store.machineCommandFiles.get('writer', 'bundle')).toBeUndefined()
    await objectsBecome([])
  })

  it('flow closure fences a late writer, including a PUT already in flight; its late end leaves nothing', async () => {
    await create('writer')
    await mark(M1)
    await writePart('writer', bytes(CHUNK), 0)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const entering = new Promise<void>((resolve) => {
      entered = resolve
    })
    const storage = files()
    const late = writePart(
      'writer',
      bytes(3),
      1,
      { last: true },
      {
        ...storage,
        put: async (...args) => {
          entered()
          await gate
          return await storage.put(...args)
        },
      },
    )
    await entering
    await h.store.transact(async () => await deleteCommandFiles(h.store, ['writer']))
    release()
    expect(await late).toMatchObject({ reason: 'command-ended' })
    await result(M1, 'writer')
    await objectsBecome([])
    expect(await h.store.machineCommandFiles.get('writer', 'bundle')).toBeUndefined()
  })

  it('the audit references all generation parts, and removes an unreferenced generation after a crash', async () => {
    await create('writer')
    await mark(M1)
    await writePart('writer', bytes(CHUNK), 0)
    const key = `${COMMAND_FILES_ROOT}/crash-generation/00000000`
    await files().put(blobKey(key), bytes(8))
    h.clock = START + DAY + 60_000
    const report = await new OrphanAudit(
      files(),
      h.store.workspaceId,
      { references: h.store.fileAudit, lake: false },
      { now: () => h.clock },
    ).run()
    expect(report.roots['machine-command-files']).toMatchObject({ referenced: 1, deleted: 1 })
    expect(objectKeys()).toHaveLength(1)
  })

  it('checks authenticated ownership, declaration and handed-over/end state before storage', async () => {
    await create('writer')
    expect(await writePart('writer', bytes(1), 0, { last: true })).toMatchObject({
      reason: 'command-ended',
    })
    await mark(M1)
    expect(await writePart('writer', bytes(1), 0, { last: true }, files(), M2)).toMatchObject({
      reason: 'not-yours',
    })
    expect(await writePart('writer', bytes(1), 0, { name: 'other', last: true })).toMatchObject({
      reason: 'not-declared',
    })
    await result(M1, 'writer')
    expect(await writePart('writer', bytes(1), 0, { last: true })).toMatchObject({
      reason: 'command-ended',
    })
    expect(h.calls.filter((call) => call === 'put')).toHaveLength(0)
    expect(
      await shareCommandFile(h.store, {
        from: { commandId: 'missing', name: 'bundle' },
        to: { commandId: 'writer', name: 'bundle' },
      }),
    ).toBe(false)
  })
})
