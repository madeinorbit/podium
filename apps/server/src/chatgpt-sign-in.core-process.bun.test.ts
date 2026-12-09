/**
 * "Sign in with ChatGPT" across Core processes (POD-7999): the attempt is a database row, so an
 * attempt started through the command in process A is completed by the pasted address in process
 * B, its status is read in B, two completions at once have one winner (one code exchange with
 * OpenAI), an expired attempt is refused before any cleanup ran, an attempt started before a
 * restart completes after it, and an attempt whose completing process was killed reads as waiting
 * and then as interrupted. OpenAI is the fake of `fake-openai.ts`, served over HTTP to both
 * processes (`core-test-openai-api.ts`). On SQLite process B is a second writer of the file.
 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { CAP_OAUTH_LOOPBACK, type OauthLoopbackRequestMessage } from '@podium/protocol'
import postgres from 'postgres'
import WebSocket from 'ws'
import { INTERRUPTED_REASON } from './modules/credentials/chatgpt-plan/authorize'
import { FAKE_CLIENT_ID, fakeOpenAi } from './modules/credentials/chatgpt-plan/fake-openai'
import { OPENAI_AUTH_ISSUER } from './modules/credentials/chatgpt-plan/openai'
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
type Engine = 'sqlite' | 'pg'

/** One attempt as the person holds it: its id and the address their browser ended on. */
interface Attempt {
  readonly attemptId: string
  readonly nonce: string
  readonly state: string
  readonly pastedUrl: string
}

/** The fake OpenAI on a loopback port, for every Core of the cluster. */
function servedOpenAi() {
  const openai = fakeOpenAi()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const url = new URL(request.url)
      return await openai.fetch(`${OPENAI_AUTH_ISSUER}${url.pathname}`, {
        method: request.method,
        body: request.method === 'GET' ? undefined : await request.text(),
      })
    },
  })
  return { openai, origin: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) }
}

/** Run one statement beside the Cores. */
async function withDatabase<T>(
  cluster: Cluster,
  engine: Engine,
  run: { sqlite: (db: Database) => T; pg: (sql: postgres.Sql) => Promise<T> },
): Promise<T> {
  if (engine === 'sqlite') {
    const db = new Database(cluster.databaseLocation)
    try {
      db.run('PRAGMA busy_timeout = 5000')
      return run.sqlite(db)
    } finally {
      db.close()
    }
  }
  const sql = postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
  try {
    return await run.pg(sql)
  } finally {
    await sql.end()
  }
}

const savedAttempts = async (cluster: Cluster, engine: Engine) =>
  await withDatabase(cluster, engine, {
    sqlite: (db) =>
      db.query('SELECT * FROM chatgpt_sign_in_attempts').all() as Record<string, unknown>[],
    pg: async (sql) => [...(await sql`SELECT * FROM chatgpt_sign_in_attempts`)],
  })

/** How many ChatGPT plan credentials the database holds. */
const chatgptCredentials = async (cluster: Cluster, engine: Engine) =>
  await withDatabase(cluster, engine, {
    sqlite: (db) =>
      (
        db
          .query("SELECT count(*) AS n FROM credentials WHERE type = 'openai.chatgpt-plan'")
          .get() as { n: number }
      ).n,
    pg: async (sql) =>
      Number(
        (await sql`SELECT count(*) AS n FROM credentials WHERE type = 'openai.chatgpt-plan'`)[0]?.n,
      ),
  })

/** Move every saved attempt past its ten minutes, as the clock would. */
const expireAttempts = async (cluster: Cluster, engine: Engine) => {
  const past = Date.now() - 1
  await withDatabase(cluster, engine, {
    sqlite: (db) => db.run('UPDATE chatgpt_sign_in_attempts SET expires_at = ?', [past]),
    pg: async (sql) => await sql`UPDATE chatgpt_sign_in_attempts SET expires_at = ${past}`,
  })
}

/** Move a claim back past the two minutes after which a completing attempt is interrupted. */
const ageClaim = async (cluster: Cluster, engine: Engine, attemptId: string) => {
  const past = Date.now() - 2 * 60_000 - 1
  await withDatabase(cluster, engine, {
    sqlite: (db) =>
      db.run('UPDATE chatgpt_sign_in_attempts SET claimed_at = ? WHERE id = ?', [past, attemptId]),
    pg: async (sql) =>
      await sql`UPDATE chatgpt_sign_in_attempts SET claimed_at = ${past} WHERE id = ${attemptId}`,
  })
}

/** The messages of an error and its causes. */
function messageOf(error: unknown): string {
  const messages: string[] = []
  for (let at: unknown = error; at instanceof Error; at = at.cause) messages.push(at.message)
  return messages.join(' <- ')
}

/** Sign-in attempts as the subject: started through the command, completed by the paste. */
function signIns(
  cluster: Cluster,
  engine: Engine,
  openai: ReturnType<typeof fakeOpenAi>,
): SharedCodeSubject<Attempt> {
  return {
    async issue(index) {
      const started = await cluster.client(index).credentials.chatgptSignInStart.mutate({
        label: 'Two processes',
      })
      expect(started.via).toBe('paste')
      const url = new URL(started.authorizeUrl)
      const state = url.searchParams.get('state') ?? ''
      const pasted = new URL('http://127.0.0.1:1455/auth/callback')
      pasted.searchParams.set('code', 'FAKE-code-two-processes')
      pasted.searchParams.set('state', state)
      pasted.searchParams.set('client_id', FAKE_CLIENT_ID)
      return {
        attemptId: started.attemptId,
        nonce: url.searchParams.get('nonce') ?? '',
        state,
        pastedUrl: pasted.toString(),
      }
    },
    async redeem(index, attempt): Promise<SharedCodeOutcome> {
      openai.state.nonce = attempt.nonce
      try {
        const outcome = await cluster.client(index).credentials.chatgptSignInComplete.mutate({
          attemptId: attempt.attemptId,
          pastedUrl: attempt.pastedUrl,
        })
        return outcome.state === 'signed-in'
          ? { accepted: true }
          : { refused: `ended ${outcome.state}: ${'reason' in outcome ? outcome.reason : ''}` }
      } catch (error) {
        return { refused: messageOf(error) }
      }
    },
    expire: async () => await expireAttempts(cluster, engine),
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a ChatGPT sign-in started in one process completes in another, once', async (engine) => {
  const api = servedOpenAi()
  const env = { PODIUM_DEVELOPMENT: '1', PODIUM_CORE_TEST_OPENAI_API: api.origin }
  const cluster = await startCoreTestCluster(engine, { env: { 0: env, 1: env } })
  try {
    const subject = signIns(cluster, engine, api.openai)
    const status = async (index: number, attemptId: string) =>
      await cluster.client(index).credentials.chatgptSignInStatus.query({ attemptId })

    // 1 and 2. Started in A; its status read in B; completed by the paste in B; then single use.
    const started = await subject.issue(0)
    expect(await status(1, started.attemptId)).toEqual({ state: 'waiting' })
    // The row holds neither the state nor the nonce.
    const saved = JSON.stringify(await savedAttempts(cluster, engine))
    expect(saved).toContain(started.attemptId)
    expect(saved).not.toContain(started.state)
    expect(saved).not.toContain(started.nonce)
    expect(await subject.redeem(1, started)).toEqual({ accepted: true })
    expect(await status(1, started.attemptId)).toMatchObject({ state: 'signed-in' })
    expect(await status(0, started.attemptId)).toMatchObject({ state: 'signed-in' })
    expect(await chatgptCredentials(cluster, engine)).toBe(1)
    const { refusals } = await issueInARedeemInB(subject)
    for (const refusal of refusals) expect(refusal).toContain('This sign-in was completed already.')
    // A done attempt keeps no sealed value.
    for (const row of await savedAttempts(cluster, engine)) {
      expect(row).toMatchObject({ phase: 'done', sealed_ciphertext: null, sealed_nonce: null })
    }

    // 3. Two completions at the same moment, one through each process: one code exchange.
    const exchanged = api.openai.state.tokenForms.length
    const { refusal } = await twoRedeemsAtOnce(subject)
    expect(refusal).toContain('This sign-in was completed already.')
    expect(api.openai.state.tokenForms.length - exchanged).toBe(1)

    // 4. Past its ten minutes, before the expiry job ran: refused, and status says so.
    const expired = await subject.issue(0)
    await expireAttempts(cluster, engine)
    expect(await subject.redeem(1, expired)).toEqual({
      refused: expect.stringContaining('more than ten minutes ago'),
    })
    expect(await status(1, expired.attemptId)).toMatchObject({ state: 'failed' })
    expect((await expiredIsRefused(subject)).refusal).toContain('more than ten minutes ago')

    // 5. Started before a restart of both processes, completed by a paste after it.
    await survivesRestart(cluster, subject)

    // 8. The completing process dies after its claim: B reads waiting, then interrupted.
    const orphan = await subject.issue(0)
    api.openai.state.nonce = orphan.nonce
    api.openai.state.beforeTokenAnswer = () => new Promise<void>(() => {})
    const forms = api.openai.state.tokenForms.length
    const dying = cluster
      .client(0)
      .credentials.chatgptSignInComplete.mutate({
        attemptId: orphan.attemptId,
        pastedUrl: orphan.pastedUrl,
      })
      .catch(() => undefined)
    while (api.openai.state.tokenForms.length === forms) await Bun.sleep(25)
    await cluster.kill(0)
    await dying
    api.openai.state.beforeTokenAnswer = undefined
    expect(await status(1, orphan.attemptId)).toEqual({ state: 'waiting' })
    await ageClaim(cluster, engine, orphan.attemptId)
    expect(await status(1, orphan.attemptId)).toEqual({
      state: 'failed',
      reason: INTERRUPTED_REASON,
    })
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- A ---\n${cluster.output(0)}\n--- B ---\n${cluster.output(1)}`,
      { cause: error },
    )
  } finally {
    await cluster.close()
    api.close()
  }
}, 240_000)

/** Wait for the return to finish, or for a cancel frame to arrive, with a bounded failure. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a machine return finds its sign-in after moving processes and restarting', async (engine) => {
  const api = servedOpenAi()
  const env = { PODIUM_DEVELOPMENT: '1', PODIUM_CORE_TEST_OPENAI_API: api.origin }
  const cluster = await startCoreTestCluster(engine, { env: { 0: env, 1: env } })
  let socket: WebSocket | undefined
  try {
    const daemon = await cluster.enrollDaemon(0)
    const requests: OauthLoopbackRequestMessage[] = []
    const cancels: string[] = []
    const move = async (index: number) => {
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) })
        socket.terminate()
        await closed
      }
      socket = await cluster.connectDaemon(index, daemon, [CAP_OAUTH_LOOPBACK])
      const connected = socket
      connected.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (frame.type === 'oauthLoopbackRequest') {
          requests.push(frame)
          connected.send(
            JSON.stringify({
              type: 'oauthLoopbackResult',
              requestId: frame.requestId,
              listening: true,
            }),
          )
        } else if (frame.type === 'oauthLoopbackCancel') {
          cancels.push(frame.requestId)
        }
      })
    }
    const status = async (index: number, attemptId: string) =>
      await cluster.client(index).credentials.chatgptSignInStatus.query({ attemptId })
    const sendReturn = (attempt: Attempt & { listenerId: string }) => {
      api.openai.state.nonce = attempt.nonce
      socket?.send(
        JSON.stringify({
          type: 'oauthLoopbackCallback',
          requestId: attempt.listenerId,
          code: 'FAKE-machine-code',
          state: attempt.state,
          clientId: FAKE_CLIENT_ID,
        }),
      )
    }
    const subject: SharedCodeSubject<Attempt & { listenerId: string }> = {
      async issue(index) {
        await move(index)
        const started = await cluster
          .client(index)
          .credentials.chatgptSignInStart.mutate({ machineId: daemon.machineId })
        expect(started.via).toBe('machine')
        const url = new URL(started.authorizeUrl)
        const state = url.searchParams.get('state') ?? ''
        const request = requests.find((request) => request.state === state)
        expect(request).toBeDefined()
        const listenerId = request?.requestId ?? ''
        expect(
          (await savedAttempts(cluster, engine)).find((row) => row.id === started.attemptId),
        ).toMatchObject({
          listener_machine_id: daemon.machineId,
          listener_id: listenerId,
          phase: 'waiting',
        })
        const pasted = new URL('http://127.0.0.1:1455/auth/callback')
        pasted.searchParams.set('state', state)
        pasted.searchParams.set('code', 'FAKE-paste-code')
        pasted.searchParams.set('client_id', FAKE_CLIENT_ID)
        return {
          attemptId: started.attemptId,
          nonce: url.searchParams.get('nonce') ?? '',
          state,
          pastedUrl: pasted.toString(),
          listenerId,
        }
      },
      async redeem(index, attempt) {
        await move(index)
        sendReturn(attempt)
        await until(
          async () => (await status(index, attempt.attemptId)).state !== 'waiting',
          'the relayed sign-in outcome',
        )
        const outcome = await status(index, attempt.attemptId)
        return outcome.state === 'signed-in'
          ? { accepted: true }
          : { refused: JSON.stringify(outcome) }
      },
      expire: async () => await expireAttempts(cluster, engine),
    }

    // A owns the listening request, B holds the machine link when its return arrives.
    const first = await subject.issue(0)
    expect(await subject.redeem(1, first)).toEqual({ accepted: true })
    expect(await status(0, first.attemptId)).toMatchObject({ state: 'signed-in' })
    expect(api.openai.state.tokenForms).toHaveLength(1)

    // The listener identity remains in the row when both server processes stop and restart.
    await survivesRestart(cluster, subject)
    expect(api.openai.state.tokenForms).toHaveLength(2)

    // A paste in B sends the cancel even though B never issued this listening request.
    const pasted = await subject.issue(0)
    await move(1)
    api.openai.state.nonce = pasted.nonce
    expect(
      await cluster.client(1).credentials.chatgptSignInComplete.mutate({
        attemptId: pasted.attemptId,
        pastedUrl: pasted.pastedUrl,
      }),
    ).toMatchObject({ state: 'signed-in' })
    await until(() => cancels.includes(pasted.listenerId), 'the saved listener cancel')

    // A's paste and B's machine frame compete for the same claim: one code exchange.
    const racing = await subject.issue(0)
    await move(1)
    api.openai.state.nonce = racing.nonce
    const exchanged = api.openai.state.tokenForms.length
    const paste = cluster
      .client(0)
      .credentials.chatgptSignInComplete.mutate({
        attemptId: racing.attemptId,
        pastedUrl: racing.pastedUrl,
      })
      .catch((error: unknown) => ({ refused: messageOf(error) }))
    sendReturn(racing)
    const pasteOutcome = await paste
    if ('refused' in pasteOutcome)
      expect(pasteOutcome.refused).toContain('This sign-in was completed already.')
    await until(
      async () => (await status(1, racing.attemptId)).state !== 'waiting',
      'the racing sign-in outcome',
    )
    expect(await status(1, racing.attemptId)).toMatchObject({ state: 'signed-in' })
    expect(api.openai.state.tokenForms.length - exchanged).toBe(1)
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- A ---\n${cluster.output(0)}\n--- B ---\n${cluster.output(1)}`,
      { cause: error },
    )
  } finally {
    socket?.terminate()
    await cluster.close()
    api.close()
  }
}, 240_000)
