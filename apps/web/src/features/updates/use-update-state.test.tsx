/**
 * The hook's remaining job, tested at its seams (POD-2102): does it read the
 * operation, does it hold this surface's local fact, and does EVERY action it
 * dispatches come back as something the user can see?
 *
 * The states themselves are table-tested in `operation-view.test.ts` — this file
 * is deliberately about the wiring, not the copy.
 */
import { observer } from '@podium/client-graph/react'
import type { ServedWebIdentity, UpdateTarget } from '@podium/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ServerUnavailableError } from '@/app/trpc'
import { ACTIVE_POLL_MS, resetUpdateStatus, updateStatus } from '@/lib/update-status'
import { UpdatePanel } from './UpdatePanel'
import {
  APPROVAL_UNCONFIRMED_SENTENCE,
  desktopChannelOf,
  installOnceUpdaterAnswers,
  surfaceFromDesktopBridge,
  UNCONFIRMED_UPDATE_NOTE,
  type UpdateStateResult,
  useUpdateState,
} from './use-update-state'

const mocks = vi.hoisted(() => ({
  makeTrpc: vi.fn(),
  channel: vi.fn(),
  active: vi.fn(),
  history: vi.fn(),
  fleet: vi.fn(),
  start: vi.fn(),
  retry: vi.fn(),
  cancel: vi.fn(),
  checkNow: vi.fn(),
  proposal: vi.fn(),
  approveProposal: vi.fn(),
}))

vi.mock('@/app/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/trpc')>()),
  makeTrpc: mocks.makeTrpc,
}))

const target: UpdateTarget = { version: '0.4.2', critical: false, artifacts: {} }

const reloadAction = vi.fn()

it('keeps update liveness ticking at one second while a server read is stuck', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  setupTransport()
  const pendingRead = deferred<unknown>()
  mocks.active
    .mockResolvedValueOnce({
      id: 'op-clock',
      kind: 'update',
      state: 'running',
      startedAt: 95_000,
      updatedAt: 100_000,
      steps: [],
    })
    .mockReturnValue(pendingRead.promise)
  const results: UpdateStateResult[] = []
  const view = render(<Probe onResult={(result) => results.push(result)} />)
  await act(async () => {})
  expect(results.at(-1)?.view.liveness).toBe('Running for 5 s')
  await act(async () => {
    await vi.advanceTimersByTimeAsync(999)
  })
  expect(results.at(-1)?.view.liveness).toBe('Running for 5 s')
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
  expect(results.at(-1)?.view.liveness).toBe('Running for 6 s')
  view.unmount()
  // The update-status reader keeps following a running update with no view
  // open, by design (POD-6683); only the view's own clock must be gone.
  resetUpdateStatus()
  expect(vi.getTimerCount()).toBe(0)
})

it('retires a recent failure at its deadline without a clock interval or another poll', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  setupTransport()
  mocks.active.mockResolvedValue(null)
  mocks.history.mockResolvedValue([
    {
      id: 'op-failed-clock',
      kind: 'update',
      state: 'failed',
      finishedAt: 102_250 - 15 * 60_000,
      steps: [],
    },
  ])
  const results: UpdateStateResult[] = []
  await act(async () => {
    render(<Probe onResult={(result) => results.push(result)} />)
  })
  expect(results.at(-1)?.operation?.id).toBe('op-failed-clock')
  const reads = mocks.history.mock.calls.length
  act(() => vi.advanceTimersByTime(2_250))
  expect(results.at(-1)?.operation?.id).toBe('op-failed-clock')
  act(() => vi.advanceTimersByTime(1))
  expect(results.at(-1)?.operation).toBeNull()
  expect(mocks.history).toHaveBeenCalledTimes(reads)
})

/** An observer, like every caller: the update-status reader's state redraws it. */
const Probe = observer(function Probe({
  onResult,
  withReload = false,
  behind = 1,
  pollFleet = false,
}: {
  onResult: (result: UpdateStateResult) => void
  withReload?: boolean
  /** How many fleet machines are behind — the offer's only reason to exist here. */
  behind?: number
  /** Exercise the production fleet read instead of supplying an established fact. */
  pollFleet?: boolean
}) {
  const result = useUpdateState({
    httpOrigin: window.location.origin,
    ...(pollFleet ? {} : { fleet: { total: 1, behind, converging: 0, failed: 0 } }),
    reload: withReload ? reloadAction : undefined,
  })
  useEffect(() => {
    onResult(result)
  }, [onResult, result])
  return (
    <>
      <UpdatePanel
        view={result.view}
        pending={result.pending}
        onAction={(kind) => void result.run(kind)}
        onHide={result.acknowledge}
      />
      <output data-testid="view-state">
        {result.view.state}
        {result.view.error ? `|${result.view.error.message}` : ''}
      </output>
    </>
  )
})

/** A tRPC path this server has never heard of answers exactly like this. */
function notFound(path: string): Error & { data: { code: string } } {
  const error = new Error(`No procedure found on path "${path}"`) as Error & {
    data: { code: string }
  }
  error.data = { code: 'NOT_FOUND' }
  return error
}

function setupTransport(
  version: {
    appVersion: string
    installKind?: 'installed' | 'source'
    sourceDigest?: string
    target?: UpdateTarget
    /** What this server says it is serving right now (POD-2721). */
    web?: ServedWebIdentity
  } = {
    appVersion: '0.4.1',
    target,
  },
): void {
  mocks.history.mockResolvedValue([])
  mocks.fleet.mockResolvedValue({ total: 1, behind: 1, converging: 0, failed: 0 })
  mocks.channel.mockResolvedValue('stable')
  mocks.proposal.mockResolvedValue(null)
  mocks.approveProposal.mockResolvedValue(null)
  mocks.makeTrpc.mockReturnValue({
    setup: { channel: { query: mocks.channel } },
    operations: {
      active: { query: mocks.active },
      history: { query: mocks.history },
      cancel: { mutate: mocks.cancel },
    },
    updates: {
      fleet: { query: mocks.fleet },
      start: { mutate: mocks.start },
      retry: { mutate: mocks.retry },
      checkNow: { mutate: mocks.checkNow },
      proposal: { query: mocks.proposal },
      approveProposal: { mutate: mocks.approveProposal },
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.endsWith('/version')
          ? version
          : {
              appVersion: '0.4.1',
              ...(version.target?.artifacts.web?.digest
                ? { sourceSha: version.target.artifacts.web.digest }
                : {}),
            },
    })),
  )
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

/**
 * A Podium shell around the page. `checkUpdate` answers null by default — the
 * all-in-one case, where the release feed knows nothing about a dev target and
 * the operation's ask is the only thing that says an install is owed.
 */
function stubDesktopShell(over: Record<string, unknown> = {}): void {
  vi.stubGlobal('__PODIUM_DESKTOP__', {
    platform: 'linux',
    launchMode: 'all-in-one',
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    claimUpdateOwnership: vi.fn(async () => {}),
    checkUpdate: vi.fn(async () => null),
    installUpdate: vi.fn(async () => {}),
    ...over,
  })
}

function setPageVersion(version: string): void {
  document.head.querySelector('meta[name="podium-version"]')?.remove()
  const meta = document.createElement('meta')
  meta.setAttribute('name', 'podium-version')
  meta.setAttribute('content', version)
  document.head.append(meta)
}

function setPageDigest(digest: string): void {
  document.head.querySelector('meta[name="podium-source-digest"]')?.remove()
  const meta = document.createElement('meta')
  meta.setAttribute('name', 'podium-source-digest')
  meta.setAttribute('content', digest)
  document.head.append(meta)
}

/**
 * The entry chunk this page was loaded from — the real `<script>`, because that
 * is where the app reads it from (POD-2721).
 */
function setPageBundle(entrySrc: string): void {
  document.head.querySelector('script[data-page-entry]')?.remove()
  const script = document.createElement('script')
  script.setAttribute('type', 'module')
  script.setAttribute('src', entrySrc)
  script.setAttribute('data-page-entry', '')
  document.head.append(script)
}

function clearPageBundle(): void {
  document.head.querySelector('script[data-page-entry]')?.remove()
}

afterEach(() => {
  cleanup()
  // The update-status reader is app-wide by design, so one test's answer would
  // otherwise be the next test's first render.
  resetUpdateStatus()
  globalThis.sessionStorage?.clear()
  // The restart handoff is deliberately localStorage — it has to outlive the
  // process — so it has to be swept here too, or one test's update becomes the
  // next one's news.
  globalThis.localStorage?.clear()
  document.head.querySelector('meta[name="podium-version"]')?.remove()
  document.head.querySelector('meta[name="podium-source-digest"]')?.remove()
  clearPageBundle()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (globalThis as { __PODIUM_DESKTOP__?: unknown }).__PODIUM_DESKTOP__
})

describe('native desktop update surface', () => {
  it.each([
    ['all-in-one', 'desktop-all-in-one'],
    ['server', 'desktop-all-in-one'],
    ['daemon', 'desktop-remote'],
    ['client', 'desktop-remote'],
  ] as const)('maps %s mode to %s', (launchMode, expected) => {
    stubDesktopShell({ launchMode })
    expect(surfaceFromDesktopBridge()).toBe(expected)
  })

  it('keeps served-local as desktop-all-in-one via launchMode, not page origin', () => {
    // Served-local all-in-one loads http://127.0.0.1 from the sidecar — the exact http
    // origin shape the old heuristic read as remote. launchMode must win over it.
    // That the SHELL emits 'all-in-one' for this origin is the other half of the fix, and
    // it is proven where it lives: apps/desktop/src-tauri/tauri-conf.test.ts evaluates the
    // shell's emitted expression against this same location.
    vi.stubGlobal('location', {
      protocol: 'http:',
      hostname: '127.0.0.1',
      origin: 'http://127.0.0.1:18787',
      pathname: '/',
    })
    stubDesktopShell({ launchMode: 'all-in-one' })
    expect(surfaceFromDesktopBridge()).toBe('desktop-all-in-one')
  })

  it('falls back to the page origin only for a shell too old to report launchMode', () => {
    vi.stubGlobal('location', {
      protocol: 'https:',
      hostname: 'podium.example',
      origin: 'https://podium.example',
      pathname: '/',
    })
    stubDesktopShell({ launchMode: undefined })
    expect(surfaceFromDesktopBridge()).toBe('desktop-remote')
  })
})

describe('useUpdateState — digest build identity', () => {
  const digestTarget: UpdateTarget = {
    version: '0.1.1-dev.1+a5f041c',
    critical: false,
    artifacts: { web: { digest: 'a5f041c' } },
  }

  const explicitDigestTarget: UpdateTarget = {
    ...digestTarget,
    version: '0.1.1-dev.1',
  }

  it('does not call a dev-named server behind when its target digest matches', async () => {
    setPageVersion('0.1.1-edge.1')
    setPageDigest('a5f041c')
    setupTransport({
      appVersion: 'dev+a5f041c',
      installKind: 'installed',
      sourceDigest: 'a5f041c',
      target: explicitDigestTarget,
    })
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(results.at(-1)?.server.appVersion).toBe('dev+a5f041c'))
    expect(results.at(-1)?.view.state).toBe('none')
  })

  it('still offers the packaged rollout when an installed machine is behind', async () => {
    setPageVersion(digestTarget.version)
    setPageDigest('a5f041c')
    setupTransport({
      appVersion: 'dev+a5f041c',
      installKind: 'source',
      sourceDigest: 'a5f041c',
      target: digestTarget,
    })
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={1} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    expect(results.at(-1)?.view.primary?.kind).toBe('start')
    expect(results.at(-1)?.view.places).toMatchObject([{ kind: 'machines' }])
  })

  it('suppresses a different packaged target for an explicit source coordinator', async () => {
    const newer = {
      ...digestTarget,
      version: '0.1.1-dev.2+b4c9e12',
      artifacts: { web: { digest: 'b4c9e12' } },
    }
    setPageVersion(digestTarget.version)
    setPageDigest('a5f041c')
    setupTransport({
      appVersion: 'dev+a5f041c',
      installKind: 'source',
      sourceDigest: 'a5f041c',
      target: newer,
    })
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(results.at(-1)?.server.installKind).toBe('source'))
    expect(results.at(-1)?.view.state).toBe('none')
  })

  it('keeps an unknown install shape visible instead of treating uncertainty as source', async () => {
    const newer = {
      ...digestTarget,
      version: '0.1.1-dev.2+b4c9e12',
      artifacts: { web: { digest: 'b4c9e12' } },
    }
    setPageVersion(newer.version)
    setPageDigest('b4c9e12')
    setupTransport({ appVersion: 'dev+a5f041c', sourceDigest: 'a5f041c', target: newer })
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    expect(results.at(-1)?.view.places).toMatchObject([{ kind: 'server' }])
  })

  it('finishes without reload when the loaded page matches its target by digest', async () => {
    setPageVersion('0.1.1-edge.1')
    setPageDigest('a5f041c')
    setupTransport({
      appVersion: 'dev+a5f041c',
      installKind: 'source',
      sourceDigest: 'a5f041c',
      target: explicitDigestTarget,
    })
    globalThis.localStorage?.setItem(
      'podium.update.watched-operation',
      JSON.stringify({ id: 'op_digest', at: Date.now() }),
    )
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      {
        id: 'op_digest',
        kind: 'update',
        state: 'done',
        details: { target: explicitDigestTarget },
        finishedAt: Date.now() - 2_000,
        steps: [],
      },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('done'))
    expect(results.at(-1)?.view.primary).toBeUndefined()
  })

  it('still asks a genuinely older loaded page to reload', async () => {
    setPageVersion(digestTarget.version)
    setPageDigest('b4c9e12')
    setupTransport({
      appVersion: 'dev+a5f041c',
      installKind: 'source',
      sourceDigest: 'a5f041c',
      target: digestTarget,
    })
    globalThis.localStorage?.setItem(
      'podium.update.watched-operation',
      JSON.stringify({ id: 'op_digest', at: Date.now() }),
    )
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      {
        id: 'op_digest',
        kind: 'update',
        state: 'done',
        details: { target: digestTarget },
        finishedAt: Date.now() - 2_000,
        steps: [],
      },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('waiting-you'))
    expect(results.at(-1)?.view.primary?.kind).toBe('reload')
  })
})

describe('desktopChannelOf', () => {
  it('keeps development distinct from the edge GitHub feed', () => {
    expect(desktopChannelOf({ channel: 'dev' })).toBe('dev')
    expect(desktopChannelOf({ channel: 'edge' })).toBe('edge')
  })

  it('does not turn an unread channel into stable', () => {
    expect(desktopChannelOf(undefined)).toBeUndefined()
  })
})

describe('useUpdateState — reading the operation', () => {
  it('approves the exact proposal identity rendered by the global surface', async () => {
    setupTransport({ appVersion: '0.4.1' })
    const proposal = {
      headSha: 'abcdef1',
      version: '0.4.2-dev.7+abcdef1',
      branch: 'main',
      commits: [{ sha: 'abcdef1', summary: 'Displayed proposal' }],
      addedMigrations: [],
      state: 'pending',
    }
    mocks.proposal.mockResolvedValue(proposal)
    let current: UpdateStateResult | undefined
    render(<Probe onResult={(result) => (current = result)} />)

    await waitFor(() => expect(current?.proposal).toMatchObject(proposal))
    await act(async () => current?.approveProposal())

    expect(mocks.approveProposal).toHaveBeenCalledWith({
      headSha: proposal.headSha,
      version: proposal.version,
    })
  })

  it('does not call a lost approval answer a refusal or an unreachable server', async () => {
    setupTransport({ appVersion: '0.4.1' })
    const proposal = {
      headSha: 'abcdef1',
      version: '0.4.2-dev.7+abcdef1',
      branch: 'main',
      commits: [{ sha: 'abcdef1', summary: 'Displayed proposal' }],
      addedMigrations: [],
      state: 'pending',
    }
    mocks.proposal.mockResolvedValue(proposal)
    mocks.approveProposal.mockRejectedValue(new ServerUnavailableError())
    let current: UpdateStateResult | undefined
    render(<Probe onResult={(result) => (current = result)} />)

    await waitFor(() => expect(current?.proposal).toMatchObject(proposal))
    await act(async () => current?.approveProposal())

    expect(current?.proposalError).toBe(APPROVAL_UNCONFIRMED_SENTENCE)
    expect(current?.proposalPending).toBe(false)
  })

  it('waits for a genuine no-operation answer before rendering the offer', async () => {
    setupTransport()
    const active = deferred<null>()
    mocks.active.mockReturnValue(active.promise)
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} pollFleet />)

    expect(screen.getByTestId('view-state').textContent).toBe('none')

    await act(async () => active.resolve(null))

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    expect(results.at(-1)?.view.primary?.kind).toBe('start')
  })

  it('stays silent until the first poll reveals the running operation, never offering', async () => {
    setupTransport()
    const active = deferred<unknown>()
    mocks.active.mockReturnValue(active.promise)
    const running = {
      id: 'op_7',
      kind: 'update',
      state: 'running',
      details: { target: { version: '0.4.2' } },
      steps: [
        { id: 'prepare', title: 'Preparing the update', state: 'done' },
        { id: 'machines', title: 'Updating your machines', state: 'running' },
      ],
    }
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)

    expect(screen.getByTestId('view-state').textContent).toBe('none')
    expect(results.map((result) => result.view.state)).not.toContain('offer')

    await act(async () => active.resolve(running))

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('running'))
    expect(results.map((result) => result.view.state)).not.toContain('offer')
    expect(results.at(-1)?.view.stepPosition).toEqual({ current: 2, total: 2 })
    expect(results.at(-1)?.operation?.id).toBe('op_7')
    // The fleet snapshot is not a second opinion while an operation exists.
    expect(mocks.fleet).not.toHaveBeenCalled()
  })

  it('keeps an unread operation unknown when the first poll fails', async () => {
    setupTransport()
    const active = deferred<never>()
    mocks.active.mockReturnValue(active.promise)
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    expect(screen.getByTestId('view-state').textContent).toBe('none')

    await act(async () => {
      active.reject(new Error('server restarted'))
      await active.promise.catch(() => {})
    })

    expect(results.every((result) => result.view.state === 'none')).toBe(true)
    expect(results.at(-1)?.operation).toBeUndefined()
    expect(mocks.history).not.toHaveBeenCalled()
  })

  it('does not turn an unread fleet snapshot into an empty fleet offer', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    mocks.fleet.mockRejectedValue(new Error('server restarted'))
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} pollFleet />)

    await waitFor(() => expect(mocks.fleet).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(results.at(-1)?.operation).toBeNull())
    expect(results.at(-1)?.view.state).toBe('none')
    expect(results.map((result) => result.view.state)).not.toContain('offer')
  })

  it('drops a payload that is not an operation rather than rendering a blank', async () => {
    setupTransport()
    mocks.active.mockResolvedValue({ kind: 'update' })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    expect(results.at(-1)?.operation).toBeNull()
  })

  it('shows the running page version, not a stale built stamp', async () => {
    setPageVersion('0.4.2')
    setupTransport({ appVersion: '0.4.2', target: { ...target, version: '0.4.2' } })
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(results.length).toBeGreaterThan(0))
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('none'))
  })
})

/**
 * `operations.active` filters terminal states out by design, so the two
 * outcomes the panel must show — "done" and "failed" — can only come from
 * `history`. Without this the failure would blink out of existence at the
 * moment it became true.
 */
describe('useUpdateState — the outcome, which `active` cannot carry', () => {
  const finished = (state: string, finishedAt: number) => ({
    id: 'op_done',
    kind: 'update',
    state,
    details: { target: { version: '0.4.2' } },
    finishedAt,
    steps: [{ id: 'prepare', title: 'Preparing the update', state: 'done' }],
  })

  it('shows a failure from history, and keeps showing it across a reload', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      { ...finished('failed', Date.now() - 5_000), error: { code: 'download-failed' } },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))
    expect(results.at(-1)?.view.error?.message).toMatch(/could not download this update/i)
  })

  it('stops showing a failure the user acknowledged', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      { ...finished('failed', Date.now() - 5_000), error: { code: 'download-failed' } },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))

    act(() => results.at(-1)?.acknowledge())
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
  })

  it('lets an old failure go: after the window it belongs to Settings, not the corner', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      { ...finished('failed', Date.now() - 60 * 60_000), error: { code: 'download-failed' } },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.length).toBeGreaterThan(0))
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
  })

  it('does not congratulate a tab that never watched the update run', async () => {
    // Everything already on the target, so nothing but the completion could
    // possibly put a panel on screen.
    setPageVersion('0.4.2')
    setupTransport({ appVersion: '0.4.2', target: { ...target, version: '0.4.2' } })
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([finished('done', Date.now() - 5_000)])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)
    await waitFor(() => expect(mocks.history).toHaveBeenCalled())
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('none'))
    expect(results.at(-1)?.view.indicator).toBe('none')
  })
})

/**
 * THE ALL-IN-ONE FLOW (§4, §5): one click, one restart, and the same operation
 * id reading `done` on the far side. Every assertion here is about a shape the
 * other surfaces never see — an operation with NO STEPS whose entire content is
 * one required ask addressed to this shell.
 */
describe('useUpdateState — all-in-one: one click, one restart', () => {
  const waitingOnTheShell = {
    id: 'op_aio',
    kind: 'update',
    state: 'waiting',
    details: { target: { version: '0.4.2' } },
    steps: [],
    awaiting: [
      {
        id: 'desktop-install',
        surface: 'desktop-all-in-one',
        title: 'Install the update in Podium Desktop',
        required: true,
      },
    ],
  }

  /**
   * The regression this exists for: `canInstallDesktop` used to be computed
   * ONLY from the offer-time facts — the release feed and the server's target
   * artifact — and in all-in-one neither is present. The shell the operation
   * was explicitly waiting for offered Reload, which does nothing, while the
   * ask it was meant to answer sat there for the ten-minute grace.
   */
  it('offers Restart Podium on the strength of the ask alone', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(waitingOnTheShell)
    stubDesktopShell()
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('waiting-you'))
    expect(results.at(-1)?.view.primary?.kind).toBe('install-desktop')
    expect(results.at(-1)?.view.primary?.label).toBe('Restart Podium')
  })

  it('does not offer or perform the install while the channel is unread', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(waitingOnTheShell)
    const channel = deferred<unknown>()
    mocks.channel.mockReturnValue(channel.promise)
    const install = vi.fn(async () => {})
    const check = vi.fn(async () => null)
    stubDesktopShell({ checkUpdate: check, installUpdate: install })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.operation?.id).toBe('op_aio'))

    expect(results.at(-1)?.view.primary?.kind).not.toBe('install-desktop')
    await act(async () => {
      await results.at(-1)?.run('install-desktop')
    })

    expect(install).not.toHaveBeenCalled()
    expect(check).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(results.at(-1)?.view.error?.message).toBe(
        'The desktop update channel could not be determined.',
      ),
    )
  })

  it('leaves a failed channel query unread and does not install', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(waitingOnTheShell)
    mocks.channel.mockRejectedValue(new Error('server is restarting'))
    const install = vi.fn(async () => {})
    const check = vi.fn(async () => null)
    stubDesktopShell({ checkUpdate: check, installUpdate: install })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(mocks.channel).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(results.at(-1)?.operation?.id).toBe('op_aio'))

    expect(results.at(-1)?.view.primary?.kind).not.toBe('install-desktop')
    await act(async () => {
      await results.at(-1)?.run('install-desktop')
    })

    expect(install).not.toHaveBeenCalled()
    expect(check).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(results.at(-1)?.view.error?.message).toBe(
        'The desktop update channel could not be determined.',
      ),
    )
  })

  it('uses the real channel after restart readiness lets the query replay', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(waitingOnTheShell)
    const readiness = deferred<Response>()
    const channelFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockReturnValueOnce(readiness.promise)
      .mockResolvedValueOnce(
        new Response('[{"result":{"data":{"channel":"edge"}}}]', { status: 200 }),
      )
    const { makeTrpc } = await vi.importActual<typeof import('@/app/trpc')>('@/app/trpc')
    const recovering = makeTrpc('http://podium.test', {
      fetch: channelFetch as typeof fetch,
      recoveryDelaysMs: [0],
      report: false,
    })
    mocks.channel.mockImplementation(() => recovering.setup.channel.query())
    const install = vi.fn(
      () => new Promise<void>(() => {}), // success replaces the process
    )
    const check = vi.fn(async () => ({
      current_version: '0.4.0-edge.1',
      version: '0.4.1-edge.7',
      critical: false,
      notes: null,
    }))
    stubDesktopShell({ checkUpdate: check, installUpdate: install })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(channelFetch).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(results.at(-1)?.operation?.id).toBe('op_aio'))

    // The first response was cut and the transport is waiting on readiness:
    // there is still no channel and therefore no install action.
    expect(results.at(-1)?.view.primary?.kind).not.toBe('install-desktop')

    await act(async () => {
      readiness.resolve(new Response('{}', { status: 200 }))
    })
    await waitFor(() => expect(check).toHaveBeenCalledWith('edge'))
    await waitFor(() => expect(results.at(-1)?.view.primary?.kind).toBe('install-desktop'))

    void results.at(-1)?.run('install-desktop')
    await waitFor(() => expect(install).toHaveBeenCalledWith('edge', '0.4.1-edge.7'))
  })

  it('installs on the channel the server resolved, not the shell’s own config', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(waitingOnTheShell)
    const install = vi.fn(
      () => new Promise<void>(() => {}), // never settles: the process is replaced
    )
    stubDesktopShell({
      installUpdate: install,
      checkUpdate: vi.fn(async () => ({
        current_version: '0.4.0-edge.1',
        version: '0.4.1-edge.7',
        critical: false,
        notes: null,
      })),
    })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('waiting-you'))

    void results.at(-1)?.run('install-desktop')
    await waitFor(() => expect(install).toHaveBeenCalledWith('stable', '0.4.1-edge.7'))
  })

  /**
   * THE ACCEPTANCE LINE. The shell execs, the webview process is replaced, and
   * a page that has never seen this operation before is handed the successor
   * server's `done`. Without the localStorage handoff the reloaded page
   * congratulates nobody — `watched` is an in-memory Set, and sessionStorage
   * dies with the process too — so one click and one restart end in silence.
   */
  it('still renders done for the operation it restarted for', async () => {
    setPageVersion('0.4.2')
    setupTransport({ appVersion: '0.4.2', target: { ...target, version: '0.4.2' } })
    stubDesktopShell()
    mocks.active.mockResolvedValue(waitingOnTheShell)
    const before: UpdateStateResult[] = []
    render(<Probe onResult={(result) => before.push(result)} behind={0} />)
    await waitFor(() => expect(before.at(-1)?.operation?.id).toBe('op_aio'))

    // The restart. Everything in memory goes; localStorage is what crosses.
    cleanup()
    resetUpdateStatus()
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      { ...waitingOnTheShell, state: 'done', awaiting: [], finishedAt: Date.now() - 2_000 },
    ])
    const after: UpdateStateResult[] = []

    render(<Probe onResult={(result) => after.push(result)} behind={0} />)

    await waitFor(() => expect(after.at(-1)?.view.state).toBe('done'))
    expect(after.at(-1)?.operation?.id).toBe('op_aio')
  })

  /**
   * The bound on the handoff. It is a baton passed between two lives of the
   * same app, not a memory of every update this machine has ever run — an app
   * opened the next morning has nothing to celebrate (§6.2).
   */
  it('lets the handoff expire rather than congratulating tomorrow’s launch', async () => {
    setPageVersion('0.4.2')
    setupTransport({ appVersion: '0.4.2', target: { ...target, version: '0.4.2' } })
    stubDesktopShell()
    globalThis.localStorage?.setItem(
      'podium.update.watched-operation',
      JSON.stringify({ id: 'op_aio', at: Date.now() - 60 * 60_000 }),
    )
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      { ...waitingOnTheShell, state: 'done', awaiting: [], finishedAt: Date.now() - 60 * 60_000 },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(mocks.history).toHaveBeenCalled())
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('none'))
  })
})

/**
 * POD-7823, the macOS release blocker: "Update now" in a 0.3.1 all-in-one app updated the
 * services, and the page that loaded afterwards said "You're on Podium 0.4.0-edge.1" before
 * the 0.3.1 shell had answered its own check. The user stopped there; the app stayed 0.3.1.
 */
describe('useUpdateState — the update continues into this app', () => {
  const finished = {
    id: 'op_u2',
    kind: 'update',
    state: 'done',
    details: { target: { version: '0.4.2' } },
    steps: [],
    awaiting: [],
    finishedAt: Date.now() - 2_000,
  }
  const newerShell = {
    current_version: '0.3.1',
    version: '0.4.2',
    critical: false,
    notes: null,
  }

  function afterTheServicesRestart(record: Record<string, unknown> = {}): void {
    setPageVersion('0.4.2')
    setupTransport({ appVersion: '0.4.2', target: { ...target, version: '0.4.2' } })
    globalThis.localStorage?.setItem(
      'podium.update.watched-operation',
      JSON.stringify({ id: 'op_u2', at: Date.now() - 4_000, ...record }),
    )
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([finished])
  }

  it('does not report the update done while the shell has not answered', async () => {
    afterTheServicesRestart()
    const answer = deferred<typeof newerShell | null>()
    stubDesktopShell({ checkUpdate: vi.fn(() => answer.promise) })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)
    await waitFor(() => expect(results.at(-1)?.operation?.id).toBe('op_u2'))

    expect(results.some((result) => result.view.state === 'done')).toBe(false)
    expect(results.at(-1)?.view.subtitle).toContain('Checking this app')

    await act(async () => answer.resolve(null))
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('done'))
  })

  it('installs the newer app once the update it watched has finished', async () => {
    afterTheServicesRestart()
    const install = vi.fn(() => new Promise<void>(() => {})) // the process is replaced
    stubDesktopShell({ checkUpdate: vi.fn(async () => newerShell), installUpdate: install })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(install).toHaveBeenCalledWith('stable', '0.4.2'))
    expect(install).toHaveBeenCalledTimes(1)
    expect(results.some((result) => result.view.state === 'done')).toBe(false)
    expect(
      JSON.parse(globalThis.localStorage?.getItem('podium.update.watched-operation') ?? '{}'),
    ).toMatchObject({ id: 'op_u2', appInstall: true })
  })

  it('offers the button instead of installing again after a relaunch that did not take', async () => {
    afterTheServicesRestart({ appInstall: true })
    const install = vi.fn(async () => {})
    stubDesktopShell({ checkUpdate: vi.fn(async () => newerShell), installUpdate: install })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(results.at(-1)?.view.primary?.kind).toBe('install-desktop'))
    expect(results.at(-1)?.view.title).toBe('Restart to finish')
    expect(install).not.toHaveBeenCalled()
  })

  it('does not install for an update this app did not watch', async () => {
    afterTheServicesRestart()
    globalThis.localStorage?.clear()
    const install = vi.fn(async () => {})
    const check = vi.fn(async () => newerShell)
    stubDesktopShell({ checkUpdate: check, installUpdate: install })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)

    await waitFor(() => expect(check).toHaveBeenCalled())
    await waitFor(() => expect(mocks.history).toHaveBeenCalled())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    expect(install).not.toHaveBeenCalled()
  })
})

describe('update mutation observations', () => {
  const running = { id: 'op_answer', kind: 'update', state: 'running', steps: [] }
  const flush = async () => {
    await act(async () => {
      await Promise.resolve()
    })
  }
  const button = () => screen.getByTestId('update-primary') as HTMLButtonElement

  /**
   * UPDATES WORK WITHOUT SYNC (POD-6683). Updates are often how a broken server
   * is fixed, so the panel must show progress and start an update while the
   * socket cannot open at all and the sync feed never answers.
   */
  it('starts an update and shows its progress with the socket and the sync feed broken', async () => {
    const opened = vi.fn()
    vi.stubGlobal(
      'WebSocket',
      class BrokenSocket {
        constructor() {
          opened()
          throw new Error('the socket is down')
        }
      },
    )
    setupTransport()
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} pollFleet />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    expect(results.at(-1)?.fleet.behind).toBe(1)

    mocks.start.mockResolvedValue({ operationId: running.id, operation: running })
    mocks.active.mockResolvedValue(running)
    await act(async () => {
      await results.at(-1)?.run('start')
    })
    expect(screen.getByTestId('view-state').textContent).toBe('running')
    expect(mocks.start).toHaveBeenCalledTimes(1)
    expect(opened).not.toHaveBeenCalled()
  })

  it('keeps showing progress through a server restart mid-update, and reconnects by itself', async () => {
    setupTransport()
    vi.useFakeTimers()
    mocks.active.mockResolvedValue(running)
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByTestId('view-state').textContent).toBe('running')

    // The server restarts: every read is refused for a while.
    mocks.active.mockRejectedValue(new ServerUnavailableError())
    mocks.fleet.mockRejectedValue(new ServerUnavailableError())
    mocks.proposal.mockRejectedValue(new ServerUnavailableError())
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS)
      })
      expect(screen.getByTestId('view-state').textContent).toBe('running')
    }

    // The successor server is up and has adopted the operation.
    const calls = mocks.active.mock.calls.length
    mocks.active.mockResolvedValue(running)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS)
    })
    await flush()
    expect(mocks.active.mock.calls.length).toBeGreaterThan(calls)
    expect(screen.getByTestId('view-state').textContent).toBe('running')
    expect(updateStatus(window.location.origin).operation?.id).toBe(running.id)
  })

  it.each([
    'start',
    'retry',
    'alreadyRunning',
  ] as const)('adopts %s immediately without a poll answer', async (action) => {
    setupTransport()
    mocks.active
      .mockResolvedValueOnce(action === 'retry' ? { ...running, state: 'failed' } : null)
      .mockImplementation(() => new Promise(() => {}))
    const answer = {
      operationId: running.id,
      operation: running,
      alreadyRunning: action === 'alreadyRunning',
    }
    mocks.start.mockResolvedValue(answer)
    mocks.retry.mockResolvedValue(answer)
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} />)
    await waitFor(() =>
      expect(results.at(-1)?.view.state).toBe(action === 'retry' ? 'failed' : 'offer'),
    )
    await act(async () => {
      await results.at(-1)?.run(action === 'retry' ? 'retry' : 'start')
    })
    expect(screen.getByTestId('view-state').textContent).toBe('running')
    expect(screen.queryByTestId('update-primary')).toBeNull()
    expect(results.at(-1)?.pending).toBeNull()
    expect(results.at(-1)?.operation?.id).toBe(running.id)
  })

  it('ignores an older null poll even when the polling cadence does not change', async () => {
    setupTransport()
    vi.useFakeTimers()
    mocks.active.mockResolvedValue(running)
    const stale = deferred<null>()
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} />)
    await flush()
    expect(results.at(-1)?.view.state).toBe('running')
    mocks.active.mockReturnValue(stale.promise)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    mocks.retry.mockResolvedValue({
      operationId: 'op_retry',
      operation: { ...running, id: 'op_retry' },
    })
    await act(async () => {
      await results.at(-1)?.run('retry')
    })
    await act(async () => {
      stale.resolve(null)
    })
    expect(results.at(-1)?.operation?.id).toBe('op_retry')
    expect(screen.getByTestId('view-state').textContent).toBe('running')
    expect(screen.queryByTestId('update-primary')).toBeNull()
    expect(results.at(-1)?.pending).toBeNull()
  })

  it.each([
    'id-only',
    'unparseable',
    'cut',
  ] as const)('keeps %s disabled through failed reads and recovers', async (mode) => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    vi.useFakeTimers()
    mocks.active.mockRejectedValue(new ServerUnavailableError())
    if (mode === 'cut') mocks.start.mockRejectedValue(new ServerUnavailableError())
    else
      mocks.start.mockResolvedValue({
        operationId: running.id,
        operation: mode === 'unparseable' ? { nonsense: true } : undefined,
      })
    await act(async () => {
      await results.at(-1)?.run('start')
    })
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
      })
      expect(button().disabled).toBe(true)
      expect(screen.getByTestId('view-state').textContent).toBe('offer')
    }
    if (mode === 'id-only' || mode === 'unparseable') {
      mocks.active.mockResolvedValue(null)
      mocks.history.mockResolvedValue([{ ...running, state: 'done' }])
    } else mocks.active.mockResolvedValue(running)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    await flush()
    expect(results.at(-1)?.operation?.id).toBe(running.id)
    expect(screen.getByTestId('view-state').textContent).toBe(
      mode === 'id-only' || mode === 'unparseable' ? 'done' : 'running',
    )
    expect(results.at(-1)?.pending).toBeNull()
    expect(screen.queryByTestId('update-primary')).toBeNull()
  })

  it.each([
    false,
    true,
  ])('cut-response history recovery preserves pre-click completion=%s', async (oldCompletion) => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    const completed = { ...running, state: 'done', createdAt: Date.now() - 60_000 }
    mocks.history.mockResolvedValue(oldCompletion ? [completed] : [])
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    mocks.start.mockRejectedValue(new ServerUnavailableError())
    const recovery = deferred<null>()
    mocks.active.mockReturnValue(recovery.promise)
    await act(async () => {
      await results.at(-1)?.run('start')
    })
    expect(button().disabled).toBe(true)
    mocks.history.mockResolvedValue([completed])
    await act(async () => {
      recovery.resolve(null)
    })
    expect(results.at(-1)?.view.state).toBe(oldCompletion ? 'offer' : 'done')
    expect(results.at(-1)?.pending).toBeNull()
    if (oldCompletion) expect(button().disabled).toBe(false)
    else expect(screen.queryByTestId('update-primary')).toBeNull()
  })

  it('starts an immediate id-only retry read while the active poll is still hanging', async () => {
    setupTransport()
    vi.useFakeTimers()
    mocks.active.mockResolvedValue(running)
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} />)
    await flush()
    const oldPoll = deferred<null>()
    mocks.active.mockReturnValue(oldPoll.promise)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    const beforeRetry = mocks.active.mock.calls.length
    const recovery = deferred<null>()
    mocks.active.mockReturnValue(recovery.promise)
    mocks.retry.mockResolvedValue({ operationId: 'op_retried' })
    await act(async () => {
      await results.at(-1)?.run('retry')
    })
    expect(mocks.active).toHaveBeenCalledTimes(beforeRetry + 1)
    expect(results.at(-1)?.pending).toBe('retry')
    mocks.history.mockResolvedValue([{ ...running, id: 'op_retried', state: 'done' }])
    await act(async () => {
      recovery.resolve(null)
    })
    expect(results.at(-1)?.view.state).toBe('done')
    expect(results.at(-1)?.operation?.id).toBe('op_retried')
    expect(results.at(-1)?.pending).toBeNull()
    await act(async () => {
      oldPoll.resolve(null)
    })
    expect(results.at(-1)?.operation?.id).toBe('op_retried')
  })

  /**
   * POD-7154: on 2026-11-18 the start reached the server and the update ran to
   * the end, but no answer reached the tab for four minutes. After 90 s the panel
   * used to say "could not be confirmed" and its Try again started a SECOND
   * update, which the server refused because the first had finished.
   */
  it('keeps looking for an unconfirmed start and never offers a second one', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    const results: UpdateStateResult[] = []
    render(<Probe onResult={(r) => results.push(r)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))
    vi.useFakeTimers()
    mocks.active.mockRejectedValue(new ServerUnavailableError())
    mocks.start.mockRejectedValue(new ServerUnavailableError())
    await act(async () => {
      await results.at(-1)?.run('start')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000)
    })
    expect(results.at(-1)?.view.state).toBe('offer')
    expect(results.at(-1)?.view.error).toBeUndefined()
    expect(results.at(-1)?.view.note).toBe(UNCONFIRMED_UPDATE_NOTE)
    expect(results.at(-1)?.pending).toBe('start')
    expect(button().disabled).toBe(true)
    expect(mocks.start).toHaveBeenCalledOnce()

    // The server answers at last: the update it started shows its progress.
    mocks.active.mockResolvedValue(running)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    await flush()
    expect(screen.getByTestId('view-state').textContent).toBe('running')
    expect(results.at(-1)?.view.note).toBeUndefined()
    expect(results.at(-1)?.pending).toBeNull()
    expect(mocks.start).toHaveBeenCalledOnce()
  })
})

describe('useUpdateState — dispatching actions', () => {
  it('starts the update through the operation verb', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    mocks.start.mockResolvedValue({ id: 'op_1' })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))

    await results.at(-1)?.run('start')
    expect(mocks.start).toHaveBeenCalledTimes(1)
  })

  it('lets an update-owned restart advance through operation progress without an action error', async () => {
    setupTransport()
    mocks.active.mockResolvedValueOnce(null).mockResolvedValue({
      id: 'op_restart',
      kind: 'update',
      state: 'running',
      steps: [{ id: 'server', title: 'Updating your server', state: 'running' }],
    })
    mocks.start.mockRejectedValue(new ServerUnavailableError(new SyntaxError('cut response')))
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))

    await results.at(-1)?.run('start')

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('running'))
    expect(results.at(-1)?.operation?.id).toBe('op_restart')
    expect(results.at(-1)?.view.error).toBeUndefined()
  })

  /**
   * NO FALLBACK (POD-8127): every released server has `updates.start`, so a server that does
   * not know it answers an ordinary failure, and nothing else is called.
   */
  it('surfaces a missing updates.start as a failure', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    mocks.start.mockRejectedValue(notFound('updates.start'))
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))

    await results.at(-1)?.run('start')
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))
    expect(mocks.retry).not.toHaveBeenCalled()
  })

  /**
   * THE RETIRED POD-2091 BUG. A rejected action used to disappear into
   * `runAction`'s try/finally: the spinner stopped and the user was told
   * nothing at all.
   */
  it('surfaces a refused start as a failure the user can read', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    mocks.start.mockRejectedValue(
      Object.assign(new Error('another update is already running'), {
        data: { code: 'CONFLICT' },
      }),
    )
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))

    await results.at(-1)?.run('start')
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))
    expect(screen.getByTestId('view-state').textContent).toContain('already running')
    expect(results.at(-1)?.view.primary?.kind).toBe('retry')
  })

  it('surfaces an incompatible old shell instead of offering undefined bridge behavior', async () => {
    setupTransport({
      appVersion: '0.4.1',
      target: { ...target, minRequired: { desktopBridge: 2 } } as typeof target,
    })
    mocks.active.mockResolvedValue(null)
    stubDesktopShell({ bridgeVersion: 1 })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))
    expect(results.at(-1)?.view.error?.message).toContain('needs desktop bridge 2')
    expect(results.at(-1)?.view.primary).toBeUndefined()
  })

  it('surfaces the shell’s typed install failure', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    const install = vi.fn(async () => {
      throw { code: 'signature-invalid', message: 'The desktop update could not be verified.' }
    })
    vi.stubGlobal('__PODIUM_DESKTOP__', {
      platform: 'linux',
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      claimUpdateOwnership: vi.fn(async () => {}),
      checkUpdate: vi.fn(async () => ({
        current_version: '0.4.1',
        version: '0.4.2',
        critical: false,
        notes: null,
      })),
      installUpdate: install,
    })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))

    await results.at(-1)?.run('install-desktop')
    // The channel the SERVER resolved, passed as an argument (POD-2135).
    expect(install).toHaveBeenCalledWith('stable', '0.4.2')
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))
    expect(results.at(-1)?.view.error?.message).toMatch(/couldn't be verified/i)
    expect(results.at(-1)?.view.error?.detail).toContain('code: signature-invalid')
  })

  it('claims update ownership so the shell does not raise its own dialog', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    const claim = vi.fn(async () => {})
    vi.stubGlobal('__PODIUM_DESKTOP__', {
      platform: 'linux',
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      claimUpdateOwnership: claim,
    })

    render(<Probe onResult={() => {}} />)
    await waitFor(() => expect(claim).toHaveBeenCalledTimes(1))
  })

  it('turns a refused cancel into a sentence instead of an exception', async () => {
    setupTransport()
    mocks.active.mockResolvedValue({ id: 'op_9', kind: 'update', state: 'running' })
    mocks.cancel.mockResolvedValue({ canceled: false, refused: 'irreversible', step: 'server' })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('running'))

    await results.at(-1)?.run('cancel')
    await waitFor(() => expect(results.at(-1)?.view.note).toMatch(/finish or fail/i))
    expect(results.at(-1)?.view.state).toBe('running')
  })

  /**
   * `install_update` ends in `app.restart()`, which diverges: on success the
   * promise is dropped with the process. So a RESOLVED install is the shell
   * saying it installed and stayed put, and until now that produced a silent
   * no-op — the panel cleared its spinner and went back to offering the same
   * update (POD-2152, which found `restart-failed` had no producer at all).
   */
  it('treats an install that returned instead of restarting as restart-failed', async () => {
    setupTransport()
    mocks.active.mockResolvedValue(null)
    const install = vi.fn(async () => {})
    stubDesktopShell({ installUpdate: install })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('offer'))

    await results.at(-1)?.run('install-desktop')
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))
    expect(results.at(-1)?.view.error?.message).toMatch(/could not restart itself/i)
    expect(results.at(-1)?.view.error?.nextAction).toMatch(/open it again/i)
  })

  it('surfaces a missing channel release instead of calling it a download failure', async () => {
    setPageVersion('0.4.2')
    setupTransport({ appVersion: '0.4.2', target: { ...target, version: '0.4.2' } })
    mocks.active.mockResolvedValue(null)
    mocks.checkNow.mockResolvedValue({ checked: true })
    stubDesktopShell({
      checkUpdate: vi.fn(async () => {
        throw {
          code: 'no-release-on-channel',
          message: 'Nothing has been published on the stable channel yet.',
        }
      }),
    })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('none'))

    await results.at(-1)?.checkNow()
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('failed'))
    expect(results.at(-1)?.view.error).toMatchObject({
      message: 'Nothing has been published on the stable channel yet.',
      nextAction: 'Choose a different release channel.',
    })
    expect(results.at(-1)?.view.error?.detail).toContain('code: no-release-on-channel')
    expect(results.at(-1)?.view.primary).toBeUndefined()
  })

  it('reports “up to date” after a manual check finds nothing', async () => {
    setPageVersion('0.4.2')
    setupTransport({ appVersion: '0.4.2', target: { ...target, version: '0.4.2' } })
    mocks.active.mockResolvedValue(null)
    mocks.checkNow.mockResolvedValue({ checked: true })
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} behind={0} />)
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('none'))

    await results.at(-1)?.checkNow()
    await waitFor(() => expect(results.at(-1)?.view.state).toBe('done'))
    expect(results.at(-1)?.view.title).toBe('Podium is up to date')
    expect(results.at(-1)?.view.indicator).toBe('none')
  })
})

/**
 * THE OFFER THAT NEVER CAME (POD-2721).
 *
 * The human's first successful end-to-end update, in the sandbox's own numbers.
 * One commit, `a55ec3d`, built twice: the packaged `0.1.1-edge.2`
 * (`bundle+Bw5YMffE`) and the dev release `0.1.1-dev.1+a55ec3d`
 * (`bundle+CFyX4Q_p`). The update finished, the server swapped to the dev
 * release, and the panel offered nothing.
 *
 * WHY IT OFFERED NOTHING, precisely: `behind` asks `buildsDiffer`, which
 * compares SOURCE DIGESTS first and only falls through to versions when a digest
 * is missing. Both sides named `a55ec3d`, so it returned false and the panel
 * reported the page as current. That short-circuit is POD-2608's fix for the
 * OPPOSITE failure — a reload offered forever against a build that already
 * matched — and here it suppressed a true one.
 *
 * The bundle is the fact neither of them has: same commit, different bytes,
 * different chunk URLs.
 */
describe('a page whose assets the server has replaced', () => {
  const devRelease: UpdateTarget = {
    version: '0.1.1-dev.1+a55ec3d',
    critical: false,
    artifacts: { web: { digest: 'a55ec3d' } },
  }

  /** What the coordinator reported after the update landed. */
  const servedDevRelease = (): Parameters<typeof setupTransport>[0] => ({
    appVersion: '0.1.1-dev.1+a55ec3d',
    installKind: 'installed',
    sourceDigest: 'a55ec3d',
    target: devRelease,
    web: {
      present: true,
      appVersion: '0.1.1-dev.1+a55ec3d',
      digest: 'a55ec3d',
      bundle: 'bundle+CFyX4Q_p',
    },
  })

  /** The page the human had open: the packaged build, from the same commit. */
  function openOnThePackagedBuild(): void {
    setPageVersion('0.1.1-edge.2')
    setPageDigest('a55ec3d')
    setPageBundle('/assets/index-Bw5YMffE.js')
  }

  it('stays done on the served bundle after a narrow refresh', async () => {
    openOnThePackagedBuild()
    setPageBundle('/assets/index-CFyX4Q_p.js')
    setupTransport(servedDevRelease())
    globalThis.localStorage?.setItem(
      'podium.update.watched-operation',
      JSON.stringify({ id: 'op_a3440a33', at: Date.now() }),
    )
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      {
        id: 'op_a3440a33',
        kind: 'update',
        state: 'done',
        details: { target: devRelease },
        finishedAt: Date.now() - 2_000,
        steps: [],
      },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('done'))
    const reads = mocks.active.mock.calls.length
    act(() => results.at(-1)?.refreshState())
    await waitFor(() => expect(mocks.active.mock.calls.length).toBeGreaterThan(reads))
    expect(results.at(-1)?.view.state).toBe('done')
    expect(mocks.checkNow).not.toHaveBeenCalled()
  })

  it('is offered a reload once the update is done', async () => {
    openOnThePackagedBuild()
    setupTransport(servedDevRelease())
    globalThis.localStorage?.setItem(
      'podium.update.watched-operation',
      JSON.stringify({ id: 'op_a3440a33', at: Date.now() }),
    )
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([
      {
        id: 'op_a3440a33',
        kind: 'update',
        state: 'done',
        details: { target: devRelease },
        finishedAt: Date.now() - 2_000,
        steps: [],
      },
    ])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.view.state).toBe('waiting-you'))
    expect(results.at(-1)?.view.primary?.kind).toBe('reload')
  })

  /**
   * AND WITHOUT AN OPERATION TO HANG IT ON. The panel's only route to a reload
   * used to run through an operation's target, so a tab that was not watching
   * the update — a second window, a phone, a tab opened after it finished —
   * had no way to be told at all. The served bundle is a fact about the server,
   * available to every tab equally.
   */
  it('is offered a reload even with no operation in play', async () => {
    openOnThePackagedBuild()
    setupTransport(servedDevRelease())
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.server.appVersion).toBe('0.1.1-dev.1+a55ec3d'))
    await waitFor(() => expect(results.at(-1)?.view.primary?.kind).toBe('reload'))
  })

  /** The rollback direction: the coordinator went back and this page is the NEW one. */
  it('is offered a reload after the server rolls back under it', async () => {
    setPageVersion('0.1.1-dev.1+a55ec3d')
    setPageDigest('a55ec3d')
    setPageBundle('/assets/index-CFyX4Q_p.js')
    setupTransport({
      appVersion: '0.1.1-edge.2',
      installKind: 'installed',
      sourceDigest: 'a55ec3d',
      target: devRelease,
      web: {
        present: true,
        appVersion: '0.1.1-edge.2',
        digest: 'a55ec3d',
        bundle: 'bundle+Bw5YMffE',
      },
    })
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.server.appVersion).toBe('0.1.1-edge.2'))
    await waitFor(() => expect(results.at(-1)?.view.primary?.kind).toBe('reload'))
  })

  /**
   * CAN SAY NO. A page running the bundle the server serves is not behind, and
   * an offer here would be the POD-2608 failure again — a reload nobody can
   * clear, because there is nothing to clear.
   */
  it('offers nothing when the page is running the bundle the server serves', async () => {
    setPageVersion('0.1.1-dev.1+a55ec3d')
    setPageDigest('a55ec3d')
    setPageBundle('/assets/index-CFyX4Q_p.js')
    setupTransport(servedDevRelease())
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.server.appVersion).toBe('0.1.1-dev.1+a55ec3d'))
    expect(results.at(-1)?.view.state).toBe('none')
  })

  it('offers nothing when the page cannot name its own bundle', async () => {
    setPageVersion('0.1.1-edge.2')
    setPageDigest('a55ec3d')
    clearPageBundle()
    setupTransport(servedDevRelease())
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.server.appVersion).toBe('0.1.1-dev.1+a55ec3d'))
    expect(results.at(-1)?.view.state).toBe('none')
  })

  it('offers nothing against a server too old to say what it serves', async () => {
    openOnThePackagedBuild()
    setupTransport({
      appVersion: '0.1.1-dev.1+a55ec3d',
      installKind: 'installed',
      sourceDigest: 'a55ec3d',
      target: devRelease,
    })
    mocks.active.mockResolvedValue(null)
    mocks.history.mockResolvedValue([])
    const results: UpdateStateResult[] = []

    render(<Probe onResult={(result) => results.push(result)} withReload behind={0} />)

    await waitFor(() => expect(results.at(-1)?.server.appVersion).toBe('0.1.1-dev.1+a55ec3d'))
    expect(results.at(-1)?.view.state).toBe('none')
  })
})

/** Released shells ask their supervisor once, and it is still starting then (POD-9578). */
describe('installOnceUpdaterAnswers', () => {
  const refusal = (code: string) => ({ code, message: `refused: ${code}` })

  afterEach(() => vi.useRealTimers())

  it('asks again until the updater is up', async () => {
    vi.useFakeTimers()
    const install = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(refusal('updater-unavailable'))
      .mockRejectedValueOnce(refusal('updater-unavailable'))
      .mockResolvedValue(undefined)
    const done = installOnceUpdaterAnswers(install)
    await vi.advanceTimersByTimeAsync(10_000)
    await done
    expect(install).toHaveBeenCalledTimes(3)
  })

  it('gives up after two minutes with the refusal', async () => {
    vi.useFakeTimers()
    const install = vi.fn(async () => Promise.reject(refusal('updater-unavailable')))
    const done = installOnceUpdaterAnswers(install).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(130_000)
    expect(await done).toEqual(refusal('updater-unavailable'))
    const asked = install.mock.calls.length
    expect(asked).toBeGreaterThan(10)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(install).toHaveBeenCalledTimes(asked)
  })

  it('asks again after a slow refusal, and never repeats another failure', async () => {
    vi.useFakeTimers()
    const slow = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20_000))
        throw refusal('updater-unavailable')
      })
      .mockResolvedValue(undefined)
    const done = installOnceUpdaterAnswers(slow)
    await vi.advanceTimersByTimeAsync(30_000)
    await done
    expect(slow).toHaveBeenCalledTimes(2)

    const invalid = vi.fn(async () => Promise.reject(refusal('signature-invalid')))
    await expect(installOnceUpdaterAnswers(invalid)).rejects.toEqual(refusal('signature-invalid'))
    expect(invalid).toHaveBeenCalledTimes(1)
  })
})
