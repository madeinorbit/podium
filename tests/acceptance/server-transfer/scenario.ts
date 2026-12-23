import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SocketHub } from '@podium/client-core/socket-transport'
import { asSessionId } from '@podium/model'
import { resolveLive } from '@podium/runtime/workspace-target'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '../../../apps/server/src/router'

type Scenario =
  | 'g1'
  | 'g2'
  | 'g3'
  | 'g4a'
  | 'g4b'
  | 'g5'
  | 'g6'
  | 'g7'
  | 'g8'
  | 'g9'
  | 'g10'
  | 'g11'
  | 'g12'

interface MachineEvidence {
  primaryExited: boolean
  config: Record<string, unknown> | null
  connectivity: Record<string, unknown> | null
  sourceJournal: Record<string, unknown> | null
  transferStages: Array<Record<string, unknown>>
  machineId: string | null
  issueTitles: string[]
  health: boolean
  sentinels: {
    artifact: boolean
    transcript: boolean
    agentAfterTransfer: boolean
    /** The size of G2's large file, or null when there is none. */
    largeArtifactBytes: number | null
  }
  processes: string[]
}

const scenario = process.env.PODIUM_TRANSFER_SCENARIO as Scenario | undefined
if (
  !scenario ||
  !['g1', 'g2', 'g3', 'g4a', 'g4b', 'g5', 'g6', 'g7', 'g8', 'g9', 'g10', 'g11', 'g12'].includes(
    scenario,
  )
) {
  throw new Error(`unknown PODIUM_TRANSFER_SCENARIO: ${scenario ?? '(missing)'}`)
}

const sourceUrl = 'http://source:18787'
const targetUrl = 'http://target:18787'
const repoPath = '/fixture-repo'

// A dropped promote reply is classified only after the production RPC's intentional 120s bound.
const PROMOTE_UNCERTAINTY_WAIT_MS = 150_000
/** G2's workspace file: larger than the 512 MiB the old file copy allowed (POD-9043). */
const LARGE_ARTIFACT_BYTES = 600 * 1024 * 1024
/** The time a package of that size takes to cut, carry and import. */
const LARGE_MOVE_WAIT_MS = 15 * 60_000

/**
 * What the TLS proxy in front of a real server adds: the servers trust one proxy hop
 * (compose.yml), and a sign-in from another machine is accepted over HTTPS only.
 */
const PROXY_HEADERS = { 'x-forwarded-proto': 'https' } as const

/** The source owner's sign-in (`machine-supervisor.ts`), sent to the source and, after the move, the target. */
function ownerCookie(): string {
  return readFileSync('/coord/owner-cookie', 'utf8').trim()
}

function api(baseUrl: string): ReturnType<typeof createTRPCClient<AppRouter>> {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        headers: () => ({
          ...PROXY_HEADERS,
          'content-type': 'application/json',
          cookie: ownerCookie(),
        }),
        url: `${baseUrl}/trpc`,
      }),
    ],
  })
}

/** Waiting longer cannot help: `eventually` passes it on at once. */
class CaseFailed extends Error {}

async function eventually<T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      last = await read()
      if (accept(last)) return last
    } catch (error) {
      if (error instanceof CaseFailed) throw error
      lastError = error
    }
    await Bun.sleep(50)
  }
  throw new Error(
    `timed out waiting for ${label}; last=${JSON.stringify(last)} error=${String(lastError)}`,
  )
}

async function health(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/health`)
    return response.ok && (await response.text()) === 'ok'
  } catch {
    return false
  }
}

function evidence(role: 'source' | 'target' | 'observer'): MachineEvidence {
  return JSON.parse(readFileSync(`/coord/${role}-evidence.json`, 'utf8')) as MachineEvidence
}

function writeCoord(name: string, value: string): void {
  const path = join('/coord', name)
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, value)
  renameSync(temp, path)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function pairFleet(source: ReturnType<typeof api>) {
  const targetPairing = await source.machines.pairingCode.mutate()
  writeCoord('pair-code', `${targetPairing.code}\n`)
  const targetMachines = await eventually(
    () => source.machines.list.query(),
    (machines) => machines.some((machine) => machine.hostname === 'target' && machine.online),
    'paired target daemon',
  )
  const target = targetMachines.find((machine) => machine.hostname === 'target' && machine.online)
  assert(target, 'paired target daemon disappeared')
  const observerPairing = await source.machines.pairingCode.mutate()
  writeCoord('observer-pair-code', `${observerPairing.code}\n`)
  await eventually(
    () => source.machines.list.query(),
    (machines) => machines.some((machine) => machine.hostname === 'observer' && machine.online),
    'paired unrelated daemon',
  )
  return target
}

async function createLiveFixture(source: ReturnType<typeof api>) {
  const machines = await source.machines.list.query()
  const sourceMachine = machines.find(
    (machine) => machine.hostname !== 'target' && machine.name !== 'transfer-target',
  )
  if (!sourceMachine) throw new Error('source host machine is missing')
  const agent = await source.sessions.create.mutate({
    agentKind: 'codex',
    cwd: repoPath,
    machineId: sourceMachine.id,
  })
  const agentSessionId = asSessionId(agent.sessionId)
  const shell = await source.sessions.create.mutate({
    agentKind: 'shell',
    cwd: repoPath,
    machineId: sourceMachine.id,
  })
  const sessionId = asSessionId(shell.sessionId)
  await eventually(
    () => source.sessions.list.query(),
    (sessions) =>
      sessions.some(
        (session) =>
          session.sessionId === agentSessionId &&
          session.agentKind === 'codex' &&
          session.status === 'live',
      ) && sessions.some((session) => session.sessionId === sessionId && session.status === 'live'),
    'live deterministic agent and durable shell sessions',
  )
  // An issue's repo resolves only through a machine that reports it: the source machine is
  // told to, and the first issue waits until it has.
  await source.repos.add.mutate({ machineId: sourceMachine.id, path: repoPath })
  await eventually(
    () =>
      source.issues.create.mutate({
        repoPath,
        title: `Docker transfer sentinel ${scenario}`,
        startNow: false,
      }),
    Boolean,
    'the source machine reporting the fixture repo',
  )
  return { agentSessionId, sessionId, sourceMachine }
}

async function successCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  const { agentSessionId, sessionId, sourceMachine } = await createLiveFixture(source)
  let output = ''
  let attaches = 0
  const hub = new SocketHub({
    url: 'ws://source:18787/client',
    // Bun's WebSocket takes headers: the client socket carries the owner's sign-in.
    makeSocket: (url) =>
      new WebSocket(url, {
        headers: { ...PROXY_HEADERS, cookie: ownerCookie() },
      } as never) as never,
    // Asked before every dial, as client apps do (POD-9105). The answer names the proxy's https
    // address; there is no TLS on this network.
    resolveLive: async (ask) => {
      const answer = await resolveLive(ask, {
        headers: () => ({ ...PROXY_HEADERS, cookie: ownerCookie() }),
      })
      if (!answer.ok) return answer
      const base = answer.target.base.replace(/^https:/, 'http:')
      return { ...answer, target: { ...answer.target, base } }
    },
    viewport: { cols: 80, rows: 24, dpr: 1 },
    onError: (message) => console.error(`[transfer-fixture:native-client] ${message}`),
  })
  const connection = hub.attach(sessionId, {
    onFrame: (bytes) => {
      output += new TextDecoder().decode(bytes)
    },
    onAttached: () => {
      attaches += 1
    },
  })
  // A client app follows a move through its one adopt (followHub in client-core); this one's
  // adopt is the smallest: dial the announced server with the SAME sign-in, which the move
  // carried along (the installation section), so no new sign-in is needed.
  let relocatedTo: string | undefined
  hub.on('serverRelocation', (move) => {
    relocatedTo = move.publicUrl
    hub.retarget(move.publicUrl)
  })
  hub.connect()
  await eventually(
    () => attaches,
    (count) => count >= 1,
    'native client initial attach',
  )

  // What the source holds before the move: workspace files the package carries, and an issue.
  // G2 adds a file larger than the old copy's 512 MiB limit.
  const preMoveIssueTitle = 'Written before the move'
  const large =
    scenario === 'g2'
      ? `head -c ${LARGE_ARTIFACT_BYTES} /dev/urandom > "$PODIUM_STATE_DIR/artifacts/docker-large.bin"; `
      : ''
  connection.sendInput(
    `mkdir -p "$PODIUM_STATE_DIR/artifacts" "$PODIUM_STATE_DIR/transcripts"; ` +
      `printf artifact > "$PODIUM_STATE_DIR/artifacts/docker-transfer.txt"; ` +
      `printf transcript > "$PODIUM_STATE_DIR/transcripts/docker-transfer.txt"; ` +
      large +
      `printf '\\nSENTINELS_READY\\n'\n`,
  )
  await Promise.all([
    source.issues.create.mutate({ repoPath, title: preMoveIssueTitle, startNow: false }),
    eventually(
      () => evidence('source'),
      (value) =>
        value.sentinels.artifact &&
        value.sentinels.transcript &&
        (scenario !== 'g2' || value.sentinels.largeArtifactBytes === LARGE_ARTIFACT_BYTES),
      'source files written before the move',
      scenario === 'g2' ? LARGE_MOVE_WAIT_MS : undefined,
    ),
  ])

  const transfer = source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  // A move that ends before its package reaches the target says why, rather than a timeout: a
  // refused start, or its operation failing on the source.
  let ended: string | undefined
  transfer.then(
    (answer) => {
      if (!answer.started) ended = JSON.stringify(answer)
    },
    (error: unknown) => {
      ended = String(error)
    },
  )
  await eventually(
    async () => {
      if (existsSync('/coord/first-success-chunk-held') || ended !== undefined) return true
      const failed = (
        await source.operations.history.query({ kind: 'server-move', limit: 5 })
      ).find((entry) => entry.state === 'failed')
      if (failed) ended = JSON.stringify(failed)
      return failed !== undefined
    },
    Boolean,
    'package upload hold',
    scenario === 'g2' ? LARGE_MOVE_WAIT_MS : undefined,
  )
  assert(
    existsSync('/coord/first-success-chunk-held'),
    `the move ended before its package upload: ${ended}`,
  )
  const started = await transfer
  const activeDuringCopy = await source.operations.active.query({ group: 'lifecycle' })
  assert(activeDuringCopy?.id === started.operationId, 'active operation id changed during copy')
  assert(
    !activeDuringCopy.awaiting?.some((ask) => ask.id === 'server-move-recovery'),
    'the live upload offered recovery',
  )
  // The package is cut under the fence: until the move ends, the source refuses writes.
  const fencedIssueTitle = 'Refused under the fence'
  let fencedWriteRefused = false
  try {
    await source.issues.create.mutate({ repoPath, title: fencedIssueTitle, startNow: false })
  } catch {
    fencedWriteRefused = true
  }
  assert(fencedWriteRefused, 'a write landed while the package was being carried')
  writeCoord('release-stage-chunk', String(Date.now()))
  assert(started.started, `server move did not start: ${JSON.stringify(started)}`)
  const completed = await eventually(
    () => api(targetUrl).operations.history.query({ kind: 'server-move', limit: 20 }),
    (history) =>
      history.some((entry) => entry.id === started.operationId && entry.state === 'done'),
    'target operation history completion',
    scenario === 'g2' ? LARGE_MOVE_WAIT_MS : undefined,
  )
  await eventually(() => health(targetUrl), Boolean, 'promoted target health')
  const targetEvidence = await eventually(
    () => evidence('target'),
    (value) =>
      value.health &&
      value.config?.mode === 'server' &&
      value.sentinels.artifact &&
      value.sentinels.transcript &&
      (scenario !== 'g2' || value.sentinels.largeArtifactBytes === LARGE_ARTIFACT_BYTES) &&
      value.issueTitles.some((title) => title.startsWith('Docker transfer sentinel ')) &&
      value.issueTitles.includes(preMoveIssueTitle),
    'target promotion and imported workspace files',
  )
  assert(
    !targetEvidence.issueTitles.includes(fencedIssueTitle),
    'the write refused under the fence reached the target',
  )
  if (scenario === 'g1') {
    assert(targetEvidence.config?.port === 18_787, 'target did not persist the explicit proof port')
  }
  const sourceEvidence = await eventually(
    () => evidence('source'),
    (value) =>
      !value.primaryExited &&
      value.config?.mode === 'daemon' &&
      value.connectivity?.state === 'connected',
    'source daemon reconnection',
  )
  const observerEvidence = await eventually(
    () => evidence('observer'),
    (value) =>
      value.config?.mode === 'daemon' &&
      value.config?.serverUrl === 'ws://target:18787' &&
      value.connectivity?.state === 'connected',
    'unrelated daemon direct endpoint handoff',
  )
  const targetApi = api(targetUrl)
  const importedSessions = await targetApi.sessions.list.query()
  assert(
    importedSessions.some((session) => session.sessionId === sessionId),
    'target did not import the durable session row',
  )
  assert(
    importedSessions.some(
      (session) => session.sessionId === agentSessionId && session.agentKind === 'codex',
    ),
    'target did not import the active agent row',
  )
  await eventually(
    () => targetApi.machines.list.query(),
    (machines) => machines.some((machine) => machine.id === sourceMachine.id && machine.online),
    'source machine online as daemon at target',
  )
  await eventually(
    () => targetApi.sessions.list.query(),
    (sessions) =>
      sessions.some(
        (session) => session.sessionId === agentSessionId && session.status === 'live',
      ) && sessions.some((session) => session.sessionId === sessionId && session.status === 'live'),
    'deterministic agent and durable shell live after source daemon reconnect',
  )
  await eventually(
    () => attaches,
    (count) => count >= 2,
    'native client reattach after cutover',
  )
  connection.sendInput(`printf reconnected > "$PODIUM_STATE_DIR/agent-after-transfer.txt"\n`)
  await eventually(
    () => evidence('source'),
    (value) => value.sentinels.agentAfterTransfer,
    'native client input executing on preserved source agent',
  )
  assert(
    output.includes('SENTINELS_READY'),
    'native client never observed pre-transfer shell output',
  )
  hub.dispose()
  const oldAddress = await eventually(
    () => movedAnswer(sourceUrl),
    (answer) => answer?.movedTo === targetUrl,
    'the old address telling a machine where the server went',
  )
  assert(!(await answers(sourceUrl)), 'the old address answers others than machines')
  return {
    oldAddress,
    started,
    completed,
    agentSessionId,
    sessionId,
    nativeClientAttaches: attaches,
    nativeClientFollowed: relocatedTo,
    sourceMachineId: sourceMachine.id,
    targetMachineId: targetMachine.id,
    importedPreMoveWrite: preMoveIssueTitle,
    refusedFencedWrite: fencedIssueTitle,
    activeDuringCopy,
    sourceEvidence,
    observerEvidence,
    targetEvidence,
  }
}

/** What `url` tells a machine that asks where the server is live, when the server left (POD-9199). */
async function movedAnswer(url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetch(`${url}/live/where?use=daemon`, {
      headers: { 'podium-machine-proof': 'token offline-machine offline-token' },
    })
    const body = (await response.json()) as Record<string, unknown>
    return response.status === 410 && body.error === 'server-moved' ? body : undefined
  } catch {
    return undefined
  }
}

/** Does anything at `url` answer an ordinary request? */
async function answers(url: string): Promise<boolean> {
  try {
    await fetch(`${url}/version`)
    return true
  } catch {
    return false
  }
}

async function lostReplyCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  const { agentSessionId, sessionId } = await createLiveFixture(source)
  const started = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(started.started, `server move did not start: ${JSON.stringify(started)}`)
  const injectedMarker =
    scenario === 'g4a'
      ? 'promote-reply-dropped'
      : scenario === 'g4b'
        ? 'promote-request-dropped'
        : 'source-fault-once'
  await eventually(
    () => existsSync(`/coord/${injectedMarker}`),
    Boolean,
    'promotion uncertainty fault injection',
  )
  const uncertain = await eventually(
    () => source.operations.active.query({ group: 'lifecycle' }),
    (operation) =>
      operation?.id === started.operationId &&
      operation.state === 'waiting' &&
      operation.awaiting?.some((ask) => ask.id === 'server-move-recovery')
        ? operation
        : undefined,
    'generic uncertain operation projection',
    PROMOTE_UNCERTAINTY_WAIT_MS,
  )
  const sourceEvidence = await eventually(
    () => evidence('source'),
    (value) => value.sourceJournal?.state === 'commit-uncertain',
    'source commit-uncertain journal',
    PROMOTE_UNCERTAINTY_WAIT_MS,
  )
  let sourceWriteRejected = false
  try {
    await source.issues.create.mutate({
      repoPath,
      title: 'Must remain fenced',
      startNow: false,
    })
  } catch {
    sourceWriteRejected = true
  }
  assert(sourceWriteRejected, 'source accepted a write after a lost commit reply')
  assert(await health(sourceUrl), 'fenced source lost its recovery/read surface')
  if (scenario !== 'g4b')
    assert(await health(targetUrl), 'target did not remain healthy after promotion')
  assert(sourceEvidence.config?.mode !== 'daemon', 'uncertain source silently switched to daemon')

  // Asked before the target's daemon has dialed back, the recovery finds out nothing: it answers
  // `still-uncertain` and the question stays. A person asks again, and so does this case (the
  // machine's own status file shows another link, so it cannot tell when).
  const recoveredOutcome = await eventually(
    () =>
      source.operations.settleAsk.mutate({
        id: started.operationId,
        actionId: 'server-move-recovery',
      }),
    (answer) => !answer.handled || answer.result.outcome !== 'still-uncertain',
    'a recovery that decides the outcome',
  )
  assert(
    recoveredOutcome.handled,
    `generic recovery was refused: ${JSON.stringify(recoveredOutcome)}`,
  )
  const recoveredSourceEvidence = await eventually(
    () => evidence('source'),
    (value) =>
      !value.primaryExited &&
      value.config?.mode === 'daemon' &&
      value.connectivity?.state === 'connected',
    'source daemon reconnection after lost-reply recovery',
  )
  const targetEvidence = await eventually(
    () => evidence('target'),
    (value) => value.health && value.config?.mode === 'server',
    'promoted target after uncertainty recovery',
  )
  const targetApi = api(targetUrl)
  assert(
    (await targetApi.sessions.list.query()).some((session) => session.sessionId === sessionId),
    'promoted target lost the durable session during commit uncertainty',
  )
  assert(
    (await targetApi.sessions.list.query()).some(
      (session) => session.sessionId === agentSessionId && session.agentKind === 'codex',
    ),
    'promoted target lost the active agent row during commit uncertainty',
  )
  if (scenario === 'g4b')
    assert(existsSync('/coord/promote-replay-identical'), 'recovery did not replay exact promote')
  if (scenario === 'g5')
    assert(existsSync('/coord/ack-after-commit'), 'target acknowledgement preceded journal commit')
  await eventually(
    () => targetApi.sessions.list.query(),
    (sessions) =>
      sessions.some(
        (session) => session.sessionId === agentSessionId && session.status === 'live',
      ) && sessions.some((session) => session.sessionId === sessionId && session.status === 'live'),
    'deterministic agent and durable shell live after lost-reply recovery',
  )
  return {
    started,
    uncertain,
    recoveredOutcome,
    sessionId,
    sourceEvidence,
    recoveredSourceEvidence,
    targetEvidence,
    targetMachineId: targetMachine.id,
  }
}

/** The move with this id ended on the source without moving: its own reason, now. */
async function refuseFailedMove(operationId: string): Promise<void> {
  const rows = await api(sourceUrl)
    .operations.history.query({ kind: 'server-move', limit: 20 })
    // The source is gone or on its way: that is what a move that works does to it.
    .catch(() => [])
  const failed = rows.find((entry) => entry.id === operationId && entry.state === 'failed')
  if (failed) throw new CaseFailed(`the move failed: ${JSON.stringify(failed.error)}`)
}

async function waitForTargetDone(operationId: string) {
  const history = await eventually(
    async () => {
      await refuseFailedMove(operationId)
      return await api(targetUrl).operations.history.query({ kind: 'server-move', limit: 20 })
    },
    (rows) => rows.find((entry) => entry.id === operationId && entry.state === 'done'),
    'target operation completion',
  )
  const done = history.find((entry) => entry.id === operationId && entry.state === 'done')
  assert(done, 'target operation was not done after completion wait')
  return done
}

/** The refusals that a machine's daemon link, still on its way back, ends by itself. */
const NOT_BACK_YET = [
  "this server's own machine is not connected yet",
  'target machine is offline',
  // Said of every machine whose daemon is not linked now, also of one that is dialing back.
  'target machine runs no Podium daemon',
]

/**
 * The next move after one that ended, asked for as a person does it: a machine can show as online
 * by its update supervisor while its daemon still dials, and the move then says that it is not
 * connected yet. Ask again for up to 30 s; every other reason ends the case.
 */
async function moveAgain(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
  after: string,
): Promise<{ operationId: string; after: string; refused: number }> {
  const deadline = Date.now() + 30_000
  for (let refused = 0; ; refused += 1) {
    const started = await source.machines.moveServer.mutate({
      targetMachineId: targetMachine.id,
      publicUrl: targetUrl,
      bindHost: '0.0.0.0',
      confirmation: 'TRANSFER SERVER',
    })
    assert(started.started, `the next move did not start: ${JSON.stringify(started)}`)
    const { operationId } = started
    // Past its preflight, or gone with the source: the move is on its way.
    const reason = await eventually(
      async () => {
        const rows = await source.operations.history
          .query({ kind: 'server-move', limit: 20 })
          .catch(() => undefined)
        const failed = rows?.find((entry) => entry.id === operationId && entry.state === 'failed')
        if (failed) return failed.error?.message ?? 'no reason'
        const active = await source.operations.active
          .query({ group: 'lifecycle' })
          .catch(() => undefined)
        const steps = active?.id === operationId ? active.steps : undefined
        const started = steps?.some((step) => step.id === 'preflight' && step.state === 'done')
        return !rows || started ? 'started' : undefined
      },
      (answer) => answer !== undefined,
      'the next move past its preflight',
    )
    if (reason === 'started') return { operationId, after, refused }
    const again = NOT_BACK_YET.some((words) => reason?.includes(words))
    if (!again || Date.now() > deadline) throw new CaseFailed(`the next move failed: ${reason}`)
    after = operationId
    await Bun.sleep(500)
  }
}

async function waitForSourceDaemon() {
  return eventually(
    () => evidence('source'),
    (value) =>
      !value.primaryExited &&
      value.config?.mode === 'daemon' &&
      value.connectivity?.state === 'connected',
    'source daemon handoff',
  )
}

async function fenceWriteCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  await createLiveFixture(source)
  const started = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(started.started, `server move did not start: ${JSON.stringify(started)}`)
  await eventually(
    () => existsSync('/coord/promote-request-held'),
    Boolean,
    'held promote request after source fence',
  )
  const projected = await source.operations.active.query({ group: 'lifecycle' })
  assert(projected?.id === started.operationId, 'projected operation id changed during fence')
  assert(
    projected.steps?.some((step) => step.id === 'fence' && step.state === 'done'),
    'source-fenced projection did not advance the fence step',
  )
  assert(
    projected.steps?.some((step) => step.id === 'cutover' && step.state === 'running'),
    'committing projection did not expose the running cutover step',
  )
  assert(
    !projected.awaiting?.some((ask) => ask.id === 'server-move-recovery'),
    'live fence runner incorrectly offered recovery',
  )
  let writeRejected = false
  try {
    await source.issues.create.mutate({
      repoPath,
      title: 'Must not land after source fence',
      startNow: false,
    })
  } catch {
    writeRejected = true
  }
  assert(writeRejected, 'a durable write landed after source-fenced')
  writeCoord('release-promote', String(Date.now()))
  const done = await waitForTargetDone(started.operationId)
  return {
    started,
    projected,
    done,
    sourceEvidence: await waitForSourceDaemon(),
    targetEvidence: await eventually(
      () => evidence('target'),
      (value) => value.health && value.config?.mode === 'server',
      'target serving the fenced snapshot',
    ),
  }
}

async function cancelCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  const { sessionId } = await createLiveFixture(source)
  const started = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(started.started, `server move did not start: ${JSON.stringify(started)}`)
  await eventually(
    () => existsSync('/coord/reservation-held'),
    Boolean,
    'held reservation for cancellation',
  )
  const active = await source.operations.active.query({ group: 'lifecycle' })
  assert(
    active?.steps?.some((step) => step.id === 'stage' && step.state === 'running'),
    'cancel did not land during the reversible stage step',
  )
  const canceling = source.operations.cancel.mutate({ id: started.operationId })
  writeCoord('release-reservation', String(Date.now()))
  const canceled = await canceling
  assert(canceled.canceled, `generic cancel was refused: ${JSON.stringify(canceled)}`)
  const history = await eventually(
    () => source.operations.history.query({ kind: 'server-move', limit: 20 }),
    (rows) => rows.find((entry) => entry.id === started.operationId && entry.state === 'canceled'),
    'canceled server move history',
  )
  const sourceEvidence = await eventually(
    () => evidence('source'),
    (value) => value.sourceJournal?.state === 'aborted',
    'aborted journal after stage cancellation',
  )
  await eventually(
    () => evidence('target'),
    (value) => value.transferStages.length === 0,
    'target cleanup after cancellation',
  )
  assert(
    (await source.sessions.list.query()).some(
      (session) => session.sessionId === sessionId && session.status === 'live',
    ),
    'live shell did not survive pre-fence cancellation',
  )
  return { started, active, canceled, history, sourceEvidence, sessionId }
}

async function retryCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  await createLiveFixture(source)
  const first = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(first.started, `first server move did not start: ${JSON.stringify(first)}`)
  const failed = await eventually(
    () => source.operations.history.query({ kind: 'server-move', limit: 20 }),
    (rows) => rows.find((entry) => entry.id === first.operationId && entry.state === 'failed'),
    'first move validation failure',
  )
  const second = await moveAgain(source, targetMachine, first.operationId)
  const done = await waitForTargetDone(second.operationId)
  assert(done.retryOf === second.after, 'fresh retry did not link to the failed operation')
  return { first, failed, second, done, sourceEvidence: await waitForSourceDaemon() }
}

/**
 * G8: the source restarts while it carries the package. Its journal says `source-fenced`, so it
 * boots for recovery only; the recovery ask aborts the move, the target drops its stage, the
 * source serves again, and a new move succeeds.
 */
async function restartRecoveryCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  await createLiveFixture(source)
  const first = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(first.started, `server move did not start: ${JSON.stringify(first)}`)
  await eventually(
    () => existsSync('/coord/midstage-reply-held'),
    Boolean,
    'target accepted a package chunk before the source restart',
  )
  writeCoord('restart-source', String(Date.now()))
  await eventually(
    () => existsSync('/coord/restart-source-ack'),
    Boolean,
    'source supervisor restart acknowledgement',
  )
  const fenced = await eventually(
    () => evidence('source'),
    (value) => value.sourceJournal?.state === 'source-fenced' && !value.primaryExited,
    'source booted for recovery with a fenced journal',
  )
  const asked = await eventually(
    () => source.operations.active.query({ group: 'lifecycle' }),
    (operation) =>
      operation?.id === first.operationId &&
      operation.awaiting?.some((ask) => ask.id === 'server-move-recovery')
        ? operation
        : undefined,
    'recovery ask after the restart under the fence',
  )
  // The target's daemon dials back a moment after the source listens. Asked before that, the
  // recovery says so and changes nothing, and asking again works (POD-9201). The machine's own
  // status file does not tell: it shows the update supervisor's link, which recovery refuses.
  let early = 0
  const recovered = await eventually(
    async () => {
      try {
        return await source.operations.settleAsk.mutate({
          id: first.operationId,
          actionId: 'server-move-recovery',
        })
      } catch (error) {
        if (!String(error).includes('is not connected yet. Nothing was changed')) {
          return { handled: false as const, refused: String(error) }
        }
        assert(
          evidence('source').sourceJournal?.state === 'source-fenced',
          'an early recovery changed the journal',
        )
        early += 1
        return undefined
      }
    },
    (answer) => answer !== undefined,
    'a recovery once the target is connected',
  )
  assert(recovered, 'recovery was never answered')
  assert(recovered.handled, `recovery was refused: ${JSON.stringify(recovered)}`)
  const sourceEvidence = await eventually(
    () => evidence('source'),
    (value) => value.sourceJournal?.state === 'aborted',
    'aborted journal after recovery',
  )
  await eventually(
    () => evidence('target'),
    (value) => value.transferStages.length === 0,
    'target stage dropped after recovery',
  )
  // The recovered server restarts to serve again. Until then `/health` still answers, and every
  // call but the recovery's own is refused with a plain 404.
  await eventually(
    () => source.machines.list.query(),
    (machines) => machines.length > 0,
    'source serving again after the restart that ends the recovery',
  )
  // The start ends the recovered move's operation; until then a new move would only join it.
  await eventually(
    () => source.operations.history.query({ kind: 'server-move', limit: 20 }),
    (rows) => rows.find((entry) => entry.id === first.operationId && entry.state === 'failed'),
    'the recovered move ended',
  )
  const second = await moveAgain(source, targetMachine, first.operationId)
  const done = await waitForTargetDone(second.operationId)
  return {
    first,
    fenced,
    asked,
    early,
    recovered,
    sourceEvidence,
    second,
    done,
    sourceDaemon: await waitForSourceDaemon(),
  }
}

/**
 * G11 (POD-9201): the whole server restarts while the target prepares the copy. A server that
 * stops in order closes its machine links first, so the move sees its target go: it ends as
 * failed with that reason and leaves nothing behind. The next move needs no other restart.
 */
async function restartDuringCopyCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  await createLiveFixture(source)
  const started = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(started.started, `server move did not start: ${JSON.stringify(started)}`)
  const first = started.operationId
  await eventually(() => existsSync('/coord/reservation-held'), Boolean, 'the held reservation')
  writeCoord('restart-source', String(Date.now()))
  await eventually(
    () => existsSync('/coord/restart-source-ack'),
    Boolean,
    'source supervisor restart acknowledgement',
  )
  const failed = await eventually(
    () => source.operations.history.query({ kind: 'server-move', limit: 20 }),
    (rows) => rows.find((entry) => entry.id === first && entry.state === 'failed'),
    'the interrupted move ended',
  )
  const ended = failed.find((entry) => entry.id === first)
  assert(
    ended?.error?.code === 'target-offline',
    `the move does not say that its target went: ${JSON.stringify(ended?.error)}`,
  )
  await eventually(
    () => evidence('target'),
    (value) => value.transferStages.length === 0,
    'target stage dropped once the target is back',
  )
  const second = await moveAgain(source, targetMachine, first)
  const done = await waitForTargetDone(second.operationId)
  return { ended, second, done, sourceDaemon: await waitForSourceDaemon() }
}

/**
 * G12 (POD-9201): the server's machine process dies alone, after the validation and before the
 * fence. The same move goes on once its machines are back.
 */
async function resumeCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  await createLiveFixture(source)
  const started = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(started.started, `server move did not start: ${JSON.stringify(started)}`)
  await eventually(
    () => existsSync('/coord/source-fault-once'),
    Boolean,
    'the crash of the machine process',
  )
  const done = await waitForTargetDone(started.operationId)
  return { started, done, sourceDaemon: await waitForSourceDaemon() }
}

async function reclaimCase(
  source: ReturnType<typeof api>,
  targetMachine: Awaited<ReturnType<typeof pairFleet>>,
): Promise<Record<string, unknown>> {
  await createLiveFixture(source)
  const first = await source.machines.moveServer.mutate({
    targetMachineId: targetMachine.id,
    publicUrl: targetUrl,
    bindHost: '0.0.0.0',
    confirmation: 'TRANSFER SERVER',
  })
  assert(first.started, `server move did not start: ${JSON.stringify(first)}`)
  const failed = await eventually(
    () => source.operations.history.query({ kind: 'server-move', limit: 20 }),
    (rows) => rows.find((entry) => entry.id === first.operationId && entry.state === 'failed'),
    'post-seal reclaimed failure',
  )
  const sourceEvidence = await eventually(
    () => evidence('source'),
    (value) => value.sourceJournal?.state === 'aborted',
    'writable aborted source after reclaim',
  )
  assert(await health(sourceUrl), 'source was not writable after reclaimed handoff')
  assert(!existsSync('/coord/promote-observed'), 'failed move sent a promote request')
  const cleanup = sourceEvidence.sourceJournal?.cleanup as { result?: string } | undefined
  assert(cleanup?.result === 'cleaned', 'the target did not confirm that it dropped its stage')
  // The target writes its evidence a few times a second: it can be older than the source's.
  await eventually(
    () => evidence('target'),
    (value) => value.transferStages.length === 0,
    'the failed target stage dropped after the reclaim',
  )
  const second = await moveAgain(source, targetMachine, first.operationId)
  const done = await waitForTargetDone(second.operationId)
  assert(done.retryOf === second.after, 'post-reclaim retry did not link history')
  return { first, failed, sourceEvidence, second, done }
}

await eventually(() => health(sourceUrl), Boolean, 'source all-in-one health')
const source = api(sourceUrl)
const targetMachine = await pairFleet(source)
const result = await (async () => {
  if (scenario === 'g1' || scenario === 'g2' || scenario === 'g9')
    return successCase(source, targetMachine)
  if (scenario === 'g3') return fenceWriteCase(source, targetMachine)
  if (scenario === 'g4a' || scenario === 'g4b' || scenario === 'g5')
    return lostReplyCase(source, targetMachine)
  if (scenario === 'g6') return cancelCase(source, targetMachine)
  if (scenario === 'g7') return retryCase(source, targetMachine)
  if (scenario === 'g8') return restartRecoveryCase(source, targetMachine)
  if (scenario === 'g11') return restartDuringCopyCase(source, targetMachine)
  if (scenario === 'g12') return resumeCase(source, targetMachine)
  return reclaimCase(source, targetMachine)
})()

console.log(`TRANSFER_EVIDENCE ${JSON.stringify({ scenario, ...result })}`)
