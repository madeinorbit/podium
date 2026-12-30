/**
 * THE REPOSITORY ON A MACHINE, OR ITS CLONE (POD-8115): the one server function every caller that
 * needs a repository on another machine uses (a session's start, a revival; a branch transfer and
 * a handoff add their prefixes in `clone-follow-ups.ts`).
 *
 * Database only, in the caller's transaction, callable in any server process: it reads rows and
 * writes rows. It never asks a machine anything (the machine resolves its own home folder when it
 * runs the clone, `destination.managed`), and nothing waits for the clone: what follows is named
 * by the clone's id and runs in the clone's end handler.
 *
 * Answers, never throws for an expected case:
 *  - `present`: the one identity rule (`repoOnMachineByIdentity`) finds the repository's row on
 *    the machine.
 *  - `cloning`: `repo.clone` was created (or was already open under this id) with the managed
 *    folder and the source's prefix, registered with the row when the clone ends.
 *  - `refused`: `no-origin` (no repository id or no origin address: an unidentified checkout
 *    cannot be cloned), `secret-in-url` (a password or token in the address's user part), or the
 *    creation's own refusal (`machine-unknown`, `machine-backlog-full`, `partition-backlog-full`,
 *    …). Nothing is written for a refusal.
 */
import {
  isFolderOrigin,
  type MachineId,
  maybeSameRepo,
  type RepoId,
  type UserId,
} from '@podium/model'
import { SECRET_IN_URL_TEXT } from '@podium/protocol/command-status'
import type { SessionStore } from '../../store'
import { type MachineCommandRefusal, MachineCommandRefusedError } from '../machine-commands'
import {
  createRepoCloneCommand,
  managedDestination,
  originUrlHoldsSecret,
  RepoCloneRefusedError,
  withoutUserPart,
} from './clone-command'
import { type CloneFollowUp, cloneEffectId } from './clone-follow-ups'
import { repoOnMachineByIdentity } from './identity'

/** The repository row a caller places elsewhere. */
export interface SourceRepo {
  readonly machineId: MachineId
  readonly path: string
  readonly originUrl: string | null
  readonly repoId: RepoId | null
  readonly prefix: string | null
  /** The task's base branch, when cloning for a sandbox. */
  readonly checkoutBranch?: string
}

export type EnsureRepoRefusal = 'no-origin' | 'secret-in-url' | MachineCommandRefusal

export type EnsureRepoOnMachine =
  | { readonly present: { readonly repoPath: string } }
  | { readonly cloning: { readonly commandId: string } }
  | { readonly refused: EnsureRepoRefusal; readonly message: string }

/** What a person reads when the source cannot be cloned at all. */
export const NO_ORIGIN_TEXT =
  'This repository has no origin address, so it cannot be cloned onto another machine. Add a remote named origin to it, or start the session on the machine that has it'

/**
 * Why `source` cannot be cloned anywhere, before any machine is asked or any row is written; the
 * same checks {@link ensureRepoOnMachine} makes.
 */
export function cloneRefusalOf(
  source: Pick<SourceRepo, 'originUrl' | 'repoId'>,
): { readonly refused: 'no-origin' | 'secret-in-url'; readonly message: string } | undefined {
  if (!source.originUrl || !source.repoId) return { refused: 'no-origin', message: NO_ORIGIN_TEXT }
  if (originUrlHoldsSecret(source.originUrl)) {
    return { refused: 'secret-in-url', message: SECRET_IN_URL_TEXT }
  }
  return undefined
}

/**
 * Why a move must not bring `source` to `machineId` as a second clone (POD-9482), or undefined:
 *  - its origin is a folder of its own computer, which no other machine can clone;
 *  - the machine has a repository of that name whose origin is a folder there. It is most likely
 *    this one, but nothing says so: a second clone beside it would not be the folder the person
 *    works in.
 */
export async function moveRepoRefusal(
  tx: SessionStore,
  source: SourceRepo,
  machineId: MachineId,
  machineName: string,
): Promise<string | undefined> {
  if (!source.originUrl) return undefined
  if (await repoOnMachineByIdentity(tx.repos, source, machineId)) return undefined
  if (isFolderOrigin(source.originUrl)) {
    return `The origin of this repository is a folder (${source.originUrl}), which ${machineName} cannot reach. Set its origin to an address that every machine can use, then move the session.`
  }
  const unknown = (await tx.repos.listRepos(machineId)).find((repo) => maybeSameRepo(source, repo))
  if (!unknown) return undefined
  return `${machineName} has a repository of this name in ${unknown.path}, but its origin there is a folder (${unknown.originUrl}), so Podium cannot tell that it is the same one. Set its origin to ${withoutUserPart(source.originUrl)}, then move the session.`
}

export async function ensureRepoOnMachine(
  tx: SessionStore,
  input: {
    readonly sourceRepo: SourceRepo
    readonly machineId: MachineId
    /** The member the clone is for: the hand-over checks again that they may use the machine. */
    readonly onBehalfOf: UserId
    readonly followUp: CloneFollowUp
  },
): Promise<EnsureRepoOnMachine> {
  const { sourceRepo, machineId } = input
  const present = await repoOnMachineByIdentity(tx.repos, sourceRepo, machineId)
  if (present) return { present: { repoPath: present.path } }
  const early = cloneRefusalOf(sourceRepo)
  if (early) return early
  const originUrl = sourceRepo.originUrl as string
  const repoId = sourceRepo.repoId as RepoId
  try {
    const created = await createRepoCloneCommand(tx, {
      effectId: cloneEffectId(input.followUp),
      machineId,
      repository: { originUrl },
      destination: managedDestination({ originUrl, repoId }),
      checkoutBranch: sourceRepo.checkoutBranch,
      ...(sourceRepo.prefix ? { prefix: sourceRepo.prefix } : {}),
      repoId,
      onBehalfOf: input.onBehalfOf,
    })
    if (!created.created && created.command.endedAt !== null) {
      // One id names one run of one start (POD-8058 rule 3c): an ended clone under it means the
      // same start was stored twice. Loud in tests, the flow's failure in production.
      throw new Error(`repo.clone ${created.command.id} already ended: one start was stored twice`)
    }
    return { cloning: { commandId: created.command.id } }
  } catch (error) {
    if (error instanceof RepoCloneRefusedError) {
      return { refused: 'secret-in-url', message: SECRET_IN_URL_TEXT }
    }
    if (error instanceof MachineCommandRefusedError) {
      return { refused: error.refusal, message: error.message }
    }
    throw error
  }
}
