/** Account and pairing budgets survive two API processes and their restart, on both engines. */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import postgres from 'postgres'
import { fetchCoreDiagnostics, startCoreTestCluster } from './test-support/core-test-cluster'
import { ON_DEMAND_WORKSPACES_ENV } from './test-support/core-test-on-demand'

const A = 'ws_rate_a'
const B = 'ws_rate_b'
const LOCKED_EMAIL = 'locked@example.com'
const LOCKED_SOURCE = '198.51.100.40'
const PASSWORD = 'core-test-password'
type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

async function post(cluster: Cluster, index: number, path: string, source: string, body: unknown) {
  const route = cluster.routeIn(index, A)
  const response = await fetch(`${route.httpUrl}${path}`, {
    method: 'POST',
    headers: {
      ...route.clientHeaders,
      'content-type': 'application/json',
      'x-forwarded-for': source,
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, headers: response.headers, body: await response.json() }
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: two APIs share sign-in, pairing and library limits, and restart keeps locks`, async () => {
    const env = {
      PODIUM_DEVELOPMENT: '1',
      PODIUM_PUBLIC_URL: 'https://podium.example',
      [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
    }
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'api', 2: 'machine,worker' },
      env: { 0: env, 1: env, 2: env },
      jobPollMs: 100,
    })
    const sqlite = engine === 'sqlite' ? new Database(cluster.databaseLocation) : undefined
    sqlite?.run('PRAGMA busy_timeout = 5000')
    const pg =
      engine === 'pg'
        ? postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
        : undefined
    const read = async (text: string): Promise<Record<string, unknown>[]> => {
      if (sqlite) return sqlite.query(text).all() as Record<string, unknown>[]
      if (!pg) throw new Error('the test needs its database')
      return [...(await pg.unsafe(text))]
    }
    const login = (index: number, source: string, email = LOCKED_EMAIL, password = 'wrong') =>
      post(cluster, index, '/auth/login', source, { email, password })
    /** Empties the library's own limit (three per source in ten seconds), as a pause would. */
    const restLibraryLimit = () => read('DELETE FROM rate_limit RETURNING key')
    const pairing = (index: number) =>
      post(cluster, index, '/auth/mobile-pair/claim', '203.0.113.80', {})
    try {
      expect(cluster.route(0).pid).not.toBe(cluster.route(1).pid)
      const owner = (await cluster.workspace(0, {
        op: 'member',
        workspaceId: A,
        name: 'locked',
        role: 'admin',
      })) as { cookie: string; memberId: string }
      const other = (await cluster.workspace(1, {
        op: 'member',
        workspaceId: B,
        name: 'other',
        role: 'admin',
      })) as { cookie: string; memberId: string }
      await cluster.workspace(0, { op: 'member', workspaceId: A, name: 'library', role: 'member' })
      const mint = (index: number, workspaceId = A) =>
        cluster
          .clientIn(index, workspaceId, workspaceId === A ? owner.cookie : other.cookie)
          .machines.pairingCode.mutate({ podiumManaged: false })

      // Eight failures from eight sources, alternating API processes, lock nobody out: the
      // address alone locks only at 128.
      for (let n = 0; n < 8; n++)
        expect((await login(n % 2, `198.51.100.${n + 1}`)).status).toBe(401)
      expect(
        (
          await read(
            "SELECT count, locked_until FROM counted_limits WHERE scope = 'sign-in.identifier'",
          )
        ).map((row) => [Number(row.count), Number(row.locked_until)]),
      ).toEqual([[8, 0]])
      expect((await login(0, '198.51.100.20')).status).toBe(401)
      expect((await login(1, '198.51.100.21', LOCKED_EMAIL, PASSWORD)).status).toBe(200)

      // Eight failures from one source, alternating API processes, lock that source out of it.
      for (let n = 0; n < 8; n++) {
        if (n % 3 === 0) await restLibraryLimit()
        expect((await login(n % 2, LOCKED_SOURCE)).status).toBe(401)
      }
      // Everybody else still signs in through either process, and that does not lift the lock.
      for (const index of [0, 1])
        expect(
          (await login(index, `198.51.100.${index + 30}`, LOCKED_EMAIL, PASSWORD)).status,
        ).toBe(200)
      const expectLockedSource = async () => {
        for (const index of [0, 1]) {
          const locked = await login(index, LOCKED_SOURCE, LOCKED_EMAIL, PASSWORD)
          expect(locked.status).toBe(429)
          expect(locked.body).toEqual({ error: 'too many attempts' })
          // The library's own limit never asks for more than ten seconds: this is our lock.
          expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(10)
        }
      }
      await expectLockedSource()

      // Twelve total pairing failures, then both APIs refuse this peer.
      for (let n = 0; n < 12; n++) expect((await pairing(n % 2)).status).toBe(400)
      for (const index of [0, 1]) expect((await pairing(index)).status).toBe(429)

      // One member gets five total mints, even though it alternates APIs.
      for (let n = 0; n < 5; n++) expect((await mint(n % 2)).code).toEqual(expect.any(String))
      for (const index of [0, 1])
        await expect(mint(index)).rejects.toThrow('pairing code rate limit exceeded')
      expect((await mint(1, B)).code).toEqual(expect.any(String))

      // better-auth's three-per-ten-second limiter counts the same peer across APIs.
      for (let n = 0; n < 3; n++)
        expect((await login(n % 2, '192.0.2.90', 'library@example.com')).status).toBe(401)
      for (const index of [0, 1])
        expect((await login(index, '192.0.2.90', 'library@example.com')).status).toBe(429)
      expect(
        (await read('SELECT count FROM rate_limit')).some((row) => Number(row.count) === 3),
      ).toBe(true)
      const before = await read(
        "SELECT scope, key, locked_until FROM counted_limits WHERE scope IN ('sign-in.identifier-source', 'pairing.failure') AND locked_until > 0 ORDER BY scope, key",
      )
      expect(before).toHaveLength(2)

      await cluster.kill(1)
      await cluster.kill(0)
      await cluster.start(0)
      await cluster.start(1)
      expect(
        await read(
          "SELECT scope, key, locked_until FROM counted_limits WHERE scope IN ('sign-in.identifier-source', 'pairing.failure') AND locked_until > 0 ORDER BY scope, key",
        ),
      ).toEqual(before)
      await expectLockedSource()
      for (const index of [0, 1]) {
        expect((await pairing(index)).status).toBe(429)
        await expect(mint(index)).rejects.toThrow('pairing code rate limit exceeded')
      }

      // Move only saved deadlines past their expiry instead of waiting five minutes. Reads
      // must honour the deadline even if the worker has not reclaimed the row yet.
      await read(
        "UPDATE counted_limits SET due = 0, locked_until = 0 WHERE scope IN ('sign-in.identifier-source', 'pairing.failure', 'pairing.mint') RETURNING scope",
      )
      await restLibraryLimit()
      expect((await login(1, LOCKED_SOURCE, LOCKED_EMAIL, PASSWORD)).status).toBe(200)
      expect((await pairing(0)).status).toBe(400)
      expect((await mint(1)).code).toEqual(expect.any(String))
      for (const index of [0, 1]) {
        const version = await (await fetchCoreDiagnostics(cluster.route(index))).json()
        expect(version.process.registriesConstructed).toBe(0)
        expect(version.process.liveHost).toBeNull()
      }
    } catch (error) {
      throw new Error(
        `${String(error)}\n--- API A ---\n${cluster.output(0)}\n--- API B ---\n${cluster.output(1)}`,
        { cause: error },
      )
    } finally {
      sqlite?.close()
      await pg?.end()
      await cluster.close()
    }
  }, 180_000)
}
