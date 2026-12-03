/**
 * A TEST DAEMON'S `session.run` (POD-7680 part A): what the daemon does with a run command,
 * from the server's side of the link. The work folder is the plan's (or a given outcome), the
 * start material is asked for over the link as the daemon asks, the process "binds" with a
 * `bind` frame, and the result is one machine report. The daemon's own steps are tested in
 * `apps/daemon/src/runtime/session-run-command.test.ts`.
 */
import type { MachineId, SessionId } from '@podium/model'
import type {
  ControlMessage,
  MachineCommandMessage,
  SessionRunCommandBody,
  SessionRunCommandResult,
  SessionStartMaterialMessage,
} from '@podium/protocol/daemon'
import type { SessionRegistry } from '../relay'
import { reportToServer } from './machine-reports'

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
  const deadline = Date.now() + (opts.timeoutMs ?? 5_000)
  for (;;) {
    const sent = runCommandsSent(frames, sessionId)
    const next = sent[opts.after ?? 0]
    if (next) return next
    if (Date.now() > deadline) throw new Error(`no session.run command for ${sessionId}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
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
  } = {},
): Promise<CompletedRun> {
  const body = command.body as SessionRunCommandBody
  const setup = body.setup
  if (!setup) throw new Error('the run command carries no setup')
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
  const deadline = Date.now() + 5_000
  let material: SessionStartMaterialMessage | undefined
  while (!material) {
    material = frames.find(
      (frame): frame is SessionStartMaterialMessage =>
        frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
    )
    if (material) break
    if (Date.now() > deadline) throw new Error('no start material answered')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  const start = {
    type: 'spawn',
    ...setup.spawn,
    cwd,
    ...(material.access ? { access: material.access } : {}),
    ...(material.instructions ? { instructions: material.instructions } : {}),
  }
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
export const pause = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms))

/** The run commands a fixture daemon has started a process for, or ended. */
const reachedStart = new Set<string>()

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
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const open = await registry.sessionStore.machineCommands.openOfKindInPartition(
      `session:${sessionId}`,
      'session.run',
    )
    if (!open || reachedStart.has(open.id)) return
    if (Date.now() > deadline) throw new Error(`the run of ${sessionId} did not reach its start`)
    await pause(2)
  }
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
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const open = await registry.sessionStore.machineCommands.openOfKindInPartition(
      `session:${sessionId}`,
      'session.run',
    )
    if (!open) return
    if (Date.now() > deadline) throw new Error(`the run of ${sessionId} did not end`)
    await pause(2)
  }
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
    reachedStart.add(command.id)
    await reportToServer(registry, machineId, 'machineCommandResult', {
      epoch: command.epoch,
      id: command.id,
      state,
      ...(reason ? { reason } : {}),
      result,
    } as never)
  }

  const statusOf = async (sessionId: string): Promise<string | undefined> =>
    (await registry.modules.sessions.desiredStateOf(sessionId as SessionId))?.status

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
    if (cancelled.has(command.id)) {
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
    transport({
      type: 'spawn',
      ...setup.spawn,
      cwd,
      ...(material.access ? { access: material.access } : {}),
      ...(material.instructions?.length ? { instructions: material.instructions } : {}),
    } as ControlMessage)
    reachedStart.add(command.id)
    const deadline = Date.now() + 60_000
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
      else if (Date.now() > deadline) return
    }
  }

  return (message) => {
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
      void run(message).catch(() => undefined)
    }
  }
}
