/** Each small query crosses a real daemon process; GitHub uses a local fixture CLI. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askMachine } from '@podium/client-core/machine-queries'
import type { MachineId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K, wireSchemaDigest } from '@podium/protocol'
import { ensureInstanceStateIdentity } from '@podium/runtime/instance'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
  type MachineSupervisorConnection,
  saveSupervisorState,
} from '@podium/runtime/machine-supervisor'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { loadIdentity } from '../../apps/daemon/src/identity'
import {
  startTwoMemberInstance,
  type TwoMemberInstance,
} from '../../apps/server/src/test-support/two-member-instance'
import { type DaemonProcessHandle, startDaemonProcess } from './daemon-restart-harness'

let instance: TwoMemberInstance
let child: DaemonProcessHandle | undefined
let supervisor: MachineSupervisorConnection | undefined
let dir: string
let root: string
let machineId: MachineId
let client: Awaited<ReturnType<TwoMemberInstance['as']>>['trpc']

beforeAll(async () => {
  instance = await startTwoMemberInstance()
  dir = mkdtempSync(join(tmpdir(), 'small-machine-queries-'))
  root = join(dir, 'checkout')
  const home = join(dir, 'home')
  const state = join(dir, 'state')
  const bin = join(dir, 'bin')
  for (const path of [root, home, state, bin]) mkdirSync(path, { recursive: true })
  writeFileSync(join(root, 'transcript.jsonl'), 'fixture\n')
  // No network, login, credential or account from the host enters these tests.
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
case "$1/$2" in
  --version/) printf '%s\\n' 'gh version 2.60.0';;
  auth/status) exit 0;;
  api/user) printf '%s\\n' 'fixture-account';;
  api/user/repos) printf '%s\\n' '{"nameWithOwner":"fixture/project","description":"Fixture repository","isPrivate":false,"url":"https://github.com/fixture/project","pushedAt":null}';;
  *) exit 1;;
esac
`,
    { mode: 0o755 },
  )
  ensureInstanceStateIdentity({ instanceId: 'small-queries', dir: state })
  client = (await instance.as('alice')).trpc
  const { code } = await client.machines.pairingCode.mutate({})
  const supervisorState = loadSupervisorState(state)
  supervisorState.assignment = { server: false, agentExecution: true }
  supervisorState.generation = 1
  saveSupervisorState(state, supervisorState)
  supervisor = createMachineSupervisorConnection({
    serverUrl: `ws://127.0.0.1:${instance.handle.port}`,
    stateDir: state,
    state: supervisorState,
    pairCode: code,
    name: 'query-fixture',
    build: { appVersion: 'fixture', wireSchemaDigest: wireSchemaDigest(), supervisorGeneration: 1 },
    deliveryCaps: [],
    report: () => ({
      server: { policy: 'disabled', state: 'stopped', observedAt: new Date().toISOString() },
      agentExecution: {
        policy: 'enabled',
        state: 'available',
        observedAt: new Date().toISOString(),
      },
    }),
    onGrant: () => {},
    // A self-hosted machine process takes no live dial without a connect token (POD-9105):
    // the machine link pairs through the live directory, as the CLI's supervisor does.
    liveDirectory: true,
  })
  supervisor.start()
  expect(await supervisor.waitUntilConnected(15_000)).toBe(true)
  child = await startDaemonProcess({
    dir,
    inheritEnv: false,
    env: {
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      NODE_ENV: 'test',
      PODIUM_DEVELOPMENT: '1',
      HOME: home,
      PODIUM_STATE_DIR: state,
      PODIUM_AGENT_HOME: join(dir, 'agent-home'),
      PODIUM_INSTANCE: 'small-queries',
      PODIUM_NO_RELAY: '1',
      XDG_CONFIG_HOME: join(dir, 'xdg-config'),
      XDG_CACHE_HOME: join(dir, 'xdg-cache'),
      XDG_DATA_HOME: join(dir, 'xdg-data'),
    },
    options: {
      serverUrl: `ws://127.0.0.1:${instance.handle.port}`,
      identityDir: state,
      backend: 'none',
      discovery: { background: false, homeDir: home, cachePath: join(dir, 'discovery.db') },
      metrics: { background: false },
      hooks: { port: 0, settingsDir: join(dir, 'hooks') },
      agentRelay: { port: 0 },
    },
  })
  machineId = loadIdentity({ dir: state }).machineId
  await vi.waitFor(
    () => expect(instance.handle.registry.live.machines.linkedHere(machineId)).toBe(true),
    { timeout: 25_000 },
  )
  await instance.handle.registry.sessionStore.repos.addRepo(root, machineId)
}, 90_000)

afterAll(async () => {
  await child?.stop()
  supervisor?.close()
  await instance?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it('github.status returns only the account label', async () => {
  expect(await askMachine(client, K.githubStatus, machineId, {})).toEqual({
    status: { state: 'ready', login: 'fixture-account' },
  })
})
it('github.list returns the fixture account repositories', async () => {
  expect(await askMachine(client, K.githubList, machineId, {})).toMatchObject({
    status: { state: 'ready', login: 'fixture-account' },
    repositories: [{ nameWithOwner: 'fixture/project' }],
  })
})
it('host.memory-breakdown measures memory on the daemon', async () => {
  const answer = await askMachine(client, K.hostMemoryBreakdown, machineId, {})
  expect(answer.memory.totalBytes).toBeGreaterThan(0)
  expect(answer.otherBytes).toBeGreaterThanOrEqual(0)
})
it('host.disk-reclaim-estimate measures the server-selected checkout', async () => {
  const answer = await instance.handle.registry.live.machineQueries.ask(
    K.hostDiskReclaimEstimate,
    machineId,
    { roots: [root], reclaimRoots: [root] },
  )
  expect(answer.error).toBeUndefined()
  expect(answer.recoverableBytes).toBeGreaterThanOrEqual(0)
  expect(answer.measuredAt).toEqual(expect.any(String))
}, 30_000)
it('harness.home-info inspects the Podium home without changing it', async () => {
  expect(
    await askMachine(client, K.harnessHomeInfo, machineId, { harness: 'codex' }),
  ).toMatchObject({ ok: true, homeExists: false, conversations: [] })
})
it('harness.changes lists the recorded edits without changing them', async () => {
  expect(await askMachine(client, K.harnessChanges, machineId, { harness: 'codex' })).toEqual({
    ok: true,
    changes: [],
  })
})
it('transcript.paths reports only the confirmed missing paths', async () => {
  const missing = join(root, 'missing.jsonl')
  expect(
    await instance.handle.registry.live.machineQueries.ask(K.transcriptPaths, machineId, {
      paths: [join(root, 'transcript.jsonl'), missing],
    }),
  ).toEqual({ missingPaths: [missing] })
})
