/**
 * A TEST DAEMON'S `session.run` (POD-7680 part A): what the daemon does with a run command,
 * from the server's side of the link. The work folder is the plan's (or a given outcome), the
 * start material is asked for over the link as the daemon asks, the process "binds" with a
 * `bind` frame, and the result is one machine report. The daemon's own steps are tested in
 * `apps/daemon/src/runtime/session-run-command.test.ts`.
 */
import type { MachineId, SessionId } from '@podium/model'
import {
  type ControlMessage,
  encodeDaemonMessage,
  isMachineCommandEnded,
  type MachineCommandMessage,
  parseControlMessage,
  type SessionRunCommandBody,
  type SessionRunCommandResult,
  type SessionStartMaterialMessage,
} from '@podium/protocol/daemon'
import { vi } from 'vitest'
import type { SessionRegistry } from '../live/relay'
import { cancelMachineCommand, getMachineCommand } from '../modules/machine-commands'
import { SESSION_LAUNCH_KIND } from '../modules/sessions/session-launch-kind'
import type { EffectRow } from '../store/effects'
import { reportToServer } from './machine-reports'

/** Fake daemons retain decoded wire data, never a server's scoped secret getter. */
export function receivedAccessFrame(message: ControlMessage): ControlMessage {
  return message.type === 'sessionStartMaterial' || message.type === 'sessionAccessRefresh'
    ? parseControlMessage(encodeDaemonMessage(message))
    : message
}

/**
 * A process start as the test daemon records it (POD-7758): the `spawn` shape plus what a real
 * daemon adds from the run itself, the start material's secret and instructions and a first
 * start's prompt. None of these three is on the `spawn` frame of the wire any more.
 */
export type ProcessStartFrame = Extract<ControlMessage, { type: 'spawn' }> & {
  readonly access?: SessionStartMaterialMessage['access']
  readonly instructions?: SessionStartMaterialMessage['instructions']
  readonly initialPrompt?: string
}

/** The recorded process starts, typed with what the run brought. */
export const processStarts = (frames: readonly ControlMessage[]): ProcessStartFrame[] =>
  frames.filter((frame): frame is ProcessStartFrame => frame.type === 'spawn')

/**
 * The process start a daemon makes of a run (the old `spawn` frame): the setup's start, the
 * start material's secret and instructions, and a first start's prompt and sign-in harness
 * (POD-7758).
 */
export function processStart(
  body: SessionRunCommandBody,
  cwd: string,
  material: SessionStartMaterialMessage,
): Record<string, unknown> {
  const first = body.wish.firstStart
  return {
    type: 'spawn',
    ...body.setup?.spawn,
    cwd,
    ...(first?.loginHarness ? { loginHarness: first.loginHarness } : {}),
    ...(first?.initialPrompt ? { initialPrompt: first.initialPrompt } : {}),
    ...(material.access ? { access: material.access } : {}),
    ...(material.instructions?.length ? { instructions: material.instructions } : {}),
  }
}

/** The id of a session's first-start run (POD-7758), as the server derives it. */
export const firstStartRunId = (sessionId: SessionId | string): string =>
  `session-run:${sessionId}:first-start`

/**
 * END A NEW SESSION'S FIRST-START RUN the way a real daemon ends it once the session is bound
 * (POD-7758), for a test that plays the daemon itself (`runSessionRuns: false`) and bound the
 * session by hand: a handed-over run reports `succeeded`, one never handed over (no mark) is
 * cancelled. Otherwise its open run stands in front of the next run of the session.
 */
export async function endFirstStart(
  registry: SessionRegistry,
  machineId: MachineId | string,
  frames: readonly ControlMessage[],
  sessionId: SessionId | string,
): Promise<void> {
  const id = firstStartRunId(sessionId)
  // A hand-over in flight finishes first: a command with a setup was handed over.
  await pause(20)
  const command = await getMachineCommand(registry.sessionStore, id)
  if (!command || isMachineCommandEnded(command.state)) return
  if (!(command.body as SessionRunCommandBody).setup) {
    await cancelMachineCommand(registry.sessionStore, id)
    return
  }
  let sent: MachineCommandMessage | undefined
  for (const deadline = realNow() + 5_000; !sent; await step(registry)) {
    sent = runCommandsSent(frames, sessionId).find((frame) => frame.id === id)
    if (!sent && realNow() > deadline)
      throw new Error(`the first start of ${sessionId} was not sent`)
  }
  const body = sent.body as SessionRunCommandBody
  await reportToServer(registry, machineId, 'machineCommandResult', {
    epoch: sent.epoch,
    id,
    state: 'succeeded',
    result: { cwd: body.setup?.spawn.cwd },
  } as never)
}

/** The `session.run` commands handed to the test daemon, for one session or all. */
export function runCommandsSent(
  frames: readonly ControlMessage[],
  sessionId?: SessionId | string,
): MachineCommandMessage[] {
  return frames.filter(
    (frame): frame is MachineCommandMessage =>
      frame.type === 'machineCommand' &&
      frame.kind === 'session.run' &&
      (sessionId === undefined || (frame.body as { sessionId?: string }).sessionId === sessionId),
  )
}

/** Wait for the next `session.run` command of `sessionId` handed to the test daemon. */
export async function nextRunCommand(
  frames: readonly ControlMessage[],
  sessionId: SessionId | string,
  opts: { after?: number; timeoutMs?: number } = {},
): Promise<MachineCommandMessage> {
  const deadline = realNow() + (opts.timeoutMs ?? 5_000)
  for (;;) {
    const sent = runCommandsSent(frames, sessionId)
    const next = sent[opts.after ?? 0]
    if (next) return next
    if (realNow() > deadline) throw new Error(`no session.run command for ${sessionId}`)
    await step()
  }
}

export interface CompletedRun {
  readonly body: SessionRunCommandBody
  /** The start material the server answered with. */
  readonly material: SessionStartMaterialMessage
  /** The process start the daemon made of the setup and the material (the old `spawn` frame). */
  readonly start: Record<string, unknown>
}

/**
 * Run a handed-over `session.run` command as the daemon does: ask for the start material, bind
 * (unless `bind: false`) and report the result. `fail` reports a failure at `step` instead.
 */
export async function completeRun(
  registry: SessionRegistry,
  machineId: MachineId | string,
  frames: readonly ControlMessage[],
  command: MachineCommandMessage,
  opts: {
    workFolder?: SessionRunCommandResult['workFolder']
    fail?: { step: NonNullable<SessionRunCommandResult['step']>; reason: string; held?: boolean }
    bind?: false
    /** The driver the fixture process reports when it binds. */
    driverId?: string
  } = {},
): Promise<CompletedRun> {
  const body = command.body as SessionRunCommandBody
  const setup = body.setup
  if (!setup) throw new Error('the run command carries no setup')
  progress.set(command.id, 'handed over')
  const workFolder =
    opts.workFolder ??
    (setup.workFolder
      ? { path: setup.workFolder.path, branch: setup.workFolder.branch, created: true }
      : undefined)
  const cwd = workFolder?.path ?? setup.spawn.cwd
  const report = async (
    state: 'succeeded' | 'failed',
    result: SessionRunCommandResult,
    reason?: string,
  ): Promise<void> => {
    await reportToServer(registry, machineId, 'machineCommandResult', {
      epoch: command.epoch,
      id: command.id,
      state,
      ...(reason ? { reason } : {}),
      result,
    } as never)
  }
  const requestId = `material:${command.id}:${frames.length}`
  await registry.gateway.routeDaemonFrame(machineId as MachineId, {
    type: 'sessionStartMaterialRequest',
    requestId,
    commandId: command.id,
    sessionId: body.sessionId,
    cwd,
  })
  const deadline = realNow() + 5_000
  let material: SessionStartMaterialMessage | undefined
  while (!material) {
    material = frames.find(
      (frame): frame is SessionStartMaterialMessage =>
        frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
    )
    if (material) break
    if (realNow() > deadline) throw new Error('no start material answered')
    await step(registry)
  }
  const start = processStart(body, cwd, material)
  const base: SessionRunCommandResult = workFolder ? { workFolder } : {}
  if (!material.ok) {
    await report('failed', { ...base, step: 'start-material' }, material.reason ?? 'refused')
    return { body, material, start }
  }
  if (opts.fail) {
    await report(
      'failed',
      { ...base, step: opts.fail.step, ...(opts.fail.held ? { held: true } : {}) },
      opts.fail.reason,
    )
    return { body, material, start }
  }
  if (opts.bind !== false) {
    await registry.gateway.routeDaemonFrame(
      machineId as MachineId,
      {
        type: 'bind',
        sessionId: body.sessionId,
        cmd: setup.spawn.agentKind,
        cwd,
        agentKind: setup.spawn.agentKind,
        geometry: setup.spawn.geometry ?? { cols: 80, rows: 24 },
        ...(opts.driverId ? { driverId: opts.driverId } : {}),
      } as never,
    )
  }
  await report('succeeded', { ...base, cwd })
  return { body, material, start }
}

/**
 * The test daemon runs every `session.run` command it is handed, as a real one does. Returns
 * the starts it made, in order, and a stop function.
 */
export function runEverySessionRun(
  registry: SessionRegistry,
  machineId: MachineId | string,
  frames: ControlMessage[],
): { starts: Record<string, unknown>[]; stop(): void } {
  const starts: Record<string, unknown>[] = []
  const done = new Set<string>()
  let stopped = false
  const tick = async (): Promise<void> => {
    while (!stopped) {
      for (const command of runCommandsSent(frames)) {
        if (done.has(command.id)) continue
        done.add(command.id)
        const run = await completeRun(registry, machineId, frames, command)
        if (run.material.ok) starts.push(run.start)
      }
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
  }
  void tick()
  return {
    starts,
    stop: () => {
      stopped = true
    },
  }
}

// A timer vitest's fake timers do not replace: the fixture daemon keeps running under them.
const realSetTimeout = globalThis.setTimeout
const realNow = Date.now.bind(Date)
export const pause = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms))

/**
 * One turn of a wait for the server's own work. A test on fake timers holds what hands a command
 * over (POD-7758: a create returns before its run reaches the daemon): the `setImmediate` of a
 * machine nudge, and on SQLite the wake-up poll that carries the nudge at all. With `registry`,
 * the turn reads the nudges as that poll would; then what is due now runs, and nothing later.
 */
async function step(registry?: SessionRegistry): Promise<void> {
  // Bun process tests import this helper too. Vitest's timer API requires its active
  // worker even when isFakeTimers exists, so only ask it inside a Vitest run.
  if (process.env.VITEST !== undefined && vi.isFakeTimers()) {
    registry?.machineNudges.check()
    await vi.advanceTimersByTimeAsync?.(0)
  }
  await pause(2)
}

/** The run commands a fixture daemon has started a process for, or ended, per registry. */
const reachedStarts = new WeakMap<SessionRegistry, Set<string>>()
const reachedStartFor = (registry: SessionRegistry): Set<string> => {
  let reached = reachedStarts.get(registry)
  if (reached === undefined) {
    reached = new Set<string>()
    reachedStarts.set(registry, reached)
  }
  return reached
}
/** How far a fixture daemon got with a run command, for a wait's failure message. */
const progress = new Map<string, string>()

/**
 * WAIT FOR THE STARTS STILL WAITING TO RUN (POD-8365): a start answers before its
 * `session.launch` record runs, and the run command a wait below reads is made by that run. This
 * waits until no such record is open, for one session or (none named) for any.
 */
async function launchesRun(
  registry: SessionRegistry,
  deadline: number,
  sessionId?: SessionId | string,
): Promise<void> {
  for (;;) {
    const open: EffectRow[] = []
    for (const status of ['pending', 'running'] as const) {
      for (const row of await registry.sessionStore.effects.listInStatus(status, 1_000)) {
        if (row.kind !== 'session.launch') continue
        if (sessionId !== undefined && row.target.id !== sessionId) continue
        open.push(row)
      }
    }
    if (open.length === 0) return
    if (realNow() > deadline) {
      throw new Error(
        `the start of ${open.map((row) => `${row.target.id} (${row.status})`).join(', ')} did not run`,
      )
    }
    await step(registry)
  }
}

/**
 * A composed server's start answer, with its record (POD-8365). The plane's hand-built test
 * contexts start without one, so the route's type also allows a bare result; this says which.
 */
export function accepted<A extends object>(answer: A): Extract<A, { effectId: string }> {
  if (!('effectId' in answer) || typeof answer.effectId !== 'string') {
    throw new Error('the start answered without its record')
  }
  return answer as Extract<A, { effectId: string }>
}

/** The ended record of a start (POD-8365): the start runs, and the test reads how it ended. */
export async function endOfStart(
  registry: SessionRegistry,
  effectId: string,
  timeoutMs = 5_000,
): Promise<EffectRow> {
  const deadline = realNow() + timeoutMs
  for (;;) {
    const row = await registry.sessionStore.effects.get(effectId)
    if (row !== undefined && row.status !== 'pending' && row.status !== 'running') return row
    if (realNow() > deadline) {
      throw new Error(`the start ${effectId} did not run (${row?.status ?? 'no record'})`)
    }
    await step(registry)
  }
}

/**
 * FOLLOW A START TO ITS END (POD-8365): `sessions.create` and `sessions.resume` answer at once
 * with their `session.launch` record. A test that then reads the session the start made follows
 * the record, as a client app does, and reads the session id it settled on (a resume's is the
 * row that holds the conversation). A start that ended otherwise answers as it was given.
 */
export async function followStart<A extends { sessionId: string; effectId?: string }>(
  registry: SessionRegistry,
  answer: A,
  timeoutMs = 5_000,
): Promise<A> {
  if (answer.effectId === undefined) return answer
  const row = await endOfStart(registry, answer.effectId, timeoutMs)
  const settled = (row.result as { sessionId?: unknown } | null | undefined)?.sessionId
  return row.status === 'succeeded' && typeof settled === 'string'
    ? { ...answer, sessionId: settled }
    : answer
}

type StartAnswer = { sessionId: string; effectId?: string }

/**
 * FOLLOW AN ISSUE'S START TO ITS END (POD-8365): `issues.start`, `addSession`, `addShell` and a
 * create with `startNow` answer at once with their record. Followed as `podium issue start`
 * follows it: the answer with the start's result once it started, its failure thrown with the
 * record's message.
 */
export async function followIssueStart<A>(
  registry: SessionRegistry,
  answer: A,
  timeoutMs = 5_000,
): Promise<A> {
  const effectId = (answer as { effectId?: unknown }).effectId
  if (typeof effectId !== 'string') return answer
  const row = await endOfStart(registry, effectId, timeoutMs)
  if (row.status !== 'succeeded') {
    throw new Error(row.error?.message ?? `the start ${effectId} ended ${row.status}`)
  }
  // The issue's session is a `session.launch` record of its own (POD-8400): followed too.
  const started = row.result as { agentId?: unknown; sessionId?: unknown } | null
  const sessionId =
    started?.agentId ??
    started?.sessionId ??
    (row.input as { sessionId?: unknown } | null)?.sessionId
  if (typeof sessionId === 'string') {
    const store = registry.sessionStore
    const onTarget = await store.effects.liveOnTargets([{ kind: 'session', id: sessionId }])
    const launch = (await store.effects.getMany(onTarget.map((r) => r.id))).find(
      (r) => r.kind === SESSION_LAUNCH_KIND,
    )
    if (launch !== undefined) {
      const ended = await endOfStart(registry, launch.id, timeoutMs)
      if (ended.status !== 'succeeded') {
        throw new Error(ended.error?.message ?? `the launch ${launch.id} ended ${ended.status}`)
      }
    }
  }
  return { ...(answer as object), ...(row.result as object | null) } as A
}

/** The procedures that answer a start at once, by router, and how each is followed (POD-8365). */
const STARTS: Readonly<
  Record<
    string,
    ReadonlyMap<PropertyKey, (registry: SessionRegistry, a: never) => Promise<unknown>>
  >
> = {
  sessions: new Map([
    ['create', followStart],
    ['resume', followStart],
  ]),
  messages: new Map([['spawnAgent', followStart]]),
  issues: new Map([
    ['start', followIssueStart],
    ['addSession', followIssueStart],
    ['addShell', followIssueStart],
    ['create', followIssueStart],
  ]),
}

/**
 * A tRPC caller whose starts (`sessions.create`, `sessions.resume`, `messages.spawnAgent`, and
 * an issue's) follow their record to its end ({@link followStart}, {@link followIssueStart});
 * every other procedure is the caller's own.
 */
export function followingStarts<C extends object>(call: C, registry: SessionRegistry): C {
  return new Proxy(call, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      const starts = typeof key === 'string' ? STARTS[key] : undefined
      if (starts === undefined) return value
      return new Proxy(value as object, {
        get(router, name, inner) {
          const procedure = Reflect.get(router, name, inner)
          const follow = starts.get(name)
          if (follow === undefined) return procedure
          return async (input: unknown) => {
            const answer = await (procedure as (i: unknown) => Promise<StartAnswer>)(input)
            return await follow(registry, answer as never)
          }
        },
      })
    },
  })
}

/**
 * WAIT FOR A RESUME TO REACH ITS START (POD-7680). A resume answers once its `session.run`
 * command is created; the hand-over, the start material and the process start follow. This
 * waits until the session has no open run, or the fixture daemon started the open one's process
 * (the `spawn` frame is then among the recorded frames), the way a test of the old wake read the
 * frame right after the call.
 */
export async function runStarted(
  registry: SessionRegistry,
  sessionId: SessionId | string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = realNow() + timeoutMs
  await launchesRun(registry, deadline, sessionId)
  for (;;) {
    const open = await registry.sessionStore.machineCommands.openOfKindInPartition(
      `session:${sessionId}`,
      'session.run',
    )
    if (open && reachedStartFor(registry).has(open.id)) return
    if (!open) {
      // A run the server ended before any daemon started it (a refused hand-over) is a wait
      // that can never be met: say so rather than let the test read an empty frame list.
      const last = await registry.sessionStore.machineCommands.newestOfKindInPartition(
        `session:${sessionId}`,
        'session.run',
      )
      if (last && last.state !== 'succeeded' && !progress.has(last.id)) {
        throw new Error(
          `the run of ${sessionId} ended ${last.state} before its start: ${last.reason ?? ''}`,
        )
      }
      return
    }
    if (realNow() > deadline) {
      throw new Error(
        `the run of ${sessionId} did not reach its start (${open.state} on ${open.machineId}, ` +
          `${progress.get(open.id) ?? 'not handed to a fixture daemon'})`,
      )
    }
    await step(registry)
  }
}

/**
 * WAIT FOR EVERY RUN ON A MACHINE TO REACH ITS START: for a test that starts sessions through a
 * path that does not hand it their ids (an issue start, a mail spawn) and then reads the frames.
 */
export async function machineRunsStarted(
  registry: SessionRegistry,
  machineId: MachineId | string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = realNow() + timeoutMs
  await launchesRun(registry, deadline)
  for (;;) {
    const open = await registry.sessionStore.machineCommands.openOfKind(
      machineId as MachineId,
      'session.run',
    )
    const waiting = open.filter((command) => !reachedStartFor(registry).has(command.id))
    if (waiting.length === 0) return
    if (realNow() > deadline) {
      throw new Error(`runs did not reach their start: ${waiting.map((c) => c.id).join(', ')}`)
    }
    await step(registry)
  }
}

/** A create or resume whose run has reached the daemon's process start (POD-7758). */
export async function started<T extends { readonly sessionId: SessionId | string }>(
  registry: SessionRegistry,
  created: Promise<T>,
): Promise<T> {
  const result = await created
  await runStarted(registry, result.sessionId)
  return result
}

/**
 * WAIT FOR A SESSION'S RUN TO END: after a test ends the started process (`spawnError`,
 * `agentExit`), the fixture daemon reports the run's failure; the next resume then asks for a
 * new run instead of being answered with the one still open.
 */
export async function runEnded(
  registry: SessionRegistry,
  sessionId: SessionId | string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = realNow() + timeoutMs
  for (;;) {
    const open = await registry.sessionStore.machineCommands.openOfKindInPartition(
      `session:${sessionId}`,
      'session.run',
    )
    if (!open) return
    if (realNow() > deadline) throw new Error(`the run of ${sessionId} did not end`)
    await step(registry)
  }
}

/**
 * HOW THE FIXTURE DAEMON RUNS A RESTART (POD-7759), per registry. A restart's stop is the
 * daemon's own (no frame reaches the server for it); the test says whether a turn runs and how
 * a switch's conversation placement ends. Defaults: no turn, placed.
 */
export interface RestartScript {
  /** This daemon's agent state says a turn runs: the restart ends `in-turn`, touching nothing. */
  inTurn?(sessionId: string): boolean | Promise<boolean>
  /** The conversation is gone: the restart ends with these words, touching nothing (POD-9290). */
  gone?(sessionId: string): string | undefined
  /** The placement of a switch's conversation; `ok: false` ends the restart. */
  place?(plan: NonNullable<NonNullable<SessionRunCommandBody['setup']>['conversation']>): {
    ok: boolean
    error?: string
  }
  /** Stops the fixture made, in order (the old process's end). */
  readonly stops?: string[]
  /** Placements the fixture made, in order. */
  readonly placements?: NonNullable<NonNullable<SessionRunCommandBody['setup']>['conversation']>[]
}

const restartScripts = new WeakMap<SessionRegistry, RestartScript>()

/** Script the fixture daemon's restarts on `registry`; returns the script it records into. */
export function scriptRestarts(
  registry: SessionRegistry,
  script: Omit<RestartScript, 'stops' | 'placements'> = {},
): Required<Pick<RestartScript, 'stops' | 'placements'>> & RestartScript {
  const full = { ...script, stops: [] as string[], placements: [] as never[] }
  restartScripts.set(registry, full)
  return full
}

type SessionEndFrame = { type: 'bind' | 'agentExit' | 'spawnError'; sessionId: string }
type FrameWatcher = (frame: SessionEndFrame) => Promise<void> | void

const watchers = new WeakMap<SessionRegistry, Map<string, FrameWatcher>>()

/**
 * The frames a test routes as the daemon are watched, so a run reports its end the way a real
 * daemon does: right after the `bind` (or the exit) it reacts to, before the routing call
 * returns. Installed once per registry.
 */
function watchedFrames(registry: SessionRegistry): Map<string, FrameWatcher> {
  let bySession = watchers.get(registry)
  if (bySession) return bySession
  const found = new Map<string, FrameWatcher>()
  bySession = found
  watchers.set(registry, found)
  const gateway = registry.gateway
  const route = gateway.routeDaemonFrame.bind(gateway)
  gateway.routeDaemonFrame = async (...args: Parameters<typeof route>) => {
    await route(...args)
    const frame = args[1] as { type: string; sessionId?: string }
    if (
      (frame.type === 'bind' || frame.type === 'agentExit' || frame.type === 'spawnError') &&
      frame.sessionId !== undefined
    ) {
      const watcher = found.get(frame.sessionId)
      if (watcher) await watcher(frame as SessionEndFrame)
    }
  }
  return found
}

/**
 * A FIXTURE DAEMON THAT RUNS EVERY `session.run` IT IS HANDED, the way a real one does (POD-7680):
 * the work folder is the plan's, the start material is asked for over the link, and the process
 * start it makes of the setup and the material reaches `transport` as the `spawn` frame the
 * daemon's own start takes. The test then binds (or ends) the session as it always did, and the
 * run reports what the session became: live is `succeeded`, any other end is `failed` with
 * `held: true`. Git, conversation placement and a real start are the daemon's own tests'
 * (`apps/daemon/src/runtime/session-run-command.test.ts`).
 *
 * Every frame still reaches `transport` first, so a test's recorded frames hold the commands
 * and the start material answers too.
 */
export function runningSessionRuns(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: (message: ControlMessage) => void,
): (message: ControlMessage) => void {
  const answers = new Map<string, (answer: SessionStartMaterialMessage) => void>()
  const cancelled = new Set<string>()
  const seen = new Set<string>()
  /** Commands of other kinds this daemon was handed: it runs none of them. */
  const notRun = new Map<string, MachineCommandMessage>()
  let next = 0

  const report = async (
    command: MachineCommandMessage,
    state: 'succeeded' | 'failed' | 'cancelled',
    result: SessionRunCommandResult,
    reason?: string,
  ): Promise<void> => {
    reachedStartFor(registry).add(command.id)
    await reportToServer(registry, machineId, 'machineCommandResult', {
      epoch: command.epoch,
      id: command.id,
      state,
      ...(reason ? { reason } : {}),
      result,
    } as never)
  }

  const statusOf = async (sessionId: string): Promise<string | undefined> =>
    (await registry.live.sessions.desiredStateOf(sessionId as SessionId))?.status

  const run = async (command: MachineCommandMessage): Promise<void> => {
    const body = command.body as SessionRunCommandBody
    const setup = body.setup
    if (!setup) {
      await report(command, 'failed', { step: 'work-folder' }, 'the run command carries no setup')
      return
    }
    if (setup.attachOnly) {
      await report(command, 'succeeded', { already: true, cwd: setup.spawn.cwd })
      return
    }
    const workFolder = setup.workFolder
      ? { path: setup.workFolder.path, branch: setup.workFolder.branch, created: false }
      : undefined
    const cwd = workFolder?.path ?? setup.spawn.cwd
    const base: SessionRunCommandResult = workFolder ? { workFolder } : {}
    // A RESTART (POD-7759): the turn check, then the stop of the old process (the daemon's own:
    // nothing is sent to the server), then a switch's placement, which must succeed.
    if (body.wish.replace) {
      const script = restartScripts.get(registry) ?? {}
      const gone = script.gone?.(body.sessionId)
      if (gone !== undefined) {
        await report(command, 'failed', { step: 'conversation', oldStopped: false }, gone)
        return
      }
      if (await script.inTurn?.(body.sessionId)) {
        await report(command, 'failed', { step: 'stop', oldStopped: false }, 'in-turn')
        return
      }
      if (cancelled.has(command.id)) {
        await report(command, 'cancelled', {}, 'cancelled before the stop step')
        return
      }
      script.stops?.push(body.sessionId)
      base.oldStopped = true
      if (setup.conversation) {
        script.placements?.push(setup.conversation)
        const placed = script.place?.(setup.conversation) ?? { ok: true }
        if (!placed.ok && setup.conversation.fromAccount !== undefined) {
          const error = placed.error ?? 'not placed'
          await report(
            command,
            'failed',
            { ...base, step: 'conversation', conversation: { error } },
            `its conversation could not be placed: ${error}`,
          )
          return
        }
      }
    }
    progress.set(command.id, 'start material asked for')
    const requestId = `fixture-material-${++next}`
    const answered = new Promise<SessionStartMaterialMessage>((resolve) =>
      answers.set(requestId, resolve),
    )
    await registry.gateway.routeDaemonFrame(machineId as MachineId, {
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId: command.id,
      sessionId: body.sessionId,
      cwd,
    })
    const material = await answered
    progress.set(command.id, 'start material answered')
    // A restart's old process is gone: a cancel no longer stops its start.
    if (cancelled.has(command.id) && !body.wish.replace) {
      await report(command, 'cancelled', {}, 'cancelled before the start step')
      return
    }
    if (!material.ok) {
      await report(command, 'failed', { ...base, step: 'start-material' }, material.reason)
      return
    }
    // e. BOUND OR FAILED: the session's next bind or exit, as the daemon sees it, or a row the
    // server moved out of `starting` meanwhile.
    const watched = watchedFrames(registry)
    let ended = false
    const end = async (state: 'succeeded' | 'failed', why?: string): Promise<void> => {
      if (ended) return
      ended = true
      if (watched.get(body.sessionId) === watcher) watched.delete(body.sessionId)
      if (state === 'succeeded') await report(command, 'succeeded', { ...base, cwd })
      else await report(command, 'failed', { ...base, step: 'bound', held: true }, why)
    }
    const watcher: FrameWatcher = async (frame) => {
      if (frame.type === 'bind') await end('succeeded')
      else await end('failed', `the session ended before it bound (${frame.type})`)
    }
    watched.set(body.sessionId, watcher)
    transport(processStart(body, cwd, material) as ControlMessage)
    reachedStartFor(registry).add(command.id)
    const deadline = realNow() + 60_000
    while (!ended) {
      await pause(20)
      let status: string | undefined
      try {
        status = await statusOf(body.sessionId)
      } catch {
        return // the registry was disposed
      }
      if (ended) return
      if (status === 'live') await end('succeeded')
      else if (status !== 'starting') await end('failed', `the session is ${status ?? 'gone'}`)
      else if (realNow() > deadline) return
    }
  }

  return (message) => {
    message = receivedAccessFrame(message)
    transport(message)
    if (message.type === 'sessionStartMaterial') {
      answers.get(message.requestId)?.(message)
      answers.delete(message.requestId)
    } else if (message.type === 'machineCommandCancel') {
      cancelled.add(message.id)
      // A command of another kind this daemon was handed and never started (a `session.park`,
      // POD-7756): a real daemon ends it `cancelled` at the cancel, and so does this one.
      const idle = notRun.get(message.id)
      if (idle) {
        notRun.delete(message.id)
        void reportToServer(registry, machineId, 'machineCommandResult', {
          epoch: idle.epoch,
          id: idle.id,
          state: 'cancelled',
        } as never).catch(() => undefined)
      }
    } else if (message.type === 'machineCommand' && message.kind !== 'session.run') {
      notRun.set(message.id, message)
    } else if (message.type === 'machineCommand' && message.kind === 'session.run') {
      if (seen.has(message.id)) return
      seen.add(message.id)
      progress.set(message.id, 'handed over')
      void run(message).catch(() => undefined)
    }
  }
}
