/**
 * THE CUSTOMER UPGRADE, skew lane [POD-3974]. Acceptance matrix rows (design
 * rev 23, Part B): "Oldest supported daemon executable …" and "New daemon + old
 * server (incl. a wire-refused daemon, POD-4058)".
 *
 * Unlike the three hermetic driver arms, these rows are about VERSION SKEW at
 * the wire, so nothing but real cross-version executables can prove them. The
 * lane builds no code and relabels none: it runs the actual v0.1.0 and
 * v0.1.1-edge.4 release trees from their own source checkouts (their real
 * daemon entrypoint, their own `@podium/protocol` wire), each pinned by tag,
 * against the current tree, and asserts the DEFINED result — not merely that a
 * process started.
 *
 * The old trees are checked out and installed by scripts/prepare-skew-checkouts.ts
 * into $PODIUM_SKEW_DIR (default a sibling of this repo). When they are absent
 * the lane FAILS admission rather than skipping: a green here must mean the real
 * skew ran. Wire facts it rests on (verified 2026-09-17): current server wire 3,
 * min 1; v0.1.0 daemon wire 2; v0.1.1-edge.4 server wire 2, min 1 — so the new
 * server admits the wire-2 daemon (versionSupport(2)=ok) and the old server
 * refuses the wire-3 daemon (versionSupport(3, wire 2)=too-new → 426).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asMachineId } from '@podium/model'
import type { UpdateStatusMessage } from '@podium/protocol'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { INSTANCE_UUID_PATTERN, readInstanceStateIdentity } from '@podium/runtime/instance'
import { openDatabase } from '@podium/runtime/sqlite'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import { runDrizzleMigrations } from '../apps/server/src/migrations'
import { DRIZZLE_MIGRATIONS } from '../apps/server/src/migrations/drizzle-manifest.generated'
import type { AppRouter } from '../apps/server/src/router'
import {
  type IdentityShape,
  identityShapes,
  serverReleaseMigrations,
  serverRows,
  writeIdentityShape,
} from '../packages/runtime/src/fixtures/customer-upgrade'
import { developmentSourceVersion } from '../packages/runtime/src/source-version'
import { readPendingGrant } from '../packages/runtime/src/update-pending'
import { mintUpdateSigningKey } from '../packages/runtime/src/update-signing-key'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SKEW_DIR = process.env.PODIUM_SKEW_DIR ?? join(dirname(ROOT), 'podium-skew-checkouts')
const OLD_DAEMON = join(SKEW_DIR, 'v0.1.0')
const OLD_SERVER = join(SKEW_DIR, 'v0.1.1-edge.4')
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'podium-skew-'))

/** Missing artifacts fail admission — a skipped skew row is not a green one. */
function requireCheckout(dir: string, tag: string): string {
  const cli = join(dir, 'scripts', 'cli.ts')
  if (!existsSync(cli)) {
    throw new Error(
      `skew lane requires the real ${tag} tree at ${dir} (run \`bun scripts/prepare-skew-checkouts.ts\`); refusing to skip a wire-skew acceptance row`,
    )
  }
  const expected =
    tag === 'v0.1.0'
      ? '241dd542e1494c68080d5fd2ef441d7c2e195b12'
      : 'd09e5d47a4c3200c2ded231269d91ff0d1d90cd1'
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()).toBe(
    expected,
  )
  return cli
}

const children: ChildProcess[] = []
async function stopChildren(): Promise<void> {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
      // Each runtime owns a process group, including any server/daemon children.
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }
      if (child.exitCode === null && child.signalCode === null) await closed
    }),
  )
}
const interrupt = () => {
  void stopChildren().finally(() => process.exit(130))
}
const terminate = () => {
  void stopChildren().finally(() => process.exit(143))
}
process.once('SIGINT', interrupt)
process.once('SIGTERM', terminate)
afterEach(stopChildren)
afterAll(async () => {
  process.removeListener('SIGINT', interrupt)
  process.removeListener('SIGTERM', terminate)
  await stopChildren()
  rmSync(TEST_ROOT, { recursive: true, force: true })
})

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'PODIUM_AGENT_RELAY',
    'PODIUM_ISSUE_RELAY',
    'PODIUM_SESSION_ID',
    'PODIUM_SESSION_INSTANCE',
    'PODIUM_HOME',
    'PODIUM_INSTANCE',
    'PODIUM_INSTANCE_UUID',
    'PODIUM_UNDER_PARENT',
    'PODIUM_SESSION_RELAY',
    'NOTIFY_SOCKET',
    'ABDUCO_SOCKET_DIR',
    'PODIUM_DEV_SOURCE_ROOT',
    'PODIUM_SUPERVISOR_MACHINE_ID',
    'PODIUM_SUPERVISOR_MACHINE_TOKEN',
    'PODIUM_SUPERVISOR_UPDATE_PUBKEY',
    'PODIUM_SUPERVISOR_SERVICE_ASSIGNMENT',
    'PODIUM_PARENT_GENERATION',
    'PODIUM_REHEARSAL',
    'PODIUM_APP_VERSION',
    'PODIUM_MACHINE_UPDATE_OWNER',
    'PODIUM_SKEW_CONTROL_PORT',
  ]) {
    delete env[key]
  }
  return Object.assign(env, extra)
}

function freePort(): number {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') })
  const port = server.port
  server.stop(true)
  if (port === undefined) throw new Error('no port')
  return port
}

const baseEnv = (stateDir: string): Record<string, string> => ({
  PODIUM_STATE_DIR: stateDir,
  PODIUM_AGENT_HOME: join(stateDir, 'agent-home'),
  PODIUM_HOOK_PORT: String(freePort()),
  PODIUM_AGENT_RELAY_PORT: String(freePort()),
  PODIUM_HOST: '127.0.0.1',
  PODIUM_NO_RELAY: '1',
  PODIUM_NO_SCOPE: '1',
  PODIUM_ADOPT_STATE: '1',
  PODIUM_PTY_BACKEND: 'bun-terminal',
  // The v0.1.0 and edge.4 daemons this lane runs spawn on abduco, and the current one
  // adopts abduco sessions (POD-4986); point every one at no binary so none of them
  // reaches a real abduco on this machine.
  PODIUM_ABDUCO: join(TEST_ROOT, 'no-abduco'),
})

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  label: string | (() => string),
  timeoutMs = 45_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn().catch(() => undefined)
    if (value !== undefined && value !== false) return value as T
    await Bun.sleep(400)
  }
  throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`)
}

interface Server {
  port: number
  api: ReturnType<typeof createTRPCClient<AppRouter>>
  reachable(): Promise<boolean>
  controlPort: number
}

/** Boot an all-in-one server from a given tree (current or an old checkout). */
async function bootServer(
  cli: string,
  cwd: string,
  tag: string,
  stateDir = join(TEST_ROOT, `srv-${tag}`),
  sourceOnly = false,
): Promise<Server> {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ mode: 'all-in-one' }))
  const port = freePort()
  const controlPort = freePort()
  const child = spawn(
    process.execPath,
    sourceOnly
      ? ['--conditions=@podium/source', join(ROOT, 'scripts/fixtures/customer-upgrade-server.ts')]
      : [
          '--conditions=@podium/source',
          cli,
          '--instance',
          `skew-${tag}`,
          cwd === OLD_DAEMON ? 'server' : 'parent',
          '--takeover',
        ],
    {
      cwd,
      detached: true,
      env: cleanEnv({
        ...baseEnv(stateDir),
        PODIUM_INSTANCE: `skew-${tag}`,
        PODIUM_PORT: String(port),
        ...(sourceOnly ? { PODIUM_SKEW_CONTROL_PORT: String(controlPort) } : {}),
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let log = ''
  child.stdout?.on('data', (c) => (log += c))
  child.stderr?.on('data', (c) => (log += c))
  children.push(child)
  const reachable = async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/version`)).ok
    } catch {
      return false
    }
  }
  await waitFor(
    async () => (await reachable()) || undefined,
    () => `${tag} server boot\n${log.slice(-1500)}`,
  )
  const api = createTRPCClient<AppRouter>({
    links: [httpBatchLink({ headers: TRPC_REQUEST_HEADERS, url: `http://127.0.0.1:${port}/trpc` })],
  })
  return { port, api, reachable, controlPort }
}

/** Run the tree's real daemon in the foreground, never its host persistence launcher. */
async function launchDaemon(
  cli: string,
  cwd: string,
  tag: string,
  serverPort: number,
  pairCode?: string,
  identity?: { machineId: string; token?: string },
  shape?: IdentityShape,
  installDir?: string,
) {
  const stateDir = join(TEST_ROOT, `daemon-${tag}`)
  mkdirSync(stateDir, { recursive: true })
  const machineId = identity?.machineId ?? randomUUID()
  // Both release generations persist the daemon HELLO identity here. Seed it
  // independently of the server so an unrelated online host cannot satisfy us.
  // A fresh current join has no imported legacy daemon identity. Seeding one
  // would correctly trigger missing-key recovery instead of fresh enrollment.
  if (!(cwd === ROOT && pairCode) && !existsSync(join(stateDir, 'daemon.json')))
    writeFileSync(join(stateDir, 'daemon.json'), JSON.stringify({ ...identity, machineId }), {
      mode: 0o600,
    })
  if (shape) writeIdentityShape(stateDir, shape)
  const env = cleanEnv({
    ...baseEnv(stateDir),
    PODIUM_INSTANCE: `skew-${tag}`,
    // Release builds bake this label; source builds normally report dev+SHA. The
    // checkout SHA is independently pinned above; this is the real release tree.
    ...(cwd === OLD_DAEMON ? { PODIUM_APP_VERSION: '0.1.0' } : {}),
    // Current CLI otherwise promotes remote daemon mode to a parent supervisor.
    ...(cwd === ROOT && !pairCode && !installDir ? { PODIUM_UNDER_PARENT: '1' } : {}),

    ...(installDir ? { PODIUM_HOME: installDir } : {}),
  })
  // join-config chooses systemd persistence. A bare CLI then delegates launch to
  // the host service manager; an explicit daemon subcommand stays in this group.
  const installedCandidate = cwd === ROOT && installDir
  const child = spawn(
    installedCandidate ? join(installDir, 'podium') : process.execPath,
    [
      ...(installedCandidate
        ? []
        : [
            '--conditions=@podium/source',
            shape ? join(ROOT, 'scripts/fixtures/customer-upgrade-daemon.ts') : cli,
          ]),
      'daemon',
      ...(cwd === ROOT ? ['--takeover'] : []),
      '--server',
      `ws://127.0.0.1:${serverPort}`,
      ...(pairCode ? ['--pair', pairCode] : []),
    ],
    { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let log = ''
  child.stdout?.on('data', (c) => (log += c))
  child.stderr?.on('data', (c) => (log += c))
  child.on('error', (error) => (log += `\nspawn failed: ${error.message}`))
  children.push(child)
  return {
    get machineId() {
      if (cwd === ROOT && pairCode && existsSync(join(stateDir, 'machine.json')))
        return JSON.parse(readFileSync(join(stateDir, 'machine.json'), 'utf8')).machineId as string
      return machineId
    },
    stateDir,
    exitCode: () => child.exitCode,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
      await closed
    },
    log: () =>
      `machine ${machineId}; exit=${child.exitCode}; signal=${child.signalCode}\n${log}` +
      (existsSync(join(stateDir, 'logs', 'daemon.log'))
        ? `\n${readFileSync(join(stateDir, 'logs', 'daemon.log'), 'utf8').slice(-1500)}`
        : ''),
  }
}

const currentCli = join(ROOT, 'scripts', 'cli.ts')

describe('customer upgrade skew lane', () => {
  let oldDaemonCli = ''
  let oldServerCli = ''
  beforeAll(() => {
    oldDaemonCli = requireCheckout(OLD_DAEMON, 'v0.1.0')
    oldServerCli = requireCheckout(OLD_SERVER, 'v0.1.1-edge.4')
  })

  it('already-enrolled v0.1.0 daemon confirms its first grant after supervisor takeover', async () => {
    // Obtain a genuine v0.1.0 token with the real old server/daemon ceremony.
    const old = await bootServer(oldDaemonCli, OLD_DAEMON, 'enroll-v010')
    const pairing = await old.api.machines.pairingCode.mutate()
    const captured = serverRows.machines.find((m) => m.id === 'machine-peer')!
    const enrolled = await launchDaemon(
      oldDaemonCli,
      OLD_DAEMON,
      'enrolled',
      old.port,
      pairing.code,
      { machineId: captured.id },
    )
    await waitFor(
      async () =>
        (await old.api.machines.list.query()).find((m) => m.id === enrolled.machineId && m.online),
      () => enrolled.log(),
    )
    const identity = await waitFor(
      async () => {
        const saved = JSON.parse(readFileSync(join(enrolled.stateDir, 'daemon.json'), 'utf8')) as {
          machineId: string
          token?: string
        }
        return saved.token ? saved : undefined
      },
      () => `v0.1.0 persisted token\n${enrolled.log()}`,
    )
    await enrolled.stop()
    expect(identity.machineId).toBe(captured.id)
    const tokenHash = createHash('sha256').update(identity.token!).digest('hex')

    // POD-3974's captured pre-upgrade database, with its sanitised placeholder
    // hash replaced by the token just issued by v0.1.0. No enrollment ledger and
    // no post-upgrade row injection: current server boot owns all migrations.
    const stateDir = join(TEST_ROOT, 'srv-upgraded')
    mkdirSync(stateDir, { recursive: true })
    // The server upgrades in place: its existing publisher key survives too.
    copyFileSync(
      join(TEST_ROOT, 'srv-enroll-v010', 'update-signing-key.json'),
      join(stateDir, 'update-signing-key.json'),
    )
    const db = openDatabase(join(stateDir, 'podium.db'))
    try {
      const shipped = new Set(serverReleaseMigrations.migrations)
      const release = DRIZZLE_MIGRATIONS.filter((m) => shipped.has(m.name))
      expect(release.map((m) => m.name)).toEqual(serverReleaseMigrations.migrations)
      db.exec('PRAGMA foreign_keys = OFF')
      runDrizzleMigrations(db, release)
      for (const row of serverRows.machines) {
        const machine =
          row.id === captured.id ? { ...row, token_hash: tokenHash, app_version: '0.1.0' } : row
        const keys = Object.keys(machine)
        db.prepare(
          `INSERT INTO machines (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
        ).run(...Object.values(machine))
      }
      for (const row of serverRows.sessions) {
        const keys = Object.keys(row)
        db.prepare(
          `INSERT INTO sessions (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
        ).run(...Object.values(row))
      }
      expect(db.prepare('SELECT count(*) AS n FROM machines').get()).toEqual({
        n: serverRows.machines.length,
      })
      expect(
        db
          .prepare('SELECT token_hash, owner_user_id FROM machines WHERE id = ?')
          .get(identity.machineId),
      ).toEqual({ token_hash: tokenHash, owner_user_id: 'user:sole' })
    } finally {
      db.close()
    }

    const server = await bootServer(currentCli, ROOT, 'upgraded', stateDir, true)
    const installDir = join(TEST_ROOT, 'legacy-install')
    mkdirSync(installDir)
    writeFileSync(join(installDir, 'VERSION'), '0.1.0\n')
    const daemon = await launchDaemon(
      oldDaemonCli,
      OLD_DAEMON,
      'enrolled',
      server.port,
      undefined,
      identity,
      undefined,
      installDir,
    )
    const online = await waitFor(
      async () =>
        (await server.api.machines.list.query()).find(
          (m) => m.id === identity.machineId && m.online,
        ),
      () => `enrolled v0.1.0 ready after upgrade\n${daemon.log()}`,
    )
    expect(online.id).toBe(asMachineId(identity.machineId))
    // v0.1.0 predates daemonReadiness telemetry, and machine queries (POD-8022).
    // A folder listing asked of it is refused as too old, which the server can
    // only say of a link it holds to this exact daemon: an offline machine is
    // refused `machine-offline` instead.
    const asked = await server.api.machineQueries.ask.query({
      machineId: asMachineId(identity.machineId),
      kind: 'dir.browse',
      request: { path: daemon.stateDir },
    })
    expect(asked).toMatchObject({ ok: false, reason: 'machine-too-old' })
    expect(daemon.exitCode(), daemon.log()).toBeNull()
    const upgraded = openDatabase(join(stateDir, 'podium.db'))
    try {
      expect(
        upgraded
          .prepare('SELECT credential_kind, token_hash, public_key FROM machines WHERE id = ?')
          .get(identity.machineId),
      ).toEqual({ credential_kind: 'bearer-hash', token_hash: tokenHash, public_key: null })
    } finally {
      upgraded.close()
    }
    expect(existsSync(join(stateDir, 'enrollment.ledger'))).toBe(false)

    // Deliver through the real v0.1.0 verifier, swapper and pending-marker writer.
    // The payload launches this candidate's real CLI and supervisor from source;
    // only packaging is synthetic, neither old code nor its wire is relabelled.
    const targetVersion = developmentSourceVersion(ROOT)
    const staged = join(TEST_ROOT, 'takeover-bundle')
    mkdirSync(join(staged, 'headless'), { recursive: true })
    const shell = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const launcher = `#!/bin/sh
export PODIUM_APP_VERSION=${shell(targetVersion)}
if [ "$PODIUM_UNDER_PARENT" = 1 ]; then
  echo boot >> "$PODIUM_STATE_DIR/candidate-daemon-boots"
else
  echo boot >> "$PODIUM_STATE_DIR/candidate-boots"
fi
# Source-mode parent commands already include Bun's flags and the entrypoint.
if [ "$1" = --conditions=@podium/source ]; then exec ${shell(process.execPath)} "$@"; fi
exec ${shell(process.execPath)} --conditions=@podium/source ${shell(currentCli)} "$@"
`
    for (const name of ['podium', 'podium-cli'])
      writeFileSync(join(staged, 'headless', name), launcher, { mode: 0o755 })
    writeFileSync(join(staged, 'headless', 'VERSION'), targetVersion + '\n')
    const archivePath = join(TEST_ROOT, 'takeover.tar.gz')
    execFileSync('tar', ['-czf', archivePath, '-C', staged, 'headless'])
    const archive = readFileSync(archivePath)
    // Candidate startup consolidates its copy into SQLite and retires the JSON.
    const key = JSON.parse(
      readFileSync(join(TEST_ROOT, 'srv-enroll-v010', 'update-signing-key.json'), 'utf8'),
    ) as { privateKey: string }
    const artifact = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(archive),
    })
    try {
      const outcome = await (
        await fetch(`http://127.0.0.1:${server.controlPort}`, {
          method: 'POST',
          body: JSON.stringify({
            machineId: identity.machineId,
            target: {
              version: targetVersion,
              critical: false,
              artifacts: {
                headless: {
                  delivery: 'bundle',
                  platforms: {
                    'linux-x86_64': {
                      url: `http://127.0.0.1:${artifact.port}/bundle`,
                      digest: 'sha256-' + createHash('sha256').update(archive).digest('base64'),
                      signature: sign(
                        null,
                        archive,
                        createPrivateKey({
                          key: Buffer.from(key.privateKey, 'base64'),
                          format: 'der',
                          type: 'pkcs8',
                        }),
                      ).toString('base64'),
                    },
                  },
                },
              },
            },
          }),
        })
      ).json()
      expect(outcome).toMatchObject({ result: 'granted' })
      await waitFor(
        async () => daemon.exitCode() !== null || undefined,
        () => `old daemon applies first grant\n${daemon.log()}`,
      )
      expect(daemon.exitCode(), daemon.log()).toBe(0)
      // This is the marker location produced by the actual old bootstrap, not
      // one seeded by the test. Default installs use ~/.podium/runtime too.
      const runtimeDir = join(daemon.stateDir, 'runtime')
      const pending = readPendingGrant(runtimeDir)
      expect(pending).toMatchObject({ targetVersion, previousVersion: '0.1.0' })
      expect(existsSync(join(runtimeDir, 'machine-update.json'))).toBe(false)
      expect(readInstanceStateIdentity(daemon.stateDir)).toEqual({
        version: 1,
        instanceId: 'skew-enrolled',
      })
      const restartedAt = Date.now()
      const candidate = await launchDaemon(
        currentCli,
        ROOT,
        'enrolled',
        server.port,
        undefined,
        identity,
        undefined,
        installDir,
      )
      const evidence = await waitFor(
        async () => {
          const result = (await (await fetch(`http://127.0.0.1:${server.controlPort}`)).json()) as {
            grants: { grantId: string }[]
            statuses: { machineId: string; message: UpdateStatusMessage }[]
            fleet: { id: string; state: string; presenceSource?: string }[]
          }
          return result.fleet.some((m) => m.id === identity.machineId && m.state === 'current') &&
            result.statuses.some(
              ({ machineId, message }) =>
                machineId === identity.machineId &&
                message.grantId === pending!.grantId &&
                message.state === 'current' &&
                message.phaseDetail === 'current',
            )
            ? result
            : undefined
        },
        () => `FIRST grant confirmation after supervisor takeover\n${candidate.log()}`,
        45_000,
      )
      expect(Date.now() - restartedAt).toBeLessThan(45_000)
      expect(evidence.fleet.find((m) => m.id === identity.machineId)?.presenceSource).toBe(
        'supervisor',
      )
      expect(evidence.grants.map((g) => g.grantId)).toEqual([pending!.grantId])
      expect(readPendingGrant(runtimeDir)).toBeNull()
      expect(existsSync(join(runtimeDir, 'machine-update.json'))).toBe(false)
      expect(
        readFileSync(join(daemon.stateDir, 'candidate-boots'), 'utf8').trim().split('\n'),
      ).toHaveLength(1)
      expect(
        readFileSync(join(daemon.stateDir, 'candidate-daemon-boots'), 'utf8').trim().split('\n'),
      ).toHaveLength(1)
      expect(candidate.exitCode(), candidate.log()).toBeNull()
      expect(readInstanceStateIdentity(daemon.stateDir)).toEqual({
        version: 2,
        instanceId: 'skew-enrolled',
        instanceUuid: expect.stringMatching(INSTANCE_UUID_PATTERN),
      })
      console.log(
        JSON.stringify({
          firstGrantConfirmed: pending!.grantId,
          confirmationMs: Date.now() - restartedAt,
          grants: evidence.grants.length,
          supervisorBoots: 1,
          daemonBoots: 1,
        }),
      )
    } finally {
      artifact.stop(true)
    }
    expect(await server.reachable()).toBe(true)
  }, 120_000)

  it('fresh v0.1.0 pairing refuses actionably and preserves the code for a current daemon', async () => {
    const server = await bootServer(currentCli, ROOT, 'new')
    const pairing = await server.api.machines.pairingCode.mutate()
    const daemon = await launchDaemon(
      oldDaemonCli,
      OLD_DAEMON,
      'old-daemon',
      server.port,
      pairing.code,
    )
    await waitFor(
      async () => daemon.exitCode() ?? undefined,
      () => `legacy pairing refusal\n${daemon.log()}`,
    )
    expect(daemon.exitCode()).toBe(78)
    expect(daemon.log()).toContain(
      'Daemon 0.1.0 cannot pair with this server: keypair enrollment is required; install the current daemon and pair again.',
    )
    expect(
      (await server.api.machines.list.query()).find((m) => m.id === daemon.machineId),
    ).toBeUndefined()
    const current = await launchDaemon(currentCli, ROOT, 'retry-current', server.port, pairing.code)
    const online = await waitFor(
      async () =>
        (await server.api.machines.list.query()).find(
          (m) => m.id === current.machineId && m.online,
        ),
      () => `current daemon reuses unconsumed code\n${current.log()}`,
    )
    expect(online.id).toBe(asMachineId(current.machineId))
    expect(online.online).toBe(true)
    expect(await server.reachable()).toBe(true)
  }, 120_000)

  it('new daemon + old server: a refused protocol preserves service and the release credential', async () => {
    // The old server (wire 2) does not gate the daemon HELLO on version, so a
    // current daemon that dials `/daemon` with no `?v=` is admitted. The design's
    // first branch: it connects, the old server returns no binding
    // confirmations, recovery is SKIPPED (never quarantine), and service holds.
    const server = await bootServer(oldServerCli, OLD_SERVER, 'old-server')
    const pairing = (await server.api.machines.pairingCode.mutate()) as { code: string }
    // Upgrade a genuinely enrolled release credential. Fresh current enrollment
    // belongs to the supervisor/keypair protocol the old server did not implement.
    const prior = await launchDaemon(
      oldDaemonCli,
      OLD_DAEMON,
      'new-daemon',
      server.port,
      pairing.code,
    )
    await waitFor(
      async () =>
        (await server.api.machines.list.query()).find((m) => m.id === prior.machineId && m.online),
      () => prior.log(),
    )
    const identity = await waitFor(
      async () => {
        const saved = JSON.parse(readFileSync(join(prior.stateDir, 'daemon.json'), 'utf8')) as {
          machineId: string
          token?: string
        }
        return saved.token ? saved : undefined
      },
      () => prior.log(),
    )
    await prior.stop()
    await waitFor(
      async () =>
        (await server.api.machines.list.query()).find((m) => m.id === prior.machineId && !m.online),
      'old daemon disconnect before candidate reconnect',
    )
    const startupFiles = [
      'instance.json',
      'config.json',
      'daemon.json',
      'machine.id',
      'supervisor.json',
      'connectivity.json',
      'machine.key',
      'daemon.secret',
    ]
    const startupBytes = () =>
      startupFiles.map((name) => {
        const path = join(prior.stateDir, name)
        return [name, existsSync(path) ? readFileSync(path, 'base64') : null]
      })
    const beforeRefusal = startupBytes()
    const daemon = await launchDaemon(
      currentCli,
      ROOT,
      'new-daemon',
      server.port,
      undefined,
      identity,
    )

    // The current daemon asks the server's live directory before dialing; an
    // old server has none, so the daemon refuses to bare-dial and backs off.
    // That refusal must preserve the old service and credential, rather than
    // quarantine or silently enroll another row.
    await waitFor(
      async () => daemon.log().includes('the server is older than this daemon') || undefined,
      () => daemon.log(),
    )
    expect(await server.reachable()).toBe(true)
    expect(
      (await server.api.machines.list.query()).find((m) => m.id === daemon.machineId)?.online,
    ).toBe(false)
    await daemon.stop()
    // A refused candidate preserves every file the retained release reads at
    // startup. Its runtime logs/locks/outboxes may remain: the real restart
    // below must still serve with those observations present.
    expect(startupBytes()).toEqual(beforeRefusal)
    const restored = await launchDaemon(
      oldDaemonCli,
      OLD_DAEMON,
      'new-daemon',
      server.port,
      undefined,
      identity,
    )
    await waitFor(
      async () =>
        (await server.api.machines.list.query()).find(
          (m) => m.id === restored.machineId && m.online,
        ),
      () => restored.log(),
    )
    // The retained v0.1.0 daemon holds the link again: refused as too old, not offline.
    const asked = await server.api.machineQueries.ask.query({
      machineId: asMachineId(restored.machineId),
      kind: 'dir.browse',
      request: { path: restored.stateDir },
    })
    expect(asked).toMatchObject({ ok: false, reason: 'machine-too-old' })
    expect(await server.reachable()).toBe(true)
  }, 120_000)

  it('POD-4058: the old server refuses a newer wire on the daemon URL, and the update path stays reachable', async () => {
    // The wire-refused daemon is the acceptor gate: a peer that advertises a
    // version above the old server's window on the connect URL is refused with
    // 426 before any socket is accepted. Asserted directly against the running
    // old server, so the "defined result" is the refusal itself, not a hang.
    const server = await bootServer(oldServerCli, OLD_SERVER, 'old-server-wire')
    const upgrade = {
      connection: 'upgrade',
      upgrade: 'websocket',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
    }
    const status = async (v: number) =>
      (await fetch(`http://127.0.0.1:${server.port}/daemon?v=${v}`, { headers: upgrade })).status
    // A wire above the old server's CLIENT_WIRE_VERSION (2) is refused outright.
    expect(await status(3)).toBe(426)
    // A wire the old server supports is NOT refused for version (the WS
    // handshake itself fails these synthetic headers, but never with 426).
    expect(await status(2)).not.toBe(426)
    // Coordinator-first ordering holds: the refusal does not take the server
    // down, so the update path the daemon must reach is still answering.
    expect((await fetch(`http://127.0.0.1:${server.port}/version`)).status).toBe(200)
  }, 120_000)
})

// These rows require only the candidate tree. Missing old executables still fail
// the separate skew describe above, never silently skip its cross-version rows.
describe('customer upgrade real-install identities', () => {
  for (const shape of identityShapes) {
    it(`${shape.name}: first candidate boot authenticates ONLINE without inventing a machine`, async () => {
      const stateDir = join(TEST_ROOT, `shape-${shape.name}`)
      mkdirSync(stateDir)
      writeIdentityShape(stateDir, shape)
      writeFileSync(
        join(stateDir, 'update-signing-key.json'),
        JSON.stringify(mintUpdateSigningKey()),
      )
      const hash = createHash('sha256').update(shape.token).digest('hex')
      const db = openDatabase(join(stateDir, 'podium.db'))
      try {
        const shipped = new Set(serverReleaseMigrations.migrations)
        runDrizzleMigrations(
          db,
          DRIZZLE_MIGRATIONS.filter((m) => shipped.has(m.name)),
        )
        for (const row of serverRows.machines) {
          const machine = row.id === shape.authenticatedId ? { ...row, token_hash: hash } : row
          const keys = Object.keys(machine)
          db.prepare(
            `INSERT INTO machines (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
          ).run(...Object.values(machine))
        }
        expect(db.prepare('SELECT count(*) AS n FROM machines').get()).toEqual({
          n: serverRows.machines.length,
        })
        for (const id of shape.absentIds)
          expect(db.prepare('SELECT id FROM machines WHERE id = ?').get(id)).toBeUndefined()
        for (const id of shape.historicalIds)
          expect(db.prepare('SELECT hostname FROM machines WHERE id = ?').get(id)).toEqual({
            hostname: 'laptop',
          })
      } finally {
        db.close()
      }
      const server = await bootServer(currentCli, ROOT, shape.name, stateDir, true)
      const daemon = await launchDaemon(
        currentCli,
        ROOT,
        shape.name,
        server.port,
        undefined,
        { machineId: shape.authenticatedId },
        shape,
      )
      await waitFor(
        async () =>
          (await server.api.machines.list.query()).find(
            (m) => m.id === shape.authenticatedId && m.online,
          ),
        () => `first ${shape.name} attach\n${daemon.log()}`,
      )
      expect(daemon.exitCode(), daemon.log()).toBeNull()
      const machines = await server.api.machines.list.query()
      expect(machines.map((m) => m.id).sort()).toEqual(
        serverRows.machines.map((m) => asMachineId(m.id)).sort(),
      )
      for (const root of [stateDir, daemon.stateDir]) {
        const saved = JSON.parse(readFileSync(join(root, 'machine.json'), 'utf8'))
        expect(saved.machineId).toBe(shape.authenticatedId)
        expect(saved.daemon).toMatchObject(shape.daemon)
        if (shape.supervisor) expect(saved.supervisor).toMatchObject(shape.supervisor)
        else expect(saved.supervisor).toBeUndefined()
        expect(saved.legacy).toEqual({ machineId: shape.machineIdFile.trim() })
      }
      const upgraded = openDatabase(join(stateDir, 'podium.db'))
      try {
        expect(
          upgraded
            .prepare('SELECT token_hash FROM machines WHERE id = ?')
            .get(shape.authenticatedId),
        ).toEqual({ token_hash: hash })
        // The live daemon refreshes its own hostname; historical rows stay untouched.
        for (const id of shape.historicalIds.filter((id) => id !== shape.authenticatedId))
          expect(upgraded.prepare('SELECT hostname FROM machines WHERE id = ?').get(id)).toEqual({
            hostname: 'laptop',
          })
      } finally {
        upgraded.close()
      }
      await daemon.stop()
    }, 90_000)
  }
})
