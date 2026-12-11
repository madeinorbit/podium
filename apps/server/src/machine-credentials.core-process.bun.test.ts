/**
 * A MACHINE'S CREDENTIAL CHANGES ACROSS SERVER PROCESSES, WITH NO LOCK IN ANY PROCESS'S MEMORY
 * (POD-8107). Two `api` processes and one `machine,worker` process over one database, as a hosted
 * workspace runs: the daemon's link sits on the machine process (2), and the requests of a client
 * app reach the two `api` processes (0 and 1).
 *
 *  - S1: a revoke served by an `api` process closes the daemon's link on the machine process,
 *    through that process's local refresh of the machine rows; the daemon's next hello is
 *    refused; the person sees the machine as revoked. The `api` processes hold no connection of
 *    the machine at any moment.
 *  - S2: a hello racing the revoke never leaves a live link on the revoked machine.
 *  - S3: a supersede served by an `api` process closes the old machine's link the same way (it
 *    sets `revoked_at`); a transfer of a linked machine leaves its link open (POD-8188).
 *  - S4: a revoke written while the machine process is down: nothing is closed then, and once the
 *    machine process is back the revoked daemon's hello is refused while another machine's link
 *    is unaffected (POD-8188, acceptance 3).
 *  - S5: a transfer and a revoke of one machine at the same moment, on the two `api` processes:
 *    the later transaction reads the earlier's commit; the transfer is applied or refused as an
 *    unknown machine, the revoke is applied once.
 *
 * The daemon is played by the test on a raw socket. Each process's wake-up poll is a minute, so
 * a link closes on the wake-up signal, not on a poll.
 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import postgres from 'postgres'
import type WebSocket from 'ws'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import type { CredentialHeld } from './test-support/core-test-machine-queries'
import type { TestStoreEngine } from './test-support/pg-test-database'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ROLES = { 0: 'api', 1: 'api', 2: 'machine,worker' }
const API = [0, 1] as const
const MACHINE = 2

/** The innermost message of an error and its causes: the handshake's refusal. */
function refusalOf(error: unknown): string {
  const messages: string[] = []
  for (let at: unknown = error; at instanceof Error; at = at.cause) messages.push(at.message)
  return messages.join(' <- ')
}

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await delay(25)
  }
}

async function held(cluster: Cluster, index: number, machineId: string): Promise<CredentialHeld> {
  return (await cluster.machineQueries(index, {
    op: 'credentialHeld',
    machineId,
  })) as CredentialHeld
}

/**
 * The two `api` processes hold nothing of the machine's credential: they build no live
 * composition (POD-8102), so they hold no connection and no link by construction, and the
 * question is refused as one no such process can answer.
 */
async function expectApiHoldsNone(cluster: Cluster, machineId: string): Promise<void> {
  for (const index of API) {
    await expect(held(cluster, index, machineId), `api process ${index}`).rejects.toThrow(
      'holds no live composition',
    )
  }
}

/** A new machine paired through the machine process, which mints its code. */
async function paired(cluster: Cluster): Promise<CoreTestDaemon> {
  // An api process answers `machines.pairingCode` with 503 (POD-8102): the machine process mints it.
  const { code } = (await cluster.session(MACHINE, { op: 'pairingCode' })) as { code: string }
  const daemon = await cluster.pairDaemon(MACHINE, code)
  // Pairing opened a link of its own and closed it: wait until the machine process wrote it off.
  await until(
    async () => (await held(cluster, MACHINE, daemon.machineId)).connections === 0,
    'the pairing link is gone',
  )
  return daemon
}

/** Rows read beside the Cores, on the cluster's one database. */
async function rows(
  cluster: Cluster,
  engine: TestStoreEngine,
  text: string,
  params: readonly string[],
): Promise<Record<string, unknown>[]> {
  if (engine === 'sqlite') {
    const db = new Database(cluster.databaseLocation, { readonly: true })
    try {
      return db.query(text).all(...params) as Record<string, unknown>[]
    } finally {
      db.close()
    }
  }
  const sql = postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
  try {
    let n = 0
    return [
      ...(await sql.unsafe(
        text.replace(/\?/g, () => `$${++n}`),
        [...params],
      )),
    ]
  } finally {
    await sql.end()
  }
}

async function revokedAt(
  cluster: Cluster,
  engine: TestStoreEngine,
  machineId: string,
): Promise<unknown> {
  const [row] = await rows(cluster, engine, 'SELECT revoked_at FROM machines WHERE id = ?', [
    machineId,
  ])
  return row?.revoked_at ?? null
}

/** The machine's audit rows of one command. */
async function audits(
  cluster: Cluster,
  engine: TestStoreEngine,
  command: string,
  machineId: string,
): Promise<number> {
  const found = await rows(
    cluster,
    engine,
    'SELECT detail_json FROM settings_audit_events WHERE command = ?',
    [command],
  )
  // Postgres answers the JSON column parsed, SQLite as text.
  const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value))
  return found.filter((row) => text(row.detail_json).includes(machineId)).length
}

async function closedWithin(socket: WebSocket, timeoutMs: number): Promise<void> {
  if (socket.readyState === socket.CLOSED) return
  await once(socket, 'close', { signal: AbortSignal.timeout(timeoutMs) })
}

/** The daemon's hello on the machine process: `connected`, or the handshake's refusal. */
async function hello(cluster: Cluster, daemon: CoreTestDaemon): Promise<string> {
  return await cluster.connectDaemon(MACHINE, daemon).then(
    (again) => {
      again.terminate()
      return 'connected'
    },
    (error: unknown) => refusalOf(error),
  )
}

/** Link `daemon` on the machine process and wait until that process registered it. */
async function linked(cluster: Cluster, daemon: CoreTestDaemon): Promise<WebSocket> {
  const socket = await cluster.connectDaemon(MACHINE, daemon)
  await until(
    async () => (await held(cluster, MACHINE, daemon.machineId)).connections === 1,
    'the machine process registered the link',
  )
  return socket
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a revoke on an api process closes the daemon's link on the machine process`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: ROLES,
      wakeUpPollMs: 60_000,
    })
    try {
      // S1. The daemon is linked to the machine process; the revoke goes to an api process.
      const daemon = await paired(cluster)
      const { machineId } = daemon
      const socket = await linked(cluster, daemon)
      await expectApiHoldsNone(cluster, machineId)
      const started = performance.now()
      await cluster.client(0).machines.revoke.mutate({ id: machineId })
      const answered = performance.now() - started
      await closedWithin(socket, 10_000)
      const closedMs = performance.now() - started
      // The measured time, for the report: the revoke's answer, then the link's close.
      console.info(
        `[${engine}] revoke answered in ${answered.toFixed(0)} ms; link closed ${closedMs.toFixed(0)} ms after the request`,
      )
      // Within 3 s of the request (POD-8188 acceptance 1B).
      expect(closedMs).toBeLessThan(3_000)
      const machineHeld = await held(cluster, MACHINE, machineId)
      expect(machineHeld).toEqual({ connections: 0, linked: false, revoked: true })
      await expectApiHoldsNone(cluster, machineId)
      // The daemon's next hello is refused, on the machine process: the generic denial.
      expect(await hello(cluster, daemon)).toContain('auth-failed')
      // The person sees the machine as revoked, through either api process; the row holds it,
      // and nothing the machine process wrote when the link closed replaced it.
      for (const index of API) {
        const listed = await cluster.client(index).machines.list.query()
        expect(listed.find((machine) => machine.id === machineId)?.revokedAt).toEqual(
          expect.any(String),
        )
      }
      await delay(200)
      expect(await revokedAt(cluster, engine, machineId)).not.toBeNull()
      expect(await audits(cluster, engine, 'machines.revoke', machineId)).toBe(1)

      // S2. A hello racing the revoke, a few times: whichever lands first, once both settled no
      // link of the revoked machine is live anywhere.
      for (let round = 0; round < 4; round++) {
        const racer = await paired(cluster)
        const [linked] = await Promise.all([
          cluster.connectDaemon(MACHINE, racer).then(
            (open) => open,
            () => undefined,
          ),
          (async () => {
            // Every second round lets the hello start first.
            if (round % 2 === 1) await delay(5)
            await cluster.client(round % 2).machines.revoke.mutate({ id: racer.machineId })
          })(),
        ])
        if (linked) await closedWithin(linked, 10_000)
        await until(async () => {
          const state = await held(cluster, MACHINE, racer.machineId)
          return state.connections === 0 && !state.linked && state.revoked
        }, `round ${round}: the machine process holds no link of the revoked machine`)
        await expectApiHoldsNone(cluster, racer.machineId)
        expect(await revokedAt(cluster, engine, racer.machineId)).not.toBeNull()
      }
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n--- 0 ---\n${cluster.output(0)}\n--- 2 ---\n${cluster.output(2)}`,
        { cause: error },
      )
    } finally {
      await cluster.close()
    }
  }, 240_000)

  test(`${engine}: a transfer and a revoke of one machine at once, on two api processes`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: ROLES,
      wakeUpPollMs: 60_000,
    })
    try {
      const { memberId } = await cluster.addMember(0, { role: 'member', name: 'bea' })
      const outcomes: string[] = []
      for (let round = 0; round < 4; round++) {
        const { machineId } = await paired(cluster)
        // The transfer on one api process, the revoke on the other; they swap each round.
        const [transfer, revoke] = await Promise.all([
          cluster
            .client(round % 2)
            .machines.transferOwnership.mutate({ id: machineId, newOwnerUserId: memberId })
            .then(
              () => 'ok',
              (error: unknown) => refusalOf(error),
            ),
          cluster
            .client(1 - (round % 2))
            .machines.revoke.mutate({ id: machineId })
            .then(
              () => 'ok',
              (error: unknown) => refusalOf(error),
            ),
        ])
        outcomes.push(transfer)
        // The revoke is applied either way; the transfer is applied (it committed first) or
        // refused (it read the revoke's commit): one of the two named outcomes.
        expect(revoke).toBe('ok')
        if (transfer !== 'ok') expect(transfer).toContain(`unknown machine '${machineId}'`)
        expect(await revokedAt(cluster, engine, machineId)).not.toBeNull()
        expect(await audits(cluster, engine, 'machines.revoke', machineId)).toBe(1)
        expect(await audits(cluster, engine, 'machines.transferOwnership', machineId)).toBe(
          transfer === 'ok' ? 1 : 0,
        )
        // A second revoke of the revoked row returns without a change, on either process.
        await cluster.client(round % 2).machines.revoke.mutate({ id: machineId })
        expect(await audits(cluster, engine, 'machines.revoke', machineId)).toBe(1)
        await expectApiHoldsNone(cluster, machineId)
      }
      console.info(`[${engine}] transfer outcomes beside a revoke: ${JSON.stringify(outcomes)}`)
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n--- 0 ---\n${cluster.output(0)}\n--- 1 ---\n${cluster.output(1)}`,
        { cause: error },
      )
    } finally {
      await cluster.close()
    }
  }, 240_000)
  test(`${engine}: a supersede on an api process closes the old link; a transfer leaves it open`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: ROLES,
      wakeUpPollMs: 60_000,
    })
    try {
      // S3. A transfer ends no link: the machine keeps its key, only its custodian changes.
      const { memberId } = await cluster.addMember(0, { role: 'member', name: 'bea' })
      const kept = await paired(cluster)
      const keptSocket = await linked(cluster, kept)
      await cluster
        .client(0)
        .machines.transferOwnership.mutate({ id: kept.machineId, newOwnerUserId: memberId })
      await delay(500)
      expect(keptSocket.readyState).toBe(keptSocket.OPEN)
      expect(await held(cluster, MACHINE, kept.machineId)).toMatchObject({
        connections: 1,
        revoked: false,
      })

      // A supersede through the other api process closes the old machine's link within 3 s.
      const old = await paired(cluster)
      const replacement = await paired(cluster)
      const oldSocket = await linked(cluster, old)
      const started = performance.now()
      await cluster
        .client(1)
        .machines.supersede.mutate({ id: old.machineId, replacementId: replacement.machineId })
      await closedWithin(oldSocket, 10_000)
      const closedMs = performance.now() - started
      console.info(`[${engine}] supersede: link closed ${closedMs.toFixed(0)} ms after the request`)
      expect(closedMs).toBeLessThan(3_000)
      expect(await held(cluster, MACHINE, old.machineId)).toEqual({
        connections: 0,
        linked: false,
        revoked: true,
      })
      expect(await hello(cluster, old)).toContain('auth-failed')
      // The replacement links as before, and the transferred machine's link is still open.
      ;(await linked(cluster, replacement)).terminate()
      expect(keptSocket.readyState).toBe(keptSocket.OPEN)
      await expectApiHoldsNone(cluster, old.machineId)
      expect(await audits(cluster, engine, 'machines.supersede', old.machineId)).toBe(1)
      keptSocket.terminate()
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n--- 1 ---\n${cluster.output(1)}\n--- 2 ---\n${cluster.output(2)}`,
        { cause: error },
      )
    } finally {
      await cluster.close()
    }
  }, 240_000)

  test(`${engine}: a revoke written while the machine process is down refuses the reconnect`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: ROLES,
      wakeUpPollMs: 60_000,
    })
    try {
      // S4. Two machines linked on the machine process, which then stops: both links end.
      const revoked = await paired(cluster)
      const other = await paired(cluster)
      const revokedSocket = await linked(cluster, revoked)
      const otherSocket = await linked(cluster, other)
      const closes = Promise.all([
        closedWithin(revokedSocket, 30_000),
        closedWithin(otherSocket, 30_000),
      ])
      await cluster.stop(MACHINE)
      await closes

      // The revoke is served by an api process alone, with no machine process running.
      await cluster.client(0).machines.revoke.mutate({ id: revoked.machineId })
      expect(await revokedAt(cluster, engine, revoked.machineId)).not.toBeNull()
      expect(await audits(cluster, engine, 'machines.revoke', revoked.machineId)).toBe(1)
      await expectApiHoldsNone(cluster, revoked.machineId)

      // The machine process starts again from the rows: the revoked daemon's hello is refused,
      // the other machine links as before and stays linked.
      await cluster.start(MACHINE)
      expect(await hello(cluster, revoked)).toContain('auth-failed')
      const back = await linked(cluster, other)
      // The refusal reads the machine row: the restarted process holds no link of the revoked
      // machine and no memory of a revoke it never saw (its fence is only for a handshake
      // racing a revoke it does see).
      expect(await held(cluster, MACHINE, revoked.machineId)).toEqual({
        connections: 0,
        linked: false,
        revoked: false,
      })
      await delay(500)
      expect(back.readyState).toBe(back.OPEN)
      expect(await held(cluster, MACHINE, other.machineId)).toMatchObject({
        connections: 1,
        revoked: false,
      })
      // Both api processes show the revoke on their next read.
      for (const index of API) {
        const listed = await cluster.client(index).machines.list.query()
        expect(listed.find((machine) => machine.id === revoked.machineId)?.revokedAt).toEqual(
          expect.any(String),
        )
        expect(listed.find((machine) => machine.id === other.machineId)?.revokedAt ?? null).toBe(
          null,
        )
      }
      back.terminate()
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n--- 0 ---\n${cluster.output(0)}\n--- 2 ---\n${cluster.output(2)}`,
        { cause: error },
      )
    } finally {
      await cluster.close()
    }
  }, 240_000)
}
