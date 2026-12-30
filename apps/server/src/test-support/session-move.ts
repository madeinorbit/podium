/**
 * THE HARNESS OF THE SESSION MOVE TESTS (POD-8072, POD-8326), against one real store on the
 * leg's engine.
 *
 * The roles are played apart, as in the workspace peek's test:
 * - THE API ROLE: `openMove`, rows only, with the data composition's ledger.
 * - THE MACHINE ROLE: a machine command service linked to the machines that are connected, which
 *   hands the legs over (their `prepare` and `recheck` run there) and applies each report in a
 *   report batch's transaction. A new service between two legs is another process's: a restart.
 * - THE BACKGROUND WORKER: the expiry job run by the jobs runner, with no command service.
 *
 * `session-move-process.ts` plays the machine role in another OS process over the same database.
 */
import { createHash } from 'node:crypto'
import type { BlobStorage } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type IssueId,
  type MachineId,
  type UserId,
} from '@podium/model'
import {
  type ControlMessage,
  HANDOFF_PACKAGE_FILE,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { composeWorkspaceLedger } from '../ledger-composition'
import { bindFileJobStorage } from '../modules/files/job-storage'
import { createJobKinds } from '../modules/jobs/kinds'
import {
  answerCommandFileWrite,
  COMMAND_FILES_ROOT,
  commandEndedContext,
  getMachineCommand,
  MachineCommandService,
} from '../modules/machine-commands'
import { defineMachineCommandSweepJobs } from '../modules/machine-commands/sweep-job-kinds'
import { MACHINE_COMMAND_EXPIRE_JOB } from '../modules/machine-commands/sweep-jobs'
import { MachineNudges } from '../modules/machine-nudges'
import { revokeMachineRows } from '../modules/machines/revoke'
import { registerSessionDeliverHandlers } from '../modules/sessions/deliver-command'
import { moveLegId } from '../modules/sessions/handoff/move'
import { openMove } from '../modules/sessions/handoff/move-open'
import { registerSessionRunHandlers } from '../modules/sessions/run-command'
import {
  cancelWaitingSessionCommands,
  removeSessionRows,
} from '../modules/sessions/session-remove-command'
import { asSystemWrite } from '../plain-command-scope'
import type { SessionStore } from '../store'
import { issueRowFixture } from './issue-row'
import { runJobNow } from './jobs'
import { openTestStore } from './open-test-store'

export const SRC = asMachineId('m-8072-source')
export const TGT = asMachineId('m-8072-target')
export const SESSION = asSessionId('ses-8072')
export const ISSUE = asIssueId('iss-8072')
export const ORIGIN = 'https://example.com/acme/project.git'
export const SOURCE_REPO = '/src/project'
export const SOURCE_CWD = '/src/project/.worktrees/issue-42'
export const TARGET_REPO = '/tgt/project'
export const TARGET_CWD = '/tgt/project/.worktrees/issue-42'
export const EFFECT = 'eff_move-8072'
export const SHA = (n: number) => createHash('sha1').update(String(n)).digest('hex')
export const PACKAGE = new Uint8Array([31, 139, 8, 0, 1, 2, 3, 4])

/** The server's file storage, shared by every process of one test. */
export type FileStorage = BlobStorage

/** What a machine reports for one leg. */
export interface LegReport {
  readonly state: 'succeeded' | 'failed' | 'unknown'
  readonly reason?: string
  readonly result?: unknown
}

/** The machine's start and result of `id`, in one report batch's transaction. */
export async function applyReport(
  store: SessionStore,
  service: MachineCommandService,
  machineId: MachineId,
  id: string,
  end: LegReport,
): Promise<void> {
  await store.transact(async () => {
    await service.reportStarted(machineId, { epoch: 0, id })
    await service.reportResult(machineId, {
      epoch: 0,
      id,
      state: end.state,
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      ...(end.result === undefined ? {} : { result: end.result }),
    })
  })
}

/** The source writes the package as the export's command file, as its daemon does. */
export async function writePackageFile(
  store: SessionStore,
  service: MachineCommandService,
  files: FileStorage,
  exportId: string,
  bytes: Uint8Array = PACKAGE,
): Promise<void> {
  await store.transact(async () => {
    await service.reportStarted(SRC, { epoch: 0, id: exportId })
  })
  const written = await answerCommandFileWrite(
    { store, files: files.forWorkspace(store.workspaceId) },
    SRC,
    {
      type: 'machineCommandFileWrite',
      requestId: `w-${exportId}`,
      commandId: exportId,
      name: HANDOFF_PACKAGE_FILE,
      generation: 1,
      restart: true,
      part: 0,
      dataBase64: Buffer.from(bytes).toString('base64'),
      partSha256: createHash('sha256').update(bytes).digest('hex'),
      last: true,
      fileSize: bytes.length,
    },
  )
  if (!(written as { ok?: boolean }).ok) {
    throw new Error(`the package write was refused: ${JSON.stringify(written)}`)
  }
}

/** The two machines, their repositories, the session on the source, its issue and its record. */
export async function seedMove(store: SessionStore): Promise<UserId> {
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
  await store.issues.upsertIssue(
    fixtureWriteScope(),
    issueRowFixture({
      id: ISSUE,
      repoId: await store.repos.resolveIssueRepoId(SOURCE_REPO, SRC),
      repoPath: SOURCE_REPO,
      seq: 42,
      ownerUserId: admin,
      createdByActor: admin,
      createdByOnBehalfOf: admin,
      machineId: SRC,
      stage: 'in_progress',
      closedAt: null,
      branch: 'issue/42',
      parentBranch: 'main',
      parentId: null,
      worktreePath: SOURCE_CWD,
      linearId: null,
    }),
  )
  await store.sessions.insertSession(fixtureWriteScope(), {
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
    finalActivityAt: '2026-12-10T00:00:00.000Z',
    lastResumedAt: null,
    machineId: SRC,
    issueId: ISSUE,
    archived: false,
    workState: null,
  } as never)
  // The `session.handoff` record the move answers to, claimed as the effect runner claims it.
  await store.effects.insert(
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
  await store.effects.claim(fixtureWriteScope(), EFFECT, Date.now())
  return admin
}

/** A store composed as every process composes it: its change log, its ledger, its file storage. */
export async function composeMoveStore(store: SessionStore, files: FileStorage): Promise<void> {
  bindFileJobStorage(store.database, files, { runWriter: async (run) => await run() })
  await store.attachChangeLog()
  composeWorkspaceLedger(store, { now: Date.now })
  // The serving process's sender check of a delivery: every sender may send.
  registerSessionDeliverHandlers(store, {
    admit: async () => ({ ok: true }),
    reject: async () => {},
    typed: async () => {},
    held: async () => {},
  })
  // The serving process's hand-over of a run: the body as stored (no launch setup to add here).
  registerSessionRunHandlers(store, { handOver: async (command) => command.body })
}

/** One move test's world: a store, two machines, and the machine role's service. */
export class MoveHarness {
  readonly links = new Set<MachineId>()
  readonly frames = new Map<MachineId, ControlMessage[]>()
  service!: MachineCommandService
  nudges!: MachineNudges

  private constructor(
    readonly store: SessionStore,
    readonly admin: UserId,
    readonly storage: FileStorage,
    private readonly objects: () => string[],
  ) {}

  /**
   * A fresh store on the leg's engine. `location` names a file another process opens too, and
   * `files` the storage both share (a memory bucket by default).
   */
  static async open(
    opts: { location?: string; files?: { storage: FileStorage; names: () => string[] } } = {},
  ): Promise<MoveHarness> {
    const store = await openTestStore(opts.location ?? ':memory:')
    const admin = await seedMove(store)
    const bucket = new MemoryBucket({ now: () => Date.now() })
    const files = opts.files ?? {
      storage: new MemoryBlobStorage(bucket),
      names: () => bucket.names(),
    }
    await composeMoveStore(store, files.storage)
    const h = new MoveHarness(store, admin, files.storage, files.names)
    h.service = h.newService()
    return h
  }

  async close(): Promise<void> {
    await this.service.close()
    await this.nudges.close()
    await this.store.close()
  }

  newService(): MachineCommandService {
    this.nudges = new MachineNudges({
      store: this.store,
      connectedHere: () => [...this.links],
      poll: false,
    })
    this.nudges.start()
    const service = new MachineCommandService({
      store: this.store,
      nudges: this.nudges,
      send: (machineId, message) => {
        if (!this.links.has(machineId)) return false
        const list = this.frames.get(machineId) ?? []
        list.push(message)
        this.frames.set(machineId, list)
        return true
      },
      linkSupports: (machineId) => this.links.has(machineId),
      mayUseMachine: async () => true,
      mayManageMachine: async () => true,
      now: () => Date.now(),
    })
    service.start()
    return service
  }

  /** Another process applies what comes next: the old one's service and nudges are gone. */
  async restart(): Promise<void> {
    await this.service.close()
    await this.nudges.close()
    this.service = this.newService()
    for (const machineId of [...this.links]) await this.connect(machineId)
  }

  async flush(): Promise<void> {
    for (let round = 0; round < 4; round++) {
      await this.store.database.wakeUps.settled()
      await new Promise<void>((resolve) => setImmediate(resolve))
      await this.nudges.settled()
      await this.service.settled()
    }
  }

  /** The command ids handed over to `machineId`, once each. */
  handed(machineId: MachineId): string[] {
    return [
      ...new Set(
        (this.frames.get(machineId) ?? [])
          .filter((m): m is MachineCommandMessage => m.type === 'machineCommand')
          .map((m) => m.id),
      ),
    ]
  }

  /** The machine (re)connects: what waits for it is handed over, as at a daemon's connect. */
  async connect(machineId: MachineId): Promise<void> {
    this.links.add(machineId)
    await this.service.onCommandsReceived(machineId, {
      type: 'machineCommandsReceived',
      databaseId: `db-${machineId}`,
      epoch: 0,
      mark: this.handed(machineId).length,
    })
    await this.flush()
  }

  /** The machine's link closes: nothing more is handed to it until it connects again. */
  async disconnect(machineId: MachineId): Promise<void> {
    this.links.delete(machineId)
    this.service.onDisconnected(machineId)
    await this.flush()
  }

  /** The machine reports `id` ended; it connects first unless it is already linked. */
  async report(machineId: MachineId, id: string, end: LegReport): Promise<void> {
    await this.connect(machineId)
    await applyReport(this.store, this.service, machineId, id, end)
    await this.flush()
  }

  /** The source writes the package as the export's command file. */
  async writePackage(exportId: string): Promise<void> {
    await this.connect(SRC)
    await writePackageFile(this.store, this.service, this.storage, exportId)
  }

  async open(accountableMember: UserId | null = this.admin) {
    return await openMove(this.store, {
      sessionId: SESSION,
      targetMachineId: TGT,
      effectId: EFFECT,
      asker: { requestedBy: `user:${this.admin}`, accountableMember },
    })
  }

  async moveOf() {
    return (await this.store.machineMoves.openOf(SESSION)) ?? null
  }

  async row() {
    const row = await this.store.sessions.getSession(SESSION)
    if (!row) throw new Error('the session row is gone')
    return row
  }

  async command(id: string) {
    return await getMachineCommand(this.store, id)
  }

  async record() {
    return await this.store.effects.get(EFFECT)
  }

  /** The package's file rows of a move: its exports' and its import's. */
  async fileRows(moveId: string): Promise<number> {
    let rows = 0
    for (const id of [
      moveLegId(moveId, { leg: 'export', round: 1 }),
      moveLegId(moveId, { leg: 'export', round: 2 }),
      moveLegId(moveId, { leg: 'import' }),
    ]) {
      if (await this.store.machineCommandFiles.get(id, HANDOFF_PACKAGE_FILE)) rows++
    }
    return rows
  }

  /** The package's stored objects (they go after the commit that ended the move). */
  objectNames(): string[] {
    return this.objects().filter((name) => name.includes(COMMAND_FILES_ROOT))
  }

  /** The reports parked because applying them failed. */
  async parked() {
    return await this.store.machineReports.parkedAll(10)
  }

  /** The background worker's expiry job at `at`, in a process with no machine command service. */
  async workerExpiry(at: number): Promise<void> {
    const jobs = createJobKinds()
    defineMachineCommandSweepJobs(jobs, { now: () => at })
    await runJobNow(this.store.database, jobs, {
      kind: MACHINE_COMMAND_EXPIRE_JOB.kind,
      workspace: this.store.workspaceId,
    })
    await this.flush()
  }

  /** A person deletes the machine (revokes it): its commands end in the revoking transaction. */
  async deleteMachine(machineId: MachineId): Promise<void> {
    const outcome = await revokeMachineRows(this.store, machineId, {
      attribution: { actorKind: 'user', actorId: this.admin, onBehalfOf: this.admin },
      onRevoked: async (id) => await this.service.onMachineDeleted(id),
    })
    if (outcome !== 'revoked') throw new Error(`the machine was not revoked: ${outcome}`)
    this.links.delete(machineId)
    await this.flush()
  }

  /**
   * The session is deleted: by itself (a person's delete, `session-kill.ts`) or with its issue
   * (`session-meta-ops.ts`, `prepareIssueSessionDelete`): the same rows-only write.
   */
  async deleteSession(by: 'session' | 'issue'): Promise<void> {
    const ctx = commandEndedContext(this.store)
    const deletedAt = new Date().toISOString()
    await asSystemWrite(
      async () =>
        await ctx.ledger.writes.system('sessions.lifecycle').commit({
          write: async (scope) => {
            await cancelWaitingSessionCommands(this.store, SESSION)
            await removeSessionRows(
              this.store,
              scope,
              by === 'session'
                ? { sessionIds: [SESSION], deletedAt, source: 'standalone', retire: true }
                : {
                    sessionIds: [SESSION],
                    deletedAt,
                    source: 'issue',
                    deletedByIssueId: ISSUE as IssueId,
                    retire: false,
                  },
            )
          },
        }),
    )
    await this.flush()
  }
}
