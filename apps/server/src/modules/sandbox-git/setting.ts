/**
 * THE SETTING THAT MAKES A MACHINE SET UP GIT FOR A SANDBOX, AND THE TWO QUESTIONS TO A MEMBER'S
 * OWN MACHINE (POD-9341). The setting exists for a machine exactly while it has a
 * `cloud_machines` row that is not being deleted; its value never changes, so neither does its
 * revision. Loaded by every role that asks machines anything.
 */
import { asMachineId } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  CAP_GIT_CREDENTIAL_V1,
  SANDBOX_GIT_SETTING_KEY,
  SandboxGitSetting,
} from '@podium/protocol/daemon'
import { defineQueryKind } from '../machine-queries/kinds'
import { defineMachineSetting } from '../machine-settings'

export const sandboxGitSetting = defineMachineSetting<SandboxGitSetting>({
  key: SANDBOX_GIT_SETTING_KEY,
  scope: 'machine',
  schema: SandboxGitSetting,
  read: async (store, scopeId) => {
    const cloud = await store.cloudMachines.get(asMachineId(scopeId))
    if (cloud === undefined || cloud.powerDesired === 'deleted') return undefined
    return { revision: 1, value: { helper: true } }
  },
})

defineQueryKind({
  kind: MACHINE_QUERY_KINDS.gitCredentialExport,
  linkCapability: CAP_GIT_CREDENTIAL_V1,
})
defineQueryKind({ kind: MACHINE_QUERY_KINDS.gitIdentity, linkCapability: CAP_GIT_CREDENTIAL_V1 })
