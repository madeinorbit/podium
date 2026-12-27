/**
 * ONE SYNC PROCESS, ANY WORKSPACE OF ITS DATABASE (POD-7766, acceptance 9). Two workspaces in one
 * database (SQLite and Postgres); a writing store in this process provisions both, adds an administrator to
 * each and writes their records; a Sync process started here (`startSyncProcess`, read only)
 * serves a `/feed` socket of each. A change in one workspace reaches only that workspace's socket,
 * and a workspace's composition is gone after its last socket closed.
 *
 * In-process rather than in the Core cluster: a cluster Core loads the database's one workspace.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { IdentityCore, WorkspaceIdentity } from '@podium/identity'
import {
  asMachineId,
  asSessionId,
  asUserId,
  asWorkspaceId,
  mintDeviceId,
  SESSION_INTERRUPT_KIND,
  type WorkspaceId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import WebSocket from 'ws'
import { MemberAccessFollower } from './gateway/member-access-follower'
import { type IdentitySeamDeps, openServerIdentity } from './identity/server-identity'
import { effectPublication } from './modules/effects/published-input'
import type { ServerErrorReport } from './plugins'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { StoreDatabase } from './store'
import { probeStatements } from './store/executor/statement-probe'
import { type SyncProcessHandle, SyncWorkspace, startSyncProcess } from './sync-process'
import { openFeedClient } from './test-support/core-test-cluster'
import { liveDial } from './test-support/live-dial'
import { operatorFetch } from './test-support/many-workspaces/operator-fetch'
import { bunPgTestDatabase } from './test-support/pg-test-host'
import {
  type TestRecordWritingStores,
  testRecordWritingStores,
} from './test-support/record-writing-stores'
import { seedSessionRow } from './test-support/session-row-seed'
import { cookieOf, memberResolution, stubMemberOfRequest } from './test-support/test-identity'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

describe.each(['sqlite', 'pg'] as const)('workspace host in Sync (%s)', (engine) => {
  const ALPHA = asWorkspaceId('ws-sync-alpha')
  const BETA = asWorkspaceId('ws-sync-beta')
  const MACHINE = asMachineId('machine-sync-workspaces')

  let stateDir: string
  let database: Awaited<ReturnType<typeof bunPgTestDatabase>>
  let writer: StoreDatabase
  /** The writer's stores with their ledgers composed: a write drains its capture rows into the log. */
  let stores: TestRecordWritingStores
  let sync: SyncProcessHandle
  const cookies = new Map<WorkspaceId, string>()
  const priorOperatorTokens = process.env.PODIUM_OPERATOR_TOKENS
  const operatorToken = 'sync-test-operator-token-with-32-characters'
  const priorStateDir = process.env.PODIUM_STATE_DIR
  const priorVaultKeyFile = process.env.PODIUM_VAULT_KEY_FILE
  const errors: ServerErrorReport[] = []

  /** Name the setup step that failed: a Postgres error carries no frame of this file. */
  async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      throw new Error(`setup failed at ${name}: ${String(error)}`, { cause: error })
    }
  }

  beforeAll(async () => {
    process.env.PODIUM_OPERATOR_TOKENS = JSON.stringify({ test_operator: operatorToken })
    stateDir = mkdtempSync(join(tmpdir(), 'podium-sync-workspaces-'))
    process.env.PODIUM_STATE_DIR = stateDir
    // This file's own vault key, as its own state folder: the writer seals the install secrets
    // here before the run's per-file key would change under it at the first test (POD-8454).
    process.env.PODIUM_VAULT_KEY_FILE = join(stateDir, 'vault.key')
    writeFileSync(process.env.PODIUM_VAULT_KEY_FILE, `${randomBytes(32).toString('base64')}\n`, {
      mode: 0o600,
    })
    database =
      engine === 'pg'
        ? await bunPgTestDatabase()
        : { url: join(stateDir, 'server.db'), drop: async () => {} }
    // The change log attaches when the session writers compose (`recordWritingStores`), after
    // the setup's member writes, whose capture rows are then dropped at their commit.
    writer = await step('open the writer', async () =>
      StoreDatabase.open(database.url, null, {
        bootWorkspace: ALPHA,
        changeCapture: 'whenLogAttaches',
      }),
    )
    stores = testRecordWritingStores(writer, {
      effectExecutors: effectPublication([SESSION_INTERRUPT_KIND]),
      now: Date.now,
    })
    for (const workspaceId of [ALPHA, BETA]) {
      await step(
        `provision ${workspaceId}`,
        async () => await writer.provisionWorkspace(workspaceId),
      )
      // Before the change log attaches: a member write's capture rows are dropped at its commit
      // (`pg-capture-detached.ts`). Only a serving process wires a member write to the log
      // (`relay.ts`), and this test needs only the session writes in it.
      const store = await writer.workspace(workspaceId)
      const identity = await step(
        `identity ${workspaceId}`,
        async () => await openServerIdentity(store, { workspaceId }),
      )
      const email = `owner-${workspaceId}@example.com`
      const adopted = await step(
        `adopt ${workspaceId}`,
        async () =>
          await identity.workspace.memberships.adopt({
            by: 'setup',
            role: 'admin',
            status: 'active',
            account: { kind: 'new', name: `Owner ${workspaceId}`, email },
          }),
      )
      if (!adopted.account) throw new Error(`${workspaceId}'s administrator has no account`)
      const issued = await step(
        `sign in ${workspaceId}`,
        async () =>
          await identity.workspace.core.deviceSignIns.create(
            adopted.account.id,
            { kind: 'browser' },
            'cookie',
            { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
          ),
      )
      cookies.set(workspaceId, cookieOf(issued))
    }
    for (const workspaceId of [ALPHA, BETA]) {
      await step(`compose ${workspaceId}`, async () => await stores.store(workspaceId))
    }
    sync = await startSyncProcess({
      onServerError(report) {
        errors.push(report)
      },
      location: database.url,
      mode: 'hosted',
      identityWithoutSeamForTests: true,
      port: 0,
      host: '127.0.0.1',
      trustedProxyHops: 1,
      // The test is the router: its x-forwarded-for names each caller (POD-8093).
      routerAddresses: ['127.0.0.1'],
      hostMachine: null,
    })
  }, 120_000)

  afterAll(async () => {
    await sync?.close()
    await stores?.close()
    await writer?.close()
    await database?.drop()
    if (priorOperatorTokens === undefined) delete process.env.PODIUM_OPERATOR_TOKENS
    else process.env.PODIUM_OPERATOR_TOKENS = priorOperatorTokens
    if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = priorStateDir
    if (priorVaultKeyFile === undefined) delete process.env.PODIUM_VAULT_KEY_FILE
    else process.env.PODIUM_VAULT_KEY_FILE = priorVaultKeyFile
    rmSync(stateDir, { recursive: true, force: true })
  }, 60_000)

  const feedOf = async (workspaceId: WorkspaceId) =>
    await openFeedClient(`ws://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
      'x-forwarded-proto': 'https',
      [WORKSPACE_ID_HEADER]: workspaceId,
      cookie: cookies.get(workspaceId) as string,
    })

  async function writeSession(
    workspaceId: WorkspaceId,
    id?: string,
    title = 'Sync process workspace test',
  ): Promise<string> {
    const store = await stores.store(workspaceId)
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error(`${workspaceId} has no administrator`)
    const sessionId = id ?? `sess-${workspaceId}-${mintDeviceId('sw_')}`
    await seedSessionRow(store, fixtureWriteScope(), {
      id: asSessionId(sessionId),
      ownerUserId: asUserId(owner.id),
      agentKind: 'claude-code',
      cwd: '/sync-workspaces',
      title,
      name: null,
      originKind: 'spawn',
      conversationId: null,
      resumeKind: null,
      resumeValue: null,
      status: 'exited',
      exitCode: null,
      durableLabel: `podium-${sessionId}`,
      createdAt: '2026-12-03T00:00:00.000Z',
      lastActiveAt: '2026-12-03T00:00:00.000Z',
      lastResumedAt: null,
      archived: false,
      workState: null,
      machineId: MACHINE,
    })
    return sessionId
  }

  const status = () =>
    sync.status() as unknown as { compositions: number; sockets: number; role: string }

  async function until(what: string, done: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!done()) {
      if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
      await delay(20)
    }
  }

  test('anonymous version and unauthorized diagnostic probes execute no statements', async () => {
    // No feed followers are running in this window; count only the probe's own work.
    for (const [path, token, status] of [
      ['/version', undefined, 200],
      ['/version', undefined, 200],
      ['/operator/version', undefined, 401],
      ['/operator/version', 'wrong', 401],
    ] as const) {
      const statements: string[] = []
      const detach = probeStatements(sync.database, (observation) =>
        statements.push(observation.key),
      )
      try {
        // From outside the front's address: the front itself gets 404 for these paths.
        const response = await operatorFetch(`http://127.0.0.1:${sync.port}${path}`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        })
        expect(response.status).toBe(status)
        const body = await response.json()
        for (const field of [
          'process',
          'runtime',
          'components',
          'sockets',
          'compositions',
          'tails',
        ])
          expect(body).not.toHaveProperty(field)
        if (status === 200) {
          expect(typeof body.wireVersion).toBe('number')
          expect(typeof body.wireSchemaDigest).toBe('string')
          expect(typeof body.appVersion).toBe('string')
        }
      } finally {
        detach()
      }
      expect(statements).toEqual([])
    }
  })

  test('one sync process serves two workspaces of one database, each socket only its own changes', async () => {
    const alpha = await feedOf(ALPHA)
    const secondAlpha = await feedOf(ALPHA)
    const beta = await feedOf(BETA)
    const startStores = sync.database.workspaceDiagnostics.stores - 2
    const releases = spyOn(sync.database, 'releaseWorkspace')
    await alpha.frame('feedResume')
    await beta.frame('feedResume')
    expect(status().compositions).toBe(2)
    // Loaded workspaces still do not make an anonymous probe sample their command queues.
    // Feed followers may read concurrently, so those unrelated statements are not counted here.
    expect(Object.keys(sync.status().tails).sort()).toEqual([ALPHA, BETA].sort())
    const commandAge = spyOn(sync.database, 'runtimeCommandAge')
    const diagnosticsUrl = `http://127.0.0.1:${sync.port}/operator/version`
    try {
      for (let request = 0; request < 2; request++) {
        const response = await fetch(`http://127.0.0.1:${sync.port}/version`)
        expect(response.status).toBe(200)
        const body = await response.json()
        for (const field of [
          'process',
          'runtime',
          'components',
          'sockets',
          'compositions',
          'tails',
        ])
          expect(body).not.toHaveProperty(field)
      }
      // The front's address is refused before the token is read, the right token too.
      const fromFront = await fetch(diagnosticsUrl, {
        headers: { authorization: `Bearer ${operatorToken}` },
      })
      expect(fromFront.status).toBe(404)
      await fromFront.text()
      for (const token of [undefined, 'wrong']) {
        const response = await operatorFetch(diagnosticsUrl, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        })
        expect(response.status).toBe(401)
        await response.text()
      }
      expect(commandAge).not.toHaveBeenCalled()
    } finally {
      commandAge.mockRestore()
    }
    const version = await operatorFetch(diagnosticsUrl, {
      headers: { authorization: `Bearer ${operatorToken}` },
    })
    expect(version.status).toBe(200)
    expect(version.headers.get('cache-control')).toBe('no-store')
    const versionBody = await version.text()
    expect(JSON.parse(versionBody)).toMatchObject({ role: 'sync', compositions: 2 })
    expect(JSON.parse(versionBody)).not.toHaveProperty('tails')
    expect(versionBody).not.toContain(ALPHA)
    expect(versionBody).not.toContain(BETA)
    // Each workspace has its own feed.
    const alphaFeed = alpha.frames.find((frame) => frame.type === 'feedResume')?.feedId
    const betaFeed = beta.frames.find((frame) => frame.type === 'feedResume')?.feedId
    expect(alphaFeed).not.toBe(betaFeed)

    const sessionsOf = (client: typeof alpha) =>
      client
        .changes()
        .filter((change) => change.entity === 'session')
        .map((change) => String(change.entityId))

    const inAlpha = await writeSession(ALPHA)
    await until('the alpha change on the alpha socket', () => sessionsOf(alpha).includes(inAlpha))
    const inBeta = await writeSession(BETA)
    await until('the beta change on the beta socket', () => sessionsOf(beta).includes(inBeta))
    const sharedId = `sess-shared-${mintDeviceId('sw_')}`
    await writeSession(ALPHA, sharedId, 'Alpha private content')
    await writeSession(BETA, sharedId, 'Beta private content')
    await until(
      'both versions of the shared id',
      () => sessionsOf(alpha).includes(sharedId) && sessionsOf(beta).includes(sharedId),
    )
    expect(JSON.stringify(alpha.changes())).toContain('Alpha private content')
    expect(JSON.stringify(alpha.changes())).not.toContain('Beta private content')
    expect(JSON.stringify(beta.changes())).toContain('Beta private content')
    expect(JSON.stringify(beta.changes())).not.toContain('Alpha private content')
    // Let any stray delivery arrive before asserting none did.
    await delay(500)
    expect(sessionsOf(alpha)).toEqual([inAlpha, sharedId])
    expect(sessionsOf(beta)).toEqual([inBeta, sharedId])

    await alpha.close()
    expect(status().compositions).toBe(2)
    await secondAlpha.close()
    await until('the alpha composition is gone', () => status().compositions === 1)
    await beta.close()
    await until('every composition is gone', () => status().compositions === 0)
    await until(
      'the stores are released',
      () =>
        sync.database.workspaceDiagnostics.stores === startStores &&
        sync.database.workspaceDiagnostics.releasing === 0,
    )
    expect(releases.mock.calls.map(([id]) => id).sort()).toEqual([ALPHA, BETA].sort())
    releases.mockRestore()
  }, 60_000)

  test('a signed-in outsider sees the same /feed upgrade refusal as for a missing workspace', async () => {
    for (const id of [BETA, 'ws-sync-missing']) {
      const response = await fetch(`http://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
        headers: {
          'x-forwarded-proto': 'https',
          [WORKSPACE_ID_HEADER]: id,
          cookie: cookies.get(ALPHA) as string,
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      })
      expect(response.status).toBe(404)
      expect(await response.text()).toBe('{"error":"workspace_not_found"}')
    }
  })

  test.each([
    'signed-out',
    'disabled',
    'removed',
  ] as const)('a heartbeat heals lost role signals before deciding the feed sign-in ended (%s)', async (ending) => {
    const identity = await openServerIdentity(await writer.workspace(ALPHA), { workspaceId: ALPHA })
    const admin = await (await writer.workspace(ALPHA)).users.earliestAdmin()
    if (!admin) throw new Error('fixture administrator missing')
    const { invitation } = await identity.workspace.memberships.invite({
      actor: { memberId: admin.id },
      role: 'member',
      email: `role-heartbeat-${ending}@example.com`,
    })
    const member = await identity.workspace.memberships.accept({
      token: invitation.token,
      account: {
        kind: 'new',
        name: 'Role heartbeat',
        email: `role-heartbeat-${ending}@example.com`,
      },
    })
    const issued = await identity.workspace.core.deviceSignIns.create(
      member.accountId,
      { kind: 'browser' },
      'cookie',
      { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
    )
    let heartbeat: (() => void) | undefined
    let workspace: SyncWorkspace | undefined
    const serving = await startSyncProcess({
      location: database.url,
      mode: 'hosted',
      identityWithoutSeamForTests: true,
      trustedProxyHops: 1,
      heartbeatTimers: {
        setInterval(fn) {
          heartbeat = fn
          return fn
        },
        clearInterval() {},
      },
      composeForTests: async (_id, compose) => {
        workspace = await compose()
        workspace.follower.stopPolling()
        return workspace
      },
    })
    let dropped = 0
    const receive = spyOn(serving.database.wakeUps, 'receive').mockImplementation(() => {
      dropped++
    })
    const client = await openFeedClient(`ws://127.0.0.1:${serving.port}/feed?cap=sync.http.v1`, {
      [WORKSPACE_ID_HEADER]: ALPHA,
      'x-forwarded-proto': 'https',
      cookie: cookieOf(issued),
    })
    try {
      await client.frame('welcome')
      if (!workspace || !heartbeat) throw new Error('fixture did not compose a heartbeat')
      const fireHeartbeat = heartbeat
      await workspace.follower.settled()
      const [conn] = workspace.connections
      if (!conn) throw new Error('fixture connection missing')
      const check = async () => {
        fireHeartbeat()
        await until('the heartbeat sign-in check finishes', () => !conn.checking)
      }
      for (const role of ['admin', 'member'] as const) {
        await identity.workspace.memberships.setRole({
          actor: { memberId: admin.id },
          memberId: member.memberId,
          role,
        })
        // No wake-up and no healing poll: the next heartbeat must apply the role itself.
        await check()
        expect(conn.valid).toBe(true)
        expect(conn.principal.role).toBe(role)
        expect(workspace.connections.has(conn)).toBe(true)
        expect(client.closedWith()).toBeUndefined()
      }
      expect(dropped).toBeGreaterThan(0)
      // Genuine sign-out and revoked membership still end the socket, with the right reason.
      if (ending === 'signed-out') {
        await identity.workspace.core.deviceSignIns.revoke(issued.deviceSignInId)
      } else {
        const change = { actor: { memberId: admin.id }, memberId: member.memberId }
        if (ending === 'disabled') await identity.workspace.memberships.disable(change)
        else await identity.workspace.memberships.remove(change)
      }
      await check()
      expect(await client.closed()).toMatchObject(
        ending === 'signed-out'
          ? { code: 4401, reason: 'signed_out' }
          : { code: 4403, reason: 'access_ended' },
      )
    } finally {
      receive.mockRestore()
      await client.close()
      await serving.close()
      identity.workspace.release()
    }
  })

  test('a started Sync process reports an uncaught error through its callback with role sync', () => {
    errors.length = 0
    process.emit(
      'uncaughtExceptionMonitor',
      new TypeError('private Sync user text'),
      'uncaughtException',
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ kind: 'uncaught', role: 'sync', errorClass: 'TypeError' })
    expect(JSON.stringify(errors)).not.toContain('private Sync user text')
  })

  test('real uncaught and rejected Sync work reaches the callback while the existing safety net survives', async () => {
    const script = `
      import { startSyncProcess } from ${JSON.stringify(import.meta.path.replace('sync-process.workspaces.bun.test.ts', 'sync-process.ts'))};
      import { installProcessSafetyNet } from ${JSON.stringify(new URL('../../../packages/runtime/src/process-safety.ts', import.meta.url).pathname)};
      installProcessSafetyNet('sync-report-test');
      const reports = [];
      const sync = await startSyncProcess({ location: ${JSON.stringify(database.url)}, mode: 'hosted', identityWithoutSeamForTests: true, port: 0,
        onServerError(report) { reports.push(report); }
      });
      setTimeout(() => { throw new TypeError('private Sync uncaught text'); }, 0);
      setTimeout(() => { void Promise.reject(new Error('private Sync rejection text')); }, 10);
      const deadline = Date.now() + 5_000;
      while (reports.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await sync.close();
      console.log('SYNC_REPORTS=' + JSON.stringify(reports));
      process.exit(0);
    `
    const child = Bun.spawn([process.execPath, '--conditions=@podium/source', '-e', script], {
      env: { ...process.env, PODIUM_DEVELOPMENT: '1' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exitCode, stderr).toBe(0)
    const line = stdout.split('\n').find((value) => value.startsWith('SYNC_REPORTS='))
    expect(line, stdout).toBeDefined()
    if (!line) throw new Error('missing Sync reports')
    const reports = JSON.parse(line.slice('SYNC_REPORTS='.length)) as ServerErrorReport[]
    expect(reports.map(({ kind, role }) => ({ kind, role }))).toEqual([
      { kind: 'uncaught', role: 'sync' },
      { kind: 'unhandled-rejection', role: 'sync' },
    ])
    expect(JSON.stringify(reports)).not.toContain('private Sync')
  }, 30_000)

  test('a Sync boot failure reports boot-failed and detaches its observers', async () => {
    const reports: ServerErrorReport[] = []
    const before = process.listeners('uncaughtExceptionMonitor')
    await expect(
      startSyncProcess({
        location: join(stateDir, 'missing-database', 'missing.db'),
        onServerError(report) {
          reports.push(report)
        },
      }),
    ).rejects.toThrow()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ kind: 'boot-failed', role: 'sync' })
    expect(process.listeners('uncaughtExceptionMonitor')).toEqual(before)
  })

  test('a failed composition releases its store and the next socket retries immediately', async () => {
    const startStores = sync.database.workspaceDiagnostics.stores
    const start = MemberAccessFollower.prototype.start
    const failure = spyOn(MemberAccessFollower.prototype, 'start').mockImplementationOnce(function (
      this: MemberAccessFollower,
    ) {
      start.call(this)
      throw new Error('fixture: member follower failed after subscribing')
    })
    try {
      const response = await fetch(`http://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
        headers: {
          [WORKSPACE_ID_HEADER]: ALPHA,
          'x-forwarded-proto': 'https',
          cookie: cookies.get(ALPHA) as string,
        },
      })
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ error: 'workspace_unavailable' })
      expect(sync.database.workspaceDiagnostics.stores).toBe(startStores)
      expect(sync.database.wakeUps.subscriberCount(ALPHA)).toBe(0)
      const client = await feedOf(ALPHA)
      await client.frame('welcome')
      expect(sync.status().compositions).toBe(1)
      await client.close()
      await until('the retried workspace drops', () => sync.status().compositions === 0)
    } finally {
      failure.mockRestore()
    }
  })

  test('refused upgrades and plain requests release the workspace', async () => {
    const startStores = sync.database.workspaceDiagnostics.stores
    for (const cookie of ['', cookies.get(ALPHA) as string]) {
      const response = await fetch(`http://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
        headers: { [WORKSPACE_ID_HEADER]: ALPHA, 'x-forwarded-proto': 'https', cookie },
      })
      expect(response.status).toBe(cookie ? 400 : 401)
      await until(
        'the refused request drops',
        () =>
          sync.status().compositions === 0 &&
          sync.database.workspaceDiagnostics.stores === startStores,
      )
    }
  })

  test('a caller past ten refused admissions is refused 429 before its workspace composes (POD-8093)', async () => {
    const upgradeFrom = async (address: string, cookie: string) =>
      await fetch(`http://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-for': address,
          [WORKSPACE_ID_HEADER]: ALPHA,
          cookie,
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      })
    const P = '203.0.113.8'
    const before = sync.status().admissionRefusals ?? { recorded: 0, blocked: 0 }
    // BETA's administrator is nobody in ALPHA: ten refusals, each composing ALPHA once at most.
    let mostCompositions = 0
    for (let i = 0; i < 10; i++) {
      const response = await upgradeFrom(P, cookies.get(BETA) as string)
      expect(response.status).toBe(404)
      await response.arrayBuffer()
      mostCompositions = Math.max(mostCompositions, sync.status().compositions)
    }
    expect(mostCompositions).toBeLessThanOrEqual(1)
    await until('the refused upgrades drop', () => sync.status().compositions === 0)
    const stores = sync.database.workspaceDiagnostics.stores
    // The eleventh, even with ALPHA's own cookie, composes nothing.
    const blocked = await upgradeFrom(P, cookies.get(ALPHA) as string)
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBe('60')
    expect(await blocked.json()).toMatchObject({ error: 'admission_refused' })
    expect(sync.status().compositions).toBe(0)
    expect(sync.database.workspaceDiagnostics.stores).toBe(stores)
    expect(sync.status().admissionRefusals).toEqual({
      recorded: before.recorded + 10,
      blocked: before.blocked + 1,
    })
    // A member from another address is served.
    const member = await openFeedClient(`ws://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '198.51.100.10',
      [WORKSPACE_ID_HEADER]: ALPHA,
      cookie: cookies.get(ALPHA) as string,
    })
    await member.frame('welcome')
    await member.close()
    await until('the member socket drops', () => sync.status().compositions === 0)
  })

  test('the production process entry forwards workspace seams without the composition fixture', async () => {
    const processEntry = await import('./server-process')
    const syncEntry = await import('./sync-process')
    const start = spyOn(syncEntry, 'startSyncProcess').mockResolvedValue(sync)
    const workspaces = {
      identity: () => {
        throw new Error('the mock does not load a workspace')
      },
    }
    let declarations = 0
    try {
      await processEntry.startServerProcess({
        roles: ['sync'],
        mode: 'hosted',
        workspaces,
        plugins: [
          {
            name: 'test',
            register: () => undefined,
            jobKinds: () => {
              declarations++
            },
          },
        ],
        ...{
          composeForTests: () => {
            throw new Error('fixture reached production config')
          },
        },
      })
      expect(start).toHaveBeenCalledTimes(1)
      expect(start.mock.calls[0]?.[0]).not.toHaveProperty('composeForTests')
      expect(start.mock.calls[0]?.[0].workspaces).toBe(workspaces)
      expect(declarations).toBe(1)
    } finally {
      start.mockRestore()
    }
  })

  test('a keyless hosted Sync serves two identity seams with locked vaults and rebinds a dropped workspace', async () => {
    const cores = new Map<WorkspaceId, IdentityCore>()
    for (const id of [ALPHA, BETA]) {
      const store = await writer.workspace(id)
      await store.vault.ready()
      const identity = await openServerIdentity(store, {
        workspaceId: id,
        readOnly: true,
      })
      cores.set(id, identity.workspace.core)
      identity.workspace.release()
    }
    const opened: { id: WorkspaceId; deps: IdentitySeamDeps; identity: WorkspaceIdentity }[] = []
    const writerKeyFile = process.env.PODIUM_VAULT_KEY_FILE!
    const syncKeyFile = join(stateDir, 'sync-no-key', 'vault.key')
    process.env.PODIUM_VAULT_KEY_FILE = syncKeyFile
    const pooled = await startSyncProcess({
      location: database.url,
      mode: 'hosted',
      trustedProxyHops: 1,
      workspaces: {
        identity: (id) => async (deps) => {
          const core = cores.get(id)
          if (!core) throw new Error(`unexpected workspace ${id}`)
          expect(deps.recoveryOnly).toBe(true)
          const expected = await (await writer.workspace(id)).users.earliestAdmin()
          expect((await deps.existingMembers()).map((row) => row.memberId)).toContain(expected?.id)
          const identity = core.workspace(id, {
            sameDatabase: false,
            rows: deps.memberRows,
            cursor: deps.appliedCursor,
          })
          spyOn(identity, 'release')
          opened.push({ id, deps, identity })
          return identity
        },
      },
    }).finally(() => {
      process.env.PODIUM_VAULT_KEY_FILE = writerKeyFile
    })
    const clients: Awaited<ReturnType<typeof openFeedClient>>[] = []
    const connect = async (id: WorkspaceId) => {
      const client = await openFeedClient(`ws://127.0.0.1:${pooled.port}/feed?cap=sync.http.v1`, {
        'x-forwarded-proto': 'https',
        [WORKSPACE_ID_HEADER]: id,
        cookie: cookies.get(id) as string,
      })
      clients.push(client)
      await client.frame('welcome')
      return client
    }
    try {
      const alpha = await connect(ALPHA)
      await connect(BETA)
      expect(opened.map((entry) => entry.id)).toEqual([ALPHA, BETA])
      expect(pooled.status().compositions).toBe(2)
      for (const id of [ALPHA, BETA]) {
        expect((await pooled.database.workspace(id)).vault.state()).toBe('locked')
      }
      expect(existsSync(syncKeyFile)).toBe(false)
      await alpha.close()
      await until('the pooled Alpha binding drops', () => pooled.status().compositions === 1)
      expect(opened[0]?.identity.release).toHaveBeenCalledTimes(1)
      await connect(ALPHA)
      expect(opened.map((entry) => entry.id)).toEqual([ALPHA, BETA, ALPHA])
      expect(opened[2]?.deps.memberRows).not.toBe(opened[0]?.deps.memberRows)
    } finally {
      for (const client of clients) await client.close()
      await pooled.close()
    }
    for (const entry of opened) expect(entry.identity.release).toHaveBeenCalledTimes(1)
  })

  test('self-hosted with no feed identity keeps the activation_pending answer', async () => {
    // Both migration chains provision the default workspace, even in this hosted fixture.
    await writer.queries.rootDb.run(
      sql`DELETE FROM sync_feed WHERE workspace_id = ${SELF_HOSTED_WORKSPACE_ID}`,
    )
    expect(await writer.readWorkspaceFeedIdentity(SELF_HOSTED_WORKSPACE_ID)).toBeNull()
    const selfHosted = await startSyncProcess({ location: database.url })
    try {
      const response = await fetch(`http://127.0.0.1:${selfHosted.port}/feed?cap=sync.http.v1`)
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({
        error: 'server_not_ready',
        readiness: { state: 'activation_pending', reason: 'restart_required' },
      })
      await until('the unready composition drops', () => selfHosted.status().compositions === 0)
      expect(selfHosted.database.workspaceDiagnostics.stores).toBe(0)
    } finally {
      await selfHosted.close()
    }
  })

  test('process close releases the loaded stores', async () => {
    const identity = await openServerIdentity(await writer.workspace(ALPHA), {
      workspaceId: ALPHA,
      readOnly: true,
    })
    const releaseIdentity = spyOn(identity.workspace, 'release')
    const closing = await startSyncProcess({
      location: database.url,
      mode: 'hosted',
      trustedProxyHops: 1,
      workspaces: { identity: () => () => identity.workspace },
    })
    const releases = spyOn(closing.database, 'releaseWorkspace')
    const client = await openFeedClient(`ws://127.0.0.1:${closing.port}/feed?cap=sync.http.v1`, {
      [WORKSPACE_ID_HEADER]: ALPHA,
      'x-forwarded-proto': 'https',
      cookie: cookies.get(ALPHA) as string,
    })
    try {
      await client.frame('welcome')
      await closing.close()
      expect(releases.mock.calls.map(([id]) => id)).toEqual([ALPHA])
      expect(releaseIdentity).toHaveBeenCalledTimes(1)
      expect(closing.database.workspaceDiagnostics.stores).toBe(0)
    } finally {
      await client.close()
      await closing.close()
      releases.mockRestore()
      releaseIdentity.mockRestore()
      identity.workspace.release()
    }
  })

  test('600 workspaces keep their sockets without a capacity refusal and release all 20 real stores', async () => {
    const realIds = [
      ALPHA,
      BETA,
      ...Array.from({ length: 18 }, (_, i) => asWorkspaceId(`ws-sync-real-${i}`)),
    ]
    for (const id of realIds.slice(2)) {
      await writer.provisionWorkspace(id)
      const store = await stores.store(id)
      const identity = await openServerIdentity(store, { workspaceId: id })
      const adopted = await identity.workspace.memberships.adopt({
        by: 'setup',
        role: 'admin',
        status: 'active',
        account: { kind: 'new', name: `Owner ${id}`, email: `${id}@example.com` },
      })
      if (!adopted.account) throw new Error('fixture account missing')
      const issued = await identity.workspace.core.deviceSignIns.create(
        adopted.account.id,
        { kind: 'browser' },
        'cookie',
        { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
      )
      cookies.set(id, cookieOf(issued))
    }
    const fakeIds = Array.from({ length: 580 }, (_, i) => asWorkspaceId(`ws-sync-fake-${i}`))
    const real = new Set(realIds)
    let template: SyncWorkspace | undefined
    const scale: SyncProcessHandle = await startSyncProcess({
      location: database.url,
      mode: 'hosted',
      identityWithoutSeamForTests: true,
      trustedProxyHops: 1,
      composeForTests: async (id, compose) => {
        if (real.has(id)) {
          const workspace = await compose()
          template ??= workspace
          return workspace
        }
        if (!template) throw new Error('open a real workspace first')
        // The other 580 exercise real upgrades and host lifetime, without opening a store or
        // following a log. The 20 real compositions retain the production close path.
        return new SyncWorkspace(
          id,
          template.store,
          stubMemberOfRequest(() => memberResolution('owner', 'admin', 'test-device', id)),
          async () => true,
          template.feed,
          { admitted() {}, close: async () => {} } as unknown as MemberAccessFollower,
          scale.database,
          template.sendBudget,
          () => undefined,
        )
      },
    })
    const startStores = scale.database.workspaceDiagnostics.stores
    const readIdentity = scale.database.readWorkspaceFeedIdentity.bind(scale.database)
    const exists = spyOn(scale.database, 'readWorkspaceFeedIdentity').mockImplementation(
      async (id) =>
        real.has(id) ? await readIdentity(id) : { feedId: `feed-${id}`, epoch: 'fixture' },
    )
    const sockets: WebSocket[] = []
    try {
      for (const id of [...realIds, ...fakeIds]) {
        const socket = new WebSocket(
          liveDial(`ws://127.0.0.1:${scale.port}/feed?cap=sync.http.v1`),
          {
            headers: {
              [WORKSPACE_ID_HEADER]: id,
              'x-forwarded-proto': 'https',
              cookie: cookies.get(real.has(id) ? id : ALPHA) as string,
            },
          },
        )
        sockets.push(socket)
        await once(socket, 'open', { signal: AbortSignal.timeout(10_000) })
      }
      expect(scale.status()).toMatchObject({ compositions: 600, sockets: 600 })
      expect(Object.keys(scale.status().tails)).toHaveLength(600)
      expect(scale.database.workspaceDiagnostics.stores).toBe(startStores + 20)
      const closed = Promise.all(
        sockets.map(async (socket) => {
          const end = once(socket, 'close')
          socket.close()
          await end
        }),
      )
      await closed
      await until(
        'all 600 compositions and stores drop',
        () =>
          scale.status().compositions === 0 &&
          scale.database.workspaceDiagnostics.stores === startStores &&
          scale.database.workspaceDiagnostics.releasing === 0,
      )
      expect(scale.status().sockets).toBe(0)
    } finally {
      for (const socket of sockets) socket.terminate()
      await scale.close()
      exists.mockRestore()
    }
  }, 120_000)
})
