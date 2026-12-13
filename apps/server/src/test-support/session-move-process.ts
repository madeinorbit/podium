/**
 * THE MACHINE ROLE OF A SESSION MOVE, IN AN OS PROCESS OF ITS OWN (POD-8326, acceptance 2 of
 * POD-8072). Run with bun by `move.end-to-end.test.ts`: it opens the test's database (a SQLite
 * file as a second writer, or the Postgres database standing for it), composes its store as a
 * server process does (change log, ledger, file storage on the shared state directory), then
 * plays the steps it was given: each machine connects (what waits for it is handed over, its
 * `prepare` and `recheck` run here), writes the package, and reports its legs. It closes its
 * store, which waits for the commit's effects (the package objects' deletion), and exits.
 *
 * The plan comes in `SESSION_MOVE_PLAN` (JSON): `{ location, stateDir, steps }`.
 */
import { LocalBlobStorage } from '@podium/blob-store/local'
import { asMachineId, type MachineId, primeFirstAdminMember } from '@podium/model'
import { MachineCommandService } from '../modules/machine-commands'
import { MachineNudges } from '../modules/machine-nudges'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { SessionStore } from '../store'
import { applyReport, composeMoveStore, type LegReport, writePackageFile } from './session-move'

/** One thing the machine process does. */
export type MoveProcessStep =
  | {
      readonly op: 'report'
      readonly machineId: string
      readonly id: string
      readonly end: LegReport
    }
  | { readonly op: 'package'; readonly exportId: string }

export interface MoveProcessPlan {
  readonly location: string
  readonly stateDir: string
  readonly steps: readonly MoveProcessStep[]
}

const plan = JSON.parse(process.env.SESSION_MOVE_PLAN ?? 'null') as MoveProcessPlan | null
if (!plan) throw new Error('session-move-process: SESSION_MOVE_PLAN is not set')
const postgres = /^postgres(?:ql)?:/.test(plan.location)
const store = await SessionStore.open(plan.location, undefined, {
  workspace: SELF_HOSTED_WORKSPACE_ID,
  changeCapture: 'whenLogAttaches',
  ...(postgres ? { poolSize: 3 } : { secondWriter: true }),
})
const admin = await store.users.earliestAdmin()
if (admin) primeFirstAdminMember(admin.id)
const files = new LocalBlobStorage({ stateDir: plan.stateDir })
await composeMoveStore(store, files)

const links = new Set<MachineId>()
const nudges = new MachineNudges({ store, connectedHere: () => [...links], poll: false })
nudges.start()
const service = new MachineCommandService({
  store,
  nudges,
  // The daemon's socket: what goes out is handed over; the daemon's answer is the next step.
  send: (machineId) => links.has(machineId),
  linkSupports: (machineId) => links.has(machineId),
  mayUseMachine: async () => true,
  mayManageMachine: async () => true,
  now: () => Date.now(),
})
service.start()

const settle = async (): Promise<void> => {
  for (let round = 0; round < 4; round++) {
    await store.database.wakeUps.settled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await nudges.settled()
    await service.settled()
  }
}

/** The machine connects with the mark it last acknowledged: what waits for it is handed over. */
async function connect(machineId: MachineId): Promise<void> {
  if (links.has(machineId)) return
  links.add(machineId)
  const heads = await store.machineCommands.heads(machineId, Date.now())
  await service.onCommandsReceived(machineId, {
    type: 'machineCommandsReceived',
    databaseId: `db-${machineId}`,
    epoch: heads.epoch,
    mark: heads.received,
  })
  await settle()
}

for (const step of plan.steps) {
  if (step.op === 'package') {
    const source = asMachineId('m-8072-source')
    await connect(source)
    await writePackageFile(store, service, files, step.exportId)
  } else {
    const machineId = asMachineId(step.machineId)
    await connect(machineId)
    await applyReport(store, service, machineId, step.id, step.end)
  }
  await settle()
}
await service.close()
await nudges.close()
await store.close()
process.exit(0)
