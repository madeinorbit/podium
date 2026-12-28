/**
 * CLONING A REPOSITORY ONTO A MACHINE IS THE MACHINE COMMAND `repo.clone` (POD-8082).
 *
 * The one clone command for every caller: a person's clone of a GitHub repository
 * (`effects.create` with the kind `repo.clone`; the `repos.cloneGithub` route is an adapter over
 * it), and the clones a session start, a revival, a branch transfer and a handoff need on another
 * machine ({@link createRepoCloneCommand}, with a managed folder).
 *
 * - BODY: `{ machineId, repository: { github } | { originUrl }, destination: { parentPath, name }
 *   | { managed: { name, suffix } }, prefix? }` (`RepoCloneCommandBody`). A managed folder's
 *   `name` and `suffix` come from the repository's row ({@link managedCloneFolder}); only the
 *   machine resolves its home folder, so the server never asks for it.
 * - AN ADDRESS WITH A SECRET is refused before any row is written, for every caller
 *   (`secret-in-url`): a user part with a password, or an http(s) user part that is a token.
 *   Existing rows are not rewritten.
 * - ORDER: a named folder's partition is the folder (two clones into one folder must not
 *   overlap); a managed folder's is the repository (two starts that need the same repository
 *   must not clone twice: the second runs after the first and finds the clone).
 * - TIME: no start-by; the clone waits for its machine ("Waiting for <machine> (offline)").
 *   Once the machine has it, the daemon ends it after its own 30 minutes (`timed-out`). A person
 *   may cancel it at any time. The server keeps no timer.
 * - WHO: `onBehalfOf` is the member who asked (or the member of the start); the hand-over checks
 *   again that the member may use the machine (`recheck`).
 * - THE END ({@link recordEndOfClone}), database only, in whichever process ended the command: a
 *   succeeded clone is registered (`registerClonedRepo`, POD-8177) in the ending transaction, and
 *   the record reads "Cloned to <path>"; a refused registration ends the record failed with the
 *   registration's reason (the folder stays on the machine). Any other end registers nothing.
 * - THE FEED shows the repository and the folder, never a user part of an address
 *   (`published-input.ts`).
 *
 * Registered at module load by an import every server role makes (`ledger-composition.ts`).
 */
import { createHash } from 'node:crypto'
import { FLEET_CONTRACTS } from '@podium/commands'
import {
  asMachineId,
  type EffectTarget,
  isAbsoluteMachinePath,
  type MachineId,
  machinePathBasename,
  machinePathDirname,
  machinePathsEqual,
  type UserId,
} from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { repoCloneStatus, SECRET_IN_URL_TEXT } from '@podium/protocol/command-status'
import { RepoCloneCommandBody, RepoCloneCommandResult } from '@podium/protocol/daemon'
import type { z } from 'zod'
import { checkMachineUse, ownershipSnapshotFromMachines } from '../../machine-access'
import { canonicalizeRepoOrigin, deriveRepoId } from '../../repo-id'
import type { SessionStore } from '../../store'
import { normalizeRepoPath } from '../../store/repos'
import {
  type CommandEndedContext,
  type CreatedMachineCommand,
  createMachineCommand,
  defineCommandKind,
  type MachineCommandView,
  type RecordEndAmend,
  type RequestedCommand,
} from '../machine-commands'
import { repoHostRefusal } from '../machines/repo-host'
import { NO_TARGET } from '../sync-write/registry'
import { afterClone, type CloneOutcome } from './clone-follow-ups'
import { managedCloneFolder } from './managed-folder'
import { registerClonedRepo } from './register-cloned'

export const REPO_CLONE_KIND = 'repo.clone' as const

/** The longest partition; a longer one is named by its hash. */
const PARTITION_MAX = 512

/** A person's clone, as `effects.create` takes it: today's route input without the machine. */
export const RepoCloneInput = FLEET_CONTRACTS['repos.cloneGithub'].input
  .omit({ machineId: true })
  .strict()
export type RepoCloneInput = z.infer<typeof RepoCloneInput>

/** Why a clone was not created; nothing was written. */
export type RepoCloneRefusal = 'secret-in-url'

export class RepoCloneRefusedError extends Error {
  constructor(readonly refusal: RepoCloneRefusal) {
    super(SECRET_IN_URL_TEXT)
    this.name = 'RepoCloneRefusedError'
  }
}

/** A user part that is an access token: a known token prefix, or a long opaque word. */
const TOKEN_USER = /^(gh[pousr]_|github_pat_|glpat-|x-access-token|x-oauth-basic|oauth2$)/iu
const OPAQUE_USER = /^[A-Za-z0-9_-]{20,}$/u

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/**
 * Whether `url` holds a secret in its user part: a password (`user:secret@`), or for http(s) a
 * user name that is a token (`https://<token>@host/…`). An ssh user (`git@host:o/r.git`,
 * `ssh://git@host/…`) is no secret.
 */
export function originUrlHoldsSecret(url: string): boolean {
  const raw = url.trim()
  const full = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/u)
  if (full) {
    const authority = full[2] ?? ''
    const at = authority.lastIndexOf('@')
    if (at < 0) return false
    const user = authority.slice(0, at)
    if (user.includes(':')) return true
    const scheme = (full[1] ?? '').toLowerCase()
    if (scheme !== 'http' && scheme !== 'https') return false
    const name = decoded(user)
    return TOKEN_USER.test(name) || OPAQUE_USER.test(name)
  }
  // scp-like `user@host:path`: a user with a `:` before the `@` carries a password.
  const scp = raw.match(/^([^@/]+)@[^:/]+:/u)
  return scp !== null && (scp[1] ?? '').includes(':')
}

/** `url` without its user part, as the feed shows an address. */
export function withoutUserPart(url: string): string {
  const raw = url.trim()
  const full = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*@)(.*)$/u)
  if (full) return `${full[1]}${full[3]}`
  const scp = raw.match(/^[^@/:]+@([^:/]+:.*)$/u)
  return scp ? (scp[1] ?? raw) : raw
}

/** A partition name, hashed when it is too long. */
const bounded = (prefix: string, key: string): string => {
  const partition = `${prefix}${key}`
  return partition.length <= PARTITION_MAX
    ? partition
    : `${prefix}#${createHash('sha256').update(key).digest('hex')}`
}

/** What a caller asks for: the body without its machine, and the repository's row id if any. */
export interface RepoCloneAsk {
  readonly machineId: MachineId
  readonly repository: RepoCloneCommandBody['repository']
  readonly destination: RepoCloneCommandBody['destination']
  readonly prefix?: string
  /** A managed folder's repository row: its id names the partition; absent, the origin does. */
  readonly repoId?: string | null
  /** The machine is a cloud sandbox: read from its row by the callers here, never asked for. */
  readonly sandbox?: boolean
  readonly checkoutBranch?: string
}

/**
 * The command a clone names, or `secret-in-url`. Pure: no row is read or written, so every caller
 * asks it before its transaction writes anything.
 */
export function repoCloneCommand(
  ask: RepoCloneAsk,
): RequestedCommand<RepoCloneCommandBody> | { readonly refused: RepoCloneRefusal } {
  if ('originUrl' in ask.repository && originUrlHoldsSecret(ask.repository.originUrl)) {
    return { refused: 'secret-in-url' }
  }
  const body: RepoCloneCommandBody = {
    machineId: ask.machineId,
    repository: ask.repository,
    destination: ask.destination,
    ...(ask.prefix === undefined ? {} : { prefix: ask.prefix }),
    ...(ask.sandbox ? { sandbox: true } : {}),
    ...(ask.sandbox && ask.checkoutBranch ? { checkoutBranch: ask.checkoutBranch } : {}),
  }
  const { destination, repository } = ask
  const partition =
    'managed' in destination
      ? bounded(
          `clone:${ask.machineId}:`,
          ask.repoId ??
            ('github' in repository
              ? `github.com/${repository.github.toLowerCase()}`
              : (canonicalizeRepoOrigin(repository.originUrl) ??
                withoutUserPart(repository.originUrl))),
        )
      : bounded(
          `path:${ask.machineId}:`,
          `${destination.parentPath.replace(/[\\/]+$/u, '')}/${destination.name}`,
        )
  return { machineId: ask.machineId, partition, body }
}

/** Whether the machine clones as a cloud sandbox does (POD-9341): over https, with Podium's logins. */
const isSandbox = async (store: SessionStore, machineId: MachineId): Promise<boolean> =>
  (await store.cloudMachines.get(machineId)) !== undefined

/** The managed destination of the repository whose row holds this origin and id. */
export function managedDestination(repo: {
  readonly originUrl: string
  readonly repoId: string
}): RepoCloneCommandBody['destination'] {
  return { managed: managedCloneFolder(repo) }
}

/**
 * Create a clone in the caller's transaction (POD-8115's callers). Throws
 * {@link RepoCloneRefusedError} before any row is written for an address with a secret, and
 * `MachineCommandRefusedError` as `createMachineCommand` does.
 */
export async function createRepoCloneCommand(
  store: SessionStore,
  ask: RepoCloneAsk & { readonly onBehalfOf?: UserId; readonly effectId?: string },
  opts: Parameters<typeof createMachineCommand>[2] = {},
): Promise<CreatedMachineCommand> {
  const built = repoCloneCommand({ ...ask, sandbox: await isSandbox(store, ask.machineId) })
  if ('refused' in built) throw new RepoCloneRefusedError(built.refused)
  return await createMachineCommand(
    store,
    {
      kind: REPO_CLONE_KIND,
      machineId: built.machineId,
      partition: built.partition,
      body: built.body,
      ...(ask.onBehalfOf === undefined ? {} : { onBehalfOf: ask.onBehalfOf }),
      ...(ask.effectId === undefined ? {} : { effectId: ask.effectId }),
    },
    opts,
  )
}

const refusedWith = (message: string): SyncSubmitRefusal => ({ kind: 'conflict', message })

/** A person's clone: the folder split into its parent and its name, checked from rows. */
async function buildPersonsClone(
  store: SessionStore,
  input: RepoCloneInput,
  target: EffectTarget,
): Promise<RequestedCommand<RepoCloneCommandBody> | SyncSubmitRefusal> {
  if (target.kind !== 'machine') return { kind: 'invalid', details: ['target'] }
  const machineId = asMachineId(target.id)
  const path = normalizeRepoPath(input.destination)
  if (!isAbsoluteMachinePath(path)) {
    return {
      kind: 'invalid',
      details: ['input.destination'],
      message: 'Clone destination must be an absolute path.',
    }
  }
  const parentPath = machinePathDirname(path)
  const name = machinePathBasename(path)
  if (name === '' || name === '.' || name === '..' || machinePathsEqual(parentPath, path)) {
    return {
      kind: 'invalid',
      details: ['input.destination'],
      message: 'Clone destination must name a folder.',
    }
  }
  const machine = await store.machines.getMachine(machineId)
  if (machine === undefined) return { kind: 'target-not-found' }
  const refusal = repoHostRefusal(machine, path)
  if (refusal !== undefined) return refusedWith(refusal)
  const built = repoCloneCommand({
    machineId,
    repository: { github: input.repository },
    destination: { parentPath, name },
    sandbox: await isSandbox(store, machineId),
  })
  if ('refused' in built) return refusedWith(SECRET_IN_URL_TEXT)
  return built
}

/** The origin a clone registers: the machine's word, else the one the body asked for. */
function originOf(body: RepoCloneCommandBody | undefined, reported: string | undefined) {
  if (reported) return reported
  if (body === undefined) return undefined
  return 'github' in body.repository
    ? `https://github.com/${body.repository.github}.git`
    : body.repository.originUrl
}

const failedRecord = (reason: string, result: unknown): RecordEndAmend => ({
  state: 'failed',
  reason,
  result,
})

/** The detail of `identity-mismatch`: the machine cloned another repository than was asked. */
const IDENTITY_MISMATCH_TEXT = 'The folder holds another repository than the one asked for.'

/**
 * THE END OF A CLONE (the kind's `status.ended`): register what the machine cloned, in the ending
 * transaction, then let the flow its id names go on (`afterClone`, POD-8115), and say what the
 * record ends with. Database only; answers every case as a value.
 */
export async function recordEndOfClone(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<RecordEndAmend | undefined> {
  const { amend, outcome } = await settleClone(command, ctx)
  await afterClone(command, ctx, outcome)
  return amend
}

/** The registration of a clone's end, and how the flow that follows reads it. */
async function settleClone(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<{ readonly amend: RecordEndAmend | undefined; readonly outcome: CloneOutcome }> {
  if (command.state !== 'succeeded') {
    // A sandbox with no way to the code names the missing connection (POD-9341): the flow that
    // waits says that sentence, not the reason's code.
    const { error } = RepoCloneCommandResult.safeParse(command.result ?? {}).data ?? {}
    const failed =
      command.reason === 'no-git-access' && error ? error : (command.reason ?? command.state)
    return { amend: undefined, outcome: { failed } }
  }
  const parsedBody = RepoCloneCommandBody.safeParse(command.body)
  const body = parsedBody.success ? parsedBody.data : undefined
  const parsedResult = RepoCloneCommandResult.safeParse(command.result ?? {})
  const result = parsedResult.success ? parsedResult.data : {}
  if (!result.path) {
    return {
      amend: failedRecord('clone', {
        ...result,
        error: 'The machine did not say where it cloned the repository.',
      }),
      outcome: { failed: 'clone' },
    }
  }
  const originUrl = originOf(body, result.originUrl)
  const registered = await registerClonedRepo(ctx, {
    machineId: command.machineId,
    path: result.path,
    ...(originUrl === undefined ? {} : { originUrl }),
    ...(body?.prefix === undefined ? {} : { prefix: body.prefix }),
    causationId: command.id,
  })
  if (registered.outcome === 'refused') {
    return {
      amend: failedRecord(registered.reason, { ...result, detail: registered.detail }),
      outcome: { failed: registered.reason },
    }
  }
  // THE IDENTITY CHECK of a clone a flow waits on: the row at the folder is the repository the
  // flow asked for (its id is derived from the address the body asked for). A folder that held
  // another repository already (`existed`) is not this one.
  const asked = body && 'originUrl' in body.repository ? body.repository.originUrl : undefined
  if (
    asked !== undefined &&
    canonicalizeRepoOrigin(asked) !== null &&
    registered.repoId !== deriveRepoId({ originUrl: asked, machineId: command.machineId, path: '' })
  ) {
    return {
      amend: failedRecord('identity-mismatch', { ...result, detail: IDENTITY_MISMATCH_TEXT }),
      outcome: { failed: 'identity-mismatch' },
    }
  }
  return {
    amend: {
      state: 'succeeded',
      reason: command.reason,
      result: { ...result, path: registered.path },
    },
    outcome: { repoPath: registered.path },
  }
}

defineCommandKind<RepoCloneCommandBody>({
  kind: REPO_CLONE_KIND,
  schema: RepoCloneCommandBody,
  // The member who asked must still use the machine when the machine gets it.
  recheck: 'use',
  status: {
    view: repoCloneStatus,
    about: (_body, machineId): EffectTarget => ({ kind: 'machine', id: machineId }),
    ended: recordEndOfClone,
    request: {
      input: RepoCloneInput,
      // Machine `use`, live: the old executor's check.
      allowed: async (target, principal, context) => {
        if (target.kind !== 'machine') return undefined
        if (principal.kind === 'system') return NO_TARGET
        const ownership = await ownershipSnapshotFromMachines(context.services.machines)
        return checkMachineUse(principal, asMachineId(target.id), ownership) === undefined
          ? NO_TARGET
          : undefined
      },
      build: async (input: RepoCloneInput, target, _principal, context) =>
        await buildPersonsClone(context.store, input, target),
    },
  },
})
