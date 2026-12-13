/** The harness's sign-in survives a link outage and a daemon restart (POD-8003). */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHarnessStatusCommand } from '@podium/harness'
import { asSessionId } from '@podium/model'
import { MACHINE_REPORT_KINDS, type MachineReportBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from '../db'
import {
  type FakeReportServerState,
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from '../fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { MachineReportSender } from '../machine-reports/sender'
import { reportEffectiveAuth } from './effective-auth'

vi.mock('@podium/harness', async (original) => ({
  ...(await original<typeof import('@podium/harness')>()),
  runHarnessStatusCommand: vi.fn(),
}))

const ONE = asSessionId('auth-one')
const TWO = asSessionId('auth-two')
const SECRET = 'FAKE-chosen-api-key'
const reading: MachineReportBody<'sessionAuth'> = {
  sessionId: ONE,
  method: 'api-key',
  source: 'ANTHROPIC_API_KEY',
  delivered: true,
}
const senders: MachineReportSender[] = []
const dirs = new Set<string>()

afterEach(() => {
  for (const sender of senders.splice(0)) sender.close()
  releaseTestReportStores()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.clear()
  vi.useRealTimers()
  vi.resetAllMocks()
})

function daemon(server: FakeReportServerState = fakeReportServerState(), at?: string) {
  const dir = at ?? mkdtempSync(join(tmpdir(), 'podium-auth-report-'))
  dirs.add(dir)
  const reports = testReportStore(dir)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const d = {
    dir,
    reports,
    store,
    auth: kinds.sessionAuth,
    up: false,
    sent,
    sender: undefined as unknown as MachineReportSender,
    saved: () => sent.filter((frame) => frame.type === 'sessionAuth'),
    waiting: () => store.pending(1000).filter((row) => row.type === 'sessionAuth'),
  }
  d.sender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: loopbackReportServer(server, sent, () => d.sender),
    linked: () => d.up,
  })
  senders.push(d.sender)
  return d
}

async function settle(d: ReturnType<typeof daemon>): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await d.sender.idle()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function linkUp(d: ReturnType<typeof daemon>): void {
  d.up = true
  d.sender.linkUp()
}

function start(d: ReturnType<typeof daemon>): void {
  vi.mocked(runHarnessStatusCommand).mockResolvedValue({
    stdout: JSON.stringify({
      loggedIn: true,
      authMethod: 'api_key',
      apiKeySource: 'ANTHROPIC_API_KEY',
    }),
    stderr: '',
    exitCode: 0,
    timedOut: false,
  })
  reportEffectiveAuth(
    { sessionAuthReport: d.auth },
    {
      sessionId: ONE,
      agentKind: 'claude-code',
      executable: 'claude',
      env: { ANTHROPIC_API_KEY: SECRET },
      access: {
        credentialId: 'auth-chosen-key',
        delivery: { kind: 'env', variable: 'ANTHROPIC_API_KEY', secret: SECRET },
      },
    },
  )
}

describe('the saved sign-in value', () => {
  it('a start while offline reports after reconnect; the same reading stores one report (1)', async () => {
    const d = daemon()
    expect(MACHINE_REPORT_KINDS.sessionAuth.form).toBe('value')
    expect(d.store.declared().get('sessionAuth')?.minGapMs).toBe(0)
    const before = d.store.position().issued
    start(d)
    await settle(d)
    expect(runHarnessStatusCommand).toHaveBeenCalledTimes(1)
    expect(d.sent).toEqual([])
    expect(d.auth.values()).toEqual([reading])
    d.auth.set(reading)
    expect(d.store.position().issued - before).toBe(1)
    expect(d.waiting()).toHaveLength(1)
    linkUp(d)
    await settle(d)
    expect(d.saved()).toEqual([{ type: 'sessionAuth', seq: expect.any(Number), ...reading }])
    expect(d.waiting()).toEqual([])
    expect(JSON.stringify(d.sent)).not.toContain(SECRET)
    d.up = false
    d.sender.linkDown()
    linkUp(d)
    await settle(d)
    expect(d.saved()).toHaveLength(1)
  })

  it('only the newest sign-in of a session waits while offline', async () => {
    const d = daemon()
    d.auth.set({ sessionId: ONE, method: 'unknown' })
    d.auth.set(reading)
    expect(d.waiting()).toHaveLength(1)
    expect(JSON.parse(d.waiting()[0]!.body)).toEqual(reading)
    linkUp(d)
    await settle(d)
    expect(d.saved()).toHaveLength(1)
    expect(d.saved()[0]).toMatchObject(reading)
  })

  it('survives a restart before delivery and is not resent after confirmation (2)', async () => {
    const server = fakeReportServerState()
    const first = daemon(server)
    start(first)
    await settle(first)
    first.sender.close()
    closeTestReportStore(first.reports)
    const second = daemon(server, first.dir)
    expect(second.auth.values()).toEqual([reading])
    linkUp(second)
    await settle(second)
    expect(second.saved()).toHaveLength(1)
    second.sender.close()
    closeTestReportStore(second.reports)
    const third = daemon(server, first.dir)
    expect(third.auth.values()).toEqual([reading])
    third.auth.set(reading)
    linkUp(third)
    await settle(third)
    expect(third.saved()).toEqual([])
    expect(third.waiting()).toEqual([])
  })

  it('forgets values of sessions no longer held; a pending reading is still delivered (2)', async () => {
    const d = daemon()
    d.auth.set(reading)
    d.auth.set({ sessionId: TWO, method: 'unknown' })
    // The host's sessionValues uses these same operations at start and when a session is gone.
    d.auth.retain(new Set([ONE]))
    expect(d.auth.values()).toEqual([reading])
    d.auth.remove(ONE)
    expect(d.auth.values()).toEqual([])
    linkUp(d)
    await settle(d)
    expect(d.saved()).toHaveLength(2)
  })

  it('an idle machine stores and sends nothing of this kind for an hour (8)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] })
    const d = daemon()
    linkUp(d)
    await settle(d)
    d.auth.set(reading)
    await settle(d)
    const before = d.store.position()
    const frames = d.sent.length
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    await settle(d)
    expect(d.store.position()).toEqual(before)
    expect(d.sent.length).toBe(frames)
  })
})
