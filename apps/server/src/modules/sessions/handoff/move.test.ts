/**
 * MOVING A SESSION IS A SAVED RECORD AND MACHINE COMMANDS (POD-8072), against one real store.
 *
 * The roles are played apart, as in the workspace peek's test:
 * - THE API ROLE: `openMove`, rows only, with the data composition's ledger.
 * - THE MACHINE ROLE: a machine command service linked to both machines, which hands the legs
 *   over (their `prepare` and `recheck` run there) and applies each report in a report batch's
 *   transaction. A new service between two legs is another process: a server restart.
 */
import { createHash } from 'node:crypto'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import {
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import {
  type ControlMessage,
  HANDOFF_PACKAGE_FILE,
  type MachineCommandMessage,
  type SessionRunCommandBody,
} from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger } from '../../../ledger-composition'
import { asSystemWrite } from '../../../plain-command-scope'
import type { SessionStore } from '../../../store'
import { openTestStore } from '../../../test-support/open-test-store'
import { bindFileJobStorage } from '../../files/job-storage'
import {
  answerCommandFileWrite,
  commandEndedContext,
  getMachineCommand,
  MachineCommandService,
} from '../../machine-commands'
import { MachineNudges } from '../../machine-nudges'
import { runCommandId } from '../run-command'
import { createRunCommand } from '../run-request'
import { cancelMove, moveLegId } from './move'
import { openMove } from './move-open'

const SRC = asMachineId('m-8072-source')
const TGT = asMachineId('m-8072-target')
const SESSION = asSessionId('ses-8072')
const ORIGIN = 'https://example.com/acme/project.git'
const SOURCE_REPO = '/src/project'
const SOURCE_CWD = '/src/project/.worktrees/issue-42'
const TARGET_REPO = '/tgt/project'
const TARGET_CWD = '/tgt/project/.worktrees/issue-42'
const EFFECT = 'eff_move-8072'
const SHA = (n: number) => createHash('sha1').update(String(n)).digest('hex')
const PACKAGE = new Uint8Array([31, 139, 8, 0, 1, 2, 3, 4])

interface Harness {
  store: SessionStore
  admin: UserId
  storage: MemoryBlobStorage
  links: Set<MachineId>
  frames: Map<MachineId, ControlMessage[]>
  service: MachineCommandService
  nudges: MachineNudges
}

let h: Harness

const newService = (): MachineCommandService => {
  h.nudges = new MachineNudges({ store: h.store, connectedHere: () => [...h.links], pollMs: 0 })
  h.nudges.start()
  const service = new MachineCommandService({
    store: h.store,
    nudges: h.nudges,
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
    now: () => Date.now(),
  })
  service.start()
  return service
}

/** Another process applies what comes next: the old one's service and nudges are gone. */
async function restart(): Promise<void> {
  await h.service.close()
  await h.nudges.close()
  h.service = newService()
  for (const machineId of [...h.links]) await connect(machineId)
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  const admin = firstAdminMemberId()
  for (const [id, name] of [
    [SRC, 'src-box'],
    [TGT, 'tgt-box'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: name,
      tokenHash: `token-${name}`,
      ownerUserId: admin,
      assignment: { server: false, agentExecution: true },
    })
  }
  await store.repos.addRepo(SOURCE_REPO, SRC, ORIGIN)
  await store.repos.addRepo(TARGET_REPO, TGT, ORIGIN)
  const storage = new MemoryBlobStorage(new MemoryBucket({ now: () => Date.now() }))
  bindFileJobStorage(store.database, storage, { runWriter: async (run) => await run() })
  await store.attachChangeLog()
  composeWorkspaceLedger(store, { now: Date.now })
  h = {
    store,
    admin,
    storage,
    links: new Set(),
    frames: new Map(),
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
  }
  await h.store.sessions.insertSession(fixtureWriteScope(), {
    id: SESSION,
    ownerUserId: admin,
    agentKind: 'claude-code',
    cwd: SOURCE_CWD,
    title: 'Work',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'claude-session',
    resumeValue: 'native-8072',
    status: 'live',
    exitCode: null,
    durableLabel: `${SESSION}-label`,
    createdAt: '2026-12-10T00:00:00.000Z',
    lastActiveAt: '2026-12-10T00:00:00.000Z',
    lastResumedAt: null,
    machineId: SRC,
    archived: false,
    workState: null,
  } as never)
  // The `session.handoff` record the move answers to, claimed as the effect runner claims it.
  await h.store.effects.insert(
    fixtureWriteScope(),
    {
      id: EFFECT,
      kind: 'session.handoff',
      target: { kind: 'session', id: SESSION },
      input: { machineId: TGT },
      deadlineAt: undefined,
      createdBy: admin,
      actor: `user:${admin}`,
    },
    Date.now(),
  )
  await h.store.effects.claim(fixtureWriteScope(), EFFECT, Date.now())
  h.service = newService()
})

afterEach(async () => {
  await h.service.close()
  await h.nudges.close()
  await h.store.close()
})

const flush = async (): Promise<void> => {
  for (let round = 0; round < 4; round++) {
    await h.store.database.wakeUps.settled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await h.nudges.settled()
    await h.service.settled()
  }
}

const handed = (machineId: MachineId) => [
  ...new Set(
    (h.frames.get(machineId) ?? [])
      .filter((m): m is MachineCommandMessage => m.type === 'machineCommand')
      .map((m) => m.id),
  ),
]

async function connect(machineId: MachineId): Promise<void> {
  h.links.add(machineId)
  await h.service.onCommandsReceived(machineId, {
    type: 'machineCommandsReceived',
    databaseId: `db-${machineId}`,
    epoch: 0,
    mark: handed(machineId).length,
  })
  await flush()
}

async function report(
  machineId: MachineId,
  id: string,
  end: { state: 'succeeded' | 'failed' | 'unknown'; reason?: string; result?: unknown },
): Promise<void> {
  // The machine (re)connects: what waits for it is handed over, as at a daemon's connect.
  await connect(machineId)
  await h.store.transact(async () => {
    await h.service.reportStarted(machineId, { epoch: 0, id })
    await h.service.reportResult(machineId, {
      epoch: 0,
      id,
      state: end.state,
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      ...(end.result === undefined ? {} : { result: end.result }),
    })
  })
  await flush()
}

/** The source writes the package as the export's command file, as its daemon does. */
async function writePackage(exportId: string): Promise<void> {
  await connect(SRC)
  await h.store.transact(async () => {
    await h.service.reportStarted(SRC, { epoch: 0, id: exportId })
  })
  const written = await answerCommandFileWrite(
    { store: h.store, files: h.storage.forWorkspace(h.store.workspaceId) },
    SRC,
    {
      type: 'machineCommandFileWrite',
      requestId: `w-${exportId}`,
      commandId: exportId,
      name: HANDOFF_PACKAGE_FILE,
      generation: 1,
      restart: true,
      part: 0,
      dataBase64: Buffer.from(PACKAGE).toString('base64'),
      partSha256: createHash('sha256').update(PACKAGE).digest('hex'),
      last: true,
      fileSize: PACKAGE.length,
    },
  )
  expect(written).toMatchObject({ ok: true })
}

const open = async (accountableMember: UserId | null = h.admin) =>
  await openMove(h.store, {
    sessionId: SESSION,
    targetMachineId: TGT,
    effectId: EFFECT,
    asker: { requestedBy: `user:${h.admin}`, accountableMember },
  })

const moveOf = async () => (await h.store.machineMoves.openOf(SESSION)) ?? null
const row = async () => (await h.store.sessions.getSession(SESSION))!
const command = async (id: string) => await getMachineCommand(h.store, id)
const fileRows = async (): Promise<number> => {
  const db = h.store.database.queries.rootDb as unknown as { all(q: unknown): Promise<unknown[]> }
  const [first] = (await db.all(sql.raw('SELECT count(*) AS n FROM machine_command_files'))) as {
    n: number | string
  }[]
  return Number(first?.n ?? 0)
}

const binding = (moveId: string) => ({
  transferId: moveId,
  sessionId: SESSION,
  agentKind: 'claude-code' as const,
  fromMachineId: SRC,
  toMachineId: TGT,
  observationGeneration: 1,
  delegation: {
    actor: SESSION,
    onBehalfOf: h.admin,
    grantedScope: { kind: 'all' as const },
    parentBindingId: null,
  },
})

/** Through the import's success, a restart between every two legs: answers the move id. */
async function throughImport(): Promise<string> {
  await connect(SRC)
  await connect(TGT)
  const opened = await open()
  expect(opened.kind).toBe('opened')
  await connect(TGT)
  const id = opened.move.id
  expect(opened.move.step).toBe('preparing')
  const prepare = moveLegId(id, { leg: 'prepare', round: 1 })
  expect(await command(prepare)).toMatchObject({ machineId: TGT, handedOver: true })
  await report(TGT, prepare, { state: 'succeeded', result: { have: [SHA(1)] } })
  await restart()
  const exportId = moveLegId(id, { leg: 'export', round: 1 })
  expect(await command(exportId)).toMatchObject({
    machineId: SRC,
    body: { basis: [SHA(1)], cwd: SOURCE_CWD },
  })
  await writePackage(exportId)
  await report(SRC, exportId, {
    state: 'succeeded',
    result: { worktreeName: 'issue-42', sizeBytes: PACKAGE.length, binding: binding(id) },
  })
  await restart()
  const importId = moveLegId(id, { leg: 'import' })
  expect(await command(importId)).toMatchObject({
    machineId: TGT,
    handedOver: true,
    body: { repoPath: TARGET_REPO, worktreeName: 'issue-42', occupiedWorktreePaths: [] },
  })
  await report(TGT, importId, {
    state: 'succeeded',
    result: { cwd: TARGET_CWD, worktreeRoot: TARGET_CWD, observationGeneration: 2 },
  })
  await restart()
  return id
}

describe('a move between two machines', () => {
  it('ends done across restarts: the row on the target, its launch, the record, no file', async () => {
    const id = await throughImport()
    const commitSource = moveLegId(id, { leg: 'commit-source' })
    await report(SRC, commitSource, { state: 'succeeded' })
    await restart()
    const commitTarget = moveLegId(id, { leg: 'commit-target' })
    expect(commitTarget).not.toBe(commitSource)
    await report(TGT, commitTarget, { state: 'succeeded' })
    const ended = await h.store.machineMoves.get(id)
    expect(ended).toMatchObject({ outcome: 'done', targetCwd: TARGET_CWD })
    expect(await row()).toMatchObject({ machineId: TGT, cwd: TARGET_CWD })
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
    const launch = await command(runCommandId.forTransition(SESSION, `adopt:${id}:target-launch`))
    expect(launch).toMatchObject({ machineId: TGT })
    expect((launch?.body as SessionRunCommandBody).wish.adoptedBinding).toMatchObject({
      transferId: id,
      role: 'target',
    })
    expect(await h.store.effects.get(EFFECT)).toMatchObject({
      status: 'succeeded',
      result: { ok: true, newCwd: TARGET_CWD },
    })
    expect(await fileRows()).toBe(0)
  })

  it('refuses every start of the session while the move is open', async () => {
    await connect(SRC)
    await connect(TGT)
    await open()
    await expect(
      createRunCommand(h.store, {
        id: runCommandId.fresh(SESSION, 'x'),
        sessionId: SESSION,
        machineId: SRC,
        cwd: SOURCE_CWD,
        wish: { origin: 'request' },
      }),
    ).rejects.toThrow(/handoff-open/)
  })

  it('a second ask to the same target joins; another target is refused', async () => {
    await open()
    expect((await open()).kind).toBe('opened')
    const other = await openMove(h.store, {
      sessionId: SESSION,
      targetMachineId: TGT,
      effectId: 'eff_other',
      asker: { requestedBy: `user:${h.admin}`, accountableMember: h.admin },
    })
    expect(other.kind).toBe('joined')
  })

  it('an agent with no accountable member is refused and nothing is written', async () => {
    await expect(open(null)).rejects.toThrow('no-accountable-member')
    expect(await moveOf()).toBeNull()
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
  })

  it('a cancel in preparing ends cancelled: the mark is cleared and the prepare cancelled', async () => {
    const opened = await open()
    const ctx = commandEndedContext(h.store)
    const answer = await asSystemWrite(
      async () =>
        await ctx.ledger.writes
          .system('sessions.lifecycle')
          .commit({ write: async (scope) => await cancelMove(ctx, scope, opened.move) }),
    )
    expect(answer.result).toMatchObject({ ok: true })
    expect(await h.store.machineMoves.get(opened.move.id)).toMatchObject({ outcome: 'cancelled' })
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
    expect(await command(moveLegId(opened.move.id, { leg: 'prepare', round: 1 }))).toMatchObject({
      state: 'cancelled',
    })
    expect((await row()).machineId).toBe(SRC)
  })

  it('no common base: round 2 asks the target about the source tips', async () => {
    await connect(SRC)
    await connect(TGT)
    const { move } = await open()
    await report(TGT, moveLegId(move.id, { leg: 'prepare', round: 1 }), {
      state: 'succeeded',
      result: { have: [SHA(9)] },
    })
    await report(SRC, moveLegId(move.id, { leg: 'export', round: 1 }), {
      state: 'failed',
      reason: 'no-common-base',
      result: { tips: [SHA(1), SHA(2)] },
    })
    expect(await command(moveLegId(move.id, { leg: 'prepare', round: 2 }))).toMatchObject({
      machineId: TGT,
      body: { round: 2, ask: [SHA(1), SHA(2)] },
    })
    expect(await moveOf()).toMatchObject({ step: 'preparing', round: 2 })
  })

  it('retirement not confirmed: failed with that reason, and no run anywhere', async () => {
    await connect(SRC)
    await connect(TGT)
    const { move } = await open()
    await report(TGT, moveLegId(move.id, { leg: 'prepare', round: 1 }), {
      state: 'succeeded',
      result: { have: [SHA(1)] },
    })
    await report(SRC, moveLegId(move.id, { leg: 'export', round: 1 }), {
      state: 'failed',
      reason: 'retirement-unconfirmed',
    })
    const ended = await h.store.machineMoves.get(move.id)
    expect(ended?.outcome).not.toBeNull()
    expect(ended?.reason).toContain('retirement-unconfirmed')
    for (const machineId of [SRC, TGT]) {
      expect(await h.store.machineCommands.openOfKind(machineId, 'session.run')).toEqual([])
    }
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
  })

  it('target-kept: the next run carries the move binding through adopt_move_id', async () => {
    const id = await throughImport()
    await report(SRC, moveLegId(id, { leg: 'commit-source' }), { state: 'succeeded' })
    await report(TGT, moveLegId(id, { leg: 'commit-target' }), {
      state: 'failed',
      reason: 'commit-failed',
    })
    expect(await h.store.machineMoves.get(id)).toMatchObject({ outcome: 'target-kept' })
    expect(await row()).toMatchObject({ machineId: TGT, adoptMoveId: id })
    const later = await createRunCommand(h.store, {
      id: runCommandId.fresh(SESSION, 'later'),
      sessionId: SESSION,
      machineId: TGT,
      cwd: TARGET_CWD,
      wish: { origin: 'request' },
    })
    expect((later.command.body as SessionRunCommandBody).wish.adoptedBinding).toMatchObject({
      transferId: id,
      role: 'target',
    })
    expect(await fileRows()).toBe(0)
  })

  it('the session deleted in committing-source: removed from both machines', async () => {
    const id = await throughImport()
    expect(await moveOf()).toMatchObject({ step: 'committing-source' })
    const { removeSessionRows, cancelWaitingSessionCommands } = await import(
      '../session-remove-command'
    )
    const ctx = commandEndedContext(h.store)
    await asSystemWrite(
      async () =>
        await ctx.ledger.writes.system('sessions.lifecycle').commit({
          write: async (scope) => {
            await cancelWaitingSessionCommands(h.store, SESSION)
            await removeSessionRows(h.store, scope, {
              sessionIds: [SESSION],
              deletedAt: new Date().toISOString(),
              source: 'standalone',
              retire: true,
            })
          },
        }),
    )
    expect(await h.store.machineMoves.get(id)).toMatchObject({ outcome: 'session-deleted' })
    for (const machineId of [SRC, TGT]) {
      const removals = await h.store.machineCommands.openOfKind(machineId, 'session.remove')
      expect(removals.length).toBeGreaterThan(0)
    }
    expect(await fileRows()).toBe(0)
  })
})
