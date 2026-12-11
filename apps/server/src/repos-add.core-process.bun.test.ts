/**
 * A person adds a folder through api processes alone (POD-8196): two api processes and a third
 * holding the machine's link, on one database.
 *
 * - Both api processes add the same folder at the same moment: each asks the machine
 *   `checkout.scan` through the relay, both answer without an error, and there is one
 *   repository row, named by the origin the machine found (acceptance 3).
 * - The machine's link gone, an add answers as it always did: the folder is registered by its
 *   path, with no origin (acceptance 1, the machine offline).
 * - Neither api process builds or arms anything of the live part.
 */
import { expect, test } from 'bun:test'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import type { LiveCensus } from './live/live-census'
import {
  API_ALONE_SCANNED,
  type ApiAloneProcess,
  answerMachineQueries,
  liveProblems,
  sendProcedure,
} from './test-support/api-alone'
import { startCoreTestCluster } from './test-support/core-test-cluster'

const API = [0, 1] as const
const MACHINE = 2

/** The secret and listener of the processes' pipe on Postgres: an api process asks through M. */
async function pipeEnv(engine: 'sqlite' | 'pg'): Promise<Record<number, Record<string, string>>> {
  if (engine === 'sqlite') return {}
  const { createServer } = await import('node:net')
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const secret = { PODIUM_INTERNAL_SECRET: 'repos-add-internal-secret-0123456789abcdef' }
  return {
    0: secret,
    1: secret,
    [MACHINE]: {
      ...secret,
      PODIUM_INTERNAL_LISTEN: `127.0.0.1:${port}`,
      PODIUM_INTERNAL_URL: `http://127.0.0.1:${port}`,
    },
  }
}

interface RepoListing {
  readonly path: string
  readonly machineId: string
  readonly originUrl?: string | null
}

/** Whether a machine listing shows `machineId` online; undefined when it is not listed. */
function onlineOf(listing: unknown, machineId: string): boolean | undefined {
  if (Array.isArray(listing)) {
    for (const item of listing) {
      const found = onlineOf(item, machineId)
      if (found !== undefined) return found
    }
  } else if (listing !== null && typeof listing === 'object') {
    const record = listing as Record<string, unknown>
    if (record.id === machineId && 'online' in record) return record.online === true
    for (const value of Object.values(record)) {
      const found = onlineOf(value, machineId)
      if (found !== undefined) return found
    }
  }
  return undefined
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: two api processes add one folder at once; an offline machine's add keeps its path`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'api', [MACHINE]: 'machine' },
      env: await pipeEnv(engine),
    })
    try {
      // Paired through the machine process, which serves no tRPC.
      const { code } = (await cluster.session(MACHINE, { op: 'pairingCode' })) as { code: string }
      const daemon = await cluster.pairDaemon(MACHINE, code)
      const socket = await cluster.connectDaemon(MACHINE, daemon, [CAP_MACHINE_QUERIES_V1])
      answerMachineQueries(socket)
      // Unbatched, as a client app sends one request: a failure throws with its answer.
      const call = async (
        index: number,
        name: string,
        type: 'query' | 'mutation',
        input?: unknown,
      ): Promise<unknown> => {
        const to: ApiAloneProcess = { name: 'A', route: cluster.route(index), op: async () => null }
        const answer = await sendProcedure(to, name, type, input)
        if (answer.status !== 200) {
          throw new Error(
            `${name} on process ${index}: ${answer.status} ${JSON.stringify(answer.body)}`,
          )
        }
        const data = (answer.body as { result?: { data?: unknown } }).result?.data
        return data !== null && typeof data === 'object' && 'json' in data
          ? (data as { json: unknown }).json
          : data
      }
      // Listed by the OTHER api process: the next read sees a write another process committed
      // (POD-8378).
      const listed = async (index: number, path: string): Promise<RepoListing[]> =>
        ((await call(index, 'repos.listDetailed', 'query')) as RepoListing[]).filter(
          (repo) => repo.path === path,
        )

      // THE SAME FOLDER, through both api processes at once.
      const same = `${API_ALONE_SCANNED}/same`
      const adds = await Promise.allSettled(
        API.map((index) =>
          call(index, 'repos.add', 'mutation', { path: same, machineId: daemon.machineId }),
        ),
      )
      expect(adds.map((add) => (add.status === 'rejected' ? String(add.reason) : 'ok'))).toEqual([
        'ok',
        'ok',
      ])
      const rows = await listed(0, same)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.machineId).toBe(daemon.machineId)
      // The machine's scan named it: the scan went through the relay to M's link.
      expect(rows[0]?.originUrl).toBe(`https://git.example.com/api-alone${same}.git`)

      // THE MACHINE OFFLINE: its link closed, M answers the relay `machine_offline`.
      socket.terminate()
      const offlineWithin = async (withinMs: number): Promise<boolean> => {
        const started = performance.now()
        while (performance.now() - started < withinMs) {
          const listing = onlineOf(await call(0, 'machines.list', 'query'), daemon.machineId)
          if (listing === false) return true
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        return false
      }
      expect(await offlineWithin(5_000)).toBe(true)
      const offline = `${API_ALONE_SCANNED}/offline`
      // Process 0 reads the registry first, so a list it held between requests would miss the add.
      expect(await listed(0, offline)).toEqual([])
      await call(1, 'repos.add', 'mutation', { path: offline, machineId: daemon.machineId })
      const kept = await listed(0, offline)
      expect(kept).toHaveLength(1)
      expect(kept[0]?.originUrl ?? null).toBeNull()

      for (const index of API) {
        const version = (await (await fetch(`${cluster.route(index).httpUrl}/version`)).json()) as {
          process: { liveCensus: LiveCensus }
        }
        expect(liveProblems(version.process.liveCensus)).toEqual([])
        expect(version.process.liveCensus.machineRoleRequired).toBe(0)
      }
    } finally {
      await cluster.close()
    }
  }, 180_000)
}
