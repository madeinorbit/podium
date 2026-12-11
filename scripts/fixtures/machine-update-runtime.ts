/** Real Linux machine stand-in: production parent/executor/installer and fleet policy. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { asMachineId } from '@podium/model'
import type { UpdateGrantMessage, UpdateStatusMessage, UpdateTarget } from '@podium/protocol'
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { openDatabase } from '@podium/runtime/sqlite'
import { daemonSnapshotPaths, openDaemonDatabaseAtStart } from '../../apps/daemon/src/db'
import { DAEMON_MIGRATIONS } from '../../apps/daemon/src/db/drizzle-manifest.generated'
import { runDrizzleMigrations } from '../../apps/server/src/migrations'
import { DRIZZLE_MIGRATIONS } from '../../apps/server/src/migrations/drizzle-manifest.generated'
import {
  OperationEngine,
  systemOperationClock,
} from '../../apps/server/src/modules/operations/engine'
import { OperationKindRegistry } from '../../apps/server/src/modules/operations/kinds'
import { LIFECYCLE_EXCLUSION_GROUP } from '../../apps/server/src/modules/operations/lifecycle'
import { OperationStore } from '../../apps/server/src/modules/operations/store'
import { createInstalledCoordinatorUpdate } from '../../apps/server/src/modules/updates/installed-restart'
import {
  createUpdateFleetBridge,
  exclusiveUpdateVersion,
  UPDATE_OPERATION_KIND,
  type UpdateOperationContext,
  type UpdateReality,
  updateOperationKind,
} from '../../apps/server/src/modules/updates/operation'
import {
  type UpdateRecoverySnapshot,
  UpdateRecoveryStore,
} from '../../apps/server/src/modules/updates/recovery-store'
import type { WaveMachine } from '../../apps/server/src/modules/updates/wave'
import { SELF_HOSTED_WORKSPACE_ID } from '../../apps/server/src/self-hosted-workspace'
import {
  syncQueriesOver,
  workspaceQueries,
} from '../../apps/server/src/store/executor/sync-drizzle'
import { updatesWithTargets } from '../../apps/server/src/test-support/updates-service'
import { connectLifecycleChannel } from '../../packages/runtime/src/lifecycle-channel'
import {
  MachineUpdateExecutor,
  readMachineUpdateJournal,
} from '../../packages/runtime/src/machine-update'
import { startMachineUpdateControl } from '../../packages/runtime/src/machine-update-control'
import {
  createHeadlessMachineUpdateAdapter,
  installedArtifactDigest,
} from '../../packages/runtime/src/machine-update-headless'
import { NativeMachineUpdateAdapter } from '../../packages/runtime/src/machine-update-native'
import {
  daemonDatabasePath,
  readDaemonAppliedMigrations,
} from '../../packages/runtime/src/migration-ledger'
import { PARENT_SUCCESSOR_ENV, ParentProcess } from '../../packages/runtime/src/parent-process'
import { registerProcess } from '../../packages/runtime/src/run-registry'
import { verifyTarball } from '../../packages/runtime/src/update-delivery'
import { swapHeadlessBundle } from '../../packages/runtime/src/update-install'

export function socketRequest(
  socketPath: string,
  path: string,
  body?: unknown,
  token = 'fixture-operator',
): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${token}` },
        timeout: 2000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${Buffer.concat(chunks)}`))
            return
          }
          if (path.startsWith('/artifact/')) {
            resolve(Buffer.concat(chunks))
            return
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()))
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('socket timeout')))
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export async function runMachine(version: string, buildIdentity: string): Promise<void> {
  const state = process.env.PODIUM_STATE_DIR!
  const installDir = process.env.PODIUM_HOME!
  const id = process.env.FIXTURE_MACHINE!
  const coordinatorSocket = process.env.FIXTURE_COORDINATOR_SOCKET!
  const role = process.argv[2] ?? 'parent'
  const roles = (process.env.FIXTURE_ROLES ?? '').split(',').filter(Boolean) as Array<
    'server' | 'daemon'
  >
  const runtimeDir = join(state, 'runtime')
  mkdirSync(runtimeDir, { recursive: true })
  const digest = installedArtifactDigest(installDir)
  const identity = { version, digest, buildIdentity, pid: process.pid, role }
  const event = (type: string, detail: unknown = {}) =>
    appendFileSync(
      join(state, 'events.ndjson'),
      JSON.stringify({ type, ...identity, detail, at: Date.now() }) + '\n',
    )
  event('boot')
  if (role === 'native-helper') {
    const parent = spawn(join(installDir, 'podium'), ['parent'], {
      env: { ...process.env, FIXTURE_NATIVE: '1' },
      stdio: 'inherit',
    })
    process.on('SIGTERM', () => {
      parent.kill('SIGTERM')
      process.exit(0)
    })
    while (true) {
      try {
        const endpoint = JSON.parse(
          readFileSync(join(runtimeDir, 'machine-update-control.json'), 'utf8'),
        )
        const command = await socketRequest(
          endpoint.socketPath,
          '/native/work',
          undefined,
          endpoint.token,
        )
        if (!command) {
          await sleep(50)
          continue
        }
        try {
          if (command.kind === 'prepare') {
            const asset = command.grant.target.artifacts.desktop.platforms['linux-x86_64']
            const bytes = await socketRequest(coordinatorSocket, new URL(asset.url).pathname)
            if (
              !verifyTarball(
                bytes,
                asset.signature,
                readFileSync(join(state, 'update-key'), 'utf8'),
              )
            )
              throw new Error('native stand-in signature verification failed')
            writeFileSync(join(runtimeDir, 'native-update-artifact'), bytes)
          } else if (command.kind === 'activate') {
            const bytes = readFileSync(join(runtimeDir, 'native-update-artifact'))
            await swapHeadlessBundle(bytes, installDir)
            writeFileSync(
              join(installDir, 'ARTIFACT.sha256'),
              `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
            )
            event('native-activated')
          } else if (command.kind === 'restart') {
            parent.kill('SIGTERM')
            await new Promise<void>((resolve) => parent.once('exit', () => resolve()))
            const successor = spawn(join(installDir, 'podium'), ['native-helper'], {
              env: process.env,
              detached: true,
              stdio: 'ignore',
            })
            successor.unref()
            process.exit(0)
          }
          await socketRequest(
            endpoint.socketPath,
            '/native/result',
            { id: command.id },
            endpoint.token,
          )
        } catch (error) {
          await socketRequest(
            endpoint.socketPath,
            '/native/result',
            { id: command.id, error: String(error) },
            endpoint.token,
          )
        }
      } catch {
        await sleep(50)
      }
    }
  }
  if (role !== 'parent') {
    await registerProcess(role as 'server' | 'daemon')
    if (role === 'daemon' && version === '1.0.0' && existsSync(join(state, 'refuse-daemon')))
      process.exit(78)
    if (role === 'daemon') openFixtureDaemonDatabase(state, runtimeDir, version, event)
    const socket =
      role === 'server' && id === 'coordinator' ? coordinatorSocket : join(state, `${role}.sock`)
    rmSync(socket, { force: true })
    const fleet: Record<string, WaveMachine & { seenAt: number; services?: unknown }> = {}
    const queues = new Map<string, UpdateGrantMessage>()
    const policyPath = join(state, 'fleet-policy.json')
    const policy: { published?: UpdateTarget; approved?: UpdateTarget } = existsSync(policyPath)
      ? JSON.parse(readFileSync(policyPath, 'utf8'))
      : {}
    const dbPath = join(state, 'operations.db')
    const db = id === 'coordinator' ? openDatabase(dbPath) : undefined
    if (db) {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    }
    // The self-hosted workspace's queries, as SessionStore builds them (POD-6959 design 2.4).
    const queries = db ? workspaceQueries(syncQueriesOver(db), SELF_HOSTED_WORKSPACE_ID) : undefined
    const store = queries ? new OperationStore(queries) : undefined
    const recoveryStore = queries ? new UpdateRecoveryStore(queries) : undefined
    const savedRecovery = await recoveryStore?.read()
    let engine: OperationEngine | undefined
    let bridge: ReturnType<typeof createUpdateFleetBridge> | undefined
    const updates = updatesWithTargets({
      machines: async () =>
        Object.values(fleet).map((machine) => ({
          ...machine,
          online: Date.now() - machine.seenAt < 1500,
        })),
      approvedTarget: async () => policy.approved,
      ...(recoveryStore
        ? {
            recovery: {
              read: () => savedRecovery,
              write: async (snapshot: () => UpdateRecoverySnapshot) =>
                await recoveryStore.write(snapshot),
            },
          }
        : {}),
      exclusiveOperationActive: async () =>
        (await engine?.active(LIFECYCLE_EXCLUSION_GROUP)) !== undefined,
      exclusiveOperationVersion: async (channel) =>
        exclusiveUpdateVersion(await engine?.active(LIFECYCLE_EXCLUSION_GROUP), channel),
      onTargetChanged: async () => {
        await bridge?.onTargetChanged()
      },
      send: (machineId, grant) => {
        queues.set(machineId, grant)
        event('grant', { machineId, grant })
      },
      now: Date.now,
      nextGrantId: () => crypto.randomUUID(),
      concurrency: 3,
      fleetChannel: () => 'dev',
    })
    if (policy.published) await updates.targets.setTarget('dev', policy.published)
    const context = (): UpdateOperationContext => ({
      updates,
      channel: 'dev',
      appVersion: () => version,
      serverInstallKind: 'installed',
      serverPlacement: { kind: 'fleet', machineId: 'coordinator' },
      onlyMachines: ['coordinator'],
      prepareCoordinatorUpdate: createInstalledCoordinatorUpdate({
        runtimeDir,
        env: { ...process.env, PODIUM_MACHINE_UPDATE_OWNER: 'supervisor' },
      }),
      // A supervisor preparation must supply its exact activation receipt.
      requestCoordinatorRestart: () => {
        throw new Error('Unscoped coordinator restart')
      },
      preflightDatabaseBackup: async () => {
        event('preflight-waiting')
        while (existsSync(join(state, 'hold-preflight'))) await sleep(50)
        return { ok: true }
      },
      recordOperationDetails: async (operationId, patch) => {
        // OperationEngine.recordDetailsLocked: "Such a caller must NOT queue: it
        // would be waiting for itself." This runner context also writes wave
        // rounds while holding the chain; match production updateOperationContext.
        await engine!.recordDetailsLocked(operationId, patch)
        if (patch.coordinatorSnapshotGrantId)
          event('preflight-receipt', {
            operationId,
            ...(await store!.get(operationId))!.operation!.details,
          })
      },
      report: (operationId, stepId, patch) => {
        void engine!.recordProgress(operationId, stepId, patch)
      },
      stepActive: (operationId, stepId) => engine!.watching(operationId, stepId),
    })
    if (store) {
      const registry = new OperationKindRegistry()
      registry.register(updateOperationKind())
      engine = new OperationEngine({ store, registry, clock: systemOperationClock })
      bridge = createUpdateFleetBridge({ engine, updates })
    }
    let adopted = false
    const server = createServer(async (req, res) => {
      try {
        const token = req.headers.authorization
        const authorized =
          token === 'Bearer fixture-operator' || token?.startsWith('Bearer machine-')
        if (!authorized) {
          res.writeHead(401).end()
          return
        }
        if (req.url === '/identity') {
          res.end(JSON.stringify(identity))
          return
        }
        if (req.url?.startsWith('/artifact/')) {
          const asset = req.url.slice('/artifact/'.length)
          if (!/^[a-z0-9.-]+$/.test(asset)) throw new Error('bad artifact path')
          const configPath = join(process.env.FIXTURE_ARTIFACTS!, `${asset}.behavior.json`)
          const behavior = existsSync(configPath)
            ? JSON.parse(readFileSync(configPath, 'utf8'))
            : {}
          if (behavior.fail) {
            res.writeHead(503).end('unavailable')
            return
          }
          const bytes = readFileSync(join(process.env.FIXTURE_ARTIFACTS!, asset))
          res.setHeader('Content-Length', bytes.length)
          if (behavior.delay) {
            res.write(bytes.subarray(0, 16))
            await sleep(behavior.delay)
            res.end(bytes.subarray(16))
            return
          }
          res.end(bytes)
          return
        }
        let raw = ''
        for await (const chunk of req) raw += chunk
        const body = raw ? JSON.parse(raw) : undefined
        if (req.url === '/heartbeat') {
          if (token !== `Bearer machine-${body.id}`) {
            res.writeHead(401).end()
            return
          }
          const wasOnline = fleet[body.id] && Date.now() - fleet[body.id]!.seenAt < 1500
          fleet[body.id] = {
            id: body.id,
            name: body.id,
            version: body.version,
            state: 'current',
            online: true,
            busy: false,
            seenAt: Date.now(),
            coordinator: body.id === 'coordinator',
            platform: 'linux-x86_64',
            deliveryCaps: ['update.delivery.feed', 'update.trust.instance'],
            presenceSource: 'supervisor',
            services: body.services,
          }
          for (const status of body.statuses ?? []) {
            await updates.onStatus(asMachineId(body.id), status)
            event('status', { machineId: body.id, status })
          }
          if (!wasOnline) {
            // Since POD-4167 a reconnect never earns a grant on its own: the
            // reconciler reports drift and only a human-started operation grants.
            event('reconnect-decision', {
              machineId: body.id,
              verdict: { converge: false, because: 'human-operation-required' },
            })
          }
          if (engine && body.id === 'coordinator' && !adopted) {
            adopted = true
            await engine.adoptOnBoot(
              async () =>
                ({
                  appVersion: version,
                  servedWebDigest: undefined,
                  machineDirectory: await updates.fleet(),
                  now: Date.now(),
                }) satisfies UpdateReality,
              context,
            )
          }
          bridge?.onFleetChanged()
          res.end(JSON.stringify({ grant: queues.get(body.id) }))
          queues.delete(body.id)
          return
        }
        if (token !== 'Bearer fixture-operator') {
          res.writeHead(403).end()
          return
        }
        if (req.url === '/publish') {
          policy.published = body
          await updates.targets.setTarget('dev', body)
        } else if (req.url === '/approve') {
          if (policy.published?.version !== body.version)
            throw new Error('target changed before approval')
          policy.approved = policy.published
          writeFileSync(policyPath, JSON.stringify(policy))
          for (const machine of body.machines.filter(
            (machine: string) => machine !== 'coordinator',
          ))
            updates.authorizeMachine(asMachineId(machine), {
              initiator: { kind: 'operator-apply' },
              eligibility: 'fixture explicit operator approval',
            })
          if (body.machines.includes('coordinator')) {
            if (!engine) throw new Error('Coordinator operation engine unavailable')
            const started = await engine.start(UPDATE_OPERATION_KIND, context())
            if (!started.started)
              throw new Error(`Coordinator operation refused: ${JSON.stringify(started)}`)
            res.end(JSON.stringify({ operationId: started.operation.id }))
            return
          }
        } else if (req.url === '/fleet') {
          res.end(JSON.stringify({ fleet: await updates.fleet(), policy, identities: fleet }))
          return
        } else {
          res.writeHead(404).end()
          return
        }
        writeFileSync(policyPath, JSON.stringify(policy))
        res.end('{}')
      } catch (error) {
        res.writeHead(409).end(String(error))
      }
    })
    await new Promise<void>((resolve) => server.listen(socket, resolve))
    // Listening: report ready on the private line to the parent that spawned us,
    // the way apps/cli/src/cli.ts does. The parent's health gate waits for this
    // frame from its OWN children rather than probing a shared endpoint
    // (POD-3762), so a role that never sent one would never come up.
    const lifecycle = connectLifecycleChannel({
      role: role === 'server' ? 'server' : 'daemon',
      version,
    })
    // A server names the port it bound; the gate will not call a server that
    // cannot be addressed proved. This fixture serves over a unix socket, so the
    // port is the one its parent configured.
    lifecycle?.ready(role === 'server' ? { port: Number(process.env.PODIUM_PORT ?? 1) || 1 } : {})
    const stop = () => {
      lifecycle?.stopping('signal')
      event('stop')
      engine?.stop()
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 100).unref()
    }
    process.on('SIGTERM', stop)
    // Kernel parent death is observed in the child; no cleanup by a killed parent is assumed.
    const parentPid = process.ppid
    setInterval(() => {
      if (process.ppid !== parentPid) stop()
    }, 100).unref()
    return
  }
  const statuses: UpdateStatusMessage[] = []
  let control: Awaited<ReturnType<typeof startMachineUpdateControl>> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let executor!: MachineUpdateExecutor
  let acceptingGrants = true
  const roleIdentity = (role: string) =>
    socketRequest(
      role === 'server' && id === 'coordinator' ? coordinatorSocket : join(state, `${role}.sock`),
      '/identity',
    ).catch(() => null)
  const parent = new ParentProcess({
    installDir,
    stateDir: state,
    installBinary: join(installDir, 'podium'),
    port: 1,
    children: roles,
    runningIdentity: { version, digest },
    handoverTimeoutMs: 5000,
    env: { ...process.env, PODIUM_APP_VERSION: version, PODIUM_LOGGING_MODE: 'foreground' },
    probeHealth: async () => {
      const server = await roleIdentity('server')
      const daemon = roles.includes('daemon') ? await roleIdentity('daemon') : null
      return {
        serverRunning: !!server,
        serverVersion: server?.version ?? null,
        daemonConnected: daemon?.version === server?.version,
      }
    },
    probeDaemonHealth: async () => {
      const daemon = await roleIdentity('daemon')
      return {
        connected: !!daemon,
        appVersion: daemon?.version ?? null,
        convergedVersion: daemon?.version ?? null,
      }
    },
    claimRole: () => registerProcess('parent', { reclaimExisting: false }).then(() => {}),
    reclaimRole: () => registerProcess('parent', { reclaimExisting: false }).then(() => {}),
    notify: () => {},
    onExit: async () => {
      acceptingGrants = false
      if (timer) clearInterval(timer)
      await control?.close()
    },
  })
  parent.installSignalHandlers()
  if (process.env[PARENT_SUCCESSOR_ENV] !== '1') await registerProcess('parent')
  const adapter = createHeadlessMachineUpdateAdapter({
    installDir,
    runningVersion: version,
    runningDigest: digest,
    caps: ['update.delivery.feed'],
    pinnedPubkey: () => readFileSync(join(state, 'update-key'), 'utf8'),
    readApplied: () => [],
    // The daemon database's ledger, read by the parent the way production reads it (POD-7690).
    readDaemonApplied: () => readDaemonAppliedMigrations(daemonDatabasePath(runtimeDir)),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      // UDS HTTP bytes enter the actual production signature/digest verifier.
      const parsed = new URL(String(url))
      const bytes = await socketRequest(coordinatorSocket, parsed.pathname)
      init?.signal?.throwIfAborted()
      return new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } })
    }) as typeof fetch,
    restart: async (grant, prepared) => {
      event('restart', { grantId: grant.grantId, prepared })
      parent.setUpdateMigrationKnowledge(prepared.releaseHadMigrations)
      await parent.handover(grant.target.version)
    },
  })
  const prepare = adapter.prepare
  adapter.prepare = async (...args) => {
    const result = await prepare(...args)
    event('prepared', result)
    if (existsSync(join(state, 'pause-prepared'))) {
      writeFileSync(join(state, 'paused'), 'prepared')
      while (existsSync(join(state, 'pause-prepared'))) {
        args[1].throwIfAborted()
        await sleep(50)
      }
    }
    return result
  }
  const activate = adapter.activate
  adapter.activate = async (...args) => {
    if (existsSync(join(state, 'fail-activation'))) throw new Error('fixture activation failure')
    if (existsSync(join(state, 'pause-activation'))) {
      writeFileSync(join(state, 'paused'), 'activating')
      while (existsSync(join(state, 'pause-activation'))) await sleep(50)
    }
    if (id === 'coordinator') {
      // This is the real supervisor process, before the production adapter swaps bytes.
      // Read another connection: an in-memory flag cannot prove the operation's receipt.
      const db = openDatabase(join(state, 'operations.db'), { readOnly: true })
      try {
        const queries = workspaceQueries(syncQueriesOver(db), SELF_HOSTED_WORKSPACE_ID)
        const operation = (await new OperationStore(queries).history(UPDATE_OPERATION_KIND))[0]
          ?.operation
        const details = operation?.details
        const grant = args[0]
        const recovered = (await new UpdateRecoveryStore(queries).read())?.grants.find(
          ([machine]) => machine === id,
        )?.[1].coordinatorGrant
        if (
          !operation ||
          details?.coordinatorSnapshotGrantId !== grant.grantId ||
          !isDeepStrictEqual(recovered, grant) ||
          !isDeepStrictEqual(details.target, grant.target)
        )
          throw new Error('Activation preceded the durable exact operation/preflight receipt')
        event('activation-receipt', { operationId: operation.id, grant, ...details })
      } finally {
        db.close()
      }
    }
    await activate(...args)
    event('activated', args[1])
  }
  const nativeAdapter =
    process.env.FIXTURE_NATIVE === '1'
      ? new NativeMachineUpdateAdapter({ runtimeDir, version, digest })
      : undefined
  executor = new MachineUpdateExecutor({
    runtimeDir,
    adapter: nativeAdapter ?? adapter,
    report: (status) => {
      statuses.push(status)
      event('progress', status)
    },
    log: (phase, fields) => event(phase, fields),
  })
  await executor.recoverBeforeBoot()
  const journal = executor.snapshot()
  if (
    journal &&
    ['activating', 'restarting'].includes(journal.phase) &&
    (journal.prepared?.digest !== digest || journal.grant.target.version !== version)
  )
    await executor.confirmBoot(true)
  await parent.start()
  control = await startMachineUpdateControl(runtimeDir, executor, nativeAdapter)
  await executor.confirmBoot(parent.isBootHealthy())
  let sending = false
  const heartbeat = async () => {
    if (sending || existsSync(join(state, 'offline'))) return
    sending = true
    const pending = statuses.splice(0)
    try {
      const response = await socketRequest(
        coordinatorSocket,
        '/heartbeat',
        {
          id,
          version,
          digest,
          buildIdentity,
          services: parent.snapshot().children,
          statuses: pending,
        },
        `machine-${id}`,
      )
      if (response.grant)
        await executor
          .accept(response.grant, false, false, {
            kind: 'coordinator',
            // The fixture's authenticated heartbeat replaces the production WS.
            serverUrl: `ws://fixture.invalid/${encodeURIComponent(coordinatorSocket)}`,
            isCurrent: () => acceptingGrants && !existsSync(join(state, 'offline')),
          })
          .catch((error) => {
            statuses.push({
              type: 'updateStatus',
              grantId: response.grant.grantId,
              version,
              state: 'rejected',
              detail: String(error),
            })
          })
    } catch {
      statuses.unshift(...pending)
    } finally {
      sending = false
    }
  }
  timer = setInterval(() => void heartbeat(), 100)
  await heartbeat()
}

/**
 * THE DAEMON DATABASE, WHEN A TEST ASKS FOR ONE (POD-7690). `daemon-db-chain.json` in the state
 * directory maps a version to the migrations its daemon carries beyond the bundled chain; a
 * daemon role whose version is listed opens `runtime/daemon.db` through start-up's own call, so a
 * start with pending migrations takes the real snapshot first. No file: no database, exactly as
 * before. The guard is per process because this stand-in's successor can start before its
 * predecessor's process is gone; the one-writer rule is the production daemon's, not under test.
 */
function openFixtureDaemonDatabase(
  state: string,
  runtimeDir: string,
  version: string,
  event: (type: string, detail?: unknown) => void,
): void {
  const chainPath = join(state, 'daemon-db-chain.json')
  if (!existsSync(chainPath)) return
  const extra = (JSON.parse(readFileSync(chainPath, 'utf8')) as Record<string, string[]>)[version]
  if (!extra) return
  const guard = acquireStateRootLock({
    stateDir: join(state, `daemon-guard-${process.pid}`),
    instanceUuid: crypto.randomUUID(),
  })
  const db = openDaemonDatabaseAtStart({
    dir: runtimeDir,
    guard,
    daemonVersion: version,
    migrations: [
      ...DAEMON_MIGRATIONS,
      ...extra.map((name, i) => ({
        name,
        sql: `CREATE TABLE IF NOT EXISTS \`fixture_${i}\` (\`id\` text PRIMARY KEY);\n`,
      })),
    ],
  })
  const path = daemonDatabasePath(runtimeDir)
  event('daemon-db', {
    applied: readDaemonAppliedMigrations(path),
    snapshots: daemonSnapshotPaths(path),
  })
  process.on('exit', () => {
    db?.close()
    guard.release()
  })
}
