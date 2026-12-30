/** The shell upload command over real rows and shared staged storage, on both store engines. */
import { randomUUID } from 'node:crypto'
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import {
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  mintDeviceId,
} from '@podium/model'
import { UPLOAD_PLACE_MAX_BYTES } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { LimitsUnavailable, PlanLimitReached } from '../../plan-limits'
import { memberFacts } from '../../store/fixtures/test-support'
import { runJobNow } from '../../test-support/jobs'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { commandRecordInput } from '../effects/published-input'
import { bindFileJobStorage } from '../files/job-storage'
import { createJobKinds } from '../jobs/kinds'
import {
  announceEnded,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  getMachineCommand,
  stageCommandFile,
} from '../machine-commands'
import { answerCommandFileRead } from '../machine-commands/command-file-reads'
import { defineMachineCommandSweepJobs } from '../machine-commands/sweep-job-kinds'
import { MACHINE_COMMAND_EXPIRE_JOB } from '../machine-commands/sweep-jobs'
import {
  defaultUploadMachine,
  type ShellImageUploadInput,
  stageShellImage,
  UPLOAD_PLACE_START_BY_MS,
  uploadPlaceTarget,
} from './upload-command'
import { shellImageUploadAnswer, shellImageUploads } from './upload-submit'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function fixture(options: { session?: boolean; handoff?: boolean } = {}) {
  const store = await openTestStore(':memory:')
  const owner = await firstAdminMemberId(store)
  const machineId = store.hostMachine!.id
  await store.machines.upsertMachine({
    id: machineId,
    name: 'Test machine',
    hostname: 'test-machine',
    tokenHash: 'test',
    ownerUserId: owner,
    assignment: { server: true, agentExecution: true },
  })
  const sessionId = asSessionId('shell-row')
  if (options.session) {
    if (options.handoff) {
      await store.machines.upsertMachine({
        id: asMachineId('other-machine'),
        name: 'Other machine',
        hostname: 'other-machine',
        tokenHash: 'test',
        ownerUserId: owner,
        assignment: { server: false, agentExecution: true },
      })
    }
    await store.sessions.insertSession(fixtureWriteScope(), {
      id: sessionId,
      ownerUserId: owner,
      agentKind: 'shell',
      cwd: '/shell',
      title: 'Shell',
      name: null,
      originKind: 'spawn',
      conversationId: null,
      resumeKind: null,
      resumeValue: null,
      status: 'exited',
      exitCode: null,
      durableLabel: 'shell-row-label',
      createdAt: '2026-12-01T00:00:00.000Z',
      finalActivityAt: '2026-12-01T00:00:00.000Z',
      lastResumedAt: null,
      machineId,
      archived: false,
      workState: null,
      ...(options.handoff ? { handoffTargetMachineId: asMachineId('other-machine') } : {}),
    })
  }
  const bucket = new MemoryBucket()
  const storage: BlobStorage = new MemoryBlobStorage(bucket)
  bindFileJobStorage(store.database, storage, { runWriter: async (run) => await run() })
  const files = storage.forWorkspace(store.workspaceId)
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    files,
  })
  registries.push(reg)
  const principal = userCommandPrincipal(store.workspaceId, owner, 'admin')
  const submit = async (input: unknown, asPrincipal = principal) =>
    await reg.services.syncWrite.submit(
      {
        mutationId: asMutationId(mintDeviceId('mut_')),
        command: 'effects.create',
        version: 1,
        input,
      },
      asPrincipal,
      'trpc',
    )
  const objects = () => bucket.names().filter((key) => key.includes('/machine-command-files/'))
  return {
    reg,
    store,
    owner,
    principal,
    machineId,
    sessionId,
    bucket,
    storage,
    files,
    submit,
    objects,
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

async function member(f: Fixture, verb?: 'see' | 'use') {
  const id = asUserId('upload-member')
  await memberFacts(f.store).create({
    id,
    displayName: 'Upload member',
    role: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    disabledAt: null,
  })
  if (verb !== undefined)
    await f.store.grants.upsert({
      resourceKind: 'machine',
      resourceId: f.machineId,
      grantee: id,
      verb,
      owner: f.owner,
      visibility: 'private',
      createdAt: '2026-12-01T00:00:00.000Z',
      actorKind: 'user',
      actorId: f.owner,
      onBehalfOf: f.owner,
    })
  return userCommandPrincipal(f.store.workspaceId, id, 'member')
}

const input = (f: Fixture, extra: Partial<ShellImageUploadInput> = {}): ShellImageUploadInput => ({
  sessionId: asSessionId('not-created'),
  machineId: f.machineId,
  filename: 'shot.png',
  mimeType: 'image/png',
  dataBase64: Buffer.from('image bytes').toString('base64'),
  ...extra,
})

async function create(f: Fixture, extra: Partial<ShellImageUploadInput> = {}) {
  const id = mintDeviceId('eff_')
  const reply = await f.submit({
    id,
    kind: 'upload.place',
    target: { kind: 'machine', id: f.machineId },
    input: input(f, extra),
  })
  expect(reply.outcome).toBe('applied')
  return { id, commandId: `effect:${id}` }
}

async function handOver(f: Fixture, commandId: string) {
  const row = (await f.store.machineCommands.get(commandId))!
  await f.store.transact(async () => {
    await f.store.machineCommands.handOver({
      id: row.id,
      afterSeq: row.seq - 1,
      epoch: 1,
      bodyJson: row.bodyJson ?? 'null',
      now: Date.now(),
    })
  })
}

const removed = async (f: Fixture, commandId: string) => {
  expect(await f.store.machineCommandFiles.get(commandId, 'bytes')).toBeUndefined()
  await vi.waitFor(() => expect(f.objects()).toEqual([]))
}

describe('upload.place staged request', () => {
  it('keeps shell-upload plan refusals for the standard tRPC error body', async () => {
    const f = await fixture()
    for (const cause of [new PlanLimitReached('storedBytes', 1000, 900), new LimitsUnavailable()]) {
      const service = shellImageUploads({
        store: f.store,
        submit: async () => ({
          reply: { outcome: 'rejected', refusal: { kind: 'conflict' } },
          cause,
        }),
      })
      await expect(service.place(f.principal, input(f))).rejects.toBe(cause)
    }
    expect(f.objects()).toEqual([])
  })

  it('stores bytes outside the body, publishes only metadata and deletes every staged copy after success', async () => {
    const f = await fixture()
    const { id, commandId } = await create(f)
    const command = (await getMachineCommand(f.store, commandId))!
    expect(command).toMatchObject({
      kind: 'upload.place',
      partition: `upload:${f.machineId}`,
      state: 'waiting',
      onBehalfOf: f.owner,
      handedOver: false,
    })
    expect(command.body).toEqual({
      filename: 'shot.png',
      mimeType: 'image/png',
      size: 11,
      fileId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
    expect(JSON.stringify(command)).not.toContain('aW1hZ2UgYnl0ZXM=')
    expect(commandRecordInput(command.kind, command.body)).toEqual({
      filename: 'shot.png',
      mimeType: 'image/png',
      size: 11,
    })
    const row = (await f.store.machineCommands.get(commandId))!
    expect(row.startBy! - row.createdAt).toBeGreaterThanOrEqual(UPLOAD_PLACE_START_BY_MS - 1000)
    expect(row.startBy! - row.createdAt).toBeLessThanOrEqual(UPLOAD_PLACE_START_BY_MS + 1000)
    const staged = (await f.store.machineCommandFiles.get(commandId, 'bytes'))!
    expect(staged.size).toBe(11)
    expect(await f.files.get(blobKey(staged.storageKey))).toBeDefined()
    await handOver(f, commandId)
    // The machine role can use a fresh storage handle; it never staged these bytes.
    const read = await answerCommandFileRead(
      { store: f.store, files: f.storage.forWorkspace(f.store.workspaceId) },
      f.machineId,
      {
        type: 'machineCommandFileRead',
        requestId: 'read',
        commandId,
        name: 'bytes',
        offset: 0,
        length: 1024,
      },
    )
    expect(read).toMatchObject({
      ok: true,
      dataBase64: Buffer.from('image bytes').toString('base64'),
    })
    await endCommandAsMachine(f.store, commandId, {
      state: 'succeeded',
      result: { path: '/uploads/image.png' },
    })
    expect(await shellImageUploadAnswer(f.store, id, undefined)).toEqual({
      path: '/uploads/image.png',
    })
    await removed(f, commandId)
  })

  it('the offline wait answers its sentence, then worker expiry removes rows and objects and prevents a later read', async () => {
    const f = await fixture()
    const { id, commandId } = await create(f)
    expect(await shellImageUploadAnswer(f.store, id, undefined)).toEqual({
      refusal: {
        reason: 'unsupported',
        detail: 'Test machine is offline; the image was not uploaded',
      },
    })
    const kinds = createJobKinds()
    defineMachineCommandSweepJobs(kinds, { now: () => Date.now() + UPLOAD_PLACE_START_BY_MS + 1 })
    await runJobNow(f.store.database, kinds, {
      kind: MACHINE_COMMAND_EXPIRE_JOB.kind,
      workspace: f.store.workspaceId,
    })
    expect(await getMachineCommand(f.store, commandId)).toMatchObject({
      state: 'expired',
      handedOver: false,
    })
    expect(await f.store.effects.get(id)).toMatchObject({
      status: 'expired',
      error: { code: 'start-by-passed' },
    })
    await removed(f, commandId)
    expect(
      await answerCommandFileRead({ store: f.store, files: f.files }, f.machineId, {
        type: 'machineCommandFileRead',
        requestId: 'late',
        commandId,
        name: 'bytes',
        offset: 0,
        length: 1024,
      }),
    ).toMatchObject({ ok: false })
  })

  it('a handed-over command is abandoned at the wait bound; a late success cannot reopen it', async () => {
    const f = await fixture()
    const { id, commandId } = await create(f)
    await handOver(f, commandId)
    expect(await shellImageUploadAnswer(f.store, id, undefined)).toMatchObject({
      refusal: { detail: 'The image was not uploaded. Try attaching it again.' },
    })
    expect(await getMachineCommand(f.store, commandId)).toMatchObject({
      state: 'unknown',
      reason: 'not-uploaded',
      handedOver: true,
    })
    await removed(f, commandId)
    expect(
      await f.store.machineCommands.endReported(commandId, f.machineId, {
        state: 'succeeded',
        reason: null,
        resultJson: '{"path":"/late.png"}',
        now: Date.now(),
      }),
    ).toBeUndefined()
    expect(await f.store.effects.get(id)).toMatchObject({
      status: 'unknown',
      error: { code: 'not-uploaded' },
    })
  })

  it('cancel before hand-over deletes bytes and the machine can never read them', async () => {
    const f = await fixture()
    const { id, commandId } = await create(f)
    await cancelMachineCommand(f.store, commandId)
    expect(await getMachineCommand(f.store, commandId)).toMatchObject({
      state: 'cancelled',
      handedOver: false,
    })
    expect(await f.store.effects.get(id)).toMatchObject({ status: 'cancelled' })
    await removed(f, commandId)
  })

  it('the request wait needs no effect runner and a named offline machine is not refused at creation', async () => {
    const f = await fixture()
    const service = shellImageUploads({
      store: f.store,
      waitMs: 1,
      submit: async (principal, envelope) =>
        await f.reg.services.syncWrite.submitDetailed(envelope, principal, 'trpc'),
    })
    expect(await service.place(f.principal, input(f))).toMatchObject({
      refusal: { detail: 'Test machine is offline; the image was not uploaded' },
    })
    expect(await f.store.machineCommands.openOfKind(f.machineId, 'upload.place')).toHaveLength(1)
  })

  it('a missing session row and a repeated end throw nothing and park no reports', async () => {
    const f = await fixture()
    const staged = await stageCommandFile(f.store, f.files, Buffer.from('image'))
    const created = await createMachineCommand(f.store, {
      kind: 'upload.place',
      machineId: f.machineId,
      partition: 'upload:gone',
      body: {
        sessionId: 'gone',
        filename: 'shot.png',
        mimeType: 'image/png',
        size: 5,
        fileId: randomUUID(),
      },
      files: { bytes: staged },
      onBehalfOf: f.owner,
    })
    await endCommandAsMachine(f.store, created.command.id, {
      state: 'failed',
      reason: 'write-failed',
    })
    const ended = (await f.store.machineCommands.get(created.command.id))!
    await f.store.transact(async () => await announceEnded(commandEndedContext(f.store), [ended]))
    expect(await f.store.machineReports.parkedAll(10)).toEqual([])
    await removed(f, ended.id)
  })

  it('a refused create removes the staged object', async () => {
    const f = await fixture()
    const missing = asMachineId('missing-machine')
    const reply = await f.submit({
      id: mintDeviceId('eff_'),
      kind: 'upload.place',
      target: { kind: 'machine', id: f.machineId },
      input: input(f, { machineId: missing }),
    })
    expect(reply.outcome).toBe('rejected')
    await vi.waitFor(() => expect(f.objects()).toEqual([]))
  })

  it('a known shell uses its row machine and refuses an open handoff before creating a command', async () => {
    const f = await fixture({ session: true })
    const id = mintDeviceId('eff_')
    const reply = await f.submit({
      id,
      kind: 'upload.place',
      target: { kind: 'session', id: f.sessionId },
      input: input(f, { sessionId: f.sessionId, machineId: asMachineId('wrong-machine') }),
    })
    expect(reply.outcome).toBe('applied')
    expect(await getMachineCommand(f.store, `effect:${id}`)).toMatchObject({
      machineId: f.machineId,
      partition: `upload:${f.sessionId}`,
      body: { sessionId: f.sessionId },
    })
    const moving = await fixture({ session: true, handoff: true })
    const refusedId = mintDeviceId('eff_')
    const refused = await moving.submit({
      id: refusedId,
      kind: 'upload.place',
      target: { kind: 'session', id: moving.sessionId },
      input: input(moving, { sessionId: moving.sessionId }),
    })
    expect(refused).toMatchObject({
      outcome: 'rejected',
      refusal: { message: 'The session is moving to another machine; try again when it is there' },
    })
    expect(await getMachineCommand(moving.store, `effect:${refusedId}`)).toBeUndefined()
    await vi.waitFor(() => expect(moving.objects()).toEqual([]))
  })

  it('the default machine is selected from assignment and link rows without a local daemon', async () => {
    const f = await fixture()
    expect(await defaultUploadMachine(f.store)).toBeUndefined()
    await f.store.machineLinks.hold(f.machineId, 'another-machine-process', 'test-pipe', Date.now())
    expect(await defaultUploadMachine(f.store)).toBe(f.machineId)
    expect(f.reg.live.machines.linkedHereIds()).toEqual([])
    const { commandId } = await create(f, { machineId: undefined })
    expect(await getMachineCommand(f.store, commandId)).toMatchObject({ machineId: f.machineId })
  })

  it.each([
    undefined,
    'see',
  ] as const)('refuses a default-machine upload without use (grant: %s)', async (verb) => {
    const f = await fixture()
    const principal = await member(f, verb)
    await f.store.machineLinks.hold(f.machineId, 'another-machine-process', 'test-pipe', Date.now())
    const request = input(f, { sessionId: asSessionId(randomUUID()), machineId: undefined })
    const target = await uploadPlaceTarget(f.store, request)
    expect(target).toEqual({ kind: 'machine', id: f.machineId })
    const id = mintDeviceId('eff_')
    const reply = await f.submit({ id, kind: 'upload.place', target, input: request }, principal)
    expect({
      reply,
      command: await getMachineCommand(f.store, `effect:${id}`),
      objects: f.objects(),
    }).toMatchObject({
      reply: { outcome: 'rejected', refusal: { kind: 'unauthorized' } },
      command: undefined,
      objects: [],
    })
    expect(await f.store.machineCommands.openOfKind(f.machineId, 'upload.place')).toEqual([])
  })

  it('allows a default-machine upload with a use grant', async () => {
    const f = await fixture()
    const principal = await member(f, 'use')
    await f.store.machineLinks.hold(f.machineId, 'another-machine-process', 'test-pipe', Date.now())
    const request = input(f, { machineId: undefined })
    const target = await uploadPlaceTarget(f.store, request)
    const id = mintDeviceId('eff_')
    const reply = await f.submit({ id, kind: 'upload.place', target, input: request }, principal)
    expect(reply.outcome).toBe('applied')
    expect(await getMachineCommand(f.store, `effect:${id}`)).toMatchObject({
      machineId: f.machineId,
      onBehalfOf: principal.user,
      state: 'waiting',
    })
    expect(await f.store.machineCommandFiles.get(`effect:${id}`, 'bytes')).toBeDefined()
    expect(f.objects()).toHaveLength(1)
  })

  it('rechecks default-machine use after staging and cleans up a revoked upload', async () => {
    const f = await fixture()
    const principal = await member(f, 'use')
    await f.store.machineLinks.hold(f.machineId, 'another-machine-process', 'test-pipe', Date.now())
    const request = input(f, { machineId: undefined })
    const target = await uploadPlaceTarget(f.store, request)
    const put = f.files.put.bind(f.files)
    const staged = vi.spyOn(f.files, 'put').mockImplementationOnce(async (...args) => {
      const object = await put(...args)
      expect(await f.store.grants.remove('machine', f.machineId, principal.user, 'use')).toBe(true)
      return object
    })
    const id = mintDeviceId('eff_')
    const reply = await f.submit({ id, kind: 'upload.place', target, input: request }, principal)
    expect(staged).toHaveBeenCalledOnce()
    expect(reply).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'unauthorized' },
    })
    expect(await getMachineCommand(f.store, `effect:${id}`)).toBeUndefined()
    expect(await f.store.effects.get(id)).toBeUndefined()
    expect(await f.store.machineCommandFiles.get(`effect:${id}`, 'bytes')).toBeUndefined()
    expect(await f.store.machineCommands.openOfKind(f.machineId, 'upload.place')).toEqual([])
    await vi.waitFor(() => expect(f.objects()).toEqual([]))
  })

  it('too large has a sentence and stages nothing', () => {
    const result = stageShellImage({
      sessionId: asSessionId('shell'),
      filename: 'large.png',
      mimeType: 'image/png',
      dataBase64: Buffer.alloc(UPLOAD_PLACE_MAX_BYTES + 1).toString('base64'),
    })
    expect(result).toMatchObject({
      kind: 'invalid',
      message: 'The image is too large to attach (maximum 7.5 MiB).',
    })
  })
})
