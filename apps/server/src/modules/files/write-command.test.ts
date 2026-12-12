/**
 * A SAVE FROM THE EDITOR IS THE MACHINE COMMAND `file.write` (POD-8060), over a real registry and
 * a memory bucket. The machine is played by the test (`endCommandAsMachine`, a hand-over and a
 * start report); a fake daemon is attached only where the machine must be online.
 *
 * A root-addressed save is used throughout: the session arm runs the same path and is covered by
 * the two-member tests (`two-member-release-safety.test.ts`).
 */
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { asMutationId, firstAdminMemberId, mintDeviceId, type UserId } from '@podium/model'
import { commandReasonText, fileWriteStatus } from '@podium/protocol/command-status'
import { FILE_WRITE_MAX_BYTES } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { answerCommandFileRead, expireDueCommands, getMachineCommand } from '../machine-commands'
import { GIT_DIR_WRITE } from './git-dir'
import { bindFileJobStorage } from './job-storage'
import { fileWriteAnswer } from './trpc'
import { FILE_WRITE_START_BY_MS } from './write-command'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

const REPO = '/r'

async function makeRegistry(opts: { daemon?: boolean } = {}) {
  const store = await openTestStore(':memory:')
  const owner = await firstAdminMemberId(store)
  const host = store.hostMachine!.id
  await store.machines.upsertMachine({
    id: host,
    name: 'test-host',
    hostname: 'test-host',
    tokenHash: 'test',
    ownerUserId: owner,
    assignment: { server: true, agentExecution: true },
  })
  const bucket = new MemoryBucket()
  const storage: BlobStorage = new MemoryBlobStorage(bucket)
  bindFileJobStorage(store.database, storage, { runWriter: async (run) => await run() })
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    files: storage.forWorkspace(store.workspaceId),
  })
  registries.push(reg)
  if (opts.daemon === true) await attachHostDaemon(reg, () => {})
  await store.repos.addRepo(REPO, host, 'git@github.com:example/r.git')
  const objects = () =>
    bucket
      .names()
      .map((name) => name.slice(name.indexOf('/') + 1))
      .filter((key) => key.startsWith('machine-command-files/'))
  return { reg, store, owner, host, storage, objects }
}

type Reg = Awaited<ReturnType<typeof makeRegistry>>

const submitAs = async (r: Reg, user: UserId, command: string, input: unknown) =>
  await r.reg.services.syncWrite.submit(
    { mutationId: asMutationId(mintDeviceId('mut_')), command, version: 1, input },
    userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'admin'),
    'trpc',
  )

/** A save of `content` to `path` under the repository, as `files.write` submits it. */
async function save(r: Reg, path: string, content: string, baseHash?: string) {
  const id = mintDeviceId('eff_')
  const reply = await submitAs(r, r.owner, 'effects.create', {
    id,
    kind: 'file.write',
    target: { kind: 'machine', id: r.host },
    input: {
      machineId: r.host,
      root: REPO,
      path,
      content,
      ...(baseHash === undefined ? {} : { baseHash }),
    },
  })
  return { id, commandId: `effect:${id}`, reply }
}

/** The machine takes the command and reports its start. */
async function startAsMachine(r: Reg, id: string): Promise<void> {
  const row = await r.store.machineCommands.get(id)
  if (!row) throw new Error(`no machine command ${id}`)
  const { epoch } = await r.store.machineCommands.heads(row.machineId, Date.now())
  await r.store.transact(async () => {
    await r.store.machineCommands.handOver({
      id,
      afterSeq: row.seq - 1,
      epoch,
      bodyJson: row.bodyJson ?? 'null',
      now: Date.now(),
    })
    await r.reg.machineCommands.reportStarted(row.machineId, { epoch, id })
  })
}

const objectsBecome = async (r: Reg, keys: readonly string[]) =>
  await vi.waitFor(() => expect(r.objects()).toEqual(keys), { timeout: 5000, interval: 20 })

describe('a save', () => {
  it('1: a 5 MiB save ends succeeded with the new base; no row or published input holds its text', async () => {
    const r = await makeRegistry()
    const content = 'x'.repeat(5 * 1024 * 1024)
    const { id, commandId, reply } = await save(r, 'big.txt', content, '1:1')
    expect(reply.outcome).toBe('applied')
    const command = await r.store.machineCommands.get(commandId)
    expect(JSON.parse(command!.bodyJson)).toEqual({
      cwd: REPO,
      repoRoot: REPO,
      path: `${REPO}/big.txt`,
      size: content.length,
      baseHash: '1:1',
    })
    const record = await r.store.effects.get(id)
    expect(record).toMatchObject({ status: 'pending', machineId: r.host })
    expect(JSON.stringify(record)).not.toContain('xxxxxxxx')
    expect(await r.store.machineCommandFiles.get(commandId, 'text')).toMatchObject({
      size: content.length,
    })
    expect(r.objects()).toHaveLength(1)
    // The daemon reads the text over its link once it has the command.
    await startAsMachine(r, commandId)
    const files = r.storage.forWorkspace(r.store.workspaceId)
    const first = await answerCommandFileRead({ store: r.store, files }, r.host, {
      type: 'machineCommandFileRead',
      requestId: 'q1',
      commandId,
      name: 'text',
      offset: 0,
      length: 1024 * 1024,
    })
    expect(first).toMatchObject({ ok: true, size: content.length })
    await endCommandAsMachine(r.store, commandId, {
      state: 'succeeded',
      result: { baseHash: '9:5242880' },
    })
    expect(await r.store.effects.get(id)).toMatchObject({
      status: 'succeeded',
      result: { baseHash: '9:5242880' },
    })
    expect(await fileWriteAnswer(r.store, await r.store.effects.get(id))).toEqual({
      ok: true,
      baseHash: '9:5242880',
    })
    expect(await r.store.machineCommandFiles.get(commandId, 'text')).toBeUndefined()
    // The body never held the text, so it stays as it was.
    expect(JSON.parse((await r.store.machineCommands.get(commandId))!.bodyJson)).not.toHaveProperty(
      'content',
    )
    await objectsBecome(r, [])
  })

  it('a text over 10 MiB is refused before anything is stored', async () => {
    const r = await makeRegistry()
    const { id, commandId, reply } = await save(r, 'huge.txt', 'x'.repeat(FILE_WRITE_MAX_BYTES + 1))
    expect(reply.outcome).toBe('rejected')
    expect(await r.store.effects.get(id)).toBeUndefined()
    expect(await getMachineCommand(r.store, commandId)).toBeUndefined()
    expect(r.objects()).toEqual([])
  })

  it('8: a path into .git and a root not registered on the machine are refused at creation', async () => {
    const r = await makeRegistry()
    const git = await save(r, '.git/config', '[core]\n')
    expect(git.reply.outcome).toBe('rejected')
    expect(JSON.stringify(git.reply)).toContain(GIT_DIR_WRITE)
    const id = mintDeviceId('eff_')
    const elsewhere = await submitAs(r, r.owner, 'effects.create', {
      id,
      kind: 'file.write',
      target: { kind: 'machine', id: r.host },
      input: { machineId: r.host, root: '/not-registered', path: 'a.txt', content: 'x' },
    })
    expect(elsewhere.outcome).toBe('rejected')
    for (const eff of [git.id, id]) {
      expect(await r.store.effects.get(eff)).toBeUndefined()
      expect(await getMachineCommand(r.store, `effect:${eff}`)).toBeUndefined()
    }
    // A refusal after staging deletes what it staged.
    await objectsBecome(r, [])
  })

  it('8: a changed file ends failed conflict with its base and its sentence', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await save(r, 'a.txt', 'mine', '1:1')
    await startAsMachine(r, commandId)
    await endCommandAsMachine(r.store, commandId, {
      state: 'failed',
      reason: 'conflict',
      result: { baseHash: '2:9' },
    })
    expect(await r.store.effects.get(id)).toMatchObject({
      status: 'failed',
      error: { code: 'conflict', message: commandReasonText(fileWriteStatus, 'conflict') },
    })
    expect(await fileWriteAnswer(r.store, await r.store.effects.get(id))).toEqual({
      ok: false,
      conflict: true,
      baseHash: '2:9',
    })
  })
})

describe('the machine is offline', () => {
  it('4: the save waits until its start-by, then the worker’s expiry ends it; its file goes', async () => {
    const r = await makeRegistry()
    const before = Date.now()
    const { id, commandId } = await save(r, 'a.txt', 'text')
    expect(await getMachineCommand(r.store, commandId)).toMatchObject({
      state: 'waiting',
      handedOver: false,
    })
    const startBy = (await r.store.machineCommands.get(commandId))!.startBy!
    expect(startBy).toBeGreaterThanOrEqual(before + FILE_WRITE_START_BY_MS)
    expect(startBy).toBeLessThanOrEqual(Date.now() + FILE_WRITE_START_BY_MS)
    const record = await r.store.effects.get(id)
    expect(record?.status).toBe('pending')
    expect((await fileWriteAnswer(r.store, record)).error).toMatch(
      /^Waiting for test-host; the save is queued until \d\d:\d\d UTC$/,
    )
    // Not yet due: nothing happens.
    await r.store.transact(
      async () => await expireDueCommands(r.store, 10, { now: () => before + 1000 }),
    )
    expect((await getMachineCommand(r.store, commandId))?.state).toBe('waiting')
    await r.store.transact(
      async () => await expireDueCommands(r.store, 10, { now: () => startBy + 1 }),
    )
    expect(await getMachineCommand(r.store, commandId)).toMatchObject({
      state: 'expired',
      handedOver: false,
    })
    expect((await r.store.effects.get(id))?.status).toBe('expired')
    expect(await r.store.machineCommandFiles.get(commandId, 'text')).toBeUndefined()
    await objectsBecome(r, [])
  })

  it('7: a cancel before the hand-over ends it cancelled', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await save(r, 'a.txt', 'text')
    const reply = await submitAs(r, r.owner, 'effects.cancel', { id })
    expect(reply.outcome).toBe('applied')
    expect((await r.store.effects.get(id))?.status).toBe('cancelled')
    expect((await getMachineCommand(r.store, commandId))?.state).toBe('cancelled')
    await objectsBecome(r, [])
  })

  it('4a: lost after the hand-over, "Stop waiting" ends it unknown/abandoned; the next save is first in line', async () => {
    const r = await makeRegistry()
    const first = await save(r, 'a.txt', 'one')
    await startAsMachine(r, first.commandId)
    expect((await r.store.effects.get(first.id))?.status).toBe('running')
    // The machine's link went down: its saved availability says so (an api process reads that).
    await r.store.machines.setAvailability(r.host, {
      epoch: 'e1',
      server: true,
      daemon: false,
      supervisor: false,
    })
    const reply = await submitAs(r, r.owner, 'effects.cancel', { id: first.id })
    expect(reply.outcome).toBe('applied')
    expect(await getMachineCommand(r.store, first.commandId)).toMatchObject({
      state: 'unknown',
      reason: 'abandoned',
    })
    expect(await r.store.effects.get(first.id)).toMatchObject({
      status: 'unknown',
      error: { message: commandReasonText(fileWriteStatus, 'abandoned') },
    })
    expect(await r.store.machineCommandFiles.get(first.commandId, 'text')).toBeUndefined()
    await objectsBecome(r, [])
    // Nothing open is left in the file's partition: the next save goes first.
    const second = await save(r, 'a.txt', 'two')
    const open = await r.store.machineCommands.openOfKind(r.host, 'file.write')
    expect(open.map((c) => c.id)).toEqual([second.commandId])
  })
})

describe('the machine is online', () => {
  it('7: a cancel after the start is refused: the machine has it now', async () => {
    const r = await makeRegistry({ daemon: true })
    const { id, commandId } = await save(r, 'a.txt', 'text')
    await startAsMachine(r, commandId)
    await r.store.machines.setAvailability(r.host, {
      epoch: 'e1',
      server: true,
      daemon: true,
      supervisor: false,
    })
    const reply = await submitAs(r, r.owner, 'effects.cancel', { id })
    expect(reply.outcome).toBe('rejected')
    expect(JSON.stringify(reply)).toMatch(/can no longer be cancelled/)
    expect((await r.store.effects.get(id))?.status).toBe('running')
    expect(await r.store.machineCommandFiles.get(commandId, 'text')).toBeDefined()
  })
})

describe('what files.write answers', () => {
  it('a save the machine has but has not confirmed asks the person to check the file', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await save(r, 'a.txt', 'text')
    await startAsMachine(r, commandId)
    expect(await fileWriteAnswer(r.store, await r.store.effects.get(id))).toEqual({
      ok: false,
      error: 'test-host has the save and has not confirmed it yet. Check the file.',
    })
    expect(await fileWriteAnswer(r.store, undefined)).toEqual({
      ok: false,
      error: 'The save was not recorded.',
    })
  })

  it('the storage key is not the text: a stored object holds exactly the bytes', async () => {
    const r = await makeRegistry()
    const { commandId } = await save(r, 'u.txt', 'grüße')
    const row = await r.store.machineCommandFiles.get(commandId, 'text')
    const got = await r.storage.forWorkspace(r.store.workspaceId).get(blobKey(row!.storageKey))
    expect(new TextDecoder().decode(await new Response(got!.body).arrayBuffer())).toBe('grüße')
    expect(row!.size).toBe(Buffer.byteLength('grüße'))
  })
})
