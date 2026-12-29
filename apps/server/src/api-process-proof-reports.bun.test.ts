/** The harness and the real daemon must share admission and unconfirmed-report replay policy. */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import {
  type ControlMessage,
  type DaemonMessage,
  MACHINE_REPORT_KINDS,
  type MachineReportsMessage,
} from '@podium/protocol/daemon'
import { openMachineReportStore } from '../../daemon/src/db'
import { closeTestReportStore, testReportStore } from '../../daemon/src/fixtures/report-store'
import { MachineReportSender } from '../../daemon/src/machine-reports/sender'
import { agentStateBody } from './test-support/agent-state-body'
import type { ReportLink } from './test-support/machine-reports'
import { HarnessReportSender } from './test-support/many-workspaces/report-sender'

const kind = MACHINE_REPORT_KINDS.machineCommandResult
const valueKind = MACHINE_REPORT_KINDS.sessionAgentState
const pause = () => new Promise<void>((resolve) => setImmediate(resolve))
const body = (n: number) => ({
  epoch: 1,
  id: `policy-command-${n}`,
  state: 'succeeded' as const,
  result: { index: n },
})

async function trace(usingHarness: boolean, serverThroughOnReconnect: number) {
  const sent: DaemonMessage[] = []
  const dir = mkdtempSync(join(tmpdir(), 'api-proof-report-policy-'))
  const reports = testReportStore(dir)
  const store = openMachineReportStore(reports.db, reports)
  const event = store.event(kind)
  const value = store.value(valueKind, { key: (item) => item.sessionId })
  let linked = true
  const native = new MachineReportSender({
    store,
    databaseId: 'policy-database',
    send: (frame) => sent.push(frame),
    linked: () => linked,
  })
  const fake = new HarnessReportSender('policy-database')
  let resumeWaiter:
    | ((frame: Extract<ControlMessage, { type: 'machineReportsResume' }>) => void)
    | undefined
  const link: ReportLink = {
    send: (frame) => sent.push(frame),
    waitFor: <T extends ControlMessage>() =>
      new Promise<T>((resolve) => {
        resumeWaiter = (frame) => resolve(frame as T)
      }),
  }
  const receive = (frame: ControlMessage) => {
    if (usingHarness) fake.receive(frame)
    else if (frame.type === 'machineReportsResume') native.onResume(frame)
    else if (frame.type === 'machineReportsSaved') native.onSaved(frame)
    if (frame.type === 'machineReportsResume') {
      resumeWaiter?.(frame)
      resumeWaiter = undefined
    }
  }
  const connect = async (through: number) => {
    linked = true
    let attached: Promise<unknown>
    if (usingHarness) attached = fake.attach(link)
    else {
      native.linkUp()
      attached = Promise.resolve()
    }
    receive({ type: 'machineReportsResume', epoch: 1, through, kinds: [kind.kind, valueKind.kind] })
    await attached
    await pause()
  }
  const batches = () =>
    sent.filter((frame): frame is MachineReportsMessage => frame.type === 'machineReports')
  const add = (n: number) => {
    if (usingHarness) void fake.send([{ kind: kind.kind, body: body(n) }])
    else event.report(body(n))
  }
  try {
    // Both outboxes hold work until the server answered the handshake.
    add(0)
    await pause()
    expect(batches()).toHaveLength(0)
    await connect(0)
    expect(batches()).toHaveLength(1)
    expect(batches()[0]?.items.map((item) => item.seq)).toEqual([1])
    for (let n = 1; n <= 50; n++) add(n)
    await pause()
    expect(batches()).toHaveLength(1)
    // A chain-limit refusal sends no saved receipt. Losing that link must retain
    // every unconfirmed report, rather than silently advancing past a dropped batch.
    linked = false
    if (usingHarness) fake.linkDown()
    else native.linkDown()
    await connect(serverThroughOnReconnect)
    expect(batches()).toHaveLength(2)
    const replay = batches()[1]
    if (!replay) throw new Error('the unconfirmed reports were not replayed')
    expect(replay.items.map((item) => item.seq)).toEqual(
      Array.from(
        { length: 51 - serverThroughOnReconnect },
        (_, index) => index + serverThroughOnReconnect + 1,
      ),
    )
    receive({ type: 'machineReportsSaved', epoch: 1, through: 51, refused: [] })
    await pause()
    add(51)
    await pause()
    expect(batches()).toHaveLength(3)
    expect(batches()[2]?.items.map((item) => item.seq)).toEqual([52])
    receive({ type: 'machineReportsSaved', epoch: 1, through: 52, refused: [] })
    expect(usingHarness ? fake.waiting : store.waiting().count).toBe(0)
    const eventBatches = batches().slice()
    linked = false
    if (usingHarness) fake.linkDown()
    else native.linkDown()
    for (const workingMsTotal of [100, 200]) {
      const state = agentStateBody({
        sessionId: asSessionId('policy-session'),
        state: {
          phase: 'working' as const,
          since: '2026-12-01T00:00:00.000Z',
          workingMsTotal,
          nativeSubagentCount: 0,
        },
      })
      if (usingHarness) fake.save([{ kind: valueKind.kind, body: state }])
      else value.set(state)
    }
    expect(usingHarness ? fake.waiting : store.waiting().count).toBe(1)
    await connect(52)
    expect(batches()).toHaveLength(4)
    const latest = batches()[3]?.items
    expect(latest).toHaveLength(1)
    const item = latest?.[0]
    if (!item) throw new Error('the newest offline value was not replayed')
    const payload = item.body as { sessionId: string; state: unknown; runtime: unknown }
    expect(payload.runtime).toEqual({
      phase: 'working',
      since: '2026-12-01T00:00:00.000Z',
      workingMsTotal: 200,
      nativeSubagentCount: 0,
    })
    receive({ type: 'machineReportsSaved', epoch: 1, through: item.seq, refused: [] })
    expect(usingHarness ? fake.waiting : store.waiting().count).toBe(0)
    // Transport/key/value policy is compared; a real store's independently stamped
    // observation time is outside this sender-policy probe.
    return {
      eventBatches,
      latest: {
        seq: item.seq,
        kind: item.kind,
        sessionId: payload.sessionId,
        state: payload.state,
      },
    }
  } finally {
    fake.close()
    native.close()
    closeTestReportStore(reports)
    rmSync(dir, { recursive: true, force: true })
  }
}

test('fake and real daemon keep one batch in flight and replay an unconfirmed refused batch', async () => {
  expect(await trace(true, 0)).toEqual(await trace(false, 0))
})

test('fake and real daemon resume above only the reports the server already saved', async () => {
  expect(await trace(true, 1)).toEqual(await trace(false, 1))
})
