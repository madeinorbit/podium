/**
 * A DELETED SANDBOX COMES BACK (POD-9333; docs/design/cloud-sandboxes.md 3.10): a message, a start
 * or a terminal on work whose sandbox is gone makes a new sandbox, with the code, the branches, the
 * files that were not committed and the conversations as they were.
 *
 * THE MACHINE IS THE SAME ONE to Podium. Its tasks, sessions, branches and saves name it, so
 * nothing is moved. While work could come back to it, a deleted sandbox stays its member's
 * machine, without a key and without a runtime ({@link sandboxGone}): its chats can be read,
 * renamed and written to, and it takes no command. The first use puts it back as a sandbox that
 * sleeps ({@link reviveSandbox}) and wakes it like any other; the wake job finds no runtime and
 * asks for a new one.
 *
 * THE STEPS follow the new runtime, rows only, each made by the end of the one before:
 *
 * | when                              | what                                                   |
 * |-----------------------------------|--------------------------------------------------------|
 * | the runtime is asked for          | `repo.clone` per repository; `sandbox.restore` for the |
 * |                                   | conversations                                          |
 * | a clone ended                     | `sandbox.restore`: that repository's saves             |
 * | the last one ended                | the runs that waited are created                       |
 * | one failed                        | the runs fail with its sentence; the next use tries    |
 * |                                   | again, and what is there already is left as it is      |
 *
 * A RUN WAITS (`start_waits_on` = `returnWaitId`, asked where a run waits for its login,
 * `login-start.ts`), so no agent sees a half-restored folder. A message during the delete waits
 * the same way: the end of the delete finds it ({@link sandboxGone}).
 *
 * THE CONVERSATION. One that was saved is resumed. Any other session goes on in a new conversation
 * of its harness that is told of the old one (`continued-chat.ts`), marked `lost` on its save row.
 *
 * NOTHING OF THE SAVE IS LET GO: the rows are the sandbox's current saves until its next stop
 * replaces them, so a sandbox that fails again loses nothing.
 */
import {
  isMachinePathWithinRoot,
  joinMachinePath,
  type MachineId,
  machinePathRelativeToRoot,
  machinePathSegments,
  machinePathsEqual,
  type SessionId,
} from '@podium/model'
import {
  MACHINE_COMMAND_FILE_MAX_BYTES,
  SANDBOX_CONVERSATION_FILE,
  SANDBOX_WORK_FILE,
  SandboxRestoreCommandBody,
  SandboxRestoreCommandResult,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machine-row'
import type { SandboxSaveRow } from '../../store/sandbox-saves'
import type { SessionRow } from '../../store/types'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  defineCommandKind,
  deleteCommandFiles,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
  shareCommandFile,
} from '../machine-commands'
import { createRepoCloneCommand, managedDestination } from '../repos/clone-command'
import { type CloneOutcome, cloneEffectId } from '../repos/clone-follow-ups'
import { cloneRefusalOf } from '../repos/ensure-on-machine'
import { queueStart } from './capacity'
import { useOf } from './end'
import { scheduleCloudReconcile } from './jobs-refs'
import { wakeOnUse } from './power'
import { isReturnWait, type ReturnState, returnStateOf, returnWaitId } from './return-refs'
import { scheduleReturnTold } from './return-told-refs'
import { factsOf, saveFileId } from './saves'

const RESTORE = 'sandbox.restore' as const

async function writeSessions(
  store: SessionStore,
  write: (scope: WriteScope) => Promise<void>,
): Promise<void> {
  const writer = commandEndedContext(store).ledger.writes.system('sessions.lifecycle')
  await asSystemWrite(async () => await writer.commit({ write }))
}

/** Their processes went with the machine, and no daemon is left to say so: parked, as a sleep does. */
export async function parkRunning(
  store: SessionStore,
  machineId: MachineId,
  running: readonly SessionRow[],
  now: number,
): Promise<void> {
  if (running.length === 0) return
  await writeSessions(store, async (scope) => {
    for (const row of running)
      await store.sessions.updateColumns(
        scope,
        row.id,
        { status: 'hibernated', stoppedAt: row.stoppedAt ?? new Date(now).toISOString() },
        { status: 'live', machineId },
      )
  })
}

const setState = async (
  store: SessionStore,
  machineId: MachineId,
  state: ReturnState | null,
): Promise<void> =>
  await store.cloudMachines.setEnd(machineId, {
    returnJson: state === null ? null : JSON.stringify(state),
  })

// ---- the row -----------------------------------------------------------------------------------

/**
 * Put a deleted sandbox back as one that sleeps and has no runtime, so that the use that follows
 * wakes it. True when it did. Nothing for any other machine, or one still being deleted.
 */
export async function reviveSandbox(
  store: SessionStore,
  machineId: MachineId | null | undefined,
): Promise<boolean> {
  if (!machineId) return false
  const before = await store.cloudMachines.get(machineId)
  if (before?.purpose !== 'sandbox' || before.powerObserved !== 'deleted') return false
  return await store.transact(async () => {
    const row = await store.cloudMachines.get(machineId)
    if (row?.powerObserved !== 'deleted' || !(await store.machines.awaitsEnrollment(machineId)))
      return false
    if (row.runtimeRef !== null)
      await store.cloudMachines.clearRuntimeRef(machineId, row.runtimeRef)
    await store.cloudMachines.setDesired(machineId, 'asleep', row.generation)
    await store.cloudMachines.observe(machineId, {
      powerObserved: 'asleep',
      observedAt: new Date().toISOString(),
      failureCode: null,
      failureReason: null,
    })
    await store.cloudMachines.setEnd(machineId, {
      workSaved: true,
      unusedSince: null,
      deleteAt: null,
      deleteUnsaved: false,
      returnJson: JSON.stringify({ open: {} } satisfies ReturnState),
    })
    for (const save of await store.sandboxSaves.ofMachine(machineId))
      await store.sandboxSaves.put({ ...save, present: false })
    await scheduleCloudReconcile(store)
    return true
  })
}

/** A run waits for this sandbox now: make sure something brings it back. */
export async function wantReturn(store: SessionStore, machineId: MachineId): Promise<void> {
  const row = await store.cloudMachines.get(machineId)
  // Still being deleted: its end finds the run that waits.
  if (row === undefined || row.powerObserved === 'deleting') return
  if (row.powerDesired === 'deleted' && row.powerObserved !== 'deleted') return
  await reviveSandbox(store, machineId)
  const now = await store.cloudMachines.get(machineId)
  const state = now && returnStateOf(now)
  if (now && state?.failed) {
    if (now.powerObserved === 'failed' && (await store.machines.awaitsEnrollment(machineId)))
      return await askAgain(store, now)
    if (now.runtimeRef) await beginReturn(store, machineId)
  }
  await wakeOnUse(store, machineId)
}

/** The new sandbox could not be made: ask for another, as Retry does. The steps follow it. */
async function askAgain(store: SessionStore, row: CloudMachineRow): Promise<void> {
  const { machineId } = row
  await setState(store, machineId, { open: {} })
  const generation = await store.cloudMachines.setDesired(machineId, 'awake', row.generation)
  if (generation === undefined) return
  await store.cloudMachines.observe(machineId, {
    powerObserved: 'provisioning',
    observedAt: new Date().toISOString(),
    failureCode: null,
    failureReason: null,
  })
  await queueStart(store, 'create', machineId, generation)
}

/**
 * THE SANDBOX IS GONE, in the transaction that saw it and revoked its machine. Nobody could come
 * back to it: that is all. Else the machine is its member's again, waiting for a daemon; what ran
 * in it is parked; and it comes back at once when a run or a message waits for it.
 */
export async function sandboxGone(
  store: SessionStore,
  machineId: MachineId,
  now: number,
): Promise<void> {
  const box = await store.cloudMachines.get(machineId)
  if (box?.purpose !== 'sandbox' || !(await store.users.get(box.createdByUserId))) return
  if ((await useOf(store, machineId)).empty) return
  await store.machines.reviveSandboxMachine(machineId, box.createdByUserId)
  const rows = (await store.sessions.sessionsOnMachine(machineId)).filter((row) => !row.deletedAt)
  const running = rows.filter((row) => row.status === 'live')
  const waiting: SessionRow[] = []
  for (const row of rows) {
    // Its start failed: its first message waits for a person's Retry, not for this sandbox.
    if (row.status === 'exited' && row.spawnFailure) continue
    if (isReturnWait(row.startWaitsOn)) waiting.push(row)
    else if (!row.archived && (await waitingInput(store, row))) waiting.push(row)
  }
  await parkRunning(store, machineId, running, now)
  if (waiting.length === 0) return
  const { holdRunForLogin } = await import('../sessions/login-start')
  const { runCommandId } = await import('../sessions/run-command')
  await writeSessions(store, async (scope) => {
    for (const { id } of waiting) {
      const row = await store.sessions.getSession(id)
      if (!row || row.startWaitsOn || (row.status !== 'hibernated' && row.status !== 'exited'))
        continue
      await holdRunForLogin(store, scope, row, {
        id: runCommandId.fresh(row.id, `return-${now}`),
        wish: { origin: 'queued-message' },
      })
    }
  })
  await wantReturn(store, machineId)
}

/** Whether a message waits for the session that nobody was told failed. */
const waitingInput = async (store: SessionStore, row: SessionRow): Promise<boolean> =>
  (await store.sync.listQueuedMessages(row.id)).some((queued) => queued.failureReportedAt === null)

// ---- the steps ---------------------------------------------------------------------------------

/** Bring the code and the saves into the new sandbox: what is there already is not asked again. */
export async function beginReturn(store: SessionStore, machineId: MachineId): Promise<void> {
  const row = await store.cloudMachines.get(machineId)
  if (row === undefined || row.returnJson === null) return
  // One number per try: a command's id names one run of it.
  const run = Date.now()
  const saves = await store.sandboxSaves.ofMachine(machineId)
  const state: ReturnState = { open: {} }
  try {
    const repos = await store.repos.listRepos(machineId)
    // Work in a repository Podium never registered: the agent made it, or cloned it itself.
    const others = new Set(
      saves.flatMap(({ repoPath }) =>
        repoPath && !repos.some((repo) => machinePathsEqual(repo.path, repoPath)) ? repoPath : [],
      ),
    )
    const own = [...others].map((path) => ({ path, originUrl: null, repoId: null, prefix: null }))
    for (const [at, repo] of [...repos, ...own].entries()) {
      const { originUrl, repoId } = repo
      if (originUrl && repoId && cloneRefusalOf(repo) === undefined) {
        const { command } = await createRepoCloneCommand(store, {
          effectId: cloneEffectId({ kind: 'return', machineId, run: run + at }),
          machineId,
          repository: { originUrl },
          destination: managedDestination({ originUrl, repoId }),
          ...(repo.prefix ? { prefix: repo.prefix } : {}),
          repoId,
          onBehalfOf: row.createdByUserId,
        })
        state.open[command.id] = repo.path
      } else {
        // Podium cannot clone it; the sandbox makes it. With no origin its save is all of it.
        const known = saves.find(
          (save) => save.repoPath && machinePathsEqual(save.repoPath, repo.path),
        )
        const origin = known && factsOf(known).origin
        const id = await restore(store, machineId, `${run}:${at}`, saves, {
          path: repo.path,
          was: repo.path,
          make: origin ? { origin } : {},
        })
        if (id) state.open[id] = null
      }
    }
    const talk = await restore(store, machineId, `${run}:chat`, saves)
    if (talk) state.open[talk] = null
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    return await failReturn(store, machineId, state, error.message)
  }
  await setState(store, machineId, state)
  if (Object.keys(state.open).length === 0) await finishReturn(store, machineId)
}

/** Order the restore of a repository's saves, or of the conversations; its id, if there are any. */
async function restore(
  store: SessionStore,
  machineId: MachineId,
  run: string,
  saves: readonly SandboxSaveRow[],
  repo?: Omit<NonNullable<SandboxRestoreCommandBody['repo']>, 'work'>,
): Promise<string | undefined> {
  const wanted = saves.filter(
    (save) =>
      !save.present &&
      (repo
        ? save.kind === 'work' &&
          save.repoPath !== null &&
          machinePathsEqual(save.repoPath, repo.was)
        : save.kind === 'conversation' && save.sizeBytes !== null),
  )
  if (wanted.length === 0) return undefined
  const id = `sandbox-restore:${machineId}:${run}`
  const kind = repo ? SANDBOX_WORK_FILE : SANDBOX_CONVERSATION_FILE
  const named = wanted.map((save, at) => ({
    save,
    name: `${kind}-${at + 1}`,
    facts: factsOf(save),
  }))
  await createMachineCommand(store, {
    id,
    machineId,
    kind: RESTORE,
    partition: `sandbox-restore:${machineId}`,
    body: {
      ...(repo
        ? {
            repo: {
              ...repo,
              work: named
                // One too large to save, with no save before it, has nothing to bring.
                .filter(({ save, facts }) => save.sizeBytes !== null || facts.tip)
                .map(({ save, name, facts }) => ({
                  id: save.id,
                  ...(save.worktreePath ? { worktreePath: save.worktreePath } : {}),
                  ...(save.branch ? { branch: save.branch } : {}),
                  ...(save.sizeBytes !== null ? { file: name } : {}),
                  tip: facts.tip ?? null,
                  ...(facts.wip ? { wip: facts.wip } : {}),
                  ...(facts.stash ? { stash: facts.stash } : {}),
                  basis: facts.basis ?? [],
                })),
            },
          }
        : {}),
      conversations: repo
        ? []
        : named.map(({ save, name, facts }) => ({
            id: save.id,
            file: name,
            agentKind: facts.agentKind ?? '',
          })),
    } satisfies SandboxRestoreCommandBody,
  })
  for (const { save, name, facts } of named) {
    if (save.sizeBytes === null) continue
    await shareCommandFile(store, {
      from: { commandId: saveFileId(save.id), name: facts.file ?? '' },
      to: { commandId: id, name },
    })
  }
  return id
}

/** The clone a return waits for ended, in its ending transaction (`clone-follow-ups.ts`). */
export async function returnCloneEnded(
  command: MachineCommandView,
  { store }: CommandEndedContext,
  outcome: CloneOutcome,
): Promise<void> {
  const { machineId } = command
  const row = await store.cloudMachines.get(machineId)
  const state = row && returnStateOf(row)
  const was = state?.open[command.id]
  if (!state || !was) return
  delete state.open[command.id]
  if ('failed' in outcome)
    return await failReturn(
      store,
      machineId,
      state,
      `the code could not be cloned (${outcome.failed})`,
    )
  const path = outcome.repoPath
  if (!machinePathsEqual(path, was)) await moveFolders(store, machineId, was, path)
  try {
    const saves = await store.sandboxSaves.ofMachine(machineId)
    const id = await restore(store, machineId, command.id.slice(-24), saves, { path, was })
    if (id) state.open[id] = null
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    return await failReturn(store, machineId, state, error.message)
  }
  await stepDone(store, machineId, state)
}

/** The new sandbox has the repository elsewhere: its tasks and sessions follow. */
async function moveFolders(
  store: SessionStore,
  machineId: MachineId,
  was: string,
  path: string,
): Promise<void> {
  const moved = (folder: string): string =>
    isMachinePathWithinRoot(was, folder)
      ? joinMachinePath(
          path,
          ...machinePathSegments(machinePathRelativeToRoot(was, folder) ?? '', was),
        )
      : folder
  const at = new Date().toISOString()
  for (const issue of await store.issues.placedOn(machineId)) {
    if (!machinePathsEqual(issue.repoPath, was)) continue
    await store.issues.applyWorktreeEnd(
      issue.id,
      {
        repoPath: { wrote: issue.repoPath, to: path },
        ...(issue.worktreePath
          ? { worktreePath: { wrote: issue.worktreePath, to: moved(issue.worktreePath) } }
          : {}),
      },
      at,
    )
  }
  for (const own of await store.agentBranches.onMachine(machineId)) {
    if (!own.repoPath || !own.worktreePath || !machinePathsEqual(own.repoPath, was)) continue
    const worktreePath = moved(own.worktreePath)
    await store.agentBranches.write(own, { repoPath: path, worktreePath }, Date.now())
  }
  await writeSessions(store, async (scope) => {
    for (const { id, cwd } of await store.sessions.sessionsOnMachine(machineId))
      if (moved(cwd) !== cwd)
        await store.sessions.updateColumns(scope, id, { cwd: moved(cwd) }, { cwd, machineId })
  })
}

async function restoreEnded(
  command: MachineCommandView,
  { store }: CommandEndedContext,
): Promise<void> {
  await deleteCommandFiles(store, [command.id])
  const { machineId } = command
  const row = await store.cloudMachines.get(machineId)
  const state = row && returnStateOf(row)
  if (!state || !(command.id in state.open)) return
  delete state.open[command.id]
  const result = SandboxRestoreCommandResult.safeParse(command.result ?? {}).data
  const done = new Set(result?.done)
  const names = new Map(result?.renamed?.map(({ id, branch }) => [id, branch]))
  const saves = await store.sandboxSaves.ofMachine(machineId)
  for (const save of saves)
    if (done.has(save.id))
      await store.sandboxSaves.put({
        ...save,
        present: true,
        branch: names.get(save.id) ?? save.branch,
      })
  if (command.state === 'succeeded') return await stepDone(store, machineId, state)
  const about = saves.find((save) => save.id === result?.failedId)
  const what = about?.branch ? `the work on ${about.branch}` : 'the saved work'
  const why = result?.error ?? command.reason ?? command.state
  await failReturn(store, machineId, state, `${what} could not be put back (${why})`)
}

async function stepDone(
  store: SessionStore,
  machineId: MachineId,
  state: ReturnState,
): Promise<void> {
  await setState(store, machineId, state)
  if (Object.keys(state.open).length === 0) await finishReturn(store, machineId)
}

/** Everything is back: the runs that waited go. */
async function finishReturn(store: SessionStore, machineId: MachineId): Promise<void> {
  await setState(store, machineId, null)
  await markLostChats(store, machineId)
  await scheduleReturnTold(store, machineId)
  // What the agents with sandboxes of their own saved meanwhile finds the repository again.
  const { bringAgentBranches } = await import('./agent-branches')
  for (const { id } of await store.issues.placedOn(machineId)) await bringAgentBranches(store, id)
  const { releaseReturnWaits } = await import('../sessions/login-start')
  await releaseReturnWaits(store, machineId, await waitsOn(store, machineId))
}

/** A session whose own conversation did not come back goes on in a new one. */
async function markLostChats(store: SessionStore, machineId: MachineId): Promise<void> {
  const restored: { sessionId: SessionId; resume: { kind: string; value: string } }[] = []
  const saves = new Map(
    (await store.sandboxSaves.ofMachine(machineId))
      .filter((save) => save.kind === 'conversation')
      .map((save) => [save.sessionId, save]),
  )
  for (const session of await store.sessions.sessionsOnMachine(machineId)) {
    const { id, agentKind, resumeKind, resumeValue } = session
    if (agentKind === 'shell' || !resumeValue || session.deletedAt) continue
    const save = saves.get(id)
    const back =
      save?.present && save.sizeBytes !== null && factsOf(save).resumeValue === resumeValue
    if (back) {
      if (resumeKind)
        restored.push({ sessionId: id, resume: { kind: resumeKind, value: resumeValue } })
      continue
    }
    await store.sandboxSaves.put({
      id: save?.id ?? `lost:${id}`,
      machineId,
      kind: 'conversation',
      sessionId: id,
      repoPath: null,
      worktreePath: null,
      branch: null,
      mark: save?.mark ?? 'lost',
      factsJson: JSON.stringify({ ...(save ? factsOf(save) : {}), agentKind, resumeValue }),
      sizeBytes: save?.sizeBytes ?? null,
      savedAt: save?.savedAt ?? Date.now(),
      present: true,
      problem: 'lost',
    })
  }
  await store.events.relocateRuntimeCheckpoints(restored)
}

/** The new sandbox could not be made: what waits for it says why. Nothing for any other. */
export async function newSandboxFailed(
  store: SessionStore,
  machineId: MachineId,
  reason: string,
): Promise<void> {
  const row = await store.cloudMachines.get(machineId)
  const state = row && returnStateOf(row)
  if (state) await failReturn(store, machineId, state, reason)
}

/** A step failed: the runs that waited say why, and the next use tries again. */
export async function failReturn(
  store: SessionStore,
  machineId: MachineId,
  state: ReturnState,
  reason: string,
): Promise<void> {
  await setState(store, machineId, { open: {}, failed: reason.slice(0, 1000) })
  for (const id of Object.keys(state.open)) await cancelMachineCommand(store, id)
  const { failLoginWaits } = await import('../sessions/login-start')
  await failLoginWaits(store, await waitsOn(store, machineId), reason)
}

const waitsOn = async (store: SessionStore, machineId: MachineId): Promise<SessionRow[]> =>
  (await store.sessions.sessionsOnMachine(machineId)).filter(
    (row) => row.startWaitsOn === returnWaitId(machineId),
  )

const numbered = {
  maxBytes: MACHINE_COMMAND_FILE_MAX_BYTES,
  removeAt: 'flow-end',
  numbered: true,
} as const
defineCommandKind<SandboxRestoreCommandBody>({
  kind: RESTORE,
  schema: SandboxRestoreCommandBody,
  files: { in: { [SANDBOX_WORK_FILE]: numbered, [SANDBOX_CONVERSATION_FILE]: numbered } },
})
onCommandEnded(RESTORE, restoreEnded)
