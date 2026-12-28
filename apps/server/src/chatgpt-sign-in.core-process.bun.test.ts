/**
 * "Sign in with ChatGPT" across Core processes (POD-7999): the attempt is a database row, so an
 * attempt started through the command in process A is completed by the pasted address in process
 * B, its status is read in B, two completions at once have one winner (one code exchange with
 * OpenAI), an expired attempt is refused before any cleanup ran, an attempt started before a
 * restart completes after it, and an attempt whose completing process was killed reads as waiting
 * and then as interrupted. OpenAI is the fake of `fake-openai.ts`, served over HTTP to both
 * processes (`core-test-openai-api.ts`). On SQLite process B is a second writer of the file.
 *
 * A machine that listens (POD-8189): an api-only process starts the attempt with its
 * `chatgpt.listen` command; the machine process hands it over and applies the relayed return.
 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import postgres from 'postgres'
import type WebSocket from 'ws'
import { INTERRUPTED_REASON } from './modules/credentials/chatgpt-plan/authorize'
import { FAKE_CLIENT_ID, fakeOpenAi } from './modules/credentials/chatgpt-plan/fake-openai'
import { OPENAI_AUTH_ISSUER } from './modules/credentials/chatgpt-plan/openai'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory } from './test-support/machine-reports'
import {
  expiredIsRefused,
  issueInARedeemInB,
  type SharedCodeOutcome,
  type SharedCodeSubject,
  survivesRestart,
  twoRedeemsAtOnce,
} from './test-support/shared-code-scenarios'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_REPORTS_V1]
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
    sqlite: (db) => void db.run('UPDATE chatgpt_sign_in_attempts SET expires_at = ?', [past]),
    pg: async (sql) => void (await sql`UPDATE chatgpt_sign_in_attempts SET expires_at = ${past}`),
  })
}

/** Move a claim back past the two minutes after which a completing attempt is interrupted. */
const ageClaim = async (cluster: Cluster, engine: Engine, attemptId: string) => {
  const past = Date.now() - 2 * 60_000 - 1
  await withDatabase(cluster, engine, {
    sqlite: (db) =>
      void db.run('UPDATE chatgpt_sign_in_attempts SET claimed_at = ? WHERE id = ?', [
        past,
        attemptId,
      ]),
    pg: async (sql) =>
      void (await sql`UPDATE chatgpt_sign_in_attempts SET claimed_at = ${past} WHERE id = ${attemptId}`),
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

/** Wait for `check`, with a bounded failure. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** Every row of the machine command table, as text. */
const commandRows = async (cluster: Cluster, engine: Engine) =>
  JSON.stringify(
    await withDatabase(cluster, engine, {
      sqlite: (db) => db.query('SELECT * FROM machine_commands').all(),
      pg: async (sql) => [...(await sql`SELECT * FROM machine_commands`)],
    }),
  )

/** The state of one machine command, as stored. */
const commandState = async (cluster: Cluster, engine: Engine, id: string) =>
  await withDatabase(cluster, engine, {
    sqlite: (db) =>
      (db.query('SELECT state FROM machine_commands WHERE id = ?').get(id) as { state: string })
        ?.state,
    pg: async (sql) => (await sql`SELECT state FROM machine_commands WHERE id = ${id}`)[0]?.state,
  })

/** Bring a waiting command's start-by and its expiry job forward to now, as the clock would. */
const startByPassed = async (cluster: Cluster, engine: Engine, id: string) => {
  const past = Date.now() - 1
  await withDatabase(cluster, engine, {
    sqlite: (db) => {
      db.run('UPDATE machine_commands SET start_by = ? WHERE id = ?', [past, id])
      db.run("UPDATE jobs SET due_at = ? WHERE kind = 'machine-commands.expire'", [past])
    },
    pg: async (sql) => {
      await sql`UPDATE machine_commands SET start_by = ${past} WHERE id = ${id}`
      await sql`UPDATE jobs SET due_at = ${past} WHERE kind = 'machine-commands.expire'`
    },
  })
}

/** The test's daemon on a raw socket: the frames the server sent it, and a way to answer. */
function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  return {
    frames,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = frames.find(matches)
        if (found) return found
        await Bun.sleep(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

const listenFor =
  (id: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' && frame.kind === 'chatgpt.listen' && frame.id === id

const ackFor = (commandId: string) => (frame: ControlMessage) =>
  frame.type === 'oauthLoopbackCallbackAck' && frame.commandId === commandId

/**
 * POD-8189 ACCEPTANCE 1, 2, 3, 6 AND 7. An api-only process starts the sign-in: the attempt and
 * its `chatgpt.listen` in one transaction, no daemon link anywhere in it. The machine process
 * hands the command to the daemon (the test, on a raw socket), applies the relayed return and
 * acknowledges it; the status read through the api process answers the outcome.
 */
test.each([
  'sqlite',
  'pg',
] as const)('%s: a machine listens for a sign-in an api process started; the machine process applies its return', async (engine) => {
  const api = servedOpenAi()
  const env = { PODIUM_DEVELOPMENT: '1', PODIUM_CORE_TEST_OPENAI_API: api.origin }
  const cluster = await startCoreTestCluster(engine, {
    env: { 0: env, 1: env },
    // The worker's jobs run in the machine process here: the listener's expiry among them.
    roles: { 0: 'api', 1: 'machine,worker' },
    backgroundWorker: { 1: 'inline' },
    jobPollMs: 200,
  })
  const API = 0
  const MACHINE = 1
  let socket: WebSocket | undefined
  try {
    const { code } = (await cluster.session(MACHINE, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(MACHINE, code)
    const databaseId = `database-${daemon.machineId}`
    const reports = daemonReportHistory(databaseId)
    // What the daemon holds of its commands: their epoch and the last one it took.
    let epoch = 0
    let mark = 0
    const connect = async () => {
      socket = await cluster.connectDaemon(MACHINE, daemon, CAPS)
      const next = daemonOn(socket)
      await reports.attach(next)
      next.send({ type: 'machineCommandsReceived', databaseId, epoch, mark })
      return next
    }
    /** The daemon took `command`: it says so, as its runner does. */
    const took = (command: MachineCommandMessage) => {
      epoch = command.epoch
      mark = command.seq
      link.send({ type: 'machineCommandsReceived', databaseId, epoch, mark })
    }
    const status = async (attemptId: string) =>
      await cluster.client(API).credentials.chatgptSignInStatus.query({ attemptId })
    const start = async () => {
      const started = await cluster
        .client(API)
        .credentials.chatgptSignInStart.mutate({ machineId: daemon.machineId })
      expect(started.via).toBe('machine')
      const url = new URL(started.authorizeUrl)
      return {
        attemptId: started.attemptId,
        commandId: `chatgpt-listen:${started.attemptId}`,
        state: url.searchParams.get('state') ?? '',
        nonce: url.searchParams.get('nonce') ?? '',
      }
    }
    const pasteOf = (state: string) => {
      const pasted = new URL('http://127.0.0.1:1455/auth/callback')
      pasted.searchParams.set('state', state)
      pasted.searchParams.set('code', 'FAKE-paste-code')
      pasted.searchParams.set('client_id', FAKE_CLIENT_ID)
      return pasted.toString()
    }
    let link = await connect()

    // 1. Started through the api process; handed over by the machine process.
    const first = await start()
    const command = await link.waitFor(listenFor(first.commandId))
    expect(command.body).toEqual({
      attemptId: first.attemptId,
      port: 1455,
      stateHash: sha256(first.state),
      notAfter: expect.any(Number),
    })
    took(command)
    await reports.send([{ kind: 'machineCommandStarted', body: { epoch, id: first.commandId } }])
    expect(await status(first.attemptId)).toEqual({ state: 'waiting' })
    // 2. No row of the command table holds the state or a code.
    const rows = await commandRows(cluster, engine)
    expect(rows).toContain(sha256(first.state))
    expect(rows).not.toContain(first.state)
    expect(rows).not.toContain('FAKE-')

    // The browser returns to the machine: relayed, applied by the machine process, acknowledged.
    api.openai.state.nonce = first.nonce
    const ret: DaemonMessage = {
      type: 'oauthLoopbackCallback',
      commandId: first.commandId,
      code: 'FAKE-machine-code',
      state: first.state,
      clientId: FAKE_CLIENT_ID,
    }
    link.send(ret)
    await link.waitFor((frame): frame is ControlMessage => ackFor(first.commandId)(frame))
    expect(await status(first.attemptId)).toMatchObject({ state: 'signed-in' })
    expect(api.openai.state.tokenForms).toHaveLength(1)

    // 6. The link drops before the machine saw the acknowledgement; it sends the return again
    // after its reconnect: acknowledged once more, completed once.
    socket?.terminate()
    link = await connect()
    link.send(ret)
    await link.waitFor((frame): frame is ControlMessage => ackFor(first.commandId)(frame))
    expect(api.openai.state.tokenForms).toHaveLength(1)
    await reports.send([
      {
        kind: 'machineCommandResult',
        body: { epoch, id: first.commandId, state: 'succeeded', result: { relayed: true } },
      },
    ])
    await until(
      async () => (await commandState(cluster, engine, first.commandId)) === 'succeeded',
      'the listener ended succeeded',
    )
    expect(await commandRows(cluster, engine)).not.toContain('FAKE-')

    // 7. A paste through the api process while the machine listens: completed, and the machine
    // process asks the daemon to close the listener.
    const pasted = await start()
    const pastedCommand = await link.waitFor(listenFor(pasted.commandId))
    took(pastedCommand)
    api.openai.state.nonce = pasted.nonce
    expect(
      await cluster.client(API).credentials.chatgptSignInComplete.mutate({
        attemptId: pasted.attemptId,
        pastedUrl: pasteOf(pasted.state),
      }),
    ).toMatchObject({ state: 'signed-in' })
    await link.waitFor(
      (frame): frame is ControlMessage =>
        frame.type === 'machineCommandCancel' && frame.id === pasted.commandId,
    )

    // 3. The machine is not connected: the command waits, expires through the worker's job, the
    // status names the machine, and a paste completes.
    socket?.terminate()
    const offline = await start()
    expect(await status(offline.attemptId)).toEqual({ state: 'waiting' })
    await startByPassed(cluster, engine, offline.commandId)
    await until(
      async () => (await commandState(cluster, engine, offline.commandId)) === 'expired',
      'the listener expired',
    )
    const notice = await status(offline.attemptId)
    expect(notice).toMatchObject({ state: 'waiting' })
    expect('notice' in notice ? notice.notice : '').toMatch(
      /is not connected; paste the address the browser shows\.$/,
    )
    api.openai.state.nonce = offline.nonce
    expect(
      await cluster.client(API).credentials.chatgptSignInComplete.mutate({
        attemptId: offline.attemptId,
        pastedUrl: pasteOf(offline.state),
      }),
    ).toMatchObject({ state: 'signed-in' })
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- api ---\n${cluster.output(0)}\n--- machine ---\n${cluster.output(1)}`,
      { cause: error },
    )
  } finally {
    socket?.terminate()
    await cluster.close()
    api.close()
  }
}, 240_000)
