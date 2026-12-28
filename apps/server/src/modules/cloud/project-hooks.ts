/** Repository hooks run only on a sandbox, as the machine's ordinary agent user.
 * Progress belongs to the waiting session, results to the project's task log.
 * A command contains no environment. Its open id authorizes a live material request. */
import { createHash } from 'node:crypto'
import { asSessionId, type MachineId, type UserId } from '@podium/model'
import { ProjectHookBody, ProjectHookReport } from '@podium/protocol/daemon'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import {
  createMachineCommand,
  MACHINE_COMMANDS_NUDGE,
  MachineCommandRefusedError,
} from '../machine-commands/commands'
import {
  defineCommandKind,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands/kinds'
import { nudgeMachine } from '../machine-nudges'
import { failWaitingStart, plannedStartOf, startPlanned } from '../sessions/clone-start'
import { startsWaitingOn } from '../sessions/login-start'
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
  const id = 'project-setup:' + projectId(machineId, repo.repoId)
  const sessionId = asSessionId(row.id)
  try {
    const { command } = await createMachineCommand(store, {
      id,
      kind: SETUP,
      machineId,
      partition: id,
      body: { ...repo, sessionId },
      onBehalfOf: row.ownerUserId,
    })
    if (command.endedAt === null) return { waitsOn: id }
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
  }
  await store.settings.saveProjectReceipt(machineId, repo.repoId, {
    sessionId,
    setup: failed('Podium could not schedule the setup script.'),
  })
}

/** Ordered behind the stop and before the first run. A veto cancels these before hand-over. */
export async function orderProjectResumes(
  store: SessionStore,
  machineId: MachineId,
  owner: UserId,
  generation: number,
) {
  const seen = new Set<string>()
  for (const { repoId, path } of await store.repos.listRepos(machineId)) {
    if (!repoId || seen.has(repoId)) continue
    seen.add(repoId)
    const receipt = await store.settings.projectReceipt(machineId, repoId)
    if (!receipt) continue
    const id = 'project-resume:' + generation + ':' + projectId(machineId, repoId)
    await createMachineCommand(
      store,
      {
        id,
        kind: RESUME,
        machineId,
        partition: id,
        onBehalfOf: owner,
        body: { repoId, path, sessionId: receipt.sessionId },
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
      await store.settings.saveProjectReceipt(command.machineId, repoId, {
        ...receipt,
        resume: report(command),
      })
  }
  await nudgeMachine(store, command.machineId, MACHINE_COMMANDS_NUDGE)
})

onCommandEnded(SETUP, async (command, { store, ledger }) => {
  const { machineId, id } = command
  const { repoId, sessionId } = ProjectHookBody.parse(command.body)
  await store.settings.saveProjectReceipt(machineId, repoId, { sessionId, setup: report(command) })
  const rows = await startsWaitingOn(store, machineId, id)
  if (!rows.length) return
  const now = new Date(command.endedAt ?? Date.now()).toISOString()
  const writer = ledger.writes.system('sessions.lifecycle')
  await asSystemWrite(
    async () =>
      await writer.commit({
        write: async (scope) => {
          for (const row of rows) {
            const plan = plannedStartOf(row)
            const waiting = { machineId, startWaitsOn: id }
            if (plan) await startPlanned(store, scope, row, { machineId, plan, waiting }, now)
            else
              await failWaitingStart(
                store,
                scope,
                row,
                'The planned start could not be read.',
                now,
                waiting,
              )
          }
        },
      }),
  )
})
