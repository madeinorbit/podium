/**
 * A START IN A CLOUD SANDBOX THAT WAITS FOR ITS LOGIN (POD-9336; design record
 * docs/design/cloud-sandboxes.md 3.7), the twin of `clone-start.ts`.
 *
 * The session's run is created only when the harness can start signed in. Until then its row
 * names what it waits on (`start_waits_on`) and keeps the planned run (`start_run_json`):
 *
 *  - `login-copy:<sandbox>:<harness>`: the login's job (`sandbox-login-job.ts`), whose end creates
 *    the run or writes the start's failure with the reason;
 *  - `login-sign-in:<sandbox>:<harness>`: nothing usable exists. The sandbox's report that somebody
 *    signed in creates the run ({@link sandboxSignInReported}).
 *
 * Asked at the last step before a run: by a start with nothing else to wait for, at the end of a
 * clone or a branch transfer, and by a parked session's wake or retry, whose copy may have ended
 * while its sandbox slept. Only the session's own harness is awaited. Nothing here waits in a
 * server process and no timer runs. A machine that is no sandbox is never held up.
 */
import type { AgentKind, Inventory, MachineId } from '@podium/model'
import type { SessionRunWish } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { NO_LIFECYCLE, type SessionRow } from '../../store/types'
import { wakeOnUse } from '../cloud/power'
import { setupHoldOf } from '../cloud/project-hooks'
import { isReturnWait, returnWaitOf } from '../cloud/return-refs'
import { machineNameOf } from '../issues/issue-worktree-end'
import { commandEndedContext, MachineCommandRefusedError } from '../machine-commands'
import { sandboxLoginState, wantSandboxLogin } from '../machines/sandbox-login'
import {
  type LoginWait,
  loginWaitId,
  loginWaitOf,
  type SandboxLoginPayload,
} from '../machines/sandbox-login-refs'
import { failWaitingStart, type PlannedStart, plannedStartOf, startPlanned } from './clone-start'
import { ensureDeliverCommands } from './deliver-command'
import { WishMovedError } from './lifecycle-wish'
import { createRunCommand } from './run-request'

export type LoginHold =
  /** The row waits on `waitsOn`; `copy` is asked for in the same transaction ({@link wantHeld}). */
  | {
      readonly waitsOn: string
      readonly copy?: SandboxLoginPayload
      /** The row waits for this deleted sandbox to come back (POD-9333). */
      readonly back?: MachineId
    }
  | { readonly refused: string }

/** What `row`'s start must wait for on `machineId`; `undefined`: nothing, create the run. */
export async function loginHoldOf(
  store: SessionStore,
  row: Pick<SessionRow, 'agentKind' | 'ownerUserId' | 'credentialId' | 'id' | 'cwd'>,
  machineId: MachineId,
  cwd = row.cwd,
): Promise<LoginHold | undefined> {
  // First its sandbox, with the work in it; the login is asked again when that is back.
  const back = await returnWaitOf(store, machineId)
  if (back !== undefined) return { waitsOn: back, back: machineId }
  if (!row.ownerUserId) return undefined
  // A fresh start, a move, and a restored sandbox all pass this point once the code is ready.
  const setup = await setupHoldOf(store, row, machineId, cwd)
  if (setup) return setup
  const state = await sandboxLoginState(store, {
    machineId,
    harness: row.agentKind as AgentKind,
    ownerUserId: row.ownerUserId,
    credentialId: row.credentialId ?? null,
  })
  switch (state.kind) {
    case 'ready':
      return undefined
    case 'refused':
      return { refused: loginFailureSentence(state.message) }
    case 'sign-in':
      return {
        waitsOn: loginWaitId('sign-in', machineId, row.agentKind as AgentKind),
      }
    case 'copy':
      return {
        waitsOn: loginWaitId('copy', machineId, row.agentKind as AgentKind),
        copy: state.payload,
      }
  }
}

/** Ask for the copy a held start waits on, in the transaction that writes its wait. */
export async function wantHeld(
  store: SessionStore,
  hold: Exclude<LoginHold, { readonly refused: string }>,
  machineId: MachineId,
): Promise<void> {
  if (hold.copy) await wantSandboxLogin(store, hold.copy)
  // The run that would wake a sleeping sandbox is only made once the login is there, and the
  // login is only brought to one that is awake.
  await wakeOnUse(store, machineId)
  if (hold.back) {
    const { wantReturn } = await import('../cloud/return')
    await wantReturn(store, hold.back)
  }
}

export const loginFailureSentence = (reason: string): string => `Couldn't start: ${reason}`

/**
 * A run of a session that ran before (a wake, a retry, a move's launch), held until its sandbox has
 * a good login: `held` when the row waits now (or already did), the reason when it cannot start,
 * `undefined` when nothing holds it. In the caller's commit.
 */
export async function holdRunForLogin(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  run: { readonly id: string; readonly wish: SessionRunWish },
): Promise<'held' | { readonly refused: string } | undefined> {
  if (
    loginWaitOf(row.startWaitsOn) ||
    row.startWaitsOn?.startsWith('project-setup:') ||
    isReturnWait(row.startWaitsOn)
  ) {
    await wakeOnUse(store, row.machineId)
    return 'held'
  }
  if (row.startWaitsOn || !row.ownerUserId) return undefined
  const hold = await loginHoldOf(store, row, row.machineId)
  if (hold === undefined) return undefined
  if ('refused' in hold) return hold
  const plan: PlannedStart = {
    runId: run.id,
    run: { sessionId: row.id, wish: run.wish },
    onBehalfOf: row.ownerUserId,
    cwdSuffix: [],
  }
  const written = await store.sessions.updateColumns(
    scope,
    row.id,
    { startWaitsOn: hold.waitsOn, startRunJson: JSON.stringify(plan) },
    { startWaitsOn: null, machineId: row.machineId },
  )
  if (written.kind === 'updated') await wantHeld(store, hold, row.machineId)
  return 'held'
}

/**
 * A SESSION MOVES INTO A SANDBOX: its login is asked for when the move opens, so it is there when
 * the conversation and the branch have arrived; the move's launch waits for it if it is not
 * ({@link holdRunForLogin}). Answers the reason when the session could never start there.
 */
export async function bringLoginForMove(
  store: SessionStore,
  row: SessionRow,
  target: MachineId,
): Promise<string | undefined> {
  if (!row.ownerUserId) return undefined
  const state = await sandboxLoginState(store, {
    machineId: target,
    harness: row.agentKind as AgentKind,
    ownerUserId: row.ownerUserId,
    credentialId: row.credentialId ?? null,
  })
  if (state.kind === 'refused') return state.message
  if (state.kind !== 'copy') return undefined
  // As a first copy: no session of the sandbox uses the harness yet.
  const { copiedAt: _at, expiresAt: _end, ...first } = state.payload
  await wantSandboxLogin(store, first)
  return undefined
}

/** The starts on this machine that wait on `waitsOn`. */
export async function startsWaitingOn(
  store: SessionStore,
  machineId: MachineId,
  waitsOn: string,
): Promise<SessionRow[]> {
  return (await store.sessions.sessionsOnMachine(machineId)).filter(
    (row) => row.startWaitsOn === waitsOn,
  )
}

/** One system write of the sessions, in the caller's transaction when it has one. */
async function sessionWrite(
  store: SessionStore,
  write: (scope: WriteScope) => Promise<void>,
): Promise<void> {
  const writer = commandEndedContext(store).ledger.writes.system('sessions.lifecycle')
  await asSystemWrite(async () => await writer.commit({ write }))
}

/** A setup or login finished. Continue each waiting start with its existing plan. */
export async function releaseStartWaits(
  store: SessionStore,
  machineId: MachineId,
  rows: readonly SessionRow[],
  now: string = new Date().toISOString(),
): Promise<void> {
  if (rows.length === 0) return
  await sessionWrite(store, async (scope) => {
    for (const row of rows)
      await releaseOne(store, scope, machineId, row, now, !!loginWaitOf(row.startWaitsOn))
  })
}

/** The sandbox is back with its work (POD-9333): each run that waited goes, once signed in. */
export async function releaseReturnWaits(
  store: SessionStore,
  machineId: MachineId,
  rows: readonly SessionRow[],
  now: string = new Date().toISOString(),
): Promise<void> {
  if (rows.length === 0) return
  await sessionWrite(store, async (scope) => {
    for (const { id } of rows) {
      // Read again: a task's first start takes the sessions that joined it along.
      const row = await store.sessions.getSession(id)
      if (row && isReturnWait(row.startWaitsOn))
        await releaseOne(store, scope, machineId, row, now, false)
    }
  })
}

async function releaseOne(
  store: SessionStore,
  scope: WriteScope,
  machineId: MachineId,
  row: SessionRow,
  now: string,
  signedIn: boolean,
): Promise<void> {
  const plan = plannedStartOf(row)
  if (!plan) return await failOne(store, scope, row, 'the planned start does not read', now)
  const waiting = { startWaitsOn: row.startWaitsOn ?? null, machineId }
  if (row.status === 'starting') {
    return await startPlanned(
      store,
      scope,
      row,
      { plan, machineId, waiting, ...(signedIn ? { signedIn } : {}) },
      now,
    )
  }
  const placed = await store.sessions.updateColumns(
    scope,
    row.id,
    { startWaitsOn: null, startRunJson: null },
    waiting,
  )
  if (placed.kind !== 'updated') return
  const hold = signedIn
    ? undefined
    : await holdRunForLogin(store, scope, placed.row, { id: plan.runId, wish: plan.run.wish })
  if (hold === 'held') return
  if (hold) return await failOne(store, scope, placed.row, hold.refused, now)
  const refusal = await createParkedRun(store, machineId, row, plan)
  if (refusal === undefined) return await ensureDeliverCommands(store, row.id).then(() => {})
  const machine = await machineNameOf(store, machineId)
  await failOne(store, scope, placed.row, `${machine}: ${refusal}`, now)
}

/** A parked session's run, as the request would have created it. */
async function createParkedRun(
  store: SessionStore,
  machineId: MachineId,
  row: SessionRow,
  plan: PlannedStart,
): Promise<string | undefined> {
  try {
    await createRunCommand(store, {
      id: plan.runId,
      sessionId: row.id,
      machineId,
      cwd: row.cwd,
      wish: plan.run.wish,
      ...(row.ownerUserId ? { onBehalfOf: row.ownerUserId } : {}),
    })
    return undefined
  } catch (error) {
    // The person changed their mind while it waited: nothing to start, nothing failed.
    if (error instanceof WishMovedError) return undefined
    if (error instanceof MachineCommandRefusedError) return error.message
    throw error
  }
}

/** The login did not come: every start in `rows` fails with `reason`. */
export async function failLoginWaits(
  store: SessionStore,
  rows: readonly SessionRow[],
  reason: string,
  now: string = new Date().toISOString(),
): Promise<void> {
  if (rows.length === 0) return
  await sessionWrite(store, async (scope) => {
    for (const row of rows) await failOne(store, scope, row, reason, now)
  })
}

async function failOne(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  reason: string,
  now: string,
): Promise<void> {
  const failure = loginFailureSentence(reason)
  const waiting = { startWaitsOn: row.startWaitsOn ?? null, machineId: row.machineId }
  if (row.status === 'starting') {
    // With its plan kept: a retry, or another machine, starts the same session.
    return await failWaitingStart(store, scope, row, failure, now, waiting, true)
  }
  // A parked session stays parked with its conversation; its wake failed. One that a move brought
  // here is parked now: its process ended on the other machine, and a resume takes the move's
  // binding (POD-8072).
  const moved = plannedStartOf(row)?.run.wish.adoptedBinding
  await store.sessions.updateColumns(
    scope,
    row.id,
    {
      startWaitsOn: null,
      startRunJson: null,
      ...(moved?.role === 'target' && moved.transferId
        ? { adoptMoveId: moved.transferId, status: 'hibernated' as const }
        : {}),
      lifecycleFailure: JSON.stringify({
        revision: (row.lifecycle ?? NO_LIFECYCLE).revision,
        reason: failure,
      }),
    },
    waiting,
  )
}

/** Every start on the machine that waits for a login, of any harness. */
export async function loginWaitsOn(
  store: SessionStore,
  machineId: MachineId,
  wait?: LoginWait,
): Promise<SessionRow[]> {
  return (await store.sessions.sessionsOnMachine(machineId)).filter((row) => {
    const waits = loginWaitOf(row.startWaitsOn)
    return waits !== undefined && (wait === undefined || waits === wait)
  })
}

/**
 * THE SANDBOX REPORTED ITS LOGINS, in the report's transaction: a start that waited for the
 * person's sign-in goes on once the harness says it is signed in.
 */
export async function sandboxSignInReported(
  store: SessionStore,
  machineId: MachineId,
  inventory: Inventory,
): Promise<void> {
  if (!(await store.cloudMachines.get(machineId))) return
  const rows = await loginWaitsOn(store, machineId, 'sign-in')
  if (rows.length === 0) return
  const signedIn = new Set(
    inventory.agents.filter((agent) => agent.login.state === 'in').map((agent) => agent.kind),
  )
  await releaseStartWaits(
    store,
    machineId,
    rows.filter((row) => (signedIn as ReadonlySet<string>).has(row.agentKind)),
  )
}
