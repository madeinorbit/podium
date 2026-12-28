/**
 * THE MEMBER'S OWN MACHINES, AND SOURCE 3: A GIT LOGIN ON ONE OF THEM (POD-9341).
 *
 * A donor is a machine in the member's custody now, not revoked and not itself a sandbox. It is
 * asked over the secret query class (`git.credential.export`): only a link that may carry a login
 * file, never logged, never saved.
 *
 * WHAT AN AGENT IN A SANDBOX COULD TRY. A machine's credential store can hold logins that have
 * nothing to do with git (a browser keychain answers any https host). So a donor is asked only
 * for a host that is a git host everyone knows, or the host of a repository Podium knows on one of
 * the member's own machines. A repository a sandbox registered does not count.
 */
import { httpsOriginUrl, type MachineId, type UserId } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { SessionStore } from '../../store'
import { isMachineQueryRefused } from '../machine-queries/refusal'
import type { MachineQueryService } from '../machine-queries/service'
import { type GitLoginSource, repositoryOfPath, WELL_KNOWN_GIT_HOSTS } from './source'

/** How many machines one question may go to. */
const DONORS_ASKED = 5

/** Where the switch is, in the words of the screen. */
export const MACHINE_LOGINS_SWITCH =
  'turn on "Use the git logins of my machines in my sandboxes" in Settings, Credentials'

export interface OwnMachinesDeps {
  readonly store: Pick<SessionStore, 'machines' | 'cloudMachines' | 'repos' | 'settings'>
  readonly queries: Pick<MachineQueryService, 'ask'>
}

export interface OwnMachine {
  readonly id: MachineId
  readonly name: string
}

/** The member's own machines that are no sandbox, the last seen first. */
export async function ownMachines(
  store: Pick<SessionStore, 'machines' | 'cloudMachines'>,
  userId: UserId,
): Promise<OwnMachine[]> {
  const held = await store.machines.custodyMachineIds(userId)
  if (held.length === 0) return []
  const [records, clouds] = await Promise.all([
    store.machines.getMachines(held),
    store.cloudMachines.ofMachines(held),
  ])
  const sandboxes = new Set<string>(clouds.map((row) => row.machineId))
  return [...records.values()]
    .filter((machine) => !machine.revokedAt && !sandboxes.has(machine.id))
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .map((machine) => ({ id: machine.id as MachineId, name: machine.name }))
}

const mayUseLogins = async (store: OwnMachinesDeps['store'], userId: UserId): Promise<boolean> =>
  (await store.settings.getSettingsFor(userId)).sandboxes.useMachineGitLogins

export function machineSource({ store, queries }: OwnMachinesDeps): GitLoginSource {
  return {
    id: 'machine',
    find: async ({ userId, host, path, repository, signal }) => {
      const machines = await ownMachines(store, userId)
      if (machines.length === 0) return { none: true }
      if (!(await mayUseLogins(store, userId))) {
        return {
          none: true,
          hint: `To use the git login of your own machine, ${MACHINE_LOGINS_SWITCH}.`,
        }
      }
      // The repositories of those machines: which hosts may be asked, and who to ask first.
      const own = new Set<string>(machines.map((machine) => machine.id))
      const withHost = new Set<string>()
      const withRepository = new Set<string>()
      for (const repo of await store.repos.listRepos()) {
        const address = own.has(repo.machineId) && repo.originUrl && httpsOriginUrl(repo.originUrl)
        if (!address) continue
        const url = new URL(address)
        if (url.host !== host) continue
        withHost.add(repo.machineId)
        if (repositoryOfPath(url.pathname) === repository) withRepository.add(repo.machineId)
      }
      if (!WELL_KNOWN_GIT_HOSTS.has(host) && withHost.size === 0) {
        return {
          none: true,
          hint: `Podium asks your machines for a login only for the git hosts of repositories you have on them, and ${host} is not one.`,
        }
      }
      const rank = (id: string) => (withRepository.has(id) ? 0 : withHost.has(id) ? 1 : 2)
      const asked = [...machines].sort((a, b) => rank(a.id) - rank(b.id)).slice(0, DONORS_ASKED)
      let answered = 0
      for (const machine of asked) {
        if (signal.aborted) break
        // Custody and the member's consent, read again right before each question.
        if ((await store.machines.custodian(machine.id)) !== userId) continue
        if (!(await mayUseLogins(store, userId))) break
        let answer: { found: boolean; username?: string; password?: string }
        try {
          answer = await queries.ask(
            MACHINE_QUERY_KINDS.gitCredentialExport,
            machine.id,
            { protocol: 'https', host, ...(path === undefined ? {} : { path }) },
            { signal },
          )
        } catch (error) {
          // Offline, too old, on an unsafe link: the next machine.
          if (isMachineQueryRefused(error)) continue
          throw error
        }
        answered += 1
        if (!answer.found || !answer.username || !answer.password) continue
        // And after the answer: a login read under a right that is gone is not used.
        if ((await store.machines.custodian(machine.id)) !== userId) continue
        if (!(await mayUseLogins(store, userId))) break
        return {
          login: { username: answer.username, password: answer.password },
          from: machine.name,
        }
      }
      return {
        none: true,
        hint:
          answered === 0
            ? 'None of your machines could be asked for its git login; they are offline or need an update.'
            : `None of your machines that are online has a git login for ${host}.`,
      }
    },
  }
}
