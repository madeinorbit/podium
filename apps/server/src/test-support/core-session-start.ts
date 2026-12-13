/** Start a session through the raw test daemon's real first-start command (POD-7758). */
import { asSessionId } from '@podium/model'
import {
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
  SessionRunCommandBody,
} from '@podium/protocol/daemon'
import type { daemonReportHistory, ReportLink } from './machine-reports'

export async function startCoreSession(
  link: ReportLink,
  reports: ReturnType<typeof daemonReportHistory>,
  databaseId: string,
  sessionId: string,
  bind: Omit<Extract<DaemonMessage, { type: 'bind' }>, 'type' | 'sessionId'>,
) {
  const id = asSessionId(sessionId)
  link.send({ type: 'machineCommandsReceived', databaseId, epoch: 0, mark: 0 })
  const command = await link.waitFor(
    (frame): frame is MachineCommandMessage =>
      frame.type === 'machineCommand' &&
      frame.kind === 'session.run' &&
      (frame.body as { sessionId?: string }).sessionId === sessionId,
  )
  const { setup } = SessionRunCommandBody.parse(command.body)
  if (!setup) throw new Error('the first-start command has no setup')
  link.send({
    type: 'machineCommandsReceived',
    databaseId,
    epoch: command.epoch,
    mark: command.seq,
  })
  const requestId = `start-${sessionId}`
  link.send({
    type: 'sessionStartMaterialRequest',
    requestId,
    commandId: command.id,
    sessionId: id,
    cwd: bind.cwd,
  })
  const material = await link.waitFor(
    (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
      frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
  )
  if (!material.ok) throw new Error(`first-start material refused: ${material.reason}`)
  link.send({ type: 'bind', sessionId: id, ...bind })
  const saved = await reports.send([
    {
      kind: 'machineCommandResult',
      body: {
        epoch: command.epoch,
        id: command.id,
        state: 'succeeded',
        result: { cwd: bind.cwd },
      },
    },
  ])
  if (saved.refused.length) throw new Error(`first-start result refused: ${JSON.stringify(saved)}`)
  return { command, spawn: setup.spawn, savedThrough: saved.through }
}
