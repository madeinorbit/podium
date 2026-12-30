/**
 * A NEW SESSION ON A MACHINE THAT LACKS ITS REPOSITORY (POD-8115): the start writes the session
 * `starting` with the repository's `repo.clone` in one transaction, and the clone's end places the
 * session and creates its `session.run`, wherever the end happens.
 *
 * The start is rows only, so no daemon is attached: the test ends each clone as its machine would
 * (`endCommandAsMachine`), cancels it, expires it, or reports it to a machine process on another
 * store handle. Runs on both database engines (`test-store-engines.json`).
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { SECRET_IN_URL_TEXT } from '@podium/protocol/command-status'
import type { SessionRunCommandBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { fixtureInventory } from '../../test-support/daemon-inventory'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { firstStartRunId } from '../../test-support/session-run'
import {
  cancelMachineCommand,
  commandEndedContext,
  commandIdOfEffect,
  createMachineCommand,
  expireDueCommands,
  getMachineCommand,
  MACHINE_COMMAND_PARTITION_BACKLOG_MAX,
  MachineCommandRefusedError,
  machineCommandKinds,
} from '../machine-commands'
import {
  originUrlHoldsSecret,
  REPO_CLONE_KIND,
  recordEndOfClone,
  repoCloneCommand,
} from '../repos/clone-command'
import { afterClone, cloneEffectId, cloneFollowUpOf } from '../repos/clone-follow-ups'
import { ensureRepoOnMachine, NO_ORIGIN_TEXT } from '../repos/ensure-on-machine'
import { managedCloneFolder } from '../repos/managed-folder'
import { endStartWait, type PlannedStart } from './clone-start'
import { SESSION_RUN_KIND } from './run-command'

const SOURCE = asMachineId('m-8115-source')
const TARGET = asMachineId('m-8115-target')
const ORIGIN = 'git@github.com:example/clone-me.git'
const SOURCE_REPO = '/src/clone-me'
const HOME = '/home/t'
const PREFIX = 'CLN'

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0)) await store.close()
})

async function seedFleet(store: SessionStore, opts: { targetInventory?: boolean } = {}) {
  const owner = await firstAdminMemberId(store)
  for (const [id, name] of [
    [SOURCE, 'source'],
    [TARGET, 'target'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: name,
      tokenHash: name,
      ownerUserId: owner,
      assignment: { server: false, agentExecution: true },
    })
  }
  await store.machines.setMachineInventory(SOURCE, JSON.stringify(fixtureInventory()))
  if (opts.targetInventory !== false) {
    await store.machines.setMachineInventory(
      TARGET,
      JSON.stringify(fixtureInventory({ homePath: HOME })),
    )
  }
  await store.repos.addRepo(SOURCE_REPO, SOURCE, ORIGIN, PREFIX)
  const source = (await store.repos.listRepos(SOURCE))[0]
  if (!source?.repoId) throw new Error('no source repository id')
  return { owner, source: { ...source, prefix: source.prefix ?? null } }
}

async function makeRegistry(file = ':memory:', opts: { targetInventory?: boolean } = {}) {
  const store = await openTestStore(file)
  stores.push(store)
  const fleet = await seedFleet(store, opts)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  return { reg, store, ...fleet }
}

type Reg = Awaited<ReturnType<typeof makeRegistry>>

/** A person's new session pinned to the target, as the request asks for it. */
async function startOnTarget(r: Reg, cwd = `${SOURCE_REPO}/apps/web`) {
  const started = await r.reg.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd,
    machineId: TARGET,
    planTarget: true,
    ownerUserId: r.owner,
    initialPrompt: 'look at the repository',
  })
  return { sessionId: asSessionId(started.sessionId) }
}

/** Where the request's start plans the session on the target, from rows only. */
const planOnTarget = async (r: Reg, cwd: string) =>
  await r.reg.live.sessions.workspace.prepareTarget({ cwd, machineId: TARGET })

const clonesOn = async (store: SessionStore, machineId: MachineId = TARGET) =>
  await store.machineCommands.openOfKind(machineId, REPO_CLONE_KIND)

const runOf = async (store: SessionStore, sessionId: SessionId) =>
  await store.machineCommands.newestOfKindInPartition(`session:${sessionId}`, SESSION_RUN_KIND)

const deliverOf = async (store: SessionStore, sessionId: SessionId) =>
  await store.machineCommands.openOfKindInPartition(`session:${sessionId}`, 'session.deliver')

const clonedTo = (folder: string, existed = false) => ({
  state: 'succeeded' as const,
  result: { path: folder, originUrl: ORIGIN, head: 'a'.repeat(40), existed },
})

function managedFolderOf(source: Reg['source']): string {
  const folder = managedCloneFolder({ originUrl: ORIGIN, repoId: source.repoId as string })
  return `${HOME}/podium-repos/${folder.name}-${folder.suffix}`
}

const rootDb = (store: SessionStore) =>
  store.database.queries.rootDb as unknown as { all(q: unknown): Promise<unknown[]> }

/** Every machine command's body and result, as stored: what a secret must never be in. */
async function storedCommandText(store: SessionStore): Promise<string> {
  const rows = await rootDb(store).all(
    sql.raw('SELECT body_json, result_json FROM machine_commands'),
  )
  return JSON.stringify(rows)
}

async function rowCount(store: SessionStore, table: 'sessions'): Promise<number> {
  const [row] = (await rootDb(store).all(sql.raw(`SELECT count(*) AS n FROM ${table}`))) as {
    n: number | string
  }[]
  return Number(row?.n ?? 0)
}

describe('1: a session pinned to a machine without its repository', () => {
  it('answers at once with one repo.clone and no run; the end registers and starts it in the clone', async () => {
    const r = await makeRegistry()
    const folder = managedFolderOf(r.source)
    // Rows only: the provisional folder under the saved home, and the clone to make it.
    expect(await planOnTarget(r, `${SOURCE_REPO}/apps/web`)).toMatchObject({
      cwd: `${folder}/apps/web`,
      clone: { cwdSuffix: ['apps', 'web'] },
    })
    const { sessionId } = await startOnTarget(r)
    expect((await r.store.sessions.getSession(sessionId))?.cwd).toBe(`${folder}/apps/web`)
    const [clone, ...others] = await clonesOn(r.store)
    expect(others).toEqual([])
    expect(clone?.id).toBe(commandIdOfEffect(cloneEffectId({ kind: 'start', sessionId, run: 1 })))
    expect(clone?.partition).toBe(`clone:${TARGET}:${r.source.repoId}`)
    const stored = await r.store.machineCommands.get(clone!.id)
    expect(stored?.onBehalfOf).toBe(r.owner)
    expect(stored?.startBy).toBeNull()
    expect(JSON.parse(clone?.bodyJson ?? '{}')).toEqual({
      machineId: TARGET,
      repository: { originUrl: ORIGIN },
      destination: {
        managed: managedCloneFolder({ originUrl: ORIGIN, repoId: r.source.repoId as string }),
      },
      prefix: PREFIX,
    })
    const waiting = await r.store.sessions.getSession(sessionId)
    expect(waiting).toMatchObject({ status: 'starting', startWaitsOn: clone?.id })
    expect(await runOf(r.store, sessionId)).toBeUndefined()
    // The planned run holds no person's text: the first prompt is queued as a message.
    const plan = JSON.parse(waiting?.startRunJson ?? '{}') as PlannedStart
    expect(plan.runId).toBe(firstStartRunId(sessionId))
    expect(plan.run.wish.firstStart?.initialPrompt).toBeUndefined()
    expect(waiting?.startRunJson).not.toContain('look at the repository')
    // Its queued first prompt does not go to the machine before the session has a run.
    expect(await deliverOf(r.store, sessionId)).toBeUndefined()

    await endCommandAsMachine(r.store, clone!.id, clonedTo(folder))

    expect(await r.store.repos.listRepos(TARGET)).toMatchObject([
      { path: folder, originUrl: ORIGIN, repoId: r.source.repoId },
    ])
    const placed = await r.store.sessions.getSession(sessionId)
    expect(placed).toMatchObject({ status: 'starting', cwd: `${folder}/apps/web` })
    expect(placed?.startWaitsOn ?? null).toBeNull()
    expect(placed?.startRunJson ?? null).toBeNull()
    const run = await runOf(r.store, sessionId)
    expect(run).toMatchObject({
      id: firstStartRunId(sessionId),
      state: 'waiting',
      machineId: TARGET,
    })
    expect(
      (JSON.parse(run?.bodyJson ?? '{}') as SessionRunCommandBody).wish.firstStart,
    ).toBeDefined()
    // The first prompt goes now, behind the run, in the session's partition.
    const deliver = await deliverOf(r.store, sessionId)
    expect(deliver).toBeDefined()
    expect(deliver!.seq).toBeGreaterThan((await r.store.machineCommands.get(run!.id))!.seq)
  })

  it('2a: a machine with no saved inventory yet is accepted: the daemon answers in its run', async () => {
    const r = await makeRegistry(':memory:', { targetInventory: false })
    const { sessionId } = await startOnTarget(r)
    // No saved home: the folder as asked, until the clone's end writes the machine's.
    expect((await r.store.sessions.getSession(sessionId))?.cwd).toBe(`${SOURCE_REPO}/apps/web`)
    expect(await clonesOn(r.store)).toHaveLength(1)
    expect((await r.store.sessions.getSession(sessionId))?.status).toBe('starting')
  })

  it('a machine that has the repository: no clone, the run at once, in its checkout', async () => {
    const r = await makeRegistry()
    await r.store.repos.addRepo('/elsewhere/clone-me', TARGET, ORIGIN)
    expect(await planOnTarget(r, `${SOURCE_REPO}/apps/web`)).toEqual({
      cwd: '/elsewhere/clone-me/apps/web',
    })
    const { sessionId } = await startOnTarget(r)
    expect((await r.store.sessions.getSession(sessionId))?.cwd).toBe('/elsewhere/clone-me/apps/web')
    expect(await clonesOn(r.store)).toEqual([])
    expect((await runOf(r.store, sessionId))?.id).toBe(firstStartRunId(sessionId))
  })
})

describe('2: two starts for one repository and machine at once', () => {
  it('one clone runs, the second answers existed, one row, both sessions start in it', async () => {
    const r = await makeRegistry()
    const a = await startOnTarget(r)
    const b = await startOnTarget(r, SOURCE_REPO)
    const clones = await clonesOn(r.store)
    expect(clones.map((c) => c.partition)).toEqual([
      `clone:${TARGET}:${r.source.repoId}`,
      `clone:${TARGET}:${r.source.repoId}`,
    ])
    const folder = managedFolderOf(r.source)
    await endCommandAsMachine(r.store, clones[0]!.id, clonedTo(folder))
    await endCommandAsMachine(r.store, clones[1]!.id, clonedTo(folder, true))
    expect(await r.store.repos.listRepos(TARGET)).toMatchObject([{ path: folder, prefix: PREFIX }])
    expect((await r.store.sessions.getSession(a.sessionId))?.cwd).toBe(`${folder}/apps/web`)
    expect((await r.store.sessions.getSession(b.sessionId))?.cwd).toBe(folder)
    expect((await runOf(r.store, a.sessionId))?.state).toBe('waiting')
    expect((await runOf(r.store, b.sessionId))?.state).toBe('waiting')
  })
})

describe('3, C: the machine is offline', () => {
  it('the clone has no start-by: the expiry job leaves it and the session waiting', async () => {
    const r = await makeRegistry()
    const { sessionId } = await startOnTarget(r)
    const [clone] = await clonesOn(r.store)
    await r.store.transact(
      async () => await expireDueCommands(r.store, 100, { now: () => Date.now() + 7 * 86_400_000 }),
    )
    expect((await getMachineCommand(r.store, clone!.id))?.state).toBe('waiting')
    expect(await r.store.sessions.getSession(sessionId)).toMatchObject({
      status: 'starting',
      startWaitsOn: clone!.id,
    })
  })

  it('a server restart loses nothing: a new process applies the clone and starts the session', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'clone-start-restart-')), 'podium.db')
    const r = await makeRegistry(file)
    const { sessionId } = await startOnTarget(r)
    const [clone] = await clonesOn(r.store)
    await r.reg.dispose()
    registries.splice(registries.indexOf(r.reg), 1)
    const restarted = await SessionRegistry.create(r.store, undefined, { instanceId: 'default' })
    registries.push(restarted)
    await endCommandAsMachine(r.store, clone!.id, clonedTo(managedFolderOf(r.source)))
    expect((await runOf(r.store, sessionId))?.state).toBe('waiting')
  })
})

describe('4: the clone fails', () => {
  it('the session shows the start failure with the reason; no repository row', async () => {
    const r = await makeRegistry()
    const { sessionId } = await startOnTarget(r)
    const [clone] = await clonesOn(r.store)
    await endCommandAsMachine(r.store, clone!.id, {
      state: 'failed',
      reason: 'clone',
      result: { output: 'fatal: could not read from remote repository\n' },
    })
    expect(await r.store.repos.listRepos(TARGET)).toEqual([])
    const row = await r.store.sessions.getSession(sessionId)
    expect(row).toMatchObject({
      status: 'exited',
      exitCode: -1,
      spawnFailure: "Couldn't start: the repository could not be cloned onto target (clone)",
    })
    expect(row?.startWaitsOn ?? null).toBeNull()
    expect(await runOf(r.store, sessionId)).toBeUndefined()
  })
})

describe('4b: the clone fails for want of a git connection (POD-9341)', () => {
  it('the start failure says what to connect, not a code', async () => {
    const r = await makeRegistry()
    const { sessionId } = await startOnTarget(r)
    const [clone] = await clonesOn(r.store)
    await endCommandAsMachine(r.store, clone!.id, {
      state: 'failed',
      reason: 'no-git-access',
      result: { error: 'Podium has no git login for github.com/acme/x. Add a git token.' },
    })
    expect((await r.store.sessions.getSession(sessionId))?.spawnFailure).toBe(
      "Couldn't start: the repository could not be cloned onto target (Podium has no git login for github.com/acme/x. Add a git token.)",
    )
  })
})

describe('5: a repository that cannot be cloned is refused when the session is created', () => {
  it.each([
    ['no origin', undefined, NO_ORIGIN_TEXT],
    [
      'a token in the address',
      'https://person:hunter2@example.test/acme/x.git',
      SECRET_IN_URL_TEXT,
    ],
  ] as const)('%s: the sentence, no command row, no secret in any row', async (_name, origin, text) => {
    const r = await makeRegistry()
    await r.store.repos.addRepo('/src/other', SOURCE, origin)
    await expect(planOnTarget(r, '/src/other')).rejects.toThrow(text)
    await expect(startOnTarget(r, '/src/other')).rejects.toThrow(text)
    expect(await rowCount(r.store, 'sessions')).toBe(0)
    expect(await clonesOn(r.store)).toEqual([])
    expect(await storedCommandText(r.store)).not.toContain('hunter2')
  })

  it('ensureRepoOnMachine answers the same refusals as values, writing nothing', async () => {
    const r = await makeRegistry()
    const followUp = { kind: 'start', sessionId: asSessionId('s-8115-refused'), run: 1 } as const
    const ask = (over: Partial<Reg['source']>) =>
      r.store.transact(
        async () =>
          await ensureRepoOnMachine(r.store, {
            sourceRepo: { ...r.source, ...over },
            machineId: TARGET,
            onBehalfOf: r.owner,
            followUp,
          }),
      )
    expect(await ask({ originUrl: null })).toMatchObject({ refused: 'no-origin' })
    expect(await ask({ repoId: null })).toMatchObject({ refused: 'no-origin' })
    expect(
      await ask({ originUrl: 'https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/a/b.git' }),
    ).toMatchObject({ refused: 'secret-in-url', message: SECRET_IN_URL_TEXT })
    await r.store.machines.revokeMachine(TARGET)
    expect(await ask({})).toMatchObject({ refused: 'machine-unknown' })
    expect(await clonesOn(r.store)).toEqual([])
    expect(await storedCommandText(r.store)).not.toContain('ghp_')
  })

  it('3c: an id that names an ended clone is a broken invariant, never "started"', async () => {
    const r = await makeRegistry()
    const followUp = { kind: 'start', sessionId: asSessionId('s-8115-twice'), run: 1 } as const
    const ask = () =>
      r.store.transact(
        async () =>
          await ensureRepoOnMachine(r.store, {
            sourceRepo: r.source,
            machineId: TARGET,
            onBehalfOf: r.owner,
            followUp,
          }),
      )
    const first = await ask()
    expect(first).toMatchObject({ cloning: { commandId: expect.any(String) } })
    // The same start asked again while its clone is open: the same clone.
    expect(await ask()).toEqual(first)
    if (!('cloning' in first)) throw new Error('no clone')
    await cancelMachineCommand(r.store, first.cloning.commandId)
    await expect(ask()).rejects.toThrow(/already ended/u)
  })
})

describe('the stored origins (POD-8115 design 6)', () => {
  it('a fresh database holds no repository address with a secret, and a seeded fleet neither', async () => {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const fresh = await store.repos.listRepos()
    expect(fresh.filter((repo) => repo.originUrl && originUrlHoldsSecret(repo.originUrl))).toEqual(
      [],
    )
    await seedFleet(store)
    const seeded = await store.repos.listRepos()
    expect(seeded.length).toBeGreaterThan(0)
    expect(seeded.filter((repo) => repo.originUrl && originUrlHoldsSecret(repo.originUrl))).toEqual(
      [],
    )
  })
})

describe('6 and stop: the person ends the wait', () => {
  it('a delete while the clone waits cancels it; a delete while it runs leaves it to register', async () => {
    const r = await makeRegistry()
    const writer = r.reg.live.sessions.serverWriter
    const waits = await startOnTarget(r)
    const [waitingClone] = await clonesOn(r.store)
    await r.reg.live.sessions.killSession(writer, { sessionId: waits.sessionId })
    expect((await getMachineCommand(r.store, waitingClone!.id))?.state).toBe('cancelled')

    const runs = await startOnTarget(r)
    const [runningClone] = await clonesOn(r.store)
    await markHandedOver(r.store, runningClone!.id)
    await r.reg.live.sessions.killSession(writer, { sessionId: runs.sessionId })
    expect((await getMachineCommand(r.store, runningClone!.id))?.state).toBe('waiting')
    const folder = managedFolderOf(r.source)
    await endCommandAsMachine(r.store, runningClone!.id, clonedTo(folder))
    expect(await r.store.repos.listRepos(TARGET)).toMatchObject([{ path: folder }])
    expect(await runOf(r.store, runs.sessionId)).toBeUndefined()
  })

  it('a stop ends the wait: exited with no start failure; a running clone finishes and finds nothing', async () => {
    const r = await makeRegistry()
    const stopWait = async (sessionId: SessionId) =>
      await r.store.transact(
        async () => await endStartWait(r.store, fixtureWriteScope(), sessionId),
      )
    const waits = await startOnTarget(r)
    const [waitingClone] = await clonesOn(r.store)
    expect(await stopWait(waits.sessionId)).toBe(true)
    expect((await getMachineCommand(r.store, waitingClone!.id))?.state).toBe('cancelled')
    const stopped = await r.store.sessions.getSession(waits.sessionId)
    expect(stopped).toMatchObject({ status: 'exited', stopReason: 'self' })
    expect(stopped?.spawnFailure ?? null).toBeNull()
    expect(await stopWait(waits.sessionId)).toBe(false)

    const runs = await startOnTarget(r)
    const [runningClone] = await clonesOn(r.store)
    await markHandedOver(r.store, runningClone!.id)
    expect(await stopWait(runs.sessionId)).toBe(true)
    expect((await getMachineCommand(r.store, runningClone!.id))?.state).toBe('waiting')
    await endCommandAsMachine(r.store, runningClone!.id, clonedTo(managedFolderOf(r.source)))
    expect(await r.store.repos.listRepos(TARGET)).toHaveLength(1)
    expect((await r.store.sessions.getSession(runs.sessionId))?.status).toBe('exited')
    expect(await runOf(r.store, runs.sessionId)).toBeUndefined()
  })
})

describe('B: every end of the start’s clone is a value', () => {
  it('the same end twice in one transaction: one row, one run, no throw', async () => {
    const r = await makeRegistry()
    const { sessionId } = await startOnTarget(r)
    const [clone] = await clonesOn(r.store)
    const view = (await getMachineCommand(r.store, clone!.id))!
    const ended = { ...view, ...clonedTo(managedFolderOf(r.source)) }
    const ctx = commandEndedContext(r.store)
    await r.store.transact(async () => {
      await recordEndOfClone(ended, ctx)
      await recordEndOfClone(ended, ctx)
    })
    expect(await r.store.repos.listRepos(TARGET)).toHaveLength(1)
    expect((await runOf(r.store, sessionId))?.id).toBe(firstStartRunId(sessionId))
  })

  it('the run refused for a full partition: the start failure names it', async () => {
    const r = await makeRegistry()
    const { sessionId } = await startOnTarget(r)
    const [clone] = await clonesOn(r.store)
    const plan = JSON.parse(
      (await r.store.sessions.getSession(sessionId))?.startRunJson ?? '{}',
    ) as PlannedStart
    // Fill the session's partition up to its limit, whatever already waits in it.
    for (let i = 0; i < MACHINE_COMMAND_PARTITION_BACKLOG_MAX; i++) {
      const filled = await createMachineCommand(r.store, {
        id: `filler-${i}`,
        machineId: TARGET,
        kind: SESSION_RUN_KIND,
        partition: `session:${sessionId}`,
        body: plan.run,
      }).catch((error: unknown) => {
        if (error instanceof MachineCommandRefusedError) return undefined
        throw error
      })
      if (filled === undefined) break
    }
    await endCommandAsMachine(r.store, clone!.id, clonedTo(managedFolderOf(r.source)))
    const row = await r.store.sessions.getSession(sessionId)
    expect(row?.status).toBe('exited')
    expect(row?.spawnFailure).toMatch(/^Couldn't start on target: 16 commands already wait/u)
    expect((await runOf(r.store, sessionId))?.id).not.toBe(firstStartRunId(sessionId))
  })

  it('a machine revoked before the end: the registration, or else the run, is refused; the start fails', async () => {
    const r = await makeRegistry()
    const first = await startOnTarget(r)
    const second = await startOnTarget(r, SOURCE_REPO)
    const [firstClone, secondClone] = await clonesOn(r.store)
    const secondView = (await getMachineCommand(r.store, secondClone!.id))!
    await r.store.machines.revokeMachine(TARGET)
    // Its own end: nothing registers on a revoked machine, so the start fails with the reason.
    await endCommandAsMachine(r.store, firstClone!.id, clonedTo(managedFolderOf(r.source)))
    expect(await r.store.repos.listRepos(TARGET)).toEqual([])
    expect((await r.store.sessions.getSession(first.sessionId))?.spawnFailure).toMatch(
      /^Couldn't start: the repository could not be cloned onto .+ \(.+\)$/u,
    )
    // The run refused after a registration: the start failure names the refusal.
    await r.store.transact(
      async () =>
        await afterClone(secondView, commandEndedContext(r.store), {
          repoPath: managedFolderOf(r.source),
        }),
    )
    const row = await r.store.sessions.getSession(second.sessionId)
    expect(row?.status).toBe('exited')
    expect(row?.spawnFailure).toMatch(/^Couldn't start on .+: /u)
    expect(await runOf(r.store, second.sessionId)).toBeUndefined()
  })

  it("the background worker's expiry job ends a clone with a start-by in a worker composition", async () => {
    const worker = await openTestStore(':memory:')
    stores.push(worker)
    const { owner, source } = await seedFleet(worker)
    // As the background worker composes its stores: a ledger, no registry, no link.
    await testRecordWritingStores(worker.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(worker.workspaceId)
    const sessionId = asSessionId('s-8115-expiring')
    const followUp = { kind: 'start', sessionId, run: 1 } as const
    const built = repoCloneCommand({
      machineId: TARGET,
      repository: { originUrl: ORIGIN },
      destination: { managed: managedCloneFolder({ originUrl: ORIGIN, repoId: source.repoId! }) },
      repoId: source.repoId,
    })
    if ('refused' in built) throw new Error('refused')
    const T = Date.now()
    const { command } = await createMachineCommand(
      worker,
      { kind: REPO_CLONE_KIND, ...built, effectId: cloneEffectId(followUp), startBy: T + 1_000 },
      { now: T },
    )
    await seedWaitingRow(worker, owner, sessionId, command.id)
    await worker.transact(async () => await expireDueCommands(worker, 10, { now: () => T + 2_000 }))
    const row = await worker.sessions.getSession(sessionId)
    expect(row?.status).toBe('exited')
    expect(row?.spawnFailure).toMatch(/could not be cloned onto target/u)
    expect(row?.startWaitsOn ?? null).toBeNull()
  })

  it('3c: a start asked for again (a new run number) clones under a new id; other ids are no flow', () => {
    const sessionId = asSessionId('s-8115-again')
    const first = cloneEffectId({ kind: 'start', sessionId, run: 3 })
    const again = cloneEffectId({ kind: 'start', sessionId, run: 4 })
    expect(first).not.toBe(again)
    expect(cloneFollowUpOf(commandIdOfEffect(again))).toEqual({ kind: 'start', sessionId, run: 4 })
    expect(cloneFollowUpOf('effect:eff_person-clone')).toBeUndefined()
    expect(cloneFollowUpOf('effect:eff_clone-revive_s_1')).toBeUndefined()
    expect(cloneFollowUpOf('session-run:s:first-start')).toBeUndefined()
  })
})

describe('A: asked in an api process, applied in the machine process', () => {
  it('the api composition writes the session and its clone; the machine process places and starts it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'clone-start-two-processes-')), 'podium.db')
    // THE API PROCESS: a ledger only (no registry, no session object, no machine link).
    const api = await openTestStore(file)
    stores.push(api)
    const { owner, source } = await seedFleet(api)
    await testRecordWritingStores(api.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(api.workspaceId)
    const sessionId = asSessionId('s-8115-two-processes')
    const asked = await api.transact(async () => {
      const ensured = await ensureRepoOnMachine(api, {
        sourceRepo: source,
        machineId: TARGET,
        onBehalfOf: owner,
        followUp: { kind: 'start', sessionId, run: 1 },
      })
      if (!('cloning' in ensured)) throw new Error('no clone')
      await seedWaitingRow(api, owner, sessionId, ensured.cloning.commandId)
      return ensured.cloning.commandId
    })

    // THE MACHINE PROCESS: its own store handle and its live composition.
    const machineStore = await openTestStore(file)
    stores.push(machineStore)
    const machine = await SessionRegistry.create(machineStore, undefined, { instanceId: 'default' })
    registries.push(machine)
    const epoch = await markHandedOver(machineStore, asked)
    await reportResult(machine, asked, epoch, clonedTo(managedFolderOf(source as Reg['source'])))
    expect(await machine.machineReports.parked()).toEqual([])
    expect((await getMachineCommand(api, asked))?.state).toBe('succeeded')
    // The api process reads what the machine process wrote, from the database: its registry
    // cache learns of another process's write by notification, so the read is a transaction's.
    expect(await api.transact(async () => await api.repos.listRepos(TARGET))).toHaveLength(1)
    expect((await runOf(api, sessionId))?.state).toBe('waiting')
    expect((await api.sessions.getSession(sessionId))?.startWaitsOn ?? null).toBeNull()
  })

  it('every role defines repo.clone with the end that goes on to the start', () => {
    expect(machineCommandKinds.get(REPO_CLONE_KIND)?.status?.ended).toBe(recordEndOfClone)
  })
})

/** Hand a command over as the machine process would, without a daemon to take it: its epoch. */
async function markHandedOver(store: SessionStore, id: string): Promise<number> {
  const { epoch } = await store.machineCommands.heads(TARGET, Date.now())
  await store.transact(async () => {
    const row = await store.machineCommands.get(id)
    await store.machineCommands.handOver({
      id,
      afterSeq: (row?.seq ?? 1) - 1,
      epoch,
      bodyJson: row?.bodyJson ?? 'null',
      now: Date.now(),
    })
  })
  return epoch
}

/** The machine's start and result of a handed-over command, through the report path. */
async function reportResult(
  reg: SessionRegistry,
  id: string,
  epoch: number,
  ending: ReturnType<typeof clonedTo>,
): Promise<void> {
  await reportBatchToServer(reg, TARGET, [{ kind: 'machineCommandStarted', body: { epoch, id } }])
  await reportBatchToServer(reg, TARGET, [
    { kind: 'machineCommandResult', body: { epoch, id, ...ending } },
  ])
}

/** A session row as a start that waits for `cloneId` writes it. */
async function seedWaitingRow(
  store: SessionStore,
  owner: UserId,
  sessionId: SessionId,
  cloneId: string,
): Promise<void> {
  const plan: PlannedStart = {
    runId: firstStartRunId(sessionId),
    run: {
      sessionId,
      wish: {
        origin: 'first-start',
        firstStart: {
          binding: {
            principal: { kind: 'user', userId: owner },
            delegation: {
              actor: asAgentIdentityId(sessionId),
              onBehalfOf: owner,
              grantedScope: { kind: 'none' },
              parentBindingId: null,
              revision: 1,
            },
            transitionId: `spawn:${sessionId}`,
            machineAccess: 'allowed',
          },
        },
      },
    } as SessionRunCommandBody,
    onBehalfOf: owner,
    cwdSuffix: [],
  }
  const now = new Date().toISOString()
  await store.transact(
    async () =>
      await seedSessionRow(store, fixtureWriteScope(), {
        id: sessionId,
        ownerUserId: owner,
        agentKind: 'claude-code',
        cwd: SOURCE_REPO,
        title: 'clone-me',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'starting',
        exitCode: null,
        durableLabel: `label-${sessionId}`,
        createdAt: now,
        finalActivityAt: now,
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: TARGET,
        startWaitsOn: cloneId,
        startRunJson: JSON.stringify(plan),
      }),
  )
}
