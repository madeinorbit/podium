/** The registry is the authority for the roots this machine watches. */
import type { MachineId } from '@podium/model'
import {
  REGISTERED_REPOSITORIES_SETTING_KEY,
  RegisteredRepositoriesSetting,
} from '@podium/protocol/daemon'
import { defineMachineSetting } from '../machine-settings'

export const registeredRepositoriesSetting = defineMachineSetting({
  key: REGISTERED_REPOSITORIES_SETTING_KEY,
  scope: 'machine',
  schema: RegisteredRepositoriesSetting,
  read: async (store, scopeId) => {
    const machineId = scopeId as MachineId
    const roots = (await store.repos.listRepos(machineId)).map((root) => root.path).sort()
    if (roots.length === 0) return undefined
    return { revision: await store.repos.registeredRevision(machineId), value: { roots } }
  },
})
