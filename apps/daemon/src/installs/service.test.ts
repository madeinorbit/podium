import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { harnessHasPodiumHome } from '@podium/harness'
import type { InstallReleaseOptions, InstallReleaseResult } from '@podium/harness/inventory'
import { BUILTIN_HARNESS_KINDS, type Inventory } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testHarnessSnapshot } from '../test-support/harness-snapshot'
import { HarnessInstalls, PROGRESS_REPORT_INTERVAL_MS } from './service'
import type { HarnessUpdater } from './updater'

const updater = {
  checkNow: async () => [],
  goBack: async (kind: (typeof BUILTIN_HARNESS_KINDS)[number]) => ({
    outcome: 'not-managed' as const,
    kind,
  }),
  setPaused: (kind: (typeof BUILTIN_HARNESS_KINDS)[number]) => ({
    outcome: 'set' as const,
    kind,
    paused: true,
  }),
}
describe('local install requests', () => {
  it('reports vendor-owned updates as a successful no-op check', async () => {
    const service = new HarnessInstalls({
      runtime: { refresh: async () => testHarnessSnapshot({}) },
      updater: {
        ...updater,
        checkNow: async () => [
          { outcome: 'vendor-updated' as const, kind: 'cursor' as const, swept: [] },
        ],
      },
      harnessesDir: '/not-written',
      report: () => {},
    })
    expect(await service.check('cursor', { commandId: 'cmd-check' })).toEqual({
      state: 'succeeded',
      result: { outcome: 'vendor-updated', installed: false },
    })
  })

  it.each(
    BUILTIN_HARNESS_KINDS.filter((kind) => !harnessHasPodiumHome(kind)),
  )('refuses %s alongside a personal install before touching the vendor or ledger', async (kind) => {
    const snapshot = testHarnessSnapshot({ [kind]: `/personal/${kind}` })
    const service = new HarnessInstalls({
      runtime: { refresh: async () => snapshot },
      updater,
      harnessesDir: '/not-written',
      report: () => {},
    })
    const result = await service.install(kind, { commandId: 'cmd-install' })
    expect(result).toMatchObject({ state: 'failed', reason: 'install-refused' })
    const detail = (result as { result?: { detail?: string } }).result?.detail
    expect(detail).toContain('next to yours yet')
    expect(detail).toContain('Update your own Cursor install.')
  })
  it('makes the home ready and publishes inventory before acknowledging a successful install', async () => {
    let finishReport: () => void = () => {}
    const finalReport = new Promise<void>((resolve) => {
      finishReport = resolve
    })
    let reports = 0
    const events: string[] = []
    const service = new HarnessInstalls({
      runtime: { refresh: async () => testHarnessSnapshot({}) },
      updater,
      install: async (kind, _own, options) => {
        expect(options.requestedBy).toBe('person')
        expect(options.commandId).toBe('cmd-install')
        events.push('installed')
        return {
          outcome: 'installed',
          kind,
          number: 1,
          version: '0.171.0',
          dir: '/state/release',
          executable: '/state/release/tool',
          previous: null,
          swept: [],
        }
      },
      podiumHomes: {
        reconcile: async () => {
          events.push('home-ready')
          return []
        },
        takeMySettings: async () => ({ error: 'no personal settings' }),
      },
      report: () => {
        reports++
        if (reports === 2) return finalReport
      },
      reportProgress: () => {},
    })
    let completed = false
    const pending = service.install('codex', { commandId: 'cmd-install' }).then((result) => {
      completed = true
      return result
    })
    await vi.waitFor(() => expect(reports).toBe(2))
    expect(events).toEqual(['installed', 'home-ready'])
    expect(completed).toBe(false)
    finishReport()
    await expect(pending).resolves.toEqual({
      state: 'succeeded',
      result: { outcome: 'installed', version: '0.171.0' },
    })
  })
})

describe('install progress, cancel and retry (POD-7471, POD-8074)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const inventory = {
    ...testHarnessSnapshot({}).inventory,
    agents: [{ kind: 'codex', installed: false, login: { state: 'unknown' } }],
  } as Inventory
  const installingOf = (service: HarnessInstalls) =>
    service.inventory(inventory).agents[0]?.install?.managed?.installing

  const installed = (version = '0.171.0'): InstallReleaseResult => ({
    outcome: 'installed',
    kind: 'codex',
    number: 1,
    version,
    dir: '/state/release',
    executable: '/state/release/tool',
    previous: null,
    swept: [],
  })

  /** A service whose install is driven by the test through the options it was handed. */
  function controlled() {
    const calls: {
      options: InstallReleaseOptions
      finish: (result: InstallReleaseResult) => void
    }[] = []
    const progressReports: unknown[] = []
    const reconciled: string[] = []
    const service: HarnessInstalls = new HarnessInstalls({
      runtime: { refresh: async () => testHarnessSnapshot({}) },
      updater,
      harnessesDir: '/not-written',
      report: () => {},
      reportProgress: () => {
        progressReports.push(installingOf(service)?.progress)
      },
      podiumHomes: {
        reconcile: async (match) => {
          if (match('codex')) reconciled.push('codex')
          return []
        },
        takeMySettings: async () => ({ error: 'no personal settings' }),
      },
      install: (_kind, _own, options) =>
        new Promise((finish) => {
          calls.push({ options, finish })
        }),
    })
    return { service, calls, progressReports, reconciled }
  }

  it('shows the running install in the overlay, reports each phase at once and bytes at most twice a second', async () => {
    vi.useFakeTimers({ now: 10_000 })
    const { service, calls, progressReports } = controlled()
    const pending = service.install('codex', { commandId: 'cmd-1' })
    await vi.advanceTimersByTimeAsync(0)
    const call = calls[0]
    if (!call) throw new Error('the install did not start')
    expect(installingOf(service)).toEqual({ progress: { phase: 'download' } })
    const progress = call.options.onProgress
    if (!progress) throw new Error('no progress callback')

    progress({ phase: 'download' })
    for (let chunk = 1; chunk <= 10; chunk++)
      progress({ phase: 'download', receivedBytes: chunk * 1000, totalBytes: 10_000 })
    expect(progressReports).toEqual([{ phase: 'download' }])
    await vi.advanceTimersByTimeAsync(PROGRESS_REPORT_INTERVAL_MS - 1)
    expect(progressReports).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(progressReports).toEqual([
      { phase: 'download' },
      { phase: 'download', receivedBytes: 10_000, totalBytes: 10_000 },
    ])

    progress({ phase: 'verify' })
    progress({ phase: 'setup' })
    expect(progressReports.slice(2)).toEqual([{ phase: 'verify' }, { phase: 'setup' }])

    call.finish(installed())
    await expect(pending).resolves.toEqual({
      state: 'succeeded',
      result: { outcome: 'installed', version: '0.171.0' },
    })
    await vi.advanceTimersByTimeAsync(5 * PROGRESS_REPORT_INTERVAL_MS)
    expect(progressReports).toHaveLength(4)
    expect(installingOf(service)).toBeUndefined()
  })

  it('cancels a running install through the command signal: the download stops, the command ends cancelled', async () => {
    const { service, calls, reconciled } = controlled()
    const cancel = new AbortController()
    const pending = service.install('codex', { commandId: 'cmd-1', signal: cancel.signal })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    const call = calls[0]
    if (!call?.options.signal) throw new Error('no cancel signal handed to the install')
    const { signal } = call.options
    signal.addEventListener('abort', () =>
      call.finish({ outcome: 'cancelled', kind: 'codex', swept: [] }),
    )
    call.options.onProgress?.({ phase: 'download', receivedBytes: 512, totalBytes: 4096 })
    expect(installingOf(service)?.progress).toEqual({
      phase: 'download',
      receivedBytes: 512,
      totalBytes: 4096,
    })
    cancel.abort()
    expect(signal.aborted).toBe(true)
    await expect(pending).resolves.toEqual({ state: 'cancelled' })
    expect(reconciled).toEqual([])
    expect(installingOf(service)).toBeUndefined()
  })

  it('refuses a second install of the same harness while one runs, and publishes a late cancel', async () => {
    const { service, calls } = controlled()
    const cancel = new AbortController()
    const pending = service.install('codex', { commandId: 'cmd-1', signal: cancel.signal })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    await expect(service.install('codex', { commandId: 'cmd-2' })).resolves.toEqual({
      state: 'failed',
      reason: 'already-installing',
    })
    // The install is past its last cancel point: it publishes whatever the signal says.
    cancel.abort()
    calls[0]?.finish(installed())
    await expect(pending).resolves.toMatchObject({ state: 'succeeded' })
  })

  it('takes a retry after a failed install, and passes on why nothing can be installed', async () => {
    const { service, calls } = controlled()
    const first = service.install('codex', { commandId: 'cmd-1' })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    calls[0]?.finish({
      outcome: 'failed',
      kind: 'codex',
      version: '0.171.0',
      step: 'verify',
      error: 'codex 0.171.0 does not run (exit): exited 3',
      rejected: true,
      swept: [],
    })
    await expect(first).resolves.toMatchObject({ state: 'failed', reason: 'install-failed' })

    const retry = service.install('codex', { commandId: 'cmd-2' })
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    const error =
      'codex 0.171.0 does not run (exit): exited 3. Podium will not install 0.171.0 again, and the vendor has no newer release yet.'
    calls[1]?.finish({
      outcome: 'not-installable',
      kind: 'codex',
      version: '0.171.0',
      error,
      swept: [],
    })
    await expect(retry).resolves.toEqual({
      state: 'failed',
      reason: 'not-installable',
      result: { detail: error },
    })

    const third = service.install('codex', { commandId: 'cmd-3' })
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    calls[2]?.finish(installed('0.172.0'))
    await expect(third).resolves.toEqual({
      state: 'succeeded',
      result: { outcome: 'installed', version: '0.172.0' },
    })
  })
})

describe('after a daemon restart (POD-8074)', () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  function service(checkNow: HarnessUpdater['checkNow']) {
    dir = mkdtempSync(join(tmpdir(), 'podium-harness-commands-'))
    return new HarnessInstalls({
      runtime: { refresh: async () => testHarnessSnapshot({}) },
      updater: { ...updater, checkNow },
      harnessesDir: dir,
      report: () => {},
    })
  }

  it('a check that found nothing answers its restart check from its own marker; another id is interrupted', async () => {
    const installs = service(async () => [
      { outcome: 'no-update', kind: 'codex', latest: '1.0.0', reason: 'not-newer', swept: [] },
    ])
    await expect(installs.check('codex', { commandId: 'effect:eff_c1' })).resolves.toEqual({
      state: 'succeeded',
      result: { outcome: 'no-update', installed: false, version: '1.0.0' },
    })
    expect(installs.checkAfterRestart('codex', 'effect:eff_c1')).toEqual({
      state: 'succeeded',
      result: { outcome: 'no-update', installed: false, version: '1.0.0' },
    })
    expect(installs.checkAfterRestart('codex', 'effect:eff_c2')).toEqual({
      state: 'failed',
      reason: 'interrupted',
    })
    expect(installs.installAfterRestart('codex', 'effect:eff_c2')).toEqual({
      state: 'failed',
      reason: 'interrupted',
    })
  })

  it('passes its command id to the check, which hands it to the install it makes', async () => {
    const checkNow = vi.fn(async () => [])
    const installs = service(checkNow)
    await installs.check('codex', { commandId: 'effect:eff_c3' })
    expect(checkNow).toHaveBeenCalledWith('codex', { commandId: 'effect:eff_c3' })
  })
})
