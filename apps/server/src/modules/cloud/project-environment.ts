import { asSessionId, isMachinePathWithinRoot, type MachineId, type UserId } from '@podium/model'
import type { SessionStore } from '../../store'

/** Use registered roots on the linked machine. A daemon's requested cwd never selects secrets. */
export async function sandboxProject(store: SessionStore, machineId: MachineId, cwd: string) {
  const box = await store.cloudMachines.get(machineId)
  if (box?.purpose !== 'sandbox' || box.powerDesired === 'deleted') return
  const [repo] = (await store.repos.listRepos(machineId))
    .filter((entry) => entry.repoId && isMachinePathWithinRoot(entry.path, cwd))
    .sort((a, b) => b.path.length - a.path.length)
  if (repo?.repoId) return { repoId: repo.repoId, path: repo.path }
}

async function owned(store: SessionStore, machineId: MachineId, user: UserId) {
  const machine = await store.machines.getMachine(machineId)
  if (!machine || machine.revokedAt || (await store.machines.custodian(machineId)) !== user)
    return false
  const member = await store.users.get(user)
  return member !== undefined && member.role !== 'support'
}

async function scopes(store: SessionStore, repoId: string, owner: UserId) {
  const workspace = await store.secrets.projectEnvironment(repoId, null)
  const personal = await store.secrets.projectEnvironment(repoId, owner)
  return { workspace, personal }
}

export async function projectNames(store: SessionStore, repoId: string, owner: UserId) {
  const { workspace, personal } = await scopes(store, repoId, owner)
  return { workspace: Object.keys(workspace).sort(), personal: Object.keys(personal).sort() }
}

/** Undefined also refuses a hook. An empty environment authorizes an ordinary sandbox script. */
export async function projectEnvironment(
  store: SessionStore,
  machineId: MachineId,
  owner: UserId,
  cwd: string,
  expectedRepo?: string,
) {
  const repo = await sandboxProject(store, machineId, cwd)
  if (
    !repo ||
    (expectedRepo && expectedRepo !== repo.repoId) ||
    !(await owned(store, machineId, owner))
  )
    return
  const { workspace, personal } = await scopes(store, repo.repoId, owner)
  return { ...workspace, ...personal }
}

type ProjectLogEntry = { ran: boolean; failed: boolean; log: string; logPath?: string | undefined }

export async function projectLog(
  store: SessionStore,
  owner: UserId,
  id: string,
): Promise<{ setup: ProjectLogEntry; resume: ProjectLogEntry | undefined } | null> {
  const session = await store.sessions.getSession(asSessionId(id))
  if (!session || session.deletedAt || session.ownerUserId !== owner) return null
  const { machineId, cwd } = session
  const repo = await sandboxProject(store, machineId, cwd)
  if (!repo || !(await owned(store, machineId, owner))) return null
  const receipt = await store.settings.projectReceipt(machineId, repo.repoId)
  if (!receipt) return null
  return { setup: receipt.setup, resume: receipt.resume }
}

export async function setupNotice(store: SessionStore, machineId: MachineId, cwd: string) {
  const repo = await sandboxProject(store, machineId, cwd)
  if (!repo) return
  const report = (await store.settings.projectReceipt(machineId, repo.repoId))?.setup
  if (report?.failed)
    return 'Setup failed. See ' + (report.logPath ?? 'the setup log on the task') + '.'
}
