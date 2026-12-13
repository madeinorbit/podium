/**
 * A REPOSITORY A MACHINE COMMAND MADE, REGISTERED BY ROWS ALONE (POD-8177).
 *
 * A clone, a new repository or a transfer ends on its machine; the command's end handler
 * registers what it made, in the transaction that ended the command, in whichever server
 * process ended it (the machine process's report, a cancel or a machine's removal in an api
 * process, the background worker's expiry job). So this is database only and holds nothing of a
 * process: no session registry, no link, no timer and no after-commit step. Everything a caller
 * can expect is an outcome, never a throw: a throw in an end handler parks the machine's report
 * for good (POD-8058 rule 3b).
 *
 * What it writes, in one ledger commit inside the caller's transaction:
 *  (a) nothing, when a check refuses: the path normalized and absolute, the machine's row, the
 *      repository-host check (`repoHostRefusal`, the one `requireRepoHostStructure` uses), a
 *      prefix the registration may take;
 *  (b) the repository row: an insert that does nothing on conflict, then the row read back;
 *  (c) its records for client apps: the commit drains the change capture, as the issues
 *      service's arbitrated `commitRepoWrite` does for a request (with no arbitration scope it
 *      is exactly that writer's commit);
 *  (d) the machine's checkout roots the registration moved (`writeRegisteredCheckoutRoots`),
 *      in the same commit;
 *  (e) the rescan: a machine nudge row of topic `machine-settings`, when the row is new. The
 *      process holding the machine's socket then sends its new list of registered repositories
 *      (`MachineSettingsService.deliverCurrent`), the daemon's checkout watch looks at the new
 *      root and reports its checkouts (POD-8014), and those reports write the rows a scan finds.
 */
import { isAbsoluteMachinePath, type MachineId, machinePathKey, type RepoId } from '@podium/model'
import { isValidPrefix } from '@podium/protocol'
import { asSystemWrite } from '../../plain-command-scope'
import { deriveRepoId } from '../../repo-id'
import type { SessionStore } from '../../store'
import { normalizeRepoPath } from '../../store/repos'
import { withWriteProvenance } from '../../write-provenance'
import { writeRegisteredCheckoutRoots } from '../checkouts/service'
import type { CommandEndedContext } from '../machine-commands/kinds'
import { nudgeMachine } from '../machine-nudges'
import { MACHINE_SETTINGS_NUDGE } from '../machine-settings/service'
import { repoHostRefusal } from '../machines/repo-host'

/** Why a registration was refused; nothing was written. */
export type RegisterRepoRefusal =
  | 'path-invalid'
  | 'machine-unknown'
  | 'not-allowed-here'
  /** The explicit prefix is not a valid one, or another repository holds it. */
  | 'prefix-unavailable'

export type RegisterClonedRepoOutcome =
  | {
      /** `registered`: this call inserted the row; `existed`: one was at the path already. */
      readonly outcome: 'registered' | 'existed'
      readonly repoId: RepoId | null
      /** The registered path, as the row holds it. */
      readonly path: string
    }
  | {
      readonly outcome: 'refused'
      readonly reason: RegisterRepoRefusal
      /** The sentence a person reads. */
      readonly detail: string
    }

export interface RegisterClonedRepoInput {
  readonly machineId: MachineId
  readonly path: string
  /** The origin the machine established; absent for a new repository with no remote. */
  readonly originUrl?: string
  /** An explicit nice-id prefix (`^[A-Z]{2,5}$`, upper-cased here). */
  readonly prefix?: string
  /** What caused the registration (the ending command's id): its records' causation. */
  readonly causationId?: string
}

type Refused = Extract<RegisterClonedRepoOutcome, { outcome: 'refused' }>

const refused = (reason: RegisterRepoRefusal, detail: string): Refused => ({
  outcome: 'refused',
  reason,
  detail,
})

/** (a) The path alone: normalized and absolute, or why not. */
export function checkRepoPath(path: string): { readonly path: string } | Refused {
  const p = normalizeRepoPath(path)
  if (!p) return refused('path-invalid', 'repo path is empty')
  if (!isAbsoluteMachinePath(p)) return refused('path-invalid', `repo path must be absolute: ${p}`)
  return { path: p }
}

/**
 * (a) The machine, from its row: may it hold a repository at `path` (normalized), or why not.
 * A request's registration (`RepoRegistry`) asks the same and throws the refusal at its edge.
 */
export async function checkRepoHost(
  store: Pick<SessionStore, 'machines'>,
  machineId: MachineId,
  path: string,
): Promise<Refused | undefined> {
  const machine = await store.machines.getMachine(machineId)
  if (!machine) return refused('machine-unknown', `unknown machine '${machineId}'`)
  const refusal = repoHostRefusal(machine, path)
  return refusal === undefined ? undefined : refused('not-allowed-here', refusal)
}

/** The row registered at `path` on `machineId` (one path key, as the insert's conflict). */
async function registeredAt(
  store: Pick<SessionStore, 'repos'>,
  machineId: MachineId,
  path: string,
) {
  const key = machinePathKey(path)
  return (await store.repos.listRepos(machineId)).find(
    (row) => machinePathKey(normalizeRepoPath(row.path)) === key,
  )
}

/**
 * (b) and (d): the repository row and the checkout roots it moved, database only, INSIDE the
 * caller's ledger commit (which appends their records, (c)). The insert does nothing when a row
 * is at the path already. A request's registration and a command's end both write this.
 */
export async function writeRepoRegistration(
  store: Pick<SessionStore, 'repos' | 'checkouts'>,
  input: {
    readonly machineId: MachineId
    readonly path: string
    readonly originUrl: string | undefined
    readonly prefix: string | undefined
  },
): Promise<{ readonly inserted: boolean; readonly repoId: RepoId | null; readonly path: string }> {
  const inserted = await store.repos.addRepo(
    input.path,
    input.machineId,
    input.originUrl,
    input.prefix,
  )
  const row = await registeredAt(store, input.machineId, input.path)
  if (row === undefined) {
    // The insert ran in this transaction: a row that is not there is a broken store.
    throw new Error(`repository ${input.path} on ${input.machineId} is not registered`)
  }
  await writeRegisteredCheckoutRoots(store, input.machineId, new Date().toISOString())
  return { inserted, repoId: row.repoId, path: row.path }
}

/**
 * Register the repository `input` names, in the caller's transaction: see the header. Needs the
 * caller's ledger composition (`CommandEndedContext.ledger`); `ctx.store` is the workspace's.
 */
export async function registerClonedRepo(
  ctx: CommandEndedContext,
  input: RegisterClonedRepoInput,
): Promise<RegisterClonedRepoOutcome> {
  const { store } = ctx
  const checked = checkRepoPath(input.path)
  if ('outcome' in checked) return checked
  const { path } = checked
  const host = await checkRepoHost(store, input.machineId, path)
  if (host !== undefined) return host
  const prefix = input.prefix?.toUpperCase()
  const existing = await registeredAt(store, input.machineId, path)
  // The store's insert refuses a bad or taken prefix by a throw, and only for a repository that
  // has none yet: the same question, asked first, as an outcome.
  if (prefix !== undefined && existing === undefined) {
    const repoId = deriveRepoId({ originUrl: input.originUrl, machineId: input.machineId, path })
    if ((await store.repos.prefixForRepoId(repoId)) === null) {
      if (!isValidPrefix(prefix)) {
        return refused('prefix-unavailable', `invalid repo prefix ${JSON.stringify(prefix)}`)
      }
      if (await store.repos.isPrefixTaken(prefix)) {
        return refused('prefix-unavailable', `prefix ${prefix} is already in use`)
      }
    }
  }
  // A server write of its own account: out of any plain command, and with the ending command as
  // its cause rather than the mutation of a client command a cancel may run inside.
  const writer = ctx.ledger.writes.system('repos.registry')
  const provenance = input.causationId === undefined ? {} : { causationId: input.causationId }
  const { result } = await asSystemWrite(
    async () =>
      await withWriteProvenance(
        provenance,
        async () =>
          await writer.commit({
            write: async () => {
              const written = await writeRepoRegistration(store, {
                machineId: input.machineId,
                path,
                originUrl: input.originUrl,
                prefix,
              })
              if (written.inserted) {
                await nudgeMachine(store, input.machineId, MACHINE_SETTINGS_NUDGE)
              }
              return {
                outcome: written.inserted ? ('registered' as const) : ('existed' as const),
                repoId: written.repoId,
                path: written.path,
              }
            },
          }),
      ),
  )
  return result
}
