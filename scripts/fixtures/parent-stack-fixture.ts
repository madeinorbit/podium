/**
 * A miniature Podium stack for real-process parent tests [POD-2505].
 *
 * WHY A FIXTURE AND NOT THE REAL BINARY: the behaviours under test are process
 * LIFECYCLE — a crash restarting on a backoff ladder, a refusal staying parked,
 * a successor being watched over HTTP and then killed when it never arrives.
 * Each needs several real spawns and several real deaths, and the full stack
 * takes tens of seconds to reach `daemonConnected` once. So this file plays the
 * three roles the parent knows (`server`, `daemon`, `parent`) with the same
 * INVOCATION SHAPE the real CLI has, and the parent under test is the real
 * `ParentProcess`, spawning real OS processes, dying for real.
 *
 * The full-stack proof — that this shape matches the real one — is
 * scripts/parent-supervised-stack.integration.test.ts, which drives
 * scripts/cli.ts itself.
 *
 * Invoked as `bun --conditions=@podium/source parent-stack-fixture.ts <role> …`,
 * which is exactly what `installInvocation` builds when PODIUM_PARENT_CLI is set.
 *
 * Env knobs (all optional):
 *   FIXTURE_EXIT_AFTER_MS / FIXTURE_EXIT_CODE   — die on cue: crash (1) or refuse (78)
 *   FIXTURE_SERVER_NEVER_HEALTHY=1              — bind, but never report the daemon connected
 *   FIXTURE_SERVER_HEALTH_DELAY_MS               — delay the connected health bit after bind
 *   FIXTURE_SERVER_READY_DELAY_MS                — bind, but delay the ready frame on the line
 *   FIXTURE_SERVER_NEVER_READY=1                 — bind and serve, but never report ready
 *
 * `run/fixture-<role>-never-ready` does the same as the NEVER_READY env, but is
 * a FILE, so a test can arm it partway through a run: only roles spawned after
 * it appears stay silent on their line. That is how a successor's children can
 * be held back while the outgoing parent's identical children came up.
 *   FIXTURE_SERVER_REFUSE_START=1               — exit before binding
 *   FIXTURE_HANDOVER_TIMEOUT_MS                 — shorten the 90s successor gate
 *   FIXTURE_RELEASE_HAD_MIGRATIONS=1|0          — what the swap would have reported
 *
 * THE FLEET PLANE (POD-3767). With `FIXTURE_FLEET_SERVER_URL` set, the parent
 * role also dials a real coordinator's `/machine` socket, wired the way
 * apps/cli/src/cli.ts wires it: `loadSupervisorState` (which imports a legacy
 * `daemon.json` credential), `claimSupervisorGeneration` before anything can
 * speak for the machine, the incarnation in both the hello and the successor's
 * environment, and `cedeFleetSocket`/`resumeFleetSocket` on the handover. That
 * is what makes a fleet of these processes a fleet rather than a simulation.
 *   FIXTURE_FLEET_SERVER_URL                    — coordinator to dial; unset = no fleet plane
 *   FIXTURE_FLEET_PAIR_CODE                     — pair with this code when there is no token yet
 *   FIXTURE_FLEET_LEGACY=1                      — a parent from BEFORE the fence: it claims no
 *                                                 incarnation, sends no `supervisorGeneration`,
 *                                                 and hands its successor none either
 *   FIXTURE_FLEET_INSTALL_KIND                  — reported install kind (default `installed`)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addSink, createConsoleSink } from '@podium/logger'

addSink(createConsoleSink())

const role = process.argv[2]
const stateDir = process.env.PODIUM_STATE_DIR ?? process.env.PODIUM_HOME ?? process.cwd()
/**
 * The INSTALL directory, which a rollback RENAMES. Usually the same directory as
 * the state dir in these tests; the rollback case points them at siblings,
 * because `run/` (pidfiles, the request channel, these logs) has to survive the
 * rename that swaps `.old` back into place.
 */
const installDir = process.env.PODIUM_HOME ?? stateDir
const runDir = join(stateDir, 'run')
const port = Number(process.env.PODIUM_PORT ?? 0)
const daemonMarker = join(runDir, 'fixture-daemon.alive')
const serverMarker = join(runDir, 'fixture-server.pid')

mkdirSync(runDir, { recursive: true })

/**
 * Append-only ledger of every fixture process that ever started, so a test can
 * count SPAWNS rather than sample "is something running now" — the difference
 * between "the parent restarted it" and "it never died".
 */
const spawnLog = join(runDir, 'fixture-spawns.log')
function recordSpawn(): void {
  appendFileSync(spawnLog, `${role} ${process.pid} ${Date.now()}\n`)
}

/** Role-scoped first, so one env can crash the daemon and leave the server up. */
function envForRole(suffix: string): string | undefined {
  return process.env[`FIXTURE_${role?.toUpperCase()}_${suffix}`] ?? process.env[`FIXTURE_${suffix}`]
}

/** Die on cue, so a test can drive a crash or a refusal at a known moment. */
function armScheduledExit(): void {
  const afterMs = Number(envForRole('EXIT_AFTER_MS') ?? 0)
  if (!afterMs) return
  const code = Number(envForRole('EXIT_CODE') ?? 1)
  setTimeout(() => {
    console.error(`[fixture:${role}] scheduled exit ${code}`)
    process.exit(code)
  }, afterMs).unref?.()
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** The fixture's stand-in for `--takeover`: evict whoever holds the port. */
async function takeoverPort(): Promise<void> {
  if (!existsSync(serverMarker)) return
  const held = Number(readFileSync(serverMarker, 'utf8').trim())
  if (!held || held === process.pid || !alive(held)) return
  try {
    process.kill(held, 'SIGTERM')
  } catch {
    /* already gone */
  }
  for (let i = 0; i < 50 && alive(held); i++) {
    await new Promise((r) => setTimeout(r, 100))
  }
  if (alive(held)) {
    try {
      process.kill(held, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

/**
 * This process's end of the private line to the parent that spawned it, opened
 * exactly as apps/cli/src/cli.ts opens it. The parent's health gate waits for
 * the `ready` frame on this line (POD-3762), so a fixture role that did not
 * open one would be a child that never comes up.
 */
async function openLifecycleLine(lifecycleRole: 'server' | 'daemon') {
  const { connectLifecycleChannel } = await import('../../packages/runtime/src/lifecycle-channel')
  return connectLifecycleChannel({ role: lifecycleRole, version: installedVersion() })
}

/** Report ready on the line, honouring the delay/never knobs a test may have set. */
function reportReady(
  lifecycle: { ready: (extra?: { port?: number }) => boolean } | undefined,
  extra: { port?: number },
): void {
  if (
    envForRole('NEVER_READY') === '1' ||
    existsSync(join(runDir, `fixture-${role}-never-ready`))
  ) {
    console.error(`[fixture:${role}] never reporting ready`)
    return
  }
  const delay = Number(envForRole('READY_DELAY_MS') ?? 0)
  if (!delay) {
    lifecycle?.ready(extra)
    return
  }
  setTimeout(() => {
    console.error(`[fixture:${role}] reporting ready after ${delay}ms`)
    lifecycle?.ready(extra)
  }, delay).unref?.()
}

/**
 * ASK THE SUPERVISOR FOR SOMETHING, THROUGH THE REAL PRODUCTION CODE (POD-3763).
 *
 * `parent-control` reaches the line through the process-level link that
 * `connectLifecycleChannel` registered above — the same way the real server's
 * update step reaches it — so this exercises the inlet choice, the frame, the
 * correlation and the answer, over the descriptor the real spawn handed down.
 * The outcome goes to a file because the line itself is what is under test.
 */
async function makeControlAsk(): Promise<void> {
  const ask = envForRole('ASK')
  if (!ask) return
  const control = await import('../../packages/runtime/src/parent-control')
  const note = (value: unknown): void =>
    writeFileSync(join(runDir, `fixture-${role}-ask.json`), JSON.stringify(value))
  try {
    if (ask === 'swap') {
      const result = await control.requestParentSwap({
        expectedVersion: envForRole('ASK_VERSION') ?? '2.0.0',
        target: { version: envForRole('ASK_VERSION') ?? '2.0.0', critical: false, artifacts: {} },
      })
      note({ ok: true, ...result })
      return
    }
    await control.requestParentTopology({ children: ['server'], health: 'none' })
    note({ ok: true })
  } catch (error) {
    note({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

function installedVersion(): string {
  try {
    return readFileSync(join(installDir, 'VERSION'), 'utf8').trim()
  } catch {
    return process.env.PODIUM_APP_VERSION ?? 'dev'
  }
}

async function runServer(): Promise<void> {
  recordSpawn()
  const lifecycle = await openLifecycleLine('server')
  if (process.env.FIXTURE_SERVER_REFUSE_START === '1') {
    console.error('[fixture:server] refusing to start')
    lifecycle?.stopping('refusing to start')
    process.exit(78)
  }
  await takeoverPort()
  // The version is read ONCE, at boot, exactly like a real binary's baked
  // version: a test "swaps the bundle" by writing VERSION and handing over.
  const version = installedVersion()
  let janitorProgress = 0
  const janitorState = process.env.FIXTURE_JANITOR_STATE ?? 'running'
  const healthReadyAt = Date.now() + Number(process.env.FIXTURE_SERVER_HEALTH_DELAY_MS ?? 0)
  if (process.env.FIXTURE_JANITOR_WEDGED !== '1') {
    setInterval(() => (janitorProgress += 1), 200).unref?.()
  }
  const daemonConnected = (): boolean => {
    if (process.env.FIXTURE_SERVER_NEVER_HEALTHY === '1' || Date.now() < healthReadyAt) return false
    if (!existsSync(daemonMarker)) return false
    const pid = Number(readFileSync(daemonMarker, 'utf8').trim())
    return Boolean(pid) && alive(pid)
  }
  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/health') return new Response('ok')
      if (url.pathname === '/version') {
        return Response.json({
          appVersion: version,
          daemonConnected: daemonConnected(),
          components: {
            daemon: { state: daemonConnected() ? 'connected' : 'disconnected' },
            janitor: { state: janitorState, progressVersion: janitorProgress },
          },
        })
      }
      return new Response('not found', { status: 404 })
    },
  })
  writeFileSync(serverMarker, String(process.pid))
  console.error(`[fixture:server] pid ${process.pid} version ${version} port ${server.port}`)
  // Bound and serving: only now is this server's own line worth anything.
  reportReady(lifecycle, { port: server.port })
  void makeControlAsk()
  const bye = (): void => {
    lifecycle?.stopping('signal')
    try {
      if (readFileSync(serverMarker, 'utf8').trim() === String(process.pid)) rmSync(serverMarker)
    } catch {
      /* ignore */
    }
    process.exit(0)
  }
  process.on('SIGTERM', bye)
  process.on('SIGINT', bye)
  armScheduledExit()
}

async function runDaemon(): Promise<void> {
  recordSpawn()
  const lifecycle = await openLifecycleLine('daemon')
  writeFileSync(daemonMarker, String(process.pid))
  console.error(`[fixture:daemon] pid ${process.pid}`)
  reportReady(lifecycle, {})
  const bye = (): void => {
    lifecycle?.stopping('signal')
    try {
      if (readFileSync(daemonMarker, 'utf8').trim() === String(process.pid)) rmSync(daemonMarker)
    } catch {
      /* ignore */
    }
    process.exit(0)
  }
  process.on('SIGTERM', bye)
  process.on('SIGINT', bye)
  setInterval(() => {}, 1_000)
  armScheduledExit()
}

/**
 * THIS PARENT'S END OF THE FLEET PLANE [POD-3767].
 *
 * Everything here is the production wiring from apps/cli/src/cli.ts, in the same
 * ORDER, because the order is the contract:
 *
 *   1. `loadSupervisorState` — which is where a machine on the old stable gets
 *      upgraded: it finds no `supervisor.json`, imports the credential out of
 *      the legacy `daemon.json` a 0.1.0 install left behind, and writes the new
 *      file. The machine keeps its identity across the upgrade or it is a new
 *      machine to the coordinator, which is the lockout this issue exists to
 *      rule out.
 *   2. `claimSupervisorGeneration` — BEFORE anything can speak for the machine,
 *      and claimed even when this process never attaches, so the counter cannot
 *      repeat.
 *   3. The incarnation rides in the hello AND in `ParentProcess`, which hands
 *      the successor its own number.
 *
 * `FIXTURE_FLEET_LEGACY=1` omits all of step 2 and 3 rather than faking a zero:
 * a parent built before the fence does not know the field exists, so it neither
 * claims an incarnation nor passes one on. That is the mixed-fleet peer, and it
 * has to be built by ABSENCE — a hard-coded `supervisorGeneration: 0` would
 * exercise a wire shape no shipped build ever sends.
 */
async function openFleetPlane(): Promise<
  | undefined
  | {
      generation?: number
      cede: () => void
      resume: () => void
      report: () => void
      start: (snapshot: () => unknown) => void
    }
> {
  const serverUrl = process.env.FIXTURE_FLEET_SERVER_URL
  if (!serverUrl) return undefined
  const {
    claimSupervisorGeneration,
    createMachineSupervisorConnection,
    fallbackAssignment,
    loadSupervisorState,
  } = await import('../../packages/runtime/src/machine-supervisor')
  const { machineServiceReport } = await import('../../packages/runtime/src/parent-supervisor')
  const legacy = process.env.FIXTURE_FLEET_LEGACY === '1'
  const state = loadSupervisorState(stateDir)
  const generation = legacy ? undefined : claimSupervisorGeneration(state, stateDir)
  const assignment = fallbackAssignment('all-in-one')
  let connection: ReturnType<typeof createMachineSupervisorConnection> | undefined
  return {
    ...(generation === undefined ? {} : { generation }),
    cede: () => connection?.close(),
    resume: () => connection?.reconfigure(),
    report: () => connection?.report(),
    start: (snapshot) => {
      connection = createMachineSupervisorConnection({
        serverUrl,
        stateDir,
        state,
        // Every live dial resolves its address through /live/where (POD-9105).
        liveDirectory: true,
        ...(process.env.FIXTURE_FLEET_PAIR_CODE
          ? { pairCode: process.env.FIXTURE_FLEET_PAIR_CODE }
          : {}),
        build: {
          appVersion: installedVersion(),
          installKind: (process.env.FIXTURE_FLEET_INSTALL_KIND ?? 'installed') as 'installed',
          ...(generation === undefined ? {} : { supervisorGeneration: generation }),
        },
        deliveryCaps: ['update.delivery.feed'],
        report: () =>
          machineServiceReport({
            snap: snapshot() as never,
            assignment,
            running: assignment,
          }),
        onGrant: () => {
          /* this fixture never installs a payload; the update lanes own that */
        },
      })
      connection.start()
    },
  }
}

/**
 * A successor parent, wired the way apps/cli/src/cli.ts wires the real one:
 * handlers first, then (because it is a successor) NO reclaim of the pidfile
 * until its own health gate passes.
 */
async function runParent(): Promise<void> {
  recordSpawn()
  const { ParentProcess, PARENT_SUCCESSOR_ENV } = await import(
    '../../packages/runtime/src/parent-process'
  )
  const { registerProcess } = await import('../../packages/runtime/src/run-registry')
  const { sdNotify } = await import('../../packages/runtime/src/sd-notify')
  const isSuccessor = process.env[PARENT_SUCCESSOR_ENV] === '1'
  const fleet = await openFleetPlane()
  const children = (process.env.FIXTURE_PARENT_CHILDREN?.split(',') ?? [
    'server',
    'daemon',
  ]) as Array<'server' | 'daemon'>
  const notifyLog = join(runDir, 'fixture-notify.log')
  const parent = new ParentProcess({
    port,
    installDir,
    stateDir,
    installBinary: process.execPath,
    children,
    env: { ...process.env, PODIUM_PARENT_CLI: import.meta.filename },
    // MIRRORED, NOT REPLACED: the real `sdNotify` still runs (so the fake
    // NOTIFY_SOCKET path is genuinely exercised), and the file gives the test an
    // ORDERED record — which is what finding 4 is about: MAINPID must come after
    // the health gate, never before, and never at all when handover fails.
    notify: (state) => {
      appendFileSync(notifyLog, `${state}\n`)
      sdNotify(state)
    },
    ...(process.env.FIXTURE_WEDGED_AFTER_MS
      ? { componentWedgedMs: Number(process.env.FIXTURE_WEDGED_AFTER_MS) }
      : {}),
    ...(process.env.FIXTURE_PET_EVERY_MS
      ? { watchdogPetMs: Number(process.env.FIXTURE_PET_EVERY_MS) }
      : {}),
    // The real gate is 90s. A test that has to watch the ABORT path — kill the
    // successor, decide about `.old`, come back serving — cannot wait that out.
    ...(process.env.FIXTURE_HANDOVER_TIMEOUT_MS
      ? { handoverTimeoutMs: Number(process.env.FIXTURE_HANDOVER_TIMEOUT_MS) }
      : {}),
    ...(process.env.FIXTURE_RELEASE_HAD_MIGRATIONS
      ? { releaseHadMigrations: process.env.FIXTURE_RELEASE_HAD_MIGRATIONS === '1' }
      : {}),
    claimRole: isSuccessor
      ? () => registerProcess('parent', { reclaimExisting: false, port }).then(() => undefined)
      : undefined,
    // A swap the parent can actually run, so a `swap` ask on a child's line has
    // a real answer to come back with. `FIXTURE_SWAP_DELAY_MS` holds it open,
    // which is how a test can kill this parent with a request in flight.
    ...(process.env.FIXTURE_SWAP === '1'
      ? {
          performUpdateSwap: async (target: unknown) => {
            // WRITTEN BEFORE THE WAIT, so a test can observe the request is
            // actually IN FLIGHT rather than guessing from a delay.
            writeFileSync(
              join(runDir, 'fixture-swap-started.json'),
              JSON.stringify({ at: Date.now() }),
            )
            const delay = Number(process.env.FIXTURE_SWAP_DELAY_MS ?? 0)
            if (delay) await new Promise((r) => setTimeout(r, delay))
            if (process.env.FIXTURE_SWAP_ERROR) throw new Error(process.env.FIXTURE_SWAP_ERROR)
            return {
              version: String((target as { version: string }).version),
              swapped: true,
              releaseHadMigrations: process.env.FIXTURE_SWAP_MIGRATIONS === '1',
            }
          },
        }
      : {}),
    // What apps/cli/src/cli.ts passes, and what makes `successorReady` real: an
    // outgoing parent hands over only to a successor that PUBLISHED its own
    // readiness, which a successor does only once its own health gate passed.
    runningIdentity: { version: installedVersion() },
    // THE FLEET PLANE, all four of the deps cli.ts passes together or none of
    // them. `supervisorGeneration` is what stamps the successor's environment;
    // omitting it (a pre-fence parent) must leave the successor unstamped too.
    ...(fleet
      ? {
          ...(fleet.generation === undefined ? {} : { supervisorGeneration: fleet.generation }),
          onSnapshot: () => fleet.report(),
          cedeFleetSocket: () => fleet.cede(),
          resumeFleetSocket: () => fleet.resume(),
        }
      : {}),
  })
  parent.installSignalHandlers()
  if (!isSuccessor) await registerProcess('parent', { port })
  console.error(
    `[fixture:parent] pid ${process.pid} successor=${isSuccessor} generation=${fleet?.generation ?? 'none'}`,
  )
  // STARTED BEFORE THE HEALTH GATE, exactly as cli.ts starts it: a successor is
  // on the coordinator's fleet socket from the moment it boots, long before it
  // is healthy, which is the whole reason the incarnation fence has to exist.
  fleet?.start(() => parent.snapshot())
  await parent.start()
  console.error('[fixture:parent] READY')
}

if (role === 'server') await runServer()
else if (role === 'daemon') await runDaemon()
else if (role === 'parent') await runParent()
else {
  console.error(`parent-stack-fixture: unknown role ${role}`)
  process.exit(2)
}
