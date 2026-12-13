/** Isolated API/machine composition fixture for command-file frames (no HTTP server). */

import { asMachineId } from '@podium/model'
import type {
  MachineCommandFileReadMessage,
  MachineCommandFileWriteMessage,
} from '@podium/protocol/daemon'
import { loadConfig, type ServerProcessRole } from '@podium/runtime/config'
import { z } from 'zod'
import { LifecyclePort } from '../composition/lifecycle-port'
import { createServerFileStorage } from '../file-storage'
import type { MemberOfRequest } from '../identity/member-of-request'
import { InstallationChildren, startInstallation } from '../installation'
import { composeLive } from '../live/live-composition'
import { bindFileJobStorage } from '../modules/files/job-storage'
import {
  answerCommandFileRead,
  answerCommandFileWrite,
  createMachineCommand,
  defineCommandKind,
  deleteCommandFiles,
  onCommandEnded,
  shareCommandFile,
} from '../modules/machine-commands'
import { PortableStateFence } from '../modules/server-transfer/portable-fence'
import { openChannelTargets } from '../modules/updates/channel-targets'
import { openProcessLogWriters } from '../process-log-writers'
import { resolveServerRole } from '../roles'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { serverCapabilities } from '../server-mode'
import {
  type InstallationFacts,
  type ServerProcess,
  SocketPlanePort,
} from '../server-process-context'
import { StoreDatabase } from '../store'
import { composeData } from '../workspace-composition'

const HOST = { id: asMachineId('composition-file-host') }
function selfHostedProcess(
  database: StoreDatabase,
  location: string,
  stateDir: string,
  role: 'api' | 'machine',
): ServerProcess {
  const fence = new PortableStateFence()
  const fileStorage = createServerFileStorage({ backend: 'local' }, { stateDir, fence })
  const roles = new Set<ServerProcessRole>([role])
  const process_: ServerProcess = {
    machineQueryPipe: undefined,
    get children() {
      return children
    },
    sockets: new SocketPlanePort(),
    options: {},
    config: loadConfig(),
    database,
    databaseLocation: location,
    fileStorage,
    files: fileStorage.storage,
    fence,
    capabilities: serverCapabilities({}),
    role: resolveServerRole(),
    roles,
    runs: { api: role === 'api', machine: role === 'machine', worker: false },
    rolesNamed: true,
    machineChild: false,
    recoveryOnly: false,
    rehearsal: false,
    instanceId: 'workspace-composition-test',
    appVersion: '0.0.0-test',
    hostMachine: HOST,
    serverPlacement: { kind: 'fleet', machineId: HOST.id },
    fleetOnly: false,
    trustedProxyHops: 0,
    started: new Set(),
    bootEnteredAt: Date.now(),
    port: () => 0,
    claimedPublicUrl: () => undefined,
    mcpUrl: () => undefined,
    dataPlane: { deferred: false },
    desktopSupervised: false,
    allowedOrigins: new Set(),
    observedRequest: (request) => request,
    memberOfRequest: new LifecyclePort<MemberOfRequest>('member of a bound request'),
    logWriters: openProcessLogWriters(),
    channelTargets: openChannelTargets({ now: Date.now, devChannelFeed: () => undefined }),
    installation: new LifecyclePort<InstallationFacts>('installation facts'),
  }
  const children = new InstallationChildren(process_, 'off', 'off', () => {
    throw new Error('no machine child here')
  })
  return process_
}

const role = process.argv[2]
if (role !== 'api' && role !== 'machine') throw new Error('unknown command-file fixture role')
const location = process.env.COMMAND_FILE_TEST_DATABASE
const stateDir = process.env.PODIUM_STATE_DIR
if (!location || !stateDir)
  throw new Error('the command-file fixture needs its database and directory')
const MACHINE = asMachineId('command-file-machine')
// Registered at module load in both roles; the handler uses only its ending transaction.
defineCommandKind({
  kind: 'test.probe',
  schema: z.object({ n: z.number(), next: z.string().optional() }),
  files: {
    in: { bundle: { maxBytes: 64 * 1024 * 1024, removeAt: 'flow-end' } },
    out: { bundle: { maxBytes: 64 * 1024 * 1024, removeAt: 'flow-end' } },
  },
})
onCommandEnded('test.probe', async (command, { store }) => {
  const next = (command.body as { next?: string }).next
  if (next === undefined) return
  await shareCommandFile(store, {
    from: { commandId: command.id, name: 'bundle' },
    to: { commandId: next, name: 'bundle' },
  })
  await deleteCommandFiles(store, [command.id])
})
const database = await StoreDatabase.open(location, HOST, {
  bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
  ...(role === 'machine'
    ? {
        migrateAtBoot: false,
        ...(/^postgres(?:ql)?:/.test(location) ? {} : { secondWriter: true }),
      }
    : {}),
})
const process_ = selfHostedProcess(database, location, stateDir, role)
const data = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
bindFileJobStorage(database, process_.files, process_.fence)
if (role === 'api')
  await data.store.machines.upsertMachine({
    id: MACHINE,
    name: 'Machine',
    hostname: 'machine',
    tokenHash: 'test-machine',
    ownerUserId: null,
  })
process_.memberOfRequest.install(data.memberOfRequest)
await database.updateSigningKey({ allowCreate: true })
if (role === 'machine') await startInstallation(process_, data)
// The fixture owns its data composition for its whole lifetime; no workspace host releases it.
const live =
  role === 'machine'
    ? await composeLive(process_, data, {
        releaseData: () => {},
        effect: async () => () => {},
        recovery: async () => () => {},
      })
    : undefined
if (role === 'api' && ('registry' in data || data.effectExecutors.kinds().length !== 0))
  throw new Error('API fixture has a live composition')
process.send?.({ ready: true, role, hasLive: live !== undefined })
process.once('disconnect', () => process.exit(1))
export type CommandFilesProcessOperation =
  | { op: 'create'; input: { id: string; next?: string } }
  | { op: 'handover' | 'end' | 'delete' | 'file'; input: { id: string } }
  | { op: 'write'; input: MachineCommandFileWriteMessage }
  | { op: 'read'; input: MachineCommandFileReadMessage }
  | { op: 'close'; input: Record<string, never> }

process.on('message', (wire) => {
  const message = wire as CommandFilesProcessOperation & { id: number }
  const run = async () => {
    const store = data.store
    if (message.op === 'create')
      return await store.transact(
        async () =>
          await createMachineCommand(store, {
            id: message.input.id,
            machineId: MACHINE,
            kind: 'test.probe',
            partition: message.input.id,
            body: { n: 1, ...(message.input.next ? { next: message.input.next } : {}) },
          }),
      )
    if (message.op === 'handover')
      return await store.transact(
        async () =>
          await store.machineCommands.handOver({
            id: message.input.id,
            afterSeq: 0,
            epoch: 0,
            bodyJson: (await store.machineCommands.get(message.input.id))?.bodyJson ?? '{}',
            now: Date.now(),
          }),
      )
    if (message.op === 'write')
      return await answerCommandFileWrite({ store, files: data.files }, MACHINE, message.input)
    if (message.op === 'read')
      return await answerCommandFileRead({ store, files: data.files }, MACHINE, message.input)
    if (message.op === 'end') {
      if (live === undefined) throw new Error('reports belong to the machine role')
      return await store.transact(async () => {
        await live.registry.machineCommands.reportStarted(MACHINE, {
          epoch: 0,
          id: message.input.id,
        })
        await live.registry.machineCommands.reportResult(MACHINE, {
          epoch: 0,
          id: message.input.id,
          state: 'succeeded',
        })
      })
    }
    if (message.op === 'delete')
      return await store.transact(async () => await deleteCommandFiles(store, [message.input.id]))
    if (message.op === 'file')
      return await store.machineCommandFiles.get(message.input.id, 'bundle')
    if (message.op === 'close') {
      if (live) await live.close()
      await data.close()
      await process_.logWriters.close()
      await database.close()
      return 'closed'
    }
    throw new Error('unknown fixture operation')
  }
  void run().then(
    (value) => process.send?.({ id: message.id, value }),
    (error) => process.send?.({ id: message.id, error: String(error.stack ?? error) }),
  )
})
