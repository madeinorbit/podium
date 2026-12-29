/**
 * A session's terminal title on the daemon (POD-7671): filtered before it is stored, reported as
 * the `sessionTitle` value only when the stable title changed, over a real daemon database with
 * the production kind declarations and the one report sender, the server played by the fake of
 * `fixtures/report-server.ts`.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import {
  cutSessionTitle,
  MACHINE_REPORT_KINDS,
  type MachineReportsMessage,
  SESSION_TITLE_MAX_CHARS,
  SessionTitleReport,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from './db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from './fixtures/report-server'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import { MachineReportSender } from './machine-reports/sender'
import { createSessionTitles } from './session-titles'

afterEach(() => {
  releaseTestReportStores()
})

const SESSION = asSessionId('title-session')

/** A daemon with its database, its sender linked to a fake server, and the title function. */
function daemon() {
  const reports = testReportStore(mkdtempSync(join(tmpdir(), 'podium-session-titles-')))
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const server = fakeReportServerState()
  let linked = true
  const sender: MachineReportSender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: loopbackReportServer(server, sent, () => sender),
    linked: () => linked,
  })
  const titles = createSessionTitles({ report: kinds.sessionTitle })
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) {
      await sender.idle()
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  /** The `sessionTitle` reports the server received, in order. */
  const received = () =>
    sent
      .filter((m): m is MachineReportsMessage => m.type === 'machineReports')
      .flatMap((batch) => batch.items)
      .filter((item) => item.kind === 'sessionTitle')
      .map((item) => item.body as SessionTitleReport)
  /** The `sessionTitle` reports waiting on the machine. */
  const waiting = () =>
    store
      .pending(100)
      .filter((row) => row.type === 'sessionTitle')
      .map((row) => JSON.parse(row.body) as SessionTitleReport)
  return {
    reports,
    store,
    sender,
    sent,
    titles,
    flush,
    received,
    waiting,
    setLinked(up: boolean) {
      linked = up
      if (up) sender.linkUp()
      else sender.linkDown()
    },
  }
}

/**
 * A recorded run of Claude Code's terminal titles: the generic title while it starts, then a
 * task title, each turning through spinner frames (the braille ones while it works, the star
 * ones while it waits).
 */
const RECORDED = [
  '✳ Claude Code',
  '⠂ Claude Code',
  '⠐ Claude Code',
  '✳ Claude Code',
  '✳ Fix the parser',
  '⠂ Fix the parser',
  '⠐ Fix the parser',
  '⠂ Fix the parser',
  '✳ Fix the parser',
  '✶ Fix the parser',
  '✷ Fix the parser',
  '✸ Fix the parser',
  '✳ Fix the parser',
]

describe('session titles on the daemon (POD-7671)', () => {
  it('an animated title stores and sends nothing while its stable title is unchanged, and one report per change (1)', async () => {
    const d = daemon()
    d.setLinked(true)
    await d.flush()
    const issued = () => d.store.position().issued

    d.titles.seen(SESSION, 'claude-code', RECORDED[0]!, 'osc')
    await d.flush()
    expect(d.received().map((r) => r.title)).toEqual(['Claude Code'])
    const afterFirst = issued()
    // The spinner turns: nothing stored, nothing sent.
    for (const title of RECORDED.slice(1, 4)) d.titles.seen(SESSION, 'claude-code', title, 'osc')
    await d.flush()
    expect(issued()).toBe(afterFirst)
    expect(d.received()).toHaveLength(1)
    // The stable title changes: exactly one report.
    d.titles.seen(SESSION, 'claude-code', RECORDED[4]!, 'osc')
    await d.flush()
    expect(issued()).toBe(afterFirst + 1)
    const afterSecond = issued()
    for (const title of RECORDED.slice(5)) d.titles.seen(SESSION, 'claude-code', title, 'osc')
    await d.flush()
    expect(issued()).toBe(afterSecond)
    expect(d.received()).toEqual([
      { sessionId: SESSION, title: 'Claude Code', source: 'osc' },
      { sessionId: SESSION, title: 'Fix the parser', source: 'osc' },
    ])
    // The same stable title from the other source is no change either.
    d.titles.seen(SESSION, 'claude-code', 'Fix the parser', 'native')
    await d.flush()
    expect(issued()).toBe(afterSecond)
    expect(d.store.waiting().count).toBe(0)
  })

  it('keeps the title of a Claude that no longer draws its symbol there (POD-9458)', async () => {
    const d = daemon()
    d.setLinked(true)
    await d.flush()
    for (const title of ['Claude Code', 'Fix the parser', '✳ Fix the parser', 'My own name'])
      d.titles.seen(SESSION, 'claude-code', title, 'osc')
    await d.flush()
    expect(d.received().at(-1)?.title).toBe('My own name')
    d.titles.seen(SESSION, 'claude-code', 'Fix the parser', 'osc')
    await d.flush()
    expect(d.received().at(-1)?.title).toBe('Fix the parser')
  })

  it('never reports command-wrapper text, transient titles, or an osc title of a harness with oscTitle: false (2)', async () => {
    const d = daemon()
    d.setLinked(true)
    await d.flush()
    const before = d.store.position().issued
    for (const title of [
      '<command-name>/model</command-name>',
      '<local-command-stdout>Set model</local-command-stdout>',
      '',
      '   ',
      '✳ ',
      '⠐',
      '⠂ Working on it',
      '···',
      'bell\u0007title',
    ])
      d.titles.seen(SESSION, 'claude-code', title, 'osc')
    // Codex sets its terminal title to the cwd with a spinner (`oscTitle: false`).
    d.titles.seen(SESSION, 'codex', '◐ podium', 'osc')
    d.titles.seen(SESSION, 'codex', 'Native summary', 'osc')
    await d.flush()
    expect(d.store.position().issued).toBe(before)
    expect(d.received()).toEqual([])
    // Codex's own reading is a title.
    d.titles.seen(SESSION, 'codex', 'Native summary', 'native')
    await d.flush()
    expect(d.received()).toEqual([
      { sessionId: SESSION, title: 'Native summary', source: 'native' },
    ])
  })

  it('a title set while the link is down arrives after the reconnect, and only the newest one (3)', async () => {
    const d = daemon()
    d.setLinked(true)
    await d.flush()
    d.titles.seen(SESSION, 'claude-code', '✳ First', 'osc')
    await d.flush()
    expect(d.received().map((r) => r.title)).toEqual(['First'])

    d.setLinked(false)
    for (const title of ['✳ Second', '✶ Second', '✳ Third', '✷ Third', '✳ Fourth', '✶ Fourth'])
      d.titles.seen(SESSION, 'claude-code', title, 'osc')
    await d.flush()
    expect(d.received().map((r) => r.title)).toEqual(['First'])
    expect(d.waiting()).toEqual([{ sessionId: SESSION, title: 'Fourth', source: 'osc' }])

    d.setLinked(true)
    await d.flush()
    expect(d.received().map((r) => r.title)).toEqual(['First', 'Fourth'])
    expect(d.store.waiting().count).toBe(0)
  })

  it(`cuts a title over ${SESSION_TITLE_MAX_CHARS} characters on the daemon, so it fits the kind (7)`, async () => {
    const d = daemon()
    d.setLinked(true)
    await d.flush()
    const long = `✳ ${'Refactor the transcript reader '.repeat(20)}`
    d.titles.seen(SESSION, 'claude-code', long, 'osc')
    await d.flush()
    const [report] = d.received()
    expect(report?.title).toHaveLength(SESSION_TITLE_MAX_CHARS)
    expect(report?.title.endsWith('…')).toBe(true)
    expect(long.slice(2).startsWith(report!.title.slice(0, -1))).toBe(true)
    // What the daemon sends fits the shape and the size the server checks.
    expect(SessionTitleReport.safeParse(report).success).toBe(true)
    expect(JSON.stringify(report).length).toBeLessThanOrEqual(
      MACHINE_REPORT_KINDS.sessionTitle.maxBytes,
    )
    // The shape refuses a title over the limit.
    expect(
      SessionTitleReport.safeParse({ ...report, title: 'x'.repeat(SESSION_TITLE_MAX_CHARS + 1) })
        .success,
    ).toBe(false)
  })

  it('cuts without splitting a surrogate pair, and leaves a title at the limit as it is', () => {
    const atLimit = 'a'.repeat(SESSION_TITLE_MAX_CHARS)
    expect(cutSessionTitle(atLimit)).toBe(atLimit)
    const emoji = `${'a'.repeat(SESSION_TITLE_MAX_CHARS - 2)}😀😀`
    const cut = cutSessionTitle(emoji)
    expect(cut.length).toBeLessThanOrEqual(SESSION_TITLE_MAX_CHARS)
    expect(cut.endsWith('…')).toBe(true)
    const beforeEllipsis = cut.charCodeAt(cut.length - 2)
    expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false)
  })

  it('one path (POD-8002): a title change makes one sessionTitle report and nothing else', async () => {
    const d = daemon()
    d.setLinked(true)
    await d.flush()
    d.titles.seen(SESSION, 'claude-code', '✳ Fix the parser', 'osc')
    d.titles.seen(SESSION, 'claude-code', '⠐ Fix the parser', 'osc')
    await d.flush()
    // Every frame the daemon sent (the fake server lists each saved report as a frame of its
    // kind): the report handshake and one batch with one title. No runtime event, no metadata,
    // no other frame.
    expect(new Set(d.sent.map((frame) => frame.type))).toEqual(
      new Set(['machineReportsState', 'machineReports', 'sessionTitle']),
    )
    expect(d.received()).toEqual([{ sessionId: SESSION, title: 'Fix the parser', source: 'osc' }])
  })
})
