/**
 * Machine pairing codes across Core processes (POD-7998): the code is a database row, so a code
 * minted through the fleet command in process A pairs a machine whose daemon dials process B,
 * exactly once; two pairings with one code at the same moment have one winner; an expired code
 * is refused before any cleanup ran; and a code minted before a restart pairs after it. On
 * SQLite process B is a second writer of the file (POD-7704). The daemon is played by the test
 * on a raw socket.
 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import postgres from 'postgres'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import {
  expiredIsRefused,
  issueInARedeemInB,
  type SharedCodeOutcome,
  type SharedCodeSubject,
  survivesRestart,
  twoRedeemsAtOnce,
} from './test-support/shared-code-scenarios'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

/** The innermost message of an error and its causes: the handshake's refusal. */
function refusalOf(error: unknown): string {
  const messages: string[] = []
  for (let at: unknown = error; at instanceof Error; at = at.cause) messages.push(at.message)
  return messages.join(' <- ')
}

/** Every saved pairing code of the cluster's database, read beside the Cores. */
async function savedCodes(
  cluster: Cluster,
  engine: 'sqlite' | 'pg',
): Promise<Record<string, unknown>[]> {
  if (engine === 'sqlite') {
    const db = new Database(cluster.databaseLocation, { readonly: true })
    try {
      return db.query('SELECT * FROM machine_pairing_codes').all() as Record<string, unknown>[]
    } finally {
      db.close()
    }
  }
  const sql = postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
  try {
    return [...(await sql`SELECT * FROM machine_pairing_codes`)]
  } finally {
    await sql.end()
  }
}

/** Move every saved code past its expiry, as ten minutes passing would. */
async function expireCodes(cluster: Cluster, engine: 'sqlite' | 'pg'): Promise<void> {
  const past = Date.now() - 1
  if (engine === 'sqlite') {
    const db = new Database(cluster.databaseLocation)
    try {
      db.run('PRAGMA busy_timeout = 5000')
      db.run('UPDATE machine_pairing_codes SET expires_at = ?', [past])
    } finally {
      db.close()
    }
    return
  }
  const sql = postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
  try {
    await sql`UPDATE machine_pairing_codes SET expires_at = ${past}`
  } finally {
    await sql.end()
  }
}

/** Pairing codes as the subject: minted through the fleet command, redeemed by a daemon's pair. */
function pairingCodes(cluster: Cluster, engine: 'sqlite' | 'pg'): SharedCodeSubject<string> {
  return {
    async issue(index) {
      const { code } = await cluster.client(index).machines.pairingCode.mutate({
        podiumManaged: false,
      })
      return code
    },
    async redeem(index, code): Promise<SharedCodeOutcome> {
      try {
        const daemon = await cluster.pairDaemon(index, code)
        // The machine is enrolled: it reconnects with its key, through the other process too.
        const socket = await cluster.connectDaemon(1 - index, daemon)
        socket.terminate()
        return { accepted: true }
      } catch (error) {
        return { refused: refusalOf(error) }
      }
    },
    expire: async () => await expireCodes(cluster, engine),
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a pairing code minted in one process pairs a machine in another, once', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const subject = pairingCodes(cluster, engine)

    // 1. Minted through the fleet command in A, paired against B; then single use in both.
    const { code, refusals } = await issueInARedeemInB(subject)
    for (const refusal of refusals) expect(refusal).toContain('invalid or expired code')
    // The redeem deleted the row; the database never held the code itself.
    expect(await savedCodes(cluster, engine)).toEqual([])

    // A saved code holds only its hash.
    const pending = await subject.issue(0)
    const rows = await savedCodes(cluster, engine)
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain(pending)
    expect(JSON.stringify(rows)).not.toContain(code)
    expect(await subject.redeem(1, pending)).toEqual({ accepted: true })

    // 2. Two pairings with one code at the same moment, one through each process.
    const { refusal } = await twoRedeemsAtOnce(subject)
    expect(refusal).toContain('invalid or expired code')

    // 3. Past its ten minutes, before the expiry job ran: refused.
    expect((await expiredIsRefused(subject)).refusal).toContain('invalid or expired code')
    // The refusal wrote nothing: an expired code is refused when the socket is admitted, a
    // read-only check before any workspace loads (POD-8102); the expiry job removes the row.
    expect(await savedCodes(cluster, engine)).toHaveLength(1)

    // 4. Minted before a restart of both processes, paired after it.
    await survivesRestart(cluster, subject)
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- A ---\n${cluster.output(0)}\n--- B ---\n${cluster.output(1)}`,
      { cause: error },
    )
  } finally {
    await cluster.close()
  }
}, 180_000)
