import type { HarnessAgent, Inventory, MachineId, SessionId, UserId } from '@podium/model'
import { asMachineId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { withReadScope } from '../../store/executor/read-scope'
import type { NativeLoginAttemptState } from '../../store/native-logins'
import { nudgeMachine } from '../machine-nudges'
import type { MachinesService } from '../machines/service'
import { spawnServerShell } from '../sessions/server-spawn'

export type NativeLoginAttemptStatus = NativeLoginAttemptState

export interface NativeLoginAttempt {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  readonly machineName: string
  readonly status: NativeLoginAttemptStatus
  readonly error?: string
}

/** The nudge topic that asks the machine's link holder for an inventory after a login exited 0. */
export const NATIVE_LOGIN_REPORT_NUDGE = 'native-login-report'

/** A user's latest login attempt for a harness, from its row: any process reads it (POD-8162). */
export async function nativeLoginAttempt(
  store: Pick<SessionStore, 'nativeLogins' | 'machines'>,
  ownerUserId: UserId,
  harness: HarnessAgent,
): Promise<NativeLoginAttempt | undefined> {
  const row = await store.nativeLogins.attemptOf(ownerUserId, harness)
  if (!row) return undefined
  const machine = await store.machines.getMachine(row.machineId)
  return {
    sessionId: row.sessionId,
    machineId: row.machineId,
    machineName: machine?.name ?? row.machineId,
    status: row.state,
    ...(row.error ? { error: row.error } : {}),
  }
}

/** Coordinates native CLI authentication without ever seeing provider tokens.
 * The PTY and inventory remain the two sources of truth.
 *
 * PER MEMBER (POD-6300). A machine's native logins belong to the person who
 * looks after it, so a member logs in only on a machine in their own custody:
 * logging in on someone else's would replace that person's login. A member's
 * latest login per harness is a row (`native_login_attempts`, POD-8117), so
 * Alice's attempt is never Bob's answer, and any server process answers it: the
 * start writes the row and the terminal's rows in one transaction, the
 * terminal's exit ({@link nativeLoginTerminalExited}) and the machine's report
 * ({@link nativeLoginInventoryReported}) move it on where they arrive. */
export class NativeLoginService {
  constructor(
    private readonly deps: {
      store: SessionStore
      /** The ledger composition the login terminal's rows are written with. */
      ledger: LedgerComposition
      machines: Pick<MachinesService, 'listMachines'>
      /** Refusal reason for using a machine, with the owner resolved once
       *  (rule 18) and grant checks bound to start()'s per-pass lease (rule 46). */
      authorizerFor(
        ownerUserId: UserId,
      ):
        | ((machineId: MachineId) => string | undefined)
        | Promise<(machineId: MachineId) => string | undefined>
      cwdForMachine(machineId: MachineId): string | Promise<string>
      /** The member who looks after the machine, or null when nobody does. */
      custodianOf(machineId: MachineId): Promise<UserId | null>
      now?: () => number
    },
  ) {}

  /** This user's latest attempt for this harness, if any. */
  async attempt(
    ownerUserId: UserId,
    harness: HarnessAgent,
  ): Promise<NativeLoginAttempt | undefined> {
    return await nativeLoginAttempt(this.deps.store, ownerUserId, harness)
  }

  async start(input: {
    harness: HarnessAgent
    machineId?: MachineId
    ownerUserId: UserId
  }): Promise<NativeLoginAttempt> {
    return await withReadScope(async () => await this.startInScope(input))
  }

  private async startInScope(input: {
    harness: HarnessAgent
    machineId?: MachineId
    ownerUserId: UserId
  }): Promise<NativeLoginAttempt> {
    const existing = await this.attempt(input.ownerUserId, input.harness)
    if (existing && (existing.status === 'running' || existing.status === 'refreshing'))
      return existing

    const candidates = (await this.deps.machines.listMachines()).filter(
      (machine) =>
        machine.online &&
        machine.inventory?.agents.some((agent) => agent.kind === input.harness && agent.installed),
    )
    // The owner row is read once for the scan (rule 18), while the grant
    // checks use the explicit read scope opened by start() (rule 46). Candidate
    // filtering and the selected-machine recheck therefore share one lease
    // snapshot; the next start() opens a new lease and re-reads.
    const authorize = await this.deps.authorizerFor(input.ownerUserId)
    const custodians = new Map(
      await Promise.all(
        candidates.map(
          async (candidate) => [candidate.id, await this.deps.custodianOf(candidate.id)] as const,
        ),
      ),
    )
    const own = (machineId: MachineId) => custodians.get(machineId) === input.ownerUserId
    const authorized = input.machineId
      ? candidates
      : candidates.filter((candidate) => own(candidate.id) && authorize(candidate.id) === undefined)
    const machine = input.machineId
      ? authorized.find((candidate) => candidate.id === input.machineId)
      : (authorized.find((candidate) =>
          candidate.inventory?.agents.some(
            (agent) => agent.kind === input.harness && agent.login.state !== 'in',
          ),
        ) ?? authorized[0])
    if (!machine)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `no online machine of yours can run ${input.harness} login`,
      })
    const refusal = authorize(machine.id)
    if (refusal) throw new TRPCError({ code: 'FORBIDDEN', message: refusal })
    if (!own(machine.id)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          `${machine.name} is someone else's machine: its ${input.harness} login is theirs, and ` +
          'logging in there would replace it. Log in on a machine you look after, or send one ' +
          'of your connections to this machine.',
      })
    }

    // THE LOGIN TERMINAL IS A SYSTEM WRITE (ADR 12 D8; POD-6736). `credentials.login`
    // is a plain command, and its only synced write is this terminal's session
    // row. The server composes all of it (shell, folder, title, the machine it
    // checked above); the caller chose only the harness. Rows only (POD-8117): the
    // terminal's row and its first `session.run`, with the attempt row, in one
    // transaction, so an api-role process starts it without a session object.
    const machineId = asMachineId(machine.id)
    const cwd = await this.deps.cwdForMachine(machineId)
    const now = this.deps.now?.() ?? Date.now()
    const store = this.deps.store
    const sessionId = await store.transact(async () => {
      const spawned = await spawnServerShell(store, this.deps.ledger, {
        ownerUserId: input.ownerUserId,
        machineId,
        cwd,
        title: `${input.harness} login`,
        name: `${input.harness} login`,
        nameSource: 'agent',
        origin: { kind: 'spawn' },
        loginHarness: input.harness,
      })
      await store.nativeLogins.putAttempt({
        userId: input.ownerUserId,
        harness: input.harness,
        machineId,
        sessionId: spawned.sessionId,
        now,
      })
      return spawned.sessionId
    })
    return { sessionId, machineId, machineName: machine.name, status: 'running' }
  }
}

/**
 * A LOGIN TERMINAL EXITED (the machine process, on its session's exit), in one transaction: not 0
 * fails the member's login; 0 waits for the machine's inventory and asks the link holder to ask
 * for it ({@link NATIVE_LOGIN_REPORT_NUDGE}). An exit of another session changes nothing.
 */
export async function nativeLoginTerminalExited(
  store: SessionStore,
  sessionId: SessionId,
  code: number,
  now: number = Date.now(),
): Promise<void> {
  await store.transact(async () => {
    const attempt = await store.nativeLogins.attemptOfSession(sessionId)
    if (attempt?.state !== 'running') return
    const key = {
      userId: attempt.userId,
      harness: attempt.harness,
      sessionId,
      from: 'running' as const,
      now,
    }
    if (code !== 0) {
      await store.nativeLogins.moveAttempt({
        ...key,
        to: 'failed',
        error: `login command exited ${code}`,
      })
      return
    }
    if (await store.nativeLogins.moveAttempt({ ...key, to: 'refreshing', error: null }))
      await nudgeMachine(store, attempt.machineId, NATIVE_LOGIN_REPORT_NUDGE, now)
  })
}

/**
 * THE MACHINE REPORTED ITS INVENTORY, in the report's transaction: every login on it that waits
 * for the report succeeds when the harness reports a login, and fails when it still reports none.
 */
export async function nativeLoginInventoryReported(
  store: SessionStore,
  machineId: MachineId,
  inventory: Inventory,
  now: number = Date.now(),
): Promise<void> {
  for (const attempt of await store.nativeLogins.refreshingOnMachine(machineId)) {
    const login = inventory.agents.find((agent) => agent.kind === attempt.harness)?.login
    const signedIn = login?.state === 'in'
    await store.nativeLogins.moveAttempt({
      userId: attempt.userId,
      harness: attempt.harness,
      sessionId: attempt.sessionId,
      from: 'refreshing',
      to: signedIn ? 'succeeded' : 'failed',
      error: signedIn
        ? null
        : 'login command finished but the refreshed inventory is still logged out',
      now,
    })
  }
}
