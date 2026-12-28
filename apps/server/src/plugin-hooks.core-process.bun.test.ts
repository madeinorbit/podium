/**
 * A PLUGIN'S PER-WORKSPACE HOOKS IN A SERVER OF MANY WORKSPACES (POD-8184): an api process and a
 * machine process on one database, hosted mode, workspaces A and B, a test plugin with both
 * hooks (`test-support/core-test-plugin.ts`).
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_MACHINE_QUERIES_V1, CAP_TERMINAL_OUTPUT_BINARY_V1 } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import {
  type CoreWorkspaceHosts,
  ON_DEMAND_IDLE_DROP_MS_ENV,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'
import {
  CORE_TEST_PLUGIN_ENV,
  type CorePluginEntry,
  type CorePluginTrace,
} from './test-support/core-test-plugin'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const A = 'ws_plugin_a'
const B = 'ws_plugin_b'
/** The api process and the machine process. */
const P = 0
const M = 1
const PASSWORD = 'core-test-password'
const CAPS = [
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
]

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await delay(25)
  }
}

const traceOf = async (cluster: Cluster, index: number) =>
  (await cluster.workspace(index, { op: 'pluginTrace' })) as CorePluginTrace
const hostsOf = async (cluster: Cluster, index: number) =>
  (await cluster.workspace(index, { op: 'hosts' })) as CoreWorkspaceHosts
const kinds = (trace: CorePluginTrace, kind: CorePluginEntry['kind']) =>
  trace.entries.filter((entry) => entry.kind === kind)

/** A member of `workspaceId` with an account and a password, made through process P. */
async function member(cluster: Cluster, workspaceId: string, name: string) {
  return (await cluster.workspace(P, {
    op: 'member',
    workspaceId,
    name,
    role: 'admin',
  })) as { memberId: string }
}

/** A sign-in served by the api process: its cookie. */
async function signIn(cluster: Cluster, workspaceId: string, name: string): Promise<string> {
  const route = cluster.routeIn(P, workspaceId)
  const response = await fetch(`${route.httpUrl}/auth/login`, {
    method: 'POST',
    headers: { ...route.clientHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${name}@example.com`, password: PASSWORD }),
  })
  expect(response.status).toBe(200)
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
}

/** A daemon paired in `workspaceId` through the machine process, and its link there. */
async function linkedDaemon(
  cluster: Cluster,
  workspaceId: string,
): Promise<{ daemon: CoreTestDaemon; socket: WebSocket }> {
  const { code } = (await cluster.workspace(M, { op: 'pairingCode', workspaceId })) as {
    code: string
  }
  const daemon = await cluster.pairDaemon(M, code, workspaceId)
  const socket = await cluster.connectDaemon(M, daemon, CAPS, {
    [WORKSPACE_ID_HEADER]: workspaceId,
  })
  return { daemon, socket }
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: onWorkspace in every process, onMachineWorkspace in the machine process, each per workspace`, async () => {
    const env = {
      [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
      [ON_DEMAND_IDLE_DROP_MS_ENV]: '300',
      [CORE_TEST_PLUGIN_ENV]: '1',
      PODIUM_DEVELOPMENT: '1',
      PODIUM_PUBLIC_URL: 'https://podium.example',
    }
    // Acceptance 4: a hosted-mode start with the plugin succeeds.
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 2,
      sqliteProcesses: 2,
      roles: { [P]: 'api', [M]: 'machine' },
      env: { [P]: env, [M]: env },
    })
    const sockets: WebSocket[] = []
    try {
      // `register` gets no registry in hosted mode, in either process; it gets the workspace
      // lifecycle (POD-8490) and the membership notice (POD-8449), which only a hosted process
      // hands out. Every process hands out its component liveness, for a plugin's health check
      // (POD-8707).
      for (const index of [P, M]) {
        expect(kinds(await traceOf(cluster, index), 'register')).toEqual([
          {
            kind: 'register',
            keys: ['componentHealth', 'config', 'hono', 'jobs', 'lifecycle', 'memberships', 'role'],
          },
        ])
      }
      const alice = await member(cluster, A, 'alice')
      const bob = await member(cluster, B, 'bob')
      const cookies = {
        [A]: await signIn(cluster, A, 'alice'),
        [B]: await signIn(cluster, B, 'bob'),
      }
      // Acceptance 3: each workspace's daemon links to the machine process.
      const linkA = await linkedDaemon(cluster, A)
      const linkB = await linkedDaemon(cluster, B)
      sockets.push(linkA.socket, linkB.socket)
      // Acceptance 2: an issue in each workspace, created through the api process.
      const issues: Record<string, string> = {}
      for (const [workspaceId, link] of [
        [A, linkA],
        [B, linkB],
      ] as const) {
        const created = await cluster
          .clientIn(P, workspaceId, cookies[workspaceId] as string)
          .issues.create.mutate({
            repoPath: '/core-test',
            title: `plugin hooks ${workspaceId}`,
            startNow: false,
            machineId: link.daemon.machineId,
          } as never)
        issues[workspaceId] = created.id
      }

      // The api process: data events, each heard by its own workspace's listener only.
      await until(async () => {
        const trace = await traceOf(cluster, P)
        return kinds(trace, 'issue.created').length >= 2 && kinds(trace, 'auth.login').length >= 2
      }, 'the data events in the api process')
      const api = await traceOf(cluster, P)
      expect(kinds(api, 'auth.login')).toEqual([
        { kind: 'auth.login', workspaceId: A, userId: alice.memberId },
        { kind: 'auth.login', workspaceId: B, userId: bob.memberId },
      ])
      expect(kinds(api, 'issue.created')).toEqual([
        { kind: 'issue.created', workspaceId: A, issueId: issues[A] as string },
        { kind: 'issue.created', workspaceId: B, issueId: issues[B] as string },
      ])
      // `onWorkspace` was given services and events, and no registry; `onMachineWorkspace`
      // never runs in the api process, which holds no live composition.
      for (const call of kinds(api, 'workspace'))
        expect(call).toMatchObject({ keys: ['events', 'id', 'services'] })
      expect(kinds(api, 'machineWorkspace')).toEqual([])
      expect((await hostsOf(cluster, P)).live).toBeNull()
      expect((await hostsOf(cluster, P)).registriesConstructed).toBe(0)

      // The machine process: each workspace's bus hears its own daemon only.
      await until(async () => {
        const heard = kinds(await traceOf(cluster, M), 'machine.connected')
        return [A, B].every((id) =>
          heard.some((entry) => (entry as { workspaceId: string }).workspaceId === id),
        )
      }, 'machine.connected in the machine process')
      const machine = await traceOf(cluster, M)
      // A daemon's pairing handshake and its link each connect it: per workspace, its own only.
      const connected = (id: string) =>
        new Set(
          kinds(machine, 'machine.connected')
            .filter((entry) => (entry as { workspaceId: string }).workspaceId === id)
            .map((entry) => (entry as { machineId: string }).machineId),
        )
      expect([...connected(A)]).toEqual([linkA.daemon.machineId])
      expect([...connected(B)]).toEqual([linkB.daemon.machineId])
      // The data events of the api process's requests were never this process's.
      expect(kinds(machine, 'issue.created')).toEqual([])
      for (const call of kinds(machine, 'machineWorkspace'))
        expect(call).toMatchObject({ keys: ['bus', 'id', 'live', 'services'] })
      // Each hook was given the loaded composition's own parts.
      for (const id of [A, B]) expect(machine.sameParts[id]).toEqual({ data: true, live: true })

      // Acceptance 1: once per load and its end once per drop, in each process. The links end,
      // so every composition drops after its idle time.
      for (const socket of sockets) socket.close()
      for (const index of [P, M]) {
        await until(async () => {
          const hosts = await hostsOf(cluster, index)
          return hosts.data.ids.length === 0 && (hosts.live?.ids.length ?? 0) === 0
        }, `every composition of process ${index} to drop`)
        const hosts = await hostsOf(cluster, index)
        const trace = await traceOf(cluster, index)
        const dataDrops = hosts.dropped.filter((drop) => drop.host === 'data')
        const liveDrops = hosts.dropped.filter((drop) => drop.host === 'live')
        expect(kinds(trace, 'workspace')).toHaveLength(hosts.data.loads)
        expect(kinds(trace, 'workspaceEnd')).toHaveLength(dataDrops.length)
        expect(kinds(trace, 'machineWorkspace')).toHaveLength(hosts.live?.loads ?? 0)
        expect(kinds(trace, 'machineWorkspaceEnd')).toHaveLength(liveDrops.length)
        // Every load was A's or B's, and each workspace was loaded at least once.
        for (const id of [A, B])
          expect(
            kinds(trace, 'workspace').filter(
              (call) => (call as { workspaceId: string }).workspaceId === id,
            ).length,
          ).toBeGreaterThan(0)
      }
      expect((await hostsOf(cluster, M)).live?.loads).toBeGreaterThanOrEqual(2)
    } finally {
      for (const socket of sockets) socket.terminate()
      await cluster.close()
    }
  }, 180_000)
}
