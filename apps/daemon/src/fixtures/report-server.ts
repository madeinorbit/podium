/**
 * A FAKE SERVER'S HALF OF MACHINE REPORTS, FOR DAEMON TESTS (POD-7725). It answers the daemon's
 * handshake and saves every batch, and hands the test each saved report as one flat frame
 * (`{ type: kind, seq, ...body }`, with `removed: true` or `restated: true` for a mark), so a test reads a report the way it read the report's own
 * frame before the reports shared one mechanism.
 *
 * Its state stands for the server's database: keep one across reconnects to see the daemon
 * resume, or start a new one to see a new epoch.
 */
import type { AgentRuntimeState, AgentState } from '@podium/model'
import {
  type ControlMessage,
  type DaemonMessage,
  MACHINE_REPORT_KINDS,
  type MachineReportBody,
  type MachineReportKindName,
} from '@podium/protocol/daemon'

/** The agent state's old form is `state` here and its new one `agent` (POD-9448). */
type FrameBody<K extends MachineReportKindName> = K extends 'sessionAgentState'
  ? Omit<MachineReportBody<K>, 'state' | 'runtime'> & {
      state: AgentRuntimeState
      agent: AgentState
    }
  : MachineReportBody<K>

/** One saved report, flattened. */
export type ReportFrame = {
  [K in MachineReportKindName]: { type: K; seq: number } & FrameBody<K>
}[MachineReportKindName]

function flatBody(kind: string, body: unknown): object {
  if (kind !== 'sessionAgentState') return body as object
  const { state, runtime, ...rest } = body as MachineReportBody<'sessionAgentState'>
  return { ...rest, state: runtime, agent: state }
}

/** What a test's fake server collects: the daemon's frames and its saved reports. */
export type ReceivedFrame = DaemonMessage | ReportFrame

export interface FakeReportServerState {
  databaseId?: string
  epoch: number
  through: number
  /** While false, batches are kept unanswered (the daemon sends nothing further). */
  answer: boolean
  /** Batches received while `answer` was false. */
  held: Array<Extract<DaemonMessage, { type: 'machineReports' }>>
  /** The kinds the server names in its resume. Omitted: every kind of the protocol. */
  kinds?: readonly string[]
}

export const fakeReportServerState = (kinds?: readonly string[]): FakeReportServerState => ({
  ...(kinds ? { kinds } : {}),
  epoch: 0,
  through: 0,
  answer: true,
  held: [],
})

/**
 * Answer `msg` when it is a machine report frame. Returns the reports it saved (flattened), or
 * `undefined` when `msg` is no report frame.
 */
export function answerMachineReports(
  state: FakeReportServerState,
  msg: DaemonMessage,
  send: (msg: ControlMessage) => void,
): ReportFrame[] | undefined {
  const kinds = [...(state.kinds ?? Object.keys(MACHINE_REPORT_KINDS))]
  if (msg.type === 'machineReportsState') {
    const fresh =
      state.epoch === 0 ||
      state.databaseId !== msg.databaseId ||
      msg.issued < state.through ||
      msg.confirmed > state.through ||
      msg.epoch > state.epoch
    if (fresh) {
      state.epoch = Math.max(state.epoch, msg.epoch) + 1
      state.through = 0
      state.databaseId = msg.databaseId
    }
    send({ type: 'machineReportsResume', epoch: state.epoch, through: state.through, kinds })
    return []
  }
  if (msg.type !== 'machineReports') return undefined
  if (msg.epoch !== state.epoch) {
    send({ type: 'machineReportsResume', epoch: state.epoch, through: state.through, kinds })
    return []
  }
  if (!state.answer) {
    state.held.push(msg)
    return []
  }
  const saved: ReportFrame[] = []
  for (const item of msg.items) {
    if (item.seq <= state.through) continue
    saved.push({
      type: item.kind,
      seq: item.seq,
      ...flatBody(item.kind, item.body),
      ...(item.removed ? { removed: true } : {}),
      ...(item.restated ? { restated: true } : {}),
    } as ReportFrame)
    state.through = item.seq
  }
  send({ type: 'machineReportsSaved', epoch: state.epoch, through: state.through, refused: [] })
  return saved
}

/**
 * A report sender's `send` wired to a fake server in the same process: records every frame and
 * saved report in `sent`, and hands each answer back to the sender after the current turn.
 */
export function loopbackReportServer(
  state: FakeReportServerState,
  sent: ReceivedFrame[],
  sender: () => {
    onResume(message: Extract<ControlMessage, { type: 'machineReportsResume' }>): void
    onSaved(message: Extract<ControlMessage, { type: 'machineReportsSaved' }>): void
  },
): (message: DaemonMessage) => void {
  return (message) => {
    sent.push(message)
    const saved = answerMachineReports(state, message, (answer) =>
      queueMicrotask(() => {
        if (answer.type === 'machineReportsResume') sender().onResume(answer)
        else if (answer.type === 'machineReportsSaved') sender().onSaved(answer)
      }),
    )
    if (saved) sent.push(...saved)
  }
}
