/** Fake PTY and opt-in simulated utility outcomes; none is real-daemon filesystem evidence. */
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { asMachineId, asSessionId, BUILTIN_HARNESS_KINDS } from '@podium/model'
import { MachineUninstallCommandBody } from '@podium/protocol'
import {
  type ControlMessage,
  FileWriteCommandBody,
  FolderCreateCommandBody,
  HANDOFF_PACKAGE_FILE,
  HandoffExportCommandBody,
  HandoffFinishCommandBody,
  HandoffImportCommandBody,
  HandoffPrepareCommandBody,
  IssueRebaseCommandBody,
  type MachineCommandMessage,
  RepoCloneCommandBody,
  SessionAnswerCommandBody,
  SessionConfigureCommandBody,
  SessionInterruptCommandBody,
  type SessionRunCommandBody,
  WorktreeRemoveCommandBody,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { daemonReportHistory, inventoryValueItems, type ReportLink } from './machine-reports'

export const API_ALONE_FIRST_FRAMES = ['api-alone terminal ready\r\n', '> ']
export const API_ALONE_TERMINAL_DRIVER = 'claude-pty'

/** Buffered control frames with event-driven waits; closing the socket rejects every waiter. */
function controlLink(socket: WebSocket): ReportLink {
  const frames: ControlMessage[] = []
  const waiters = new Set<{
    matches(frame: ControlMessage): boolean
    resolve(frame: ControlMessage): void
    reject(error: Error): void
  }>()
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
    for (const waiter of waiters) {
      if (!waiter.matches(frame)) continue
      waiters.delete(waiter)
      waiter.resolve(frame)
    }
  })
  socket.on('close', () => {
    for (const waiter of waiters) waiter.reject(new Error('the fake daemon link closed'))
    waiters.clear()
  })
  return {
    send: (frame) => socket.send(JSON.stringify(frame)),
    async waitFor<T extends ControlMessage>(matches: (frame: ControlMessage) => frame is T) {
      const found = frames.find(matches)
      if (found) return found
      return await new Promise<T>((resolve, reject) => {
        waiters.add({ matches, resolve: (frame) => resolve(frame as T), reject })
      })
    },
  }
}

/** Each world's daemon keeps its command mark and report history across reconnects. */
export function apiAloneDaemon(
  options: { simulateUtilities?: true | undefined; databaseId?: string } = {},
) {
  const databaseId = options.databaseId ?? 'api-alone-daemon'
  const reports = daemonReportHistory(databaseId)
  let link: ReportLink
  let machineId: string | undefined
  let epoch = 0
  let mark = 0
  let running = Promise.resolve()
  const seen = new Set<string>()
  const started = new Set<string>()
  const printed = new Set<string>()
  const watched = new Set<string>()
  const completions = new Map<
    string,
    {
      promise: Promise<void>
      resolve(): void
      reject(error: unknown): void
      released: Promise<void>
      release(): void
      /** Whether the harness let it run (a run it never asks for blocks every later one). */
      isReleased: boolean
    }
  >()
  const completion = (id: string) => {
    let found = completions.get(id)
    if (!found) {
      let resolve!: () => void
      let reject!: (error: unknown) => void
      const promise = new Promise<void>((yes, no) => {
        resolve = yes
        reject = no
      })
      let open!: () => void
      const released = new Promise<void>((yes) => {
        open = yes
      })
      // The command can fail before the harness asks for its completion.
      void promise.catch(() => {})
      const entry = {
        promise,
        resolve,
        reject,
        released,
        isReleased: false,
        release: () => {
          entry.isReleased = true
          open()
        },
      }
      found = entry
      completions.set(id, found)
    }
    return found
  }
  const stateMark = () => link.send({ type: 'machineCommandsReceived', databaseId, epoch, mark })
  const print = (sessionId: string) => {
    if (!started.has(sessionId) || !watched.has(sessionId) || printed.has(sessionId)) return
    printed.add(sessionId)
    link.send({
      type: 'agentFrameBatch',
      sessionId: asSessionId(sessionId),
      frames: API_ALONE_FIRST_FRAMES.map((text) => Buffer.from(text).toString('base64')),
    })
  }
  const inventory = async (terminalDriver: boolean) => {
    const saved = await reports.send(
      inventoryValueItems({
        os: 'linux',
        arch: 'x64',
        homePath: '/home/u',
        agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
          kind,
          installed: true,
          login: { state: 'in' as const },
        })),
        tools: [],
        runtimeDrivers: terminalDriver
          ? [{ harness: 'claude-code', id: API_ALONE_TERMINAL_DRIVER, family: 'terminal' }]
          : [],
      }),
    )
    if (saved.refused.length) throw new Error(`inventory refused: ${JSON.stringify(saved)}`)
  }
  const run = async (command: MachineCommandMessage) => {
    const body = command.body as SessionRunCommandBody
    const setup = body.setup
    if (!setup) throw new Error(`the run ${command.id} carries no setup`)
    const workFolder = setup.workFolder
      ? { path: setup.workFolder.path, branch: setup.workFolder.branch, created: true }
      : undefined
    const cwd = workFolder?.path ?? setup.spawn.cwd
    const requestId = `material:${command.id}`
    link.send({
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId: command.id,
      sessionId: body.sessionId,
      cwd,
    })
    const material = await link.waitFor(
      (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
        frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
    )
    if (!material.ok) throw new Error(`start material refused: ${material.reason}`)
    link.send({
      type: 'bind',
      sessionId: body.sessionId,
      cmd: setup.spawn.agentKind,
      agentKind: setup.spawn.agentKind,
      cwd,
      geometry: setup.spawn.geometry ?? { cols: 80, rows: 24 },
      ...(setup.spawn.agentKind === 'shell' ? {} : { driverId: API_ALONE_TERMINAL_DRIVER }),
    })
    started.add(body.sessionId)
    print(body.sessionId)
    const saved = await reports.send([
      {
        kind: 'machineCommandResult',
        body: {
          epoch: command.epoch,
          id: command.id,
          state: 'succeeded',
          result: { cwd, ...(workFolder ? { workFolder } : {}) },
        },
      },
    ])
    if (saved.refused.length) throw new Error(`run result refused: ${JSON.stringify(saved)}`)
  }
  // Like session-move's package fixture, these bytes exercise command-file transport.
  // Git archives and native binding transitions remain explicitly simulated.
  const handoffPackage = Buffer.from('API proof simulated handoff package\n')
  const utilityResult = async (command: MachineCommandMessage): Promise<unknown> => {
    if (!options.simulateUtilities) return undefined
    switch (command.kind) {
      case 'handoff.prepare':
        HandoffPrepareCommandBody.parse(command.body)
        return { have: ['a'.repeat(40)] }
      case 'handoff.export': {
        const body = HandoffExportCommandBody.parse(command.body)
        if (!machineId || body.basis.length === 0)
          throw new Error('the simulated handoff needs a source machine and an agreed base')
        const started = await reports.send([
          { kind: 'machineCommandStarted', body: { epoch: command.epoch, id: command.id } },
        ])
        if (started.refused.length) throw new Error('the simulated export could not start')
        const requestId = `package:${command.id}`
        link.send({
          type: 'machineCommandFileWrite',
          requestId,
          commandId: command.id,
          name: HANDOFF_PACKAGE_FILE,
          generation: 1,
          restart: true,
          part: 0,
          dataBase64: handoffPackage.toString('base64'),
          partSha256: createHash('sha256').update(handoffPackage).digest('hex'),
          last: true,
          fileSize: handoffPackage.length,
        })
        const written = await link.waitFor(
          (frame): frame is Extract<ControlMessage, { type: 'machineCommandFileWritten' }> =>
            frame.type === 'machineCommandFileWritten' && frame.requestId === requestId,
        )
        if (!written.ok) throw new Error(`simulated handoff package refused: ${written.reason}`)
        return {
          worktreeName: 'proof',
          sizeBytes: handoffPackage.length,
          binding: {
            transferId: body.moveId,
            sessionId: body.sessionId,
            agentKind: body.agentKind,
            fromMachineId: asMachineId(machineId),
            toMachineId: body.binding.targetMachineId,
            observationGeneration: 1,
            delegation: {
              actor: body.sessionId,
              onBehalfOf: body.binding.owner,
              grantedScope: { kind: 'all' },
              parentBindingId: null,
            },
          },
        }
      }
      case 'handoff.import': {
        const body = HandoffImportCommandBody.parse(command.body)
        const requestId = `package:${command.id}`
        link.send({
          type: 'machineCommandFileRead',
          requestId,
          commandId: command.id,
          name: HANDOFF_PACKAGE_FILE,
          offset: 0,
          length: handoffPackage.length,
        })
        const read = await link.waitFor(
          (frame): frame is Extract<ControlMessage, { type: 'machineCommandFileData' }> =>
            frame.type === 'machineCommandFileData' && frame.requestId === requestId,
        )
        if (
          !read.ok ||
          read.size !== handoffPackage.length ||
          read.dataBase64 !== handoffPackage.toString('base64')
        )
          throw new Error('the target did not read the exported simulated package bytes')
        const cwd = posix.join(body.repoPath, '.worktrees', body.worktreeName)
        return { cwd, worktreeRoot: cwd, observationGeneration: 2 }
      }
      case 'handoff.commit':
        HandoffFinishCommandBody.parse(command.body)
        return {}
      case 'machine.uninstall':
        MachineUninstallCommandBody.parse(command.body)
        return { scheduled: true, outcomes: [], removesState: true }
      case 'issue.rebase':
        IssueRebaseCommandBody.parse(command.body)
        return { output: 'Simulated surface rebase', head: 'b'.repeat(40), rebased: true }
      case 'issue.cleanup': {
        const body = WorktreeRemoveCommandBody.parse(command.body)
        return {
          outcome: 'removed',
          worktreeRemoved: body.worktreePath !== undefined,
          branchDeleted: body.branch !== undefined,
          ...(body.branch ? { branch: body.branch } : {}),
        }
      }
      case 'session.answer':
        SessionAnswerCommandBody.parse(command.body)
        return {}
      case 'session.interrupt':
        SessionInterruptCommandBody.parse(command.body)
        return { ended: 'stopped' }
      case 'session.configure': {
        const { model, effort } = SessionConfigureCommandBody.parse(command.body)
        return { ok: true, effective: 'next-turn', granted: { model, effort } }
      }
      case 'folder.create':
      case 'folder.rename':
      case 'repo.create': {
        const body = FolderCreateCommandBody.parse(command.body)
        if (!body.name || body.name.includes('/') || body.name === '.' || body.name === '..')
          throw new Error('the simulated folder fixture needs one valid name segment')
        return { path: posix.join(body.parentPath, body.name) }
      }
      case 'file.write': {
        const body = FileWriteCommandBody.parse(command.body)
        return { baseHash: `1:${body.size}` }
      }
      case 'repo.clone': {
        const body = RepoCloneCommandBody.parse(command.body)
        if (!('parentPath' in body.destination))
          throw new Error('the simulated surface clone requires a named folder')
        return {
          path: posix.join(body.destination.parentPath, body.destination.name),
          originUrl:
            'github' in body.repository
              ? `https://github.com/${body.repository.github}.git`
              : body.repository.originUrl,
          head: 'a'.repeat(40),
          existed: false,
        }
      }
      default:
        return undefined
    }
  }
  const finishUtility = async (command: MachineCommandMessage, result: unknown) => {
    const saved = await reports.send([
      {
        kind: 'machineCommandResult',
        body: { epoch: command.epoch, id: command.id, state: 'succeeded', result },
      },
    ])
    if (saved.refused.length)
      throw new Error(`simulated utility result refused: ${JSON.stringify(saved)}`)
  }
  return {
    simulatesUtilities: options.simulateUtilities === true,
    inventory,
    async attach(socket: WebSocket, receiveCommands = true, attachedMachineId?: string) {
      machineId = attachedMachineId
      link = controlLink(socket)
      socket.on('message', (raw, binary) => {
        if (binary) return
        const frame = JSON.parse(raw.toString()) as ControlMessage
        if (frame.type === 'machineCommandsResume') {
          epoch = frame.epoch
          mark = frame.after
          stateMark()
        } else if (frame.type === 'sessionPriority') {
          if (frame.attached) watched.add(frame.sessionId)
          else watched.delete(frame.sessionId)
          print(frame.sessionId)
        } else if (frame.type === 'machineCommand') {
          epoch = frame.epoch
          mark = Math.max(mark, frame.seq)
          stateMark()
          if (seen.has(frame.id)) return
          seen.add(frame.id)
          if (frame.kind !== 'session.run') {
            void (async () => {
              const result = await utilityResult(frame)
              if (result !== undefined) await finishUtility(frame, result)
            })().catch((error: unknown) => {
              completion(frame.id).reject(error)
            })
            return
          }
          const done = completion(frame.id)
          running = running
            .then(() => done.released)
            .then(() => run(frame))
            .then(done.resolve, done.reject)
        }
      })
      await reports.attach(link)
      await inventory(true)
      if (receiveCommands) stateMark()
    },
    /**
     * Run the fake PTYs after the launch records settled, then wait for their saved results.
     * Receipt stays immediate; bind cannot race the launch's own change-log entries on M/C.
     */
    async completed(ids: readonly string[]) {
      const pending = ids.map(completion)
      for (const run of pending) run.release()
      // The runs go one at a time: a run this machine received that no case asked for holds every
      // later one. After a minute the case fails, naming them, and they are let go so the cases
      // after it still run (POD-8169).
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const strays = [...completions].filter(([, run]) => !run.isReleased).map(([id]) => id)
          for (const id of strays) completions.get(id)?.release()
          reject(
            new Error(
              `runs ${ids.join(', ')} did not complete within 60 s; runs received that no case asked for: ${strays.join(', ') || 'none'}`,
            ),
          )
        }, 60_000)
      })
      try {
        await Promise.race([Promise.all(pending.map((run) => run.promise)), late])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
