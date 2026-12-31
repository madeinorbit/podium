import { parseOperation } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { SERVER_UNAVAILABLE_MESSAGE } from '@/app/trpc'
import {
  cancelRefusalSentence,
  formatDuration,
  isOperationActive,
  type LocalFacts,
  type OperationViewInput,
  operationView,
  presentOperationError,
  STALE_AFTER_MS,
  stepRows,
  type UpdateSurface,
} from './operation-view'
import { errorCode, errorDetail, errorMessage } from './operations-client'
import type { UpdateView } from './update-view'

const NOW = 1_765_700_100_000

const NOT_BEHIND: LocalFacts = { behind: false, canReload: true, canInstallDesktop: false }
const BEHIND: LocalFacts = { behind: true, canReload: true, canInstallDesktop: false }

/**
 * The §3.1 payload, verbatim from the spec, as the tests' base fixture — every
 * row below is a mutation of the shape the server actually persists.
 */
function operationPayload(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: 'op_01j',
    kind: 'update',
    details: { target: { version: '0.4.3', channel: 'dev' } },
    state: 'running',
    createdBy: 'user',
    startedAt: NOW - 41_000,
    updatedAt: NOW - 1_000,
    finishedAt: null,
    steps: [
      { id: 'prepare', title: 'Preparing the update', state: 'done' },
      {
        id: 'machines',
        title: 'Updating your machines',
        state: 'running',
        startedAt: NOW - 30_000,
        lastProgressAt: NOW - 1_000,
        progress: { done: 1, total: 3 },
        places: [
          { id: 'm_a', name: 'vmi3407763', state: 'downloading', percent: 62 },
          { id: 'm_b', name: 'ludovico', state: 'done' },
          { id: 'm_c', name: 'macbook', state: 'pending' },
        ],
      },
      { id: 'server', title: 'Updating your server', state: 'pending' },
      { id: 'web', title: 'Serving the new app', state: 'pending' },
    ],
    awaiting: [],
    deferred: [],
    error: null,
    ...overrides,
  }
}

function view(
  payload: unknown,
  extra: Partial<Omit<OperationViewInput, 'operation'>> = {},
): ReturnType<typeof operationView> {
  return operationView({
    operation: parseOperation(payload),
    offer: null,
    local: NOT_BEHIND,
    surface: 'web',
    now: NOW,
    ...extra,
  })
}

const OFFER: UpdateView = {
  state: 'available',
  version: '0.4.3',
  places: [
    { kind: 'this-app', label: 'This app', effect: 'will refresh' },
    { kind: 'machines', label: 'vmi3407763', effect: 'will not be interrupted' },
  ],
  restartNote: 'Your sessions keep running.',
  notes: { summary: 'Faster boards.' },
}

describe('operationView — the seven states', () => {
  it('renders nothing when there is neither an operation nor an offer', () => {
    const result = view(null)
    expect(result.state).toBe('none')
    expect(result.indicator).toBe('none')
  })

  it('renders the offer with its place rows and one primary', () => {
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })
    expect(result.state).toBe('offer')
    expect(result.title).toBe('Podium 0.4.3')
    expect(result.subtitle).toBe('Your sessions keep running.')
    expect(result.version).toBe('0.4.3')
    expect(result.places?.map((place) => place.label)).toEqual(['This app', 'vmi3407763'])
    expect(result.notes?.summary).toBe('Faster boards.')
    expect(result.primary).toMatchObject({ kind: 'start', label: 'Update now' })
    expect(result.indicator).toBe('idle-dot')
    expect(result.indicatorLabel).toBe('Podium 0.4.3 is available')
  })

  it('renders a permanent legacy verifier blocker without an update action', () => {
    const result = operationView({
      operation: null,
      offer: {
        state: 'blocked',
        version: '0.4.3',
        blockedNote:
          'flatblock needs host-local repair before it can verify instance-signed development updates.',
      },
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })

    expect(result.state).toBe('offer')
    expect(result.title).toBe('Manual fix needed')
    expect(result.subtitle).toMatch(/flatblock needs host-local repair/i)
    expect(result.primary).toBeUndefined()
    expect(result.indicator).toBe('attention')
  })

  it('keeps host-local repair visible while offering grantable places', () => {
    const result = operationView({
      operation: null,
      offer: { ...OFFER, blockedNote: 'flatblock needs host-local repair.' },
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })

    expect(result.primary).toMatchObject({ kind: 'start' })
    expect(result.deferredNote).toBe('flatblock needs host-local repair.')
  })

  /**
   * THE UNREAD OPERATION, WITH AN OFFER ALREADY IN HAND (POD-2307).
   *
   * The sibling assertions in `use-update-state` cannot reach this: there, the
   * offer and the operation become known in the same batch, so "no operation
   * yet" never coexists with a renderable offer and the guard below is never
   * asked anything. A reloaded page DOES reach it — the fleet snapshot arrives
   * from the store while `operations.active` is still in flight — which is the
   * state that offered the user an update the server was already running.
   *
   * Proven able to fail: with the `operation === undefined` guard removed, this
   * renders the offer and the assertion reddens. Without it, every other test in
   * both files still passes, which is why it is written here and not there.
   */
  it('says nothing while the operation is unread, even holding an offer', () => {
    const result = operationView({
      operation: undefined,
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })
    expect(result.state).toBe('none')
    expect(result.primary).toBeUndefined()
    expect(result.indicator).toBe('none')
  })
  it('shows a local stale interface while the operation read is still pending', () => {
    const result = operationView({
      operation: undefined,
      offer: { state: 'local-stale', version: '0.4.3' },
      local: { ...NOT_BEHIND, behind: true, canReload: true },
      surface: 'web',
      now: NOW,
    })

    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'reload', label: 'Reload' })
    expect(result.indicatorLabel).toBe('Reload to finish')
  })

  it('offers a reload when only this page is stale and no operation exists', () => {
    const result = operationView({
      operation: null,
      offer: { state: 'local-stale', version: '0.4.3' },
      local: { ...NOT_BEHIND, behind: true, canReload: true },
      surface: 'web',
      now: NOW,
    })

    expect(result.state).toBe('waiting-you')
    expect(result.title).toBe('Reload to finish')
    expect(result.subtitle).toBe(
      'Your server and machines are updated. This tab is still on the old version.',
    )
    expect(result.primary).toMatchObject({ kind: 'reload', label: 'Reload' })
    expect(result.indicatorLabel).toBe('Reload to finish')
  })

  it('marks a required offer as attention', () => {
    const result = operationView({
      operation: null,
      offer: { ...OFFER, state: 'required', reason: 'This app needs an update to continue.' },
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })
    expect(result.state).toBe('offer')
    expect(result.indicator).toBe('attention')
    expect(result.reason).toBe('This app needs an update to continue.')
  })

  it('renders the running checklist with the step position and substatus', () => {
    const result = view(operationPayload())
    expect(result.state).toBe('running')
    expect(result.title).toBe('Updating to 0.4.3')
    expect(result.subtitle).toBe('Your agents keep working. Running for 30 s.')
    expect(result.stepPosition).toEqual({ current: 2, total: 4 })
    expect(result.steps).toEqual([
      { id: 'prepare', title: 'Preparing the update', state: 'done' },
      {
        id: 'machines',
        title: 'Updating your machines',
        state: 'current',
        substatus: '1 of 3 · vmi3407763 downloading 62%',
        percent: 62,
      },
      { id: 'server', title: 'Updating your server', state: 'pending' },
      { id: 'web', title: 'Serving the new app', state: 'pending' },
    ])
    expect(result.liveness).toBe('Running for 30 s')
    expect(result.indicator).toBe('animating')
    expect(result.indicatorLabel).toBe('Update running: step 2 of 4')
    expect(result.cancel).toEqual({ label: 'Cancel', operationId: 'op_01j' })
  })

  /**
   * The kind writes `current` for a converged machine, never `done` (POD-2171):
   * `projectMachines` in apps/server/src/modules/updates/operation.ts produces
   * `current` from the version comparison. A filter that only knew the spec's
   * illustrative `done` named the finished machine as the one still moving.
   */
  it('names the machine that is still moving, not one the server calls current', () => {
    const payload = operationPayload({
      steps: [
        {
          id: 'machines',
          title: 'Updating your machines',
          state: 'running',
          startedAt: NOW - 30_000,
          lastProgressAt: NOW - 1_000,
          progress: { done: 1, total: 2 },
          places: [
            { id: 'm_a', name: 'alpha', state: 'current', percent: 100 },
            { id: 'm_b', name: 'beta', state: 'downloading', percent: 62 },
          ],
        },
      ],
    })
    expect(view(payload).steps[0]?.substatus).toBe('1 of 2 · beta downloading 62%')
  })

  it('treats a machine resting behind the target as waiting, not moving', () => {
    const payload = operationPayload({
      steps: [
        {
          id: 'machines',
          title: 'Updating your machines',
          state: 'running',
          places: [
            { id: 'm_a', name: 'alpha', state: 'pending' },
            { id: 'm_b', name: 'beta', state: 'restarting' },
          ],
        },
      ],
    })
    expect(view(payload).steps[0]?.substatus).toBe('beta restarting')
  })

  it('names the machine that reported a verdict when nothing is moving', () => {
    const payload = operationPayload({
      steps: [
        {
          id: 'machines',
          title: 'Updating your machines',
          state: 'failed',
          places: [
            { id: 'm_a', name: 'alpha', state: 'current', percent: 100 },
            { id: 'm_b', name: 'beta', state: 'stuck', detail: 'The checkout has local changes.' },
            { id: 'm_c', name: 'macbook', state: 'pending' },
          ],
        },
      ],
    })
    expect(view(payload).steps[0]?.substatus).toBe('beta stuck')
  })

  it('names an unfamiliar place word as movement rather than ranking it last', () => {
    const payload = operationPayload({
      steps: [
        {
          id: 'machines',
          title: 'Updating your machines',
          state: 'running',
          places: [
            { id: 'm_a', name: 'alpha', state: 'pending' },
            { id: 'm_b', name: 'beta', state: 'verifying', percent: 10 },
          ],
        },
      ],
    })
    expect(view(payload).steps[0]?.substatus).toBe('beta verifying 10%')
  })

  it('keeps saying "running" while a step is merely quiet', () => {
    const payload = operationPayload()
    const steps = (payload as { steps: { lastProgressAt?: number }[] }).steps
    // A real `prepare` packs a bundle for a minute without one progress report.
    steps[1] = { ...steps[1], lastProgressAt: NOW - (STALE_AFTER_MS - 20_000) }
    expect(view(payload).liveness).toBe('Running for 30 s')
  })

  it('says how long a step has been silent once the heartbeat goes stale', () => {
    const payload = operationPayload()
    const steps = (payload as { steps: { lastProgressAt?: number }[] }).steps
    steps[1] = { ...steps[1], lastProgressAt: NOW - 300_000 }
    const result = view(payload)
    expect(result.liveness).toBe('No progress for 5 min')
    // Still "animating": the engine, not the renderer, decides it has stalled.
    expect(result.indicator).toBe('animating')
  })

  it('raises the indicator to attention when the engine reports the step stalled', () => {
    const payload = operationPayload()
    const steps = (payload as { steps: Record<string, unknown>[] }).steps
    steps[1] = { ...steps[1], state: 'stalled', lastProgressAt: NOW - 300_000 }
    const result = view(payload)
    expect(result.steps[1]?.state).toBe('stalled')
    expect(result.liveness).toBe('No progress for 5 min')
    expect(result.indicator).toBe('attention')
  })

  it('asks THIS surface to reload when the operation waits on it', () => {
    const payload = operationPayload({
      state: 'waiting',
      steps: [
        { id: 'prepare', title: 'Preparing the update', state: 'done' },
        { id: 'server', title: 'Updating your server', state: 'done' },
        { id: 'web', title: 'Serving the new app', state: 'done' },
      ],
      awaiting: [{ id: 'reload', surface: 'web', title: 'Reload this page' }],
    })
    const result = view(payload, { local: BEHIND })
    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'reload', label: 'Reload' })
    expect(result.primary?.consequence).toContain('about 2 seconds')
    expect(result.indicator).toBe('attention')
    expect(result.indicatorLabel).toBe('Reload to finish')
  })

  it('offers Restart Podium instead of Reload inside the shell', () => {
    const payload = operationPayload({
      state: 'waiting',
      awaiting: [{ id: 'desktop-install', surface: 'desktop-all-in-one', title: 'Install' }],
    })
    const result = view(payload, {
      local: { behind: true, canReload: true, canInstallDesktop: true },
      surface: 'desktop-all-in-one',
    })
    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'install-desktop', label: 'Restart Podium' })
  })

  it('renders another surface’s ask honestly, with no button (P5)', () => {
    const payload = operationPayload({
      state: 'waiting',
      awaiting: [
        {
          id: 'desktop-install',
          surface: 'desktop-all-in-one',
          title: 'Waiting for Podium Desktop',
          place: 'macbook',
        },
      ],
    })
    const result = view(payload, { local: NOT_BEHIND, surface: 'web' })
    expect(result.state).toBe('waiting-elsewhere')
    expect(result.primary).toBeUndefined()
    expect(result.title).toBe('Waiting on macbook')
    // Said once, as the subtitle, and not repeated in the body.
    expect(result.subtitle).toBe('Waiting for Podium Desktop on macbook')
    expect(result.awaitingElsewhere).toEqual([])
    expect(result.indicator).toBe('animating')
  })

  /**
   * THE ALL-IN-ONE CASE (POD-2168, §3.5/§4). The plan is empty and the one
   * required ask belongs to the desktop shell, so a browser tab is behind by
   * construction — the server has not been replaced yet. Being behind is not
   * evidence that this page is the last one, and a Reload here fetches the same
   * old bundle from the same un-updated server.
   */
  it('never turns a browser’s own staleness into a button while another surface is asked', () => {
    const payload = operationPayload({
      state: 'waiting',
      steps: [],
      awaiting: [
        {
          id: 'desktop-install',
          surface: 'desktop-all-in-one',
          title: 'Install the update in Podium Desktop',
          detail: 'Finish this in Podium Desktop on ludovico.',
          place: 'ludovico',
          required: true,
        },
      ],
    })
    const result = view(payload, { local: BEHIND, surface: 'web' })
    expect(result.state).toBe('waiting-elsewhere')
    expect(result.primary).toBeUndefined()
    expect(result.title).toBe('Waiting on ludovico')
    // `toBe`, and the exactness is the assertion (POD-2182). `askLine` appends
    // "on <place>" unless the chosen line already says it, so a place that
    // names the machine the same way the detail does adds nothing — while the
    // machine ID this fixture used to carry slipped past the guard and left the
    // reader "…on ludovico. on m_host". The server now sends the name; the
    // server-side half of this is asserted in `router.updates.test.ts`.
    expect(result.subtitle).toBe('Finish this in Podium Desktop on ludovico.')
    expect(result.indicatorLabel).toBe('Update waiting to finish')
  })

  it('still self-serves a stale surface when the wait belongs to nobody else', () => {
    const payload = operationPayload({ state: 'waiting', steps: [], awaiting: [] })
    const result = view(payload, { local: BEHIND, surface: 'web' })
    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'reload' })
  })

  it('names the version and the deferred places when it is done', () => {
    const payload = operationPayload({
      state: 'done',
      finishedAt: NOW,
      steps: [{ id: 'prepare', title: 'Preparing the update', state: 'done' }],
      deferred: [
        { id: 'm_c', name: 'macbook', reason: 'offline' },
        { id: 'm_d', name: 'laptop', reason: 'offline' },
      ],
    })
    const result = view(payload)
    expect(result.state).toBe('done')
    expect(result.subtitle).toContain('Updated, except macbook, laptop')
    expect(result.deferredNote).toBe(
      'macbook, laptop were offline. Once they are back, update them under Settings → Updates.',
    )
    expect(result.indicator).toBe('idle-dot')
  })

  it('counts deferred machines instead of naming only the ones that have names', () => {
    const payload = operationPayload({
      state: 'done',
      finishedAt: NOW,
      steps: [],
      deferred: [
        { id: 'm_a', name: 'ludovico', reason: 'offline' },
        { id: 'm_b', reason: 'legacy-instance-trust' },
      ],
    })
    expect(view(payload).subtitle).toContain('Updated, except 2 machines')
  })

  it('does not call an update done while the desktop app has not answered (POD-7823)', () => {
    const pending = view(operationPayload({ state: 'done', finishedAt: NOW }), {
      surface: 'desktop-all-in-one',
      local: { ...NOT_BEHIND, appCheckPending: true },
    })
    expect(pending.state).toBe('running')
    expect(pending.title).toBe('Updating to 0.4.3')
    expect(pending.subtitle).toContain('Checking this app')
    expect(pending.cancel).toBeUndefined()

    const answered = view(operationPayload({ state: 'done', finishedAt: NOW }), {
      surface: 'desktop-all-in-one',
    })
    expect(answered.state).toBe('done')
  })

  it('does not tell a surface that cannot reload to reload', () => {
    const result = view(operationPayload({ state: 'done', finishedAt: NOW }), {
      local: { behind: true, canReload: false, canInstallDesktop: false },
    })
    expect(result.title).toBe('Updated, except this app')
    expect(result.primary).toBeUndefined()
  })

  it('names the machine it waits on only when every ask names the same one', () => {
    const ask = { id: 'a', surface: 'desktop-remote', title: 'Restart Podium', required: true }
    const named = view(
      operationPayload({ state: 'waiting', steps: [], awaiting: [{ ...ask, place: 'ludovico' }] }),
    )
    expect(named.title).toBe('Waiting on ludovico')
    const mixed = view(
      operationPayload({
        state: 'waiting',
        steps: [],
        awaiting: [
          { ...ask, place: 'ludovico' },
          { ...ask, id: 'b' },
        ],
      }),
    )
    expect(mixed.title).toBe('Waiting to finish')
  })

  it('does not claim everywhere or reconnect for a permanent legacy trust deferment', () => {
    const payload = operationPayload({
      state: 'done',
      finishedAt: NOW,
      steps: [{ id: 'machines', title: 'Updating your machines', state: 'done' }],
      deferred: [{ id: 'm_legacy', name: 'flatblock', reason: 'legacy-instance-trust' }],
    })
    const result = view(payload)
    expect(result.state).toBe('done')
    expect(result.subtitle).toContain('Updated, except flatblock')
    expect(result.deferredNote).toMatch(/flatblock needs a manual fix/i)
    expect(result.deferredNote).toMatch(/reconnecting won't fix it/i)
    expect(result.deferredNote).toContain('scripts/repair-stranded-update.sh')
    expect(result.indicatorLabel).toBe('Manual fix needed')
    expect(JSON.stringify(result)).not.toMatch(/everywhere/)
  })

  /**
   * "…will update when it reconnects" stops being true the moment the package
   * it would have taken is replaced or withdrawn (POD-3040). A finished
   * operation keeps showing its deferred note, so the note has to stop
   * promising delivery it can no longer make.
   */
  it('stops promising a reconnect once the deferred target was superseded', () => {
    const payload = operationPayload({
      state: 'done',
      finishedAt: NOW,
      steps: [{ id: 'machines', title: 'Updating your machines', state: 'done' }],
      deferred: [{ id: 'm_laptop', name: 'laptop', reason: 'target-superseded' }],
    })
    const result = view(payload)
    expect(result.deferredNote).toMatch(/replaced by a newer one/i)
    expect(result.deferredNote).toMatch(/will take the current update instead/i)
    expect(result.deferredNote).not.toMatch(/when it reconnects/i)
  })

  it('says withdrawn rather than replaced when the channel is offering nothing', () => {
    const payload = operationPayload({
      state: 'done',
      finishedAt: NOW,
      steps: [{ id: 'machines', title: 'Updating your machines', state: 'done' }],
      deferred: [{ id: 'm_laptop', name: 'laptop', reason: 'target-unavailable' }],
    })
    const result = view(payload)
    expect(result.deferredNote).toMatch(/withdrawn/i)
    expect(result.deferredNote).not.toMatch(/when it reconnects/i)
  })

  it('keeps the reconnect promise while the update runs, for machines whose target is still on offer', () => {
    const payload = operationPayload({
      state: 'running',
      steps: [{ id: 'machines', title: 'Updating your machines', state: 'running' }],
      deferred: [
        { id: 'm_laptop', name: 'laptop', reason: 'target-superseded' },
        { id: 'm_mac', name: 'macbook', reason: 'offline' },
      ],
    })
    const result = view(payload)
    expect(result.deferredNote).toMatch(/laptop did not come back/i)
    expect(result.deferredNote).toMatch(/macbook will update when it reconnects/i)
  })

  it('does not claim everywhere when a visible machine could not take delivery', () => {
    const payload = operationPayload({
      state: 'done',
      finishedAt: NOW,
      steps: [
        {
          id: 'machines',
          title: 'Updating your machines',
          state: 'done',
          progress: { done: 1, total: 1 },
          places: [
            {
              id: 'm_desktop',
              name: 'macbook',
              state: 'cannot-take-delivery',
              detail: 'managed by Desktop updater',
            },
          ],
        },
      ],
    })

    const result = view(payload)
    expect(result.state).toBe('done')
    expect(result.subtitle).toContain('Updated, except some machines')
    expect(result.steps[0]?.substatus).toContain(
      'macbook cannot take delivery: managed by Desktop updater',
    )
  })

  it('keeps asking a straggler tab to reload after the operation itself finished', () => {
    const result = view(operationPayload({ state: 'done', finishedAt: NOW }), { local: BEHIND })
    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'reload' })
  })

  it('offers to restart into the new app when the app, not the page, is behind', () => {
    // POD-5931: a 0.1.0 Podium.app joined to an upgraded server. The page is current,
    // the operation is over, and only installing the app moves this machine.
    const result = view(operationPayload({ state: 'done', finishedAt: NOW }), {
      local: { behind: true, canReload: true, canInstallDesktop: true },
      surface: 'desktop-remote',
    })
    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'install-desktop', label: 'Restart Podium' })
    expect(result.title).toBe('Restart to finish')
    expect(result.subtitle).toBe(
      'Your server and machines are updated. This app is still on the old version.',
    )
    expect(result.indicatorLabel).toBe('Restart to finish')
  })

  it('renders a failure in three layers with a single Try again', () => {
    const payload = operationPayload({
      state: 'failed',
      error: {
        code: 'machine-dirty-checkout',
        message: 'dirty working tree',
        places: ['vmi'],
        detail: 'git status reported 3 modified files',
      },
    })
    const result = view(payload)
    expect(result.state).toBe('failed')
    expect(result.error?.message).toBe('vmi has local files or edits that prevent a safe update.')
    expect(result.error?.nextAction).toBe(
      'Commit, stash, move, or locally exclude those files on vmi, then try again.',
    )
    expect(result.error?.detail).toContain('git status reported 3 modified files')
    expect(result.error?.detail).toContain('operation: op_01j')
    expect(result.primary).toMatchObject({ kind: 'retry', label: 'Try again' })
    expect(result.indicator).toBe('attention')
  })

  /**
   * POD-2210. Before this, a foreground `podium all` simply died mid-update and
   * the browser lost its server with nothing said anywhere. Now it refuses, and
   * this is the panel that has to make the refusal worth reading.
   */
  it('tells a foreground Podium what happened and what to do about it', () => {
    const result = view(
      operationPayload({
        state: 'failed',
        error: {
          code: 'machine-cannot-restart',
          message: 'ludovico is running Podium as a single foreground process…',
          places: ['ludovico'],
          detail: 'cannot converge: foreground-all-in-one — …',
        },
      }),
    )
    expect(result.state).toBe('failed')
    expect(result.error?.message).toMatch(/^Podium on ludovico is running as a single foreground/)
    expect(result.error?.message).toMatch(/nothing was changed/i)
    expect(result.error?.nextAction).toMatch(/stop it in the terminal it is running in/i)
    expect(result.error?.nextAction).toMatch(/podium setup/i)
    // The raw token stays in the collapsed diagnostic, never in the sentence.
    expect(result.error?.message).not.toContain('foreground-all-in-one')
    expect(result.error?.detail).toContain('foreground-all-in-one')
  })

  it('treats a canceled operation as nothing to say', () => {
    expect(view(operationPayload({ state: 'canceled' })).state).toBe('none')
  })

  it('takes the notes from a matching stale offer, and never from another version', () => {
    const notes = { summary: '**Calmer chat.**' }
    const stale = (version: string) =>
      operationView({
        operation: null,
        offer: { state: 'local-stale', version, notes },
        local: BEHIND,
        surface: 'web',
        now: NOW,
      })
    expect(stale('0.4.3').notes).toEqual(notes)

    const elsewhere = view(operationPayload({ state: 'done', finishedAt: NOW }), {
      local: BEHIND,
      offer: { state: 'local-stale', version: '0.4.2', notes },
    })
    expect(elsewhere.notes).toBeUndefined()
  })
})

describe('operationView — the frozen contract (P8, §8)', () => {
  it('renders an operation carrying fields this bundle has never heard of', () => {
    const payload = operationPayload({
      lane: 'canary',
      steps: [
        {
          id: 'quantum',
          title: 'Entangling the fleet',
          state: 'running',
          startedAt: NOW - 5_000,
          lastProgressAt: NOW,
          places: [{ id: 'p', name: 'vmi', state: 'teleporting', percent: 10, sparkle: true }],
          futureField: { nested: true },
        },
      ],
      unknownTopLevel: [1, 2, 3],
    })
    const result = view(payload)
    expect(result.state).toBe('running')
    expect(result.steps).toEqual([
      {
        id: 'quantum',
        title: 'Entangling the fleet',
        state: 'current',
        substatus: 'vmi teleporting 10%',
        percent: 10,
      },
    ])
    expect(result.stepPosition).toEqual({ current: 1, total: 1 })
  })

  it('renders an operation with nothing but the three required fields', () => {
    const result = view({ id: 'op_bare', kind: 'update', state: 'running' })
    expect(result.state).toBe('running')
    expect(result.title).toBe('Updating…')
    expect(result.steps).toEqual([])
    expect(result.stepPosition).toBeUndefined()
    expect(result.liveness).toBe('Working…')
    expect(result.version).toBeUndefined()
  })

  it('degrades an unknown error code to the server’s own sentence', () => {
    const result = view(
      operationPayload({
        state: 'failed',
        error: { code: 'sunspots', message: 'Solar flare during the wave.' },
      }),
    )
    expect(result.error?.message).toBe('Solar flare during the wave.')
    expect(result.error?.nextAction).toContain('Try again')
    expect(result.error?.detail).toContain('code: sunspots')
  })

  it('refuses a payload that is not an operation and falls back to the offer', () => {
    const result = operationView({
      operation: parseOperation({ kind: 'update' }),
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })
    expect(result.state).toBe('offer')
  })

  it('drops skipped steps rather than showing them as noise (§3.1)', () => {
    const rows = stepRows({
      id: 'op',
      kind: 'update',
      state: 'running',
      steps: [
        { id: 'prepare', state: 'done' },
        { id: 'machines', state: 'skipped' },
        { id: 'server', state: 'running' },
      ],
    })
    expect(rows.map((row) => row.id)).toEqual(['prepare', 'server'])
    // No title on the wire: the id is the honest fallback, never a blank row.
    expect(rows[0]?.title).toBe('prepare')
  })
})

describe('operationView — action rejections (the retired POD-2091 bug)', () => {
  it('surfaces a rejected action even when the server has no operation', () => {
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'desktop-all-in-one',
      now: NOW,
      actionError: { code: 'signature-invalid', message: 'The update could not be verified.' },
    })
    expect(result.state).toBe('failed')
    expect(result.error?.message).toContain("couldn't be verified")
    expect(result.error?.detail).toContain('code: signature-invalid')
    expect(result.primary).toMatchObject({ kind: 'retry' })
    expect(result.indicator).toBe('attention')
  })

  it('folds an update precondition into current state when there is nothing to do', () => {
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
      actionError: {
        code: 'PRECONDITION_FAILED',
        message: 'Podium is already at this version everywhere.',
      },
    })

    expect(result.state).toBe('done')
    expect(result.title).toBe('Podium is up to date')
    expect(result.primary).toBeUndefined()
  })

  it('offers reload instead of retry for a stale page refused by the server', () => {
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: { ...NOT_BEHIND, behind: true, canReload: true },
      surface: 'web',
      now: NOW,
      actionError: {
        code: 'PRECONDITION_FAILED',
        message: 'Podium is already at this version everywhere.',
      },
    })

    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'reload' })
    expect(result.primary?.kind).not.toBe('retry')
  })

  it('maps a tRPC data code without rendering its transport class name', () => {
    const serverMessage = 'Podium is already at this version everywhere.'
    const thrown = {
      message: serverMessage,
      data: { code: 'PRECONDITION_FAILED', message: serverMessage },
    }
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: { ...NOT_BEHIND, behind: true, canReload: true },
      surface: 'web',
      now: NOW,
      actionError: {
        code: errorCode(thrown),
        message: errorMessage(thrown),
        detail: `TRPCClientError: ${serverMessage}`,
      },
    })

    expect(errorCode(thrown)).toBe('PRECONDITION_FAILED')
    expect(result.state).toBe('waiting-you')
    expect(result.primary).toMatchObject({ kind: 'reload' })
    expect(JSON.stringify(result)).not.toContain('TRPCClientError')
  })

  it('replaces parser failures with temporary-unavailability copy everywhere visible', () => {
    const raw = new Error(
      'TRPCClientError: Failed to execute json on Response: Unexpected end of JSON input',
    )
    raw.name = 'TRPCClientError'
    const message = errorMessage(raw)
    const detail = errorDetail(raw)
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
      actionError: {
        ...(message ? { message } : {}),
        ...(detail ? { detail } : {}),
      },
    })

    expect(message).toBe(SERVER_UNAVAILABLE_MESSAGE)
    expect(detail).toBeUndefined()
    expect(JSON.stringify(result)).not.toMatch(/JSON|TRPCClientError/i)
  })

  it('maps every desktop error code to three layers', () => {
    const codes = [
      'debug-build',
      'no-pending-update',
      'invalid-update-channel',
      'updater-unavailable',
      'no-release-on-channel',
      'network-unreachable',
      'update-check-failed',
      'download-failed',
      'signature-invalid',
      'install-failed',
      'restart-failed',
      'no-update-available',
      'update-target-changed',
    ]
    for (const code of codes) {
      const presented = presentOperationError({ code }, { operationId: 'op_1' })
      expect(presented.message.length).toBeGreaterThan(0)
      expect(presented.nextAction.length).toBeGreaterThan(0)
      expect(presented.detail).toContain('operation: op_1')
    }
  })

  it('shows an unexpected local update error instead of unreachable guidance', () => {
    const diagnostic =
      'ENOENT: no such file or directory, open /state/runtime/pending-update.json.tmp'
    const presented = presentOperationError({
      code: 'machine-update-failed',
      detail: diagnostic,
      places: ['fleet-a'],
    })

    expect(presented.message).toMatch(/fleet-a.*unexpected update failure/i)
    expect(presented.nextAction).toMatch(/technical detail.*error it reported/i)
    expect(presented.detail).toContain(diagnostic)
    expect(presented.detail).toContain('code: machine-update-failed')
    expect(`${presented.message} ${presented.nextAction}`).not.toMatch(
      /stopped responding|check (?:that )?machine is running/i,
    )
  })

  it('keeps desktop check failures distinct with one useful next action', () => {
    const cases = [
      {
        error: {
          code: 'updater-unavailable',
          message: 'Podium could not start the desktop update checker.',
        },
        message: 'Podium could not start the desktop update checker.',
        nextAction: 'Restart Podium, then check again.',
      },
      {
        error: {
          code: 'no-release-on-channel',
          message: 'Nothing has been published on the stable channel yet.',
        },
        message: 'Nothing has been published on the stable channel yet.',
        nextAction: 'Choose a different release channel.',
      },
      {
        error: {
          code: 'network-unreachable',
          message: 'Podium could not reach the stable update channel.',
        },
        message: 'Podium could not reach the stable update channel.',
        nextAction: "Check this machine's internet connection, then check again.",
      },
      {
        error: {
          code: 'update-check-failed',
          message: 'Podium could not read release information from the stable channel.',
        },
        message: 'Podium could not read release information from the stable channel.',
        nextAction: 'Ask the release publisher to check the desktop manifest.',
      },
      {
        error: {
          code: 'invalid-update-channel',
          message: 'Podium received an unsupported desktop update channel.',
        },
        message: 'Podium received an unsupported desktop update channel.',
        nextAction: 'Report this as a Podium bug.',
      },
      {
        error: {
          code: 'download-failed',
          message: 'Podium could not download the desktop update.',
        },
        message: 'Podium could not download this update.',
        nextAction: 'Check the connection, then try the update again.',
      },
    ]

    for (const expected of cases) {
      const presented = presentOperationError(expected.error)
      expect(presented.message).toBe(expected.message)
      expect(presented.nextAction).toBe(expected.nextAction)
    }

    expect(new Set(cases.map(({ error }) => error.code)).size).toBe(cases.length)
    expect(new Set(cases.map(({ message }) => message)).size).toBe(cases.length)
  })

  it('does not offer a retry when a channel has no release to find', () => {
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'desktop-all-in-one',
      now: NOW,
      actionError: {
        code: 'no-release-on-channel',
        message: 'Nothing has been published on the stable channel yet.',
      },
    })

    expect(result.error?.message).toBe('Nothing has been published on the stable channel yet.')
    expect(result.primary).toBeUndefined()
  })

  it('names a permanently unreachable artifact and offers no retry', () => {
    const result = operationView({
      operation: null,
      offer: OFFER,
      local: NOT_BEHIND,
      surface: 'desktop-remote',
      now: NOW,
      actionError: {
        code: 'artifact-unreachable',
        message:
          'This machine cannot reach https://missing.example/podium.tar.gz from the published release.',
      },
    })

    expect(result.state).toBe('failed')
    expect(result.error?.message).toMatch(/cannot reach the artifact address/i)
    expect(result.error?.nextAction).toMatch(/new release/i)
    expect(result.error?.detail).toContain('https://missing.example/podium.tar.gz')
    expect(result.primary).toBeUndefined()
    expect(JSON.stringify(result)).not.toMatch(/try again/i)
  })

  it('keeps a permanently unreachable artifact terminal after the operation records it', () => {
    const result = view(
      operationPayload({
        state: 'failed',
        error: {
          code: 'artifact-unreachable',
          message:
            'artifact address unreachable: https://missing.example/podium.tar.gz — ECONNREFUSED',
        },
      }),
    )

    expect(result.state).toBe('failed')
    expect(result.error?.detail).toContain('https://missing.example/podium.tar.gz')
    expect(result.primary).toBeUndefined()
    expect(JSON.stringify(result)).not.toMatch(/try again/i)
  })

  /**
   * POD-2239. The panel's half of the three schema refusals.
   *
   * The server classifies the daemon's refusal into one of three codes; this is
   * where each becomes what the operator reads. Asserting the three are
   * DISTINCT is the point — an arm matching all three, or no arm at all,
   * satisfies "every code produces a message" perfectly well, which is how the
   * collapsed sentence survived on this path in the first place.
   */
  describe('the three schema refusals', () => {
    const codes = [
      'machine-schema-advanced',
      'machine-schema-unknown',
      'machine-schema-unreadable',
    ] as const

    it('never says a machine that refused on purpose stopped responding', () => {
      const presented = codes.map((code) =>
        presentOperationError({ code, places: ['vmi'] }, { operationId: 'op_1' }),
      )
      for (const layer of presented) {
        const copy = `${layer.message} ${layer.nextAction}`
        expect(copy).not.toMatch(/stopped responding/i)
        expect(copy).not.toMatch(/resume when it reconnects/i)
        expect(layer.message).toMatch(/nothing was changed/i)
      }
      // Three codes, three sentences, three next actions.
      expect(new Set(presented.map((layer) => layer.message)).size).toBe(3)
      expect(new Set(presented.map((layer) => layer.nextAction)).size).toBe(3)
    })

    it('names the machine, and the version choice, for a schema-advanced refusal', () => {
      const { message, nextAction } = presentOperationError({
        code: 'machine-schema-advanced',
        places: ['vmi'],
      })
      expect(message).toContain('vmi')
      expect(message).toMatch(/older version/i)
      expect(nextAction).toMatch(/at least as new/i)
      expect(nextAction).toMatch(/restore/i)
    })

    /**
     * The one that must claim nothing about age. A coordinator on a source
     * build reports `dev+<sha>`, which orders against nothing published, so
     * "pick something newer" names a version that does not exist and every
     * choice comes back here. The action belongs to the release.
     */
    it('offers no version to pick for a schema-unknown refusal', () => {
      const { message, nextAction } = presentOperationError({
        code: 'machine-schema-unknown',
        places: ['vmi'],
      })
      expect(message).toMatch(/does not say which data it can open/i)
      expect(`${message} ${nextAction}`).not.toMatch(/older/i)
      expect(`${message} ${nextAction}`).not.toMatch(/at least as new/i)
      expect(nextAction).toMatch(/ask the server operator/i)
    })

    it('sends a schema-unreadable refusal to the database file, and only there', () => {
      const { message, nextAction } = presentOperationError({
        code: 'machine-schema-unreadable',
        places: ['vmi'],
      })
      expect(message).toMatch(/could not read its own database/i)
      expect(`${message} ${nextAction}`).not.toMatch(/older/i)
      // The only one of the three where trying again can change the answer.
      expect(nextAction).toMatch(/try again/i)
    })
  })
})

describe('surfaces render the same operation differently', () => {
  const surfaces: UpdateSurface[] = ['web', 'mobile', 'desktop-remote', 'desktop-all-in-one']

  it('never offers a button for somebody else’s surface', () => {
    const payload = operationPayload({
      state: 'waiting',
      awaiting: [{ id: 'x', surface: 'desktop-all-in-one', title: 'Restart Podium', place: 'mac' }],
    })
    // `behind: true` on purpose (POD-2168): every non-asked surface is stale
    // while the shell installs, and that staleness must not become a button.
    for (const surface of surfaces) {
      const result = view(payload, {
        surface,
        local: {
          behind: true,
          canReload: surface !== 'desktop-all-in-one',
          canInstallDesktop: false,
        },
      })
      if (surface === 'desktop-all-in-one') continue
      expect(result.state).toBe('waiting-elsewhere')
      expect(result.primary).toBeUndefined()
    }
  })
})

describe('helpers', () => {
  it('formats durations the way the copy rules read them', () => {
    expect(formatDuration(40_000)).toBe('40 s')
    expect(formatDuration(300_000)).toBe('5 min')
    expect(formatDuration(7_200_000)).toBe('2 h')
  })

  it('knows which operations are still worth a one-second poll', () => {
    expect(isOperationActive(parseOperation(operationPayload()))).toBe(true)
    expect(isOperationActive(parseOperation(operationPayload({ state: 'done' })))).toBe(false)
    expect(isOperationActive(null)).toBe(false)
  })

  it('turns every cancel refusal into a sentence', () => {
    expect(cancelRefusalSentence('irreversible', 'server')).toContain('will finish or fail')
    expect(cancelRefusalSentence('already-finished')).toBe('This update already finished.')
    expect(cancelRefusalSentence('not-found')).toBe('This update is no longer running.')
  })
})

describe('redesigned release context', () => {
  it('names the target, channel, running version and known date in stable offers', () => {
    const result = operationView({
      operation: null,
      offer: {
        ...OFFER,
        runningVersion: '0.4.1',
        releasedAt: '2026-11-04T23:00:00Z',
        machineCount: 2,
      },
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })
    expect(result.title).toBe('Podium 0.4.3')
    expect(result.channel).toBe('stable')
    expect(result.subtitle).toBe("You're on 0.4.1 · released 4 November")
    expect(result.dismiss).toEqual({ label: 'Later' })
    expect(result.primary?.kind).toBe('start')
  })

  it('omits an unknown date and puts bounded dev commit context in the view', () => {
    const commits = [{ sha: 'abcdef1', summary: 'New change' }]
    const input: OperationViewInput = {
      operation: null,
      offer: {
        ...OFFER,
        runningVersion: '0.4.2-dev.1+1111111',
        version: '0.4.3-dev.2+abcdef1',
        branch: 'dev/mw',
        commits,
        commitCount: 203,
      },
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    }
    const result = operationView(input)
    expect(result.title).toBe('Podium 0.4.3-dev.2')
    expect(result.channel).toBe('dev')
    expect(result.subtitle).toBe("You're on 0.4.2-dev.1 · 203 new commits on dev/mw")
    expect(result.commits).toBe(commits)
    expect(result.commitCount).toBe(203)
    const stable = operationView({ ...input, offer: { ...OFFER, runningVersion: '0.4.1' } })
    expect(stable.subtitle).toBe("You're on 0.4.1")
  })

  it('summarizes only places known to be affected', () => {
    const result = operationView({
      operation: null,
      offer: {
        ...OFFER,
        machineCount: 2,
        places: [
          { kind: 'server', label: 'Server', effect: 'Restarts' },
          { kind: 'machines', label: 'Two machines', effect: 'Background' },
          { kind: 'database', label: 'Database', effect: 'Backed up first' },
        ],
      },
      local: NOT_BEHIND,
      surface: 'web',
      now: NOW,
    })
    expect(result.impactSummary?.map((item) => item.label)).toEqual([
      'Server restarts',
      '2 machines',
      'Database migrates',
    ])
  })

  it('keeps the operation’s own notes through running, waiting, failure and completion', () => {
    const notes = {
      summary: '**Built notes.**\n\n- **Updates.** More reliable.',
      url: 'https://example.com/release',
    }
    for (const state of ['running', 'waiting', 'failed', 'done']) {
      const result = view(
        operationPayload({ state, details: { target: { version: '0.4.3', notes } } }),
      )
      expect(result.notes).toEqual(notes)
      if (state === 'done') {
        expect(result.title).toBe("You're on Podium 0.4.3")
        expect(result.dismiss).toMatchObject({ label: 'Got it', primary: true })
        expect(result.primary).toBeUndefined()
      }
    }
  })

  it('reports heartbeat freshness separately from elapsed time and keeps stalled wording', () => {
    const result = view(operationPayload())
    expect(result.freshness).toBe('Live · updated 1 s ago')
    expect(result.liveness).toBe('Running for 30 s')
    const stalled = view(
      operationPayload({
        updatedAt: NOW - STALE_AFTER_MS,
        steps: [
          {
            id: 'slow',
            title: 'Waiting for machine',
            state: 'stalled',
            lastProgressAt: NOW - STALE_AFTER_MS,
          },
        ],
      }),
    )
    expect(stalled.freshness).toBe('No progress for 1 min')
  })

  it('never turns a step count into a percentage or renders non-finite place percentages', () => {
    for (const percent of [undefined, NaN, Infinity, -1, 101]) {
      const result = view(
        operationPayload({
          steps: [
            {
              id: 'machines',
              state: 'running',
              progress: { done: 1, total: 2 },
              places: [{ id: 'm', name: 'Machine', state: 'downloading', percent }],
            },
          ],
        }),
      )
      expect(result.steps[0]?.percent).toBeUndefined()
      expect(result.steps[0]?.substatus ?? '').not.toMatch(/NaN%|Infinity%|-1%|101%/)
    }
  })
})
