/**
 * THE DAEMON WATCHES THE BRANCHES IT IS TOLD ABOUT (POD-7677).
 *
 * The watch over the real report store and sender of a daemon database: the setting names the
 * refs, a scripted `readTip` stands for the local git, and what goes to the server is read off the
 * sender's frames. The numbers in the test names are the acceptance criteria of POD-7677.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type DaemonMessage,
  GIT_WATCHED_REFS_SETTING_KEY,
  MACHINE_REPORT_KINDS,
  type MachineReportsMessage,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from '../db'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { MachineReportSender } from '../machine-reports/sender'
import type { CurrentSetting, SettingHandler } from '../settings'
import { createGitRefWatch, type GitRefWatch } from './watch'

const MACHINE = 'machine-1'
const watches: GitRefWatch[] = []

afterEach(() => {
  for (const watch of watches.splice(0)) watch.close()
  releaseTestReportStores()
  vi.useRealTimers()
})

/** The daemon's settings as the watch uses them: one stored value of the key, and its handler. */
function fakeSettings() {
  let held: CurrentSetting | undefined
  let handler: SettingHandler<unknown> | undefined
  return {
    registerSettingHandler<T>(key: string, h: SettingHandler<T>) {
      expect(key).toBe(GIT_WATCHED_REFS_SETTING_KEY)
      handler = h as SettingHandler<unknown>
      return () => {
        handler = undefined
      }
    },
    currentSetting(scope: string, scopeId: string, key: string) {
      return scope === 'machine' && scopeId === MACHINE && key === GIT_WATCHED_REFS_SETTING_KEY
        ? held
        : undefined
    },
    /** The server sends a new list: stored, then applied, as the settings module does. */
    async set(refs: { repoPath: string; ref: string }[]) {
      const revision = (held?.revision ?? 0) + 1
      held = { revision, value: { refs }, actedOnRevision: revision - 1 }
      const parsed = handler?.schema.safeParse(held.value)
      if (parsed?.success) {
        await handler?.apply(parsed.data, {
          scope: 'machine',
          scopeId: MACHINE,
          key: GIT_WATCHED_REFS_SETTING_KEY,
          revision,
          superseded: () => false,
        })
      }
    },
  }
}

function harness() {
  const reports = testReportStore(mkdtempSync(join(tmpdir(), 'podium-git-watch-')))
  const { store, kinds } = machineReportsOf(reports)
  const sent: DaemonMessage[] = []
  let linked = true
  /** The last report number the fake server saved. */
  let saved = 0
  const sender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: (message) => sent.push(message),
    linked: () => linked,
  })
  const settings = fakeSettings()
  /** The local git: the tip of each ref, or nothing when it cannot be read. */
  const tips = new Map<string, string>()
  const readTip = vi.fn(async (repoPath: string, ref: string) => tips.get(`${repoPath} ${ref}`))
  const watch = createGitRefWatch({
    settings,
    machineId: () => MACHINE,
    tips: kinds.gitRefTip,
    readTip,
    intervalMs: 15_000,
  })
  watches.push(watch)
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) {
      await sender.idle()
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  /** The `gitRefTip` reports of every batch sent so far. */
  const reported = () =>
    sent
      .filter((m): m is MachineReportsMessage => m.type === 'machineReports')
      .flatMap((batch) => batch.items)
      .filter((item) => item.kind === 'gitRefTip')
      .map((item) => item.body)
  const kindsList = Object.keys(MACHINE_REPORT_KINDS)
  return {
    store,
    sender,
    settings,
    tips,
    readTip,
    watch,
    flush,
    reported,
    sent,
    /** The link comes up and the server answers the handshake in epoch 1. */
    async up(through = 0) {
      linked = true
      sender.linkUp()
      sender.onResume({ type: 'machineReportsResume', epoch: 1, through, kinds: kindsList })
      await flush()
    },
    down() {
      linked = false
      sender.linkDown()
    },
    /** Send what waits, and the server saves it (one batch is in flight until it is saved). */
    async deliver() {
      for (let i = 0; i < 4; i++) {
        await flush()
        this.saveAll()
      }
      await flush()
    },
    /** The server saved everything sent so far. */
    saveAll() {
      const batches = sent.filter((m): m is MachineReportsMessage => m.type === 'machineReports')
      const last = batches.at(-1)
      if (!last) return saved
      const through = last.items.at(-1)?.seq ?? saved
      if (through <= saved) return saved
      saved = through
      sender.onSaved({ type: 'machineReportsSaved', epoch: last.epoch, through, refused: [] })
      return through
    },
  }
}

const main = { repoPath: '/repo', ref: 'main' }

describe('POD-7677 the daemon watches the refs of its setting', () => {
  it('reports a ref once on first sight and again only when its tip moves', async () => {
    const h = harness()
    await h.up()
    h.tips.set('/repo main', 'aaaaaaa1')
    await h.settings.set([main])
    await h.watch.check()
    await h.deliver()
    expect(h.reported()).toEqual([{ ...main, tip: 'aaaaaaa1' }])

    await h.watch.check()
    await h.deliver()
    expect(h.reported()).toHaveLength(1)

    h.tips.set('/repo main', 'bbbbbbb2')
    await h.watch.check()
    await h.deliver()
    expect(h.reported()).toEqual([
      { ...main, tip: 'aaaaaaa1' },
      { ...main, tip: 'bbbbbbb2' },
    ])
  })

  it('reports a move made while the link was down once after the reconnect, with the newest tip (3)', async () => {
    const h = harness()
    await h.up()
    h.tips.set('/repo main', 'aaaaaaa1')
    await h.settings.set([main])
    await h.watch.check()
    await h.flush()
    const through = h.saveAll()
    expect(h.reported()).toHaveLength(1)

    h.down()
    h.tips.set('/repo main', 'bbbbbbb2')
    await h.watch.check()
    h.tips.set('/repo main', 'ccccccc3')
    await h.watch.check()
    await h.flush()
    expect(h.reported()).toHaveLength(1)

    await h.up(through)
    expect(h.reported()).toEqual([
      { ...main, tip: 'aaaaaaa1' },
      { ...main, tip: 'ccccccc3' },
    ])
  })

  it('reports nothing for an unreadable ref, keeps its last tip, and does not report a recovery as movement (7)', async () => {
    const h = harness()
    await h.up()
    h.tips.set('/repo main', 'aaaaaaa1')
    await h.settings.set([main])
    await h.watch.check()
    await h.flush()

    h.tips.delete('/repo main')
    await h.watch.check()
    await h.flush()
    h.tips.set('/repo main', 'aaaaaaa1')
    await h.watch.check()
    await h.flush()

    expect(h.reported()).toEqual([{ ...main, tip: 'aaaaaaa1' }])
  })

  it('looks at a new list at once, stops looking at a ref the list dropped, and reports it again when it comes back', async () => {
    const h = harness()
    await h.up()
    const dev = { repoPath: '/repo', ref: 'develop' }
    h.tips.set('/repo main', 'aaaaaaa1')
    h.tips.set('/repo develop', 'ddddddd1')
    await h.settings.set([main, dev])
    await h.watch.check()
    await h.deliver()
    expect(h.reported()).toHaveLength(2)

    await h.settings.set([main])
    await h.watch.check()
    h.readTip.mockClear()
    await h.watch.check()
    expect(h.readTip.mock.calls.map(([, ref]) => ref)).toEqual(['main'])

    await h.settings.set([main, dev])
    await h.watch.check()
    await h.deliver()
    expect(h.reported()).toEqual([
      { ...main, tip: 'aaaaaaa1' },
      { ...dev, tip: 'ddddddd1' },
      { ...dev, tip: 'ddddddd1' },
    ])
  })

  it('looks every 15 seconds while it watches a ref, and not at all with an empty list', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    const h = harness()
    await h.watch.check()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.readTip).not.toHaveBeenCalled()

    h.tips.set('/repo main', 'aaaaaaa1')
    await h.settings.set([main])
    await vi.advanceTimersByTimeAsync(0)
    expect(h.readTip).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.readTip).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.readTip).toHaveBeenCalledTimes(3)

    await h.settings.set([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.readTip).toHaveBeenCalledTimes(3)
  })
})
