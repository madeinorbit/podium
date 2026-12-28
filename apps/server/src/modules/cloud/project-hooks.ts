/** Repository hooks run only on a sandbox, as the machine's ordinary agent user.
 * Progress belongs to the waiting session, results to the project's task log.
 * A command contains no environment. Its open id authorizes a live material request. */
import { createHash, randomUUID } from 'node:crypto'
import type { MachineId, UserId } from '@podium/model'
import { ProjectHookBody, ProjectHookReport } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import { createMachineCommand, MachineCommandRefusedError } from '../machine-commands/commands'
import {
  defineCommandKind,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands/kinds'
import { releaseStartWaits, startsWaitingOn } from '../sessions/login-start'
import { sandboxProject } from './project-environment'

const SETUP = 'cloud.projectSetup'
const RESUME = 'cloud.projectResume'
for (const kind of [SETUP, RESUME] as const) {
  defineCommandKind({ kind, schema: ProjectHookBody, recheck: true })
}

function projectId(machineId: MachineId, repoId: string) {
  return createHash('sha256')
    .update(JSON.stringify([machineId, repoId]))
    .digest('hex')
}

const failed = (log: string): ProjectHookReport => ({ ran: true, failed: true, log })

/** Concurrent agents wait on one command. The receipt also covers missing scripts and failures. */
export async function setupHoldOf(
  store: SessionStore,
  row: Pick<SessionRow, 'ownerUserId' | 'id'>,
  machineId: MachineId,
  cwd: string,
) {
  if (!row.ownerUserId) return
  const repo = await sandboxProject(store, machineId, cwd)
  if (!repo || (await store.settings.projectReceipt(machineId, repo.repoId))) return
  // A restored sandbox has the same machine id and a fresh disk. Join an open
  // command, but never confuse a retained, ended one with this checkout.
  const partition = 'project-setup:' + projectId(machineId, repo.repoId)
  const open = await store.machineCommands.openOfKindInPartition(partition, SETUP)
  if (open) return { waitsOn: open.id }
  const id = partition + ':' + randomUUID()
  const sessionId = row.id
  try {
    const { command } = await createMachineCommand(store, {
      id,
      kind: SETUP,
      machineId,
      partition,
      body: { ...repo, sessionId },
      onBehalfOf: row.ownerUserId,
    })
    if (command.endedAt === null) return { waitsOn: id }
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
  }
  await store.settings.saveProjectReceipt(machineId, {
    ...repo,
    sessionId,
    setup: failed('Podium could not schedule the setup script.'),
  })
}

/** Ordered while stopped or stopping. A veto cancels these before hand-over.
 * A provider can stop a machine with commands already waiting. Session starts
 * check the barrier at their material request, regardless of command order. */
export async function orderProjectResumes(
  store: SessionStore,
  machineId: MachineId,
  owner: UserId,
  generation: number,
) {
  const roots = await store.repos.listRepos(machineId)
  for (const { repoId, path, sessionId } of await store.settings.projectReceipts(machineId)) {
    if (!roots.some((root) => root.repoId === repoId && root.path === path)) continue
    const id = 'project-resume:' + generation + ':' + projectId(machineId, repoId)
    await createMachineCommand(
      store,
      {
        id,
        kind: RESUME,
        machineId,
        partition: id,
        onBehalfOf: owner,
        body: { repoId, path, sessionId },
      },
      { afterSleep: true },
    )
  }
}

function report(command: MachineCommandView) {
  const parsed = ProjectHookReport.safeParse(command.result)
  return parsed.success ? parsed.data : failed('The sandbox did not finish the script.')
}

onCommandEnded(RESUME, async (command, { store }) => {
  if (command.state !== 'cancelled') {
    const { repoId } = ProjectHookBody.parse(command.body)
    const receipt = await store.settings.projectReceipt(command.machineId, repoId)
    if (receipt)
      await store.settings.saveProjectReceipt(command.machineId, {
        ...receipt,
        resume: report(command),
      })
  }
})

onCommandEnded(SETUP, async (command, { store }) => {
  const { machineId, id } = command
  const body = ProjectHookBody.parse(command.body)
  await store.settings.saveProjectReceipt(machineId, { ...body, setup: report(command) })
  const rows = await startsWaitingOn(store, machineId, id)
  if (!rows.length) return
  const now = new Date(command.endedAt ?? Date.now()).toISOString()
  await releaseStartWaits(store, machineId, rows, now)
})
