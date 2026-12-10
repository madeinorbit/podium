/**
 * WHAT PODIUM LEFT ON A MACHINE IS REMOVED BY A MACHINE COMMAND (POD-8075; credential
 * management §8 "cleanup"; ADR 15 D2, D4, D5).
 *
 * A placement is something Podium created on a machine for a credential: a home it made for a
 * login (`home`) or a login file it copied there (`propagated-file`). Its row is the record of
 * its removal. The transaction that sets the row `removal-pending` (with its next run number,
 * `removal_seq`) creates the removal's command, in that transaction:
 *
 * - `login.remove` for a copied login file: `{ harness, fingerprint }`, in the partition
 *   `harness:<machine>:<harness>` (in order with the installs of that program);
 * - `home.remove` for a home: `{ homeId }`, in the partition `home:<machine>:<home id>` (the
 *   partition a home's ensure takes, so a removal and an ensure of one home never overlap).
 *
 * The command waits for its machine however long it is offline (no latest start); nothing asks
 * again on a connect and nothing is held in a server process's memory. Its end, in whichever
 * process ended it (the machine's report, the machine's removal, the background worker), writes
 * the row in the ending transaction ({@link placementRemovalEnded}): `removed`, `absent`,
 * `changed` end it `removed`; every other end (a failure, `unknown`, a deleted machine) ends it
 * `removal-failed` with the reason, which the person sees as "A login file may remain on
 * <machine>" or "A home folder may remain on <machine>", with "Try again" and "Dismiss". A row
 * that is gone, placed again or already ended is left as it is.
 *
 * THE COMMAND'S NAME: its record's id is `login-remove:<credential>:<n>:<machine>` or
 * `home-remove:<credential>:<n>:<machine>`, where `n` is the row's run number: a placement
 * placed again and removed again gets a new command. A home is named by its placement's
 * credential, not by its home id: a home id can name another credential's home (§10 review
 * focus 5), and the end must find the row.
 *
 * A sign-in's own home (`sign-in-attempts.ts`), which no placement records, is removed by a
 * `home.remove` named `sign-in-home-remove:<attempt>:<machine>`; its end writes no row, and its
 * record is the status on the machine.
 *
 * NO `recheck`: a removal must also run for a member who has just lost the machine.
 * `on_behalf_of` is the member whose login it is. WHO SEES IT: the record is about the machine.
 *
 * THIS MODULE IS LOADED BY THE LEDGER COMPOSITION (`ledger-composition.ts`), which every role
 * builds: the kinds and their ends are defined wherever a command of theirs can be created or
 * ended. Everything here reads and writes rows only.
 */
import { createLogger } from '@podium/logger'
import type { CredentialId, EffectTarget, MachineId, UserId } from '@podium/model'
import { homeIdFor } from '@podium/protocol'
import { homeRemoveStatus, loginRemoveStatus } from '@podium/protocol/command-status'
import {
  HomeRemoveCommandBody,
  LoginRemoveCommandBody,
  type MachineCommandKind,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { CredentialRecord, PlacementKind, PlacementRef } from '../../store/credentials'
import {
  createMachineCommand,
  defineCommandKind,
  effectIdOfCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'
import { harnessPartition } from '../machines/harness-commands'
import { homeHarnessFor } from './home-removers'

const log = createLogger('server:credential-removals')

export const LOGIN_REMOVE_KIND = 'login.remove' as const satisfies MachineCommandKind
export const HOME_REMOVE_KIND = 'home.remove' as const satisfies MachineCommandKind

/** The partition of a home's commands on its machine: one at a time per home. */
export const homePartition = (machineId: MachineId, homeId: string): string =>
  `home:${machineId}:${homeId}`

/** The record id of a placement's removal, run `seq`. */
export function placementRemovalEffectId(
  kind: PlacementKind,
  ref: Pick<PlacementRef, 'credentialId' | 'machineId'>,
  seq: number,
): string {
  const prefix = kind === 'home' ? 'home-remove' : 'login-remove'
  return `${prefix}:${ref.credentialId}:${seq}:${ref.machineId}`
}

/** The placement and run a removal command serves, from its id; undefined for any other. */
export function placementRunOf(
  command: Pick<MachineCommandView, 'id' | 'kind' | 'machineId'>,
): { ref: PlacementRef; seq: number } | undefined {
  const effectId = effectIdOfCommand(command.id)
  if (effectId === undefined) return undefined
  const kind: PlacementKind | undefined =
    command.kind === LOGIN_REMOVE_KIND
      ? 'propagated-file'
      : command.kind === HOME_REMOVE_KIND
        ? 'home'
        : undefined
  if (kind === undefined) return undefined
  const prefix = kind === 'home' ? 'home-remove:' : 'login-remove:'
  if (!effectId.startsWith(prefix)) return undefined
  const [credentialId, seqText, ...machine] = effectId.slice(prefix.length).split(':')
  const seq = Number(seqText)
  if (!credentialId || !Number.isSafeInteger(seq) || machine.join(':') !== command.machineId) {
    return undefined
  }
  return {
    ref: { credentialId: credentialId as CredentialId, machineId: command.machineId, kind },
    seq,
  }
}

/** The record is about the machine: whoever may manage it, and the member who asked, see it. */
const aboutMachine = (_body: unknown, machineId: MachineId): EffectTarget => ({
  kind: 'machine',
  id: machineId,
})

defineCommandKind<LoginRemoveCommandBody>({
  kind: LOGIN_REMOVE_KIND,
  schema: LoginRemoveCommandBody,
  status: { view: loginRemoveStatus, about: aboutMachine },
})

defineCommandKind<HomeRemoveCommandBody>({
  kind: HOME_REMOVE_KIND,
  schema: HomeRemoveCommandBody,
  status: { view: homeRemoveStatus, about: aboutMachine },
})

/**
 * A removal's command ended: its placement row ends with it, in the ending transaction. Database
 * only, and never a throw for anything it can expect: a command of another flow (a sign-in's
 * home), a row that is gone, placed again, or ended by an earlier call are all left as they are.
 */
export async function placementRemovalEnded(
  command: MachineCommandView,
  store: Pick<SessionStore, 'credentials'>,
): Promise<void> {
  const run = placementRunOf(command)
  if (run === undefined) return
  const end =
    command.state === 'succeeded'
      ? ({ state: 'removed' } as const)
      : ({ state: 'removal-failed', reason: command.reason ?? command.state } as const)
  await store.credentials.endPlacementRemoval(run.ref, run.seq, end)
}

onCommandEnded(LOGIN_REMOVE_KIND, async (command, ctx) => {
  await placementRemovalEnded(command, ctx.store)
})
onCommandEnded(HOME_REMOVE_KIND, async (command, ctx) => {
  await placementRemovalEnded(command, ctx.store)
})

/** Why no command could be built for a placement: its row ends `removal-failed` with it. */
const NOT_REMOVABLE = 'not-removable'
/** A command of this run had already ended: a broken invariant, written as the flow's failure. */
const COMMAND_REUSED = 'command-reused'

/** The command a placement's removal needs, or why there is none. */
function planRemoval(
  placement: PlacementRef & { readonly homeId?: string },
  credential: CredentialRecord | undefined,
):
  | { readonly kind: typeof LOGIN_REMOVE_KIND; body: LoginRemoveCommandBody; partition: string }
  | { readonly kind: typeof HOME_REMOVE_KIND; body: HomeRemoveCommandBody; partition: string }
  | undefined {
  if (credential === undefined) return undefined
  const harness = homeHarnessFor(credential.type)
  if (placement.kind === 'propagated-file') {
    const fingerprint = credential.identity.fingerprint
    if (harness === undefined || !fingerprint) return undefined
    return {
      kind: LOGIN_REMOVE_KIND,
      body: { harness, fingerprint },
      partition: harnessPartition(placement.machineId, harness),
    }
  }
  const homeId = placement.homeId ?? (harness ? homeIdFor(credential.id, harness) : undefined)
  if (homeId === undefined) return undefined
  return {
    kind: HOME_REMOVE_KIND,
    body: { homeId },
    partition: homePartition(placement.machineId, homeId),
  }
}

/** What {@link requestPlacementRemoval} did. */
export type PlacementRemovalAsked =
  /** The row is `removal-pending`, and its command waits for the machine. */
  | 'pending'
  /** No command could be made; the row is `removal-failed` with the reason. */
  | 'failed'
  /** The row was not `present` or `removal-failed` (gone, pending already, removed). */
  | 'unchanged'

/**
 * REMOVE A PLACEMENT FROM ITS MACHINE: in one transaction (the caller's, or its own), the row
 * becomes `removal-pending` with its next run number and the removal's command is created. A
 * command the mechanism refuses (the machine is unknown or revoked, a backlog is full) ends the
 * row `removal-failed` with the refusal's name, never a throw. Runs from `present` and from
 * `removal-failed` ("Try again"). Database only: an api process, the machine process or the
 * background worker may call it.
 */
export async function requestPlacementRemoval(
  store: SessionStore,
  placement: PlacementRef,
  opts: { readonly now?: number } = {},
): Promise<PlacementRemovalAsked> {
  return await store.transact(async () => {
    const started = await store.credentials.startPlacementRemoval(placement)
    if (started === undefined) return 'unchanged'
    const fail = async (reason: string): Promise<'failed'> => {
      await store.credentials.endPlacementRemoval(started, started.removalSeq, {
        state: 'removal-failed',
        reason,
      })
      return 'failed'
    }
    const credential = await store.credentials.get(started.credentialId)
    const planned = planRemoval(started, credential)
    if (planned === undefined || credential === undefined) return await fail(NOT_REMOVABLE)
    const effectId = placementRemovalEffectId(started.kind, started, started.removalSeq)
    try {
      const made = await createMachineCommand(
        store,
        {
          effectId,
          kind: planned.kind,
          machineId: started.machineId,
          partition: planned.partition,
          body: planned.body,
          onBehalfOf: credential.ownerUserId,
        },
        opts.now === undefined ? {} : { now: opts.now },
      )
      if (!made.created && made.command.endedAt !== null) {
        // The run number was raised in this transaction, so its command cannot have ended.
        log.error('a placement removal found its run’s command ended', {
          commandId: made.command.id,
        })
        return await fail(COMMAND_REUSED)
      }
      return 'pending'
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      return await fail(error.refusal)
    }
  })
}

/**
 * REMOVE A SIGN-IN'S OWN HOME (`sign-in-attempts.ts`): a home the attempt made that no placement
 * records (a failed, cancelled or expired sign-in), or the home a new sign-in replaced. The
 * command is created in the caller's transaction, a row write; it waits for the machine if it is
 * away. Its record is named `sign-in-home-remove:<key>:<machine>`, where `key` names the removal
 * of one attempt (its id, or its id with `-replaced`): the same removal asked again joins it.
 * Its end writes no row: a failure is the status on the machine. A refusal is logged and
 * answered `false`, never thrown.
 */
export async function requestSignInHomeRemoval(
  store: SessionStore,
  input: {
    readonly key: string
    readonly homeId: string
    readonly machineId: MachineId
    readonly ownerUserId: UserId
    readonly now: number
  },
): Promise<boolean> {
  try {
    const made = await createMachineCommand(
      store,
      {
        effectId: `sign-in-home-remove:${input.key}:${input.machineId}`,
        kind: HOME_REMOVE_KIND,
        machineId: input.machineId,
        partition: homePartition(input.machineId, input.homeId),
        body: { homeId: input.homeId } satisfies HomeRemoveCommandBody,
        onBehalfOf: input.ownerUserId,
      },
      { now: input.now },
    )
    return made.created || made.command.endedAt === null
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    log.warn('an unused sign-in home could not be asked for removal', {
      homeId: input.homeId,
      machineId: input.machineId,
      refusal: error.refusal,
    })
    return false
  }
}
