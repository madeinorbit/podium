import {
  type AgentInventory,
  asMachineId,
  BUILTIN_HARNESS_KINDS,
  type BuiltinHarnessKind,
  type Inventory,
  type SessionId,
} from '@podium/model'
import { type HarnessAction, type HarnessActionResult, MACHINE_QUERY_KINDS } from '@podium/protocol'
import { observable, observableRef, runInAction } from 'mobx'
import { describe, expect, it, vi } from 'vitest'
import {
  AGENT_SETUP_GROUP_ORDER,
  type AgentSetupOrigin,
  type AgentSetupPreferences,
  AgentSetupView,
  SUGGESTED_HARNESSES,
} from './agent-setup-view'
import {
  type HarnessCommandAsk,
  HarnessCommandsFixture,
  type HarnessFixtureAnswer,
} from './harness-commands-fixture'
import { MachineHarness } from './machine-harness'
import type { MachineModel } from './synced-models'

// ---------------------------------------------------------------------------
// Fixture machines
// ---------------------------------------------------------------------------

class Machine {
  readonly id = asMachineId('test-machine')
  readonly name = 'Build box'
  @observable accessor online = true
  use = 'granted' as const
  @observableRef accessor inventory: Inventory | undefined = {
    os: 'linux',
    arch: 'x64',
    agents: [],
    tools: [],
  }
  readonly harnessInstalls = BUILTIN_HARNESS_KINDS.map(
    (kind) => new MachineHarness(this as unknown as MachineModel, kind),
  )
  /** The harness actions asked of this machine: machine commands (POD-8074). */
  readonly commands = new HarnessCommandsFixture({
    online: () => this.online,
    onAsk: (ask) => this.onAsk?.(ask),
  })
  onAsk: ((ask: HarnessCommandAsk) => void) | undefined
  get commandStatuses() {
    return this.commands.commandStatuses
  }
  setAgents(agents: AgentInventory[]): void {
    runInAction(() => {
      this.inventory = { os: 'linux', arch: 'x64', agents, tools: [] }
    })
  }
  patchAgent(kind: BuiltinHarnessKind, patch: Partial<AgentInventory>): void {
    const agents = this.inventory?.agents ?? []
    this.setAgents(agents.map((agent) => (agent.kind === kind ? { ...agent, ...patch } : agent)))
  }
}

const notInstalled = (kind: BuiltinHarnessKind): AgentInventory => ({
  kind,
  installed: false,
  login: { state: 'unknown' },
  management: { installable: true, homeVariable: 'HOME_VAR' },
})
const own = (kind: BuiltinHarnessKind, login: 'in' | 'out' | 'unknown'): AgentInventory => ({
  kind,
  installed: true,
  version: '2.0.0',
  login: { state: login, ...(login === 'in' ? { account: 'person@example.com' } : {}) },
  management: { installable: true },
})
const managed = (
  kind: BuiltinHarnessKind,
  login: 'in' | 'out' | 'unknown',
  over: Partial<NonNullable<NonNullable<AgentInventory['install']>['managed']>> = {},
): AgentInventory => ({
  kind,
  installed: true,
  version: '1.5.0',
  login: { state: login },
  management: { installable: true, homeVariable: 'HOME_VAR' },
  install: {
    managed: {
      active: { path: '/state/x', version: '1.5.0', release: 2 },
      previousVersion: '1.4.0',
      paused: false,
      ...over,
    },
  },
})

/** Every builtin harness in a known state: one of each group. */
function mixedAgents(): AgentInventory[] {
  return [
    managed('codex', 'in'),
    own('claude-code', 'out'),
    {
      ...notInstalled('grok'),
      install: { managed: { paused: false, installing: { version: '3.0.0' } } },
    },
    notInstalled('opencode'),
    notInstalled('cursor'),
    {
      ...notInstalled('pi'),
      install: {
        managed: {
          paused: false,
          lastError: { at: '2026-11-23T10:00:00Z', message: 'Download failed: 503' },
        },
      },
    },
    {
      ...notInstalled('antigravity'),
      management: {
        installable: false,
        reasonCode: 'managed-install-unsupported',
        reason: 'Not available for linux arm64.',
      },
    },
  ]
}

/** Sign-in terminals that have ended, by session id, with their exit codes. */
class Sessions {
  readonly exits = observable.map<string, number | undefined>()
  ended(id: SessionId) {
    return this.exits.has(id) ? { exitCode: this.exits.get(id) } : undefined
  }
  exit(id: string, code: number | undefined): void {
    runInAction(() => this.exits.set(id, code))
  }
}

class Defaults {
  @observableRef accessor value: Partial<Record<BuiltinHarnessKind, string>> = {
    grok: 'cred_other',
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(cause: unknown): void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function setup(
  options: {
    agents?: AgentInventory[]
    origin?: AgentSetupOrigin
    focus?: BuiltinHarnessKind
    saved?: Partial<Record<BuiltinHarnessKind, { id: string; label: string }[]>>
  } = {},
) {
  const machine = new Machine()
  machine.setAgents(options.agents ?? mixedAgents())
  const actions: {
    action: HarnessAction
    harness: BuiltinHarnessKind
    confirmedConversations?: string[]
    /** A read's deferred answer; a command's end (`reject` only for a read). */
    reply: { resolve(value: Answer): void; reject(cause: unknown): void }
  }[] = []
  machine.onAsk = (ask) =>
    actions.push({
      action: ask.action,
      harness: ask.harness,
      ...(ask.confirmedConversations ? { confirmedConversations: ask.confirmedConversations } : {}),
      reply: {
        resolve: ask.resolve,
        reject: () => {
          throw new Error('a machine command ends on its record, not by rejecting')
        },
      },
    })
  const logins: { harness: BuiltinHarnessKind; reply: Deferred<{ sessionId: SessionId }> }[] = []
  const client = {
    machineQueries: {
      ask: {
        query: vi.fn((input: { kind: string; request: unknown }) => {
          const { harness } = MACHINE_QUERY_KINDS.harnessHomeInfo.request.parse(input.request)
          const reply = deferred<HarnessActionResult>()
          actions.push({
            action: input.kind === 'harness.home-info' ? 'home-info' : 'changes',
            harness,
            reply: {
              resolve: (value) => reply.resolve(value as HarnessActionResult),
              reject: reply.reject,
            },
          })
          return reply.promise.then((answer) => ({ ok: true as const, answer }))
        }),
      },
    },
    ...machine.commands.transport,
    credentials: {
      login: {
        mutate: vi.fn((input: { harness: BuiltinHarnessKind }) => {
          const reply = deferred<{ sessionId: SessionId }>()
          logins.push({ harness: input.harness, reply })
          return reply.promise
        }),
      },
    },
  }
  const defaults = new Defaults()
  const saves: Partial<Record<BuiltinHarnessKind, string>>[] = []
  const preferences: AgentSetupPreferences = {
    credentialDefaults: () => defaults.value,
    saveCredentialDefaults: (next) => {
      saves.push(next)
      runInAction(() => {
        defaults.value = next
      })
    },
    savedCredentials: (harness) => options.saved?.[harness] ?? [],
  }
  const sessions = new Sessions()
  const view = new AgentSetupView({
    machine: machine as unknown as MachineModel,
    client,
    preferences,
    origin: options.origin ?? { kind: 'settings' },
    ...(options.focus ? { focus: options.focus } : {}),
    sessions,
  })
  const item = (kind: BuiltinHarnessKind) => {
    const found = view.itemFor(kind)
    if (!found) throw new Error(`no item for ${kind}`)
    return found
  }
  return { machine, view, client, actions, logins, saves, defaults, item, sessions }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
/** A read's answer or a command's end, as a test writes it. */
type Answer = Omit<HarnessActionResult, 'changes'> & HarnessFixtureAnswer
const ok = (over: Partial<Answer> = {}): Answer => ({ ok: true, ...over })

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

describe('agent setup groups', () => {
  it('puts each harness in one group, in panel order, and counts them in the summary', () => {
    const { view } = setup()
    expect(view.groups.map((group) => [group.title, group.items.map((item) => item.kind)])).toEqual(
      [
        ['Didn’t install', ['pi']],
        ['Installing', ['grok']],
        ['Ready', ['codex']],
        ['Needs sign-in', ['claude-code']],
        ['Not installed', ['opencode', 'cursor']],
        ['Can’t install here', ['antigravity']],
      ],
    )
    expect(view.groups.map((group) => group.status)).toEqual(
      AGENT_SETUP_GROUP_ORDER.filter((status) => status !== 'installed'),
    )
    expect(view.summary).toBe(
      '1 ready · 1 installing · 1 needs sign-in · 2 not installed · 1 didn’t install · 1 can’t install here',
    )
  })

  it('leaves out empty groups and counts only what is there', () => {
    const { view } = setup({
      agents: [
        managed('codex', 'in'),
        own('claude-code', 'unknown'),
        {
          ...notInstalled('grok'),
          install: { managed: { paused: false, installing: {} } },
        },
        own('opencode', 'out'),
        notInstalled('cursor'),
        notInstalled('pi'),
        notInstalled('antigravity'),
      ],
    })
    expect(view.groups.map((group) => group.status)).toEqual([
      'installing',
      'ready',
      'installed',
      'needs-sign-in',
      'not-installed',
    ])
    expect(view.summary).toBe(
      '1 ready · 1 installed · 1 installing · 1 needs sign-in · 3 not installed',
    )
  })

  it('carries version, source, sign-in, blocked reason and install label per item', () => {
    const { item, machine } = setup()
    expect(item('codex')).toMatchObject({ version: '1.5.0', source: 'podium' })
    expect(item('codex').sourceLabel).toBe('Podium’s copy')
    expect(item('codex').signIn.state).toBe('signed-in')
    expect(item('claude-code')).toMatchObject({ version: '2.0.0', source: 'own' })
    expect(item('claude-code').signIn.state).toBe('signed-out')
    expect(item('claude-code').signIn.stateLabel).toBe('Not signed in')
    expect(item('grok').progressLabel).toBe('Installing 3.0.0…')
    expect(item('pi').failure).toBe('Download failed: 503')
    expect(item('pi').installLabel).toBe('Try again')
    expect(item('antigravity').blocked).toEqual({
      reason: 'Podium can’t install Antigravity for you yet.',
      fix: 'Install it yourself. Podium notices it within a minute.',
    })
    expect(item('opencode').blocked).toBeUndefined()

    machine.patchAgent('claude-code', {
      missingPrerequisites: [
        {
          executable: 'bwrap',
          package: 'bubblewrap',
          neededFor: 'passed-in-credential',
          message: 'Claude Code needs bubblewrap here.',
        },
      ],
    })
    expect(item('claude-code').prerequisites).toEqual([
      { reason: 'Claude Code needs bubblewrap here.', fix: 'Install bubblewrap on this machine.' },
    ])
    expect(item('claude-code').status).toBe('needs-sign-in')
  })

  it('puts an unreported harness under can’t install with the reason', () => {
    const { view, item } = setup({
      agents: [
        {
          ...notInstalled('codex'),
          installed: null,
          probeError: { reason: 'timed-out', timeoutMs: 30_000 },
        },
      ],
    })
    expect(item('codex').status).toBe('blocked')
    expect(item('codex').blocked?.reason).toContain('timed out after 30s')
    expect(item('pi').blocked?.reason).toBe('This machine does not report Pi.')
    expect(view.checking).toBe(false)
  })

  it('shows nothing while the machine has not sent an inventory', () => {
    const { view, machine } = setup()
    runInAction(() => {
      machine.inventory = undefined
    })
    expect(view.checking).toBe(true)
    expect(view.groups).toEqual([])
    expect(view.summary).toBe('')
  })
})

// ---------------------------------------------------------------------------
// Selection and installs
// ---------------------------------------------------------------------------

describe('agent setup selection and installs', () => {
  it('selects only not-installed harnesses and installs them all at once', async () => {
    const { view, actions, item, machine } = setup()
    view.toggle('codex')
    view.toggle('antigravity')
    view.toggle('opencode')
    expect(view.selectedKinds).toEqual(['opencode'])
    view.selectAllNotInstalled()
    expect(view.selectedKinds).toEqual(['opencode', 'cursor'])
    expect(view.installSelectedLabel).toBe('Install 2 selected')
    expect(view.canInstallSelected).toBe(true)

    view.installSelected()
    // Both requests go out before either answers.
    expect(actions.map((call) => [call.harness, call.action])).toEqual([
      ['opencode', 'install'],
      ['cursor', 'install'],
    ])
    expect(view.selectedKinds).toEqual([])
    expect(item('opencode').status).toBe('installing')
    expect(item('cursor').status).toBe('installing')
    expect(item('opencode').progressLabel).toBe('Installing OpenCode…')
    expect(
      view.groups.find((group) => group.status === 'installing')?.items.map((i) => i.kind),
    ).toEqual(['grok', 'opencode', 'cursor'])

    actions[0]?.reply.resolve(ok())
    machine.patchAgent('opencode', managed('opencode', 'unknown'))
    await settle()
    expect(item('opencode').status).toBe('installed')
    expect(item('opencode').source).toBe('podium')
  })

  it('drops a ticked harness from the selection once it is no longer not-installed', () => {
    const { view, machine } = setup()
    view.toggle('cursor')
    expect(view.selectedKinds).toEqual(['cursor'])
    machine.patchAgent('cursor', own('cursor', 'unknown'))
    expect(view.selectedKinds).toEqual([])
    expect(view.canInstallSelected).toBe(false)
  })

  it('shows a refused install as didn’t install and retries it', async () => {
    const { actions, item } = setup()
    item('cursor').install()
    actions[0]?.reply.resolve({ ok: false, error: 'No space left on device' })
    await settle()
    expect(item('cursor').status).toBe('failed')
    expect(item('cursor').failure).toBe('No space left on device')

    item('cursor').retry()
    expect(actions.map((call) => [call.harness, call.action])).toEqual([
      ['cursor', 'install'],
      ['cursor', 'install'],
    ])
    expect(item('cursor').status).toBe('installing')
    actions[1]?.reply.resolve({ ok: false, outcome: 'interrupted', error: 'machine went away' })
    await settle()
    expect(item('cursor').failure).toBe('machine went away')
  })

  it('a cancelled install, from here or another client, goes back to not installed', async () => {
    const { actions, item } = setup()
    item('cursor').install()
    actions[0]?.reply.resolve({ ok: false, outcome: 'cancelled' })
    await settle()
    expect(item('cursor').failure).toBeUndefined()
    expect(item('cursor').status).toBe('not-installed')
  })

  it('describes install progress in one line and never moves the bar backwards', () => {
    const { item, machine } = setup()
    const report = (progress: Record<string, unknown>) =>
      machine.patchAgent('grok', {
        install: { managed: { paused: false, installing: { version: '3.0.0', progress } } },
      } as Partial<AgentInventory>)
    expect(item('grok').installStep).toEqual({ text: 'Installing 3.0.0…' })
    report({ phase: 'download', receivedBytes: 20_500_000, totalBytes: 41_000_000 })
    expect(item('grok').installStep).toEqual({
      text: 'Downloading · 21 of 41 MB · 50%',
      percent: 50,
    })
    expect(item('grok').progressLabel).toBe('Downloading · 21 of 41 MB · 50%')
    // A second file starts: percent restarts, so the bar turns indeterminate.
    report({ phase: 'download', receivedBytes: 4_100_000, totalBytes: 41_000_000 })
    expect(item('grok').installStep).toEqual({ text: 'Downloading' })
    report({ phase: 'verify' })
    expect(item('grok').installStep).toEqual({ text: 'Checking the download' })
    report({ phase: 'setup' })
    expect(item('grok').installStep?.text).toBe(`Setting up Podium’s ${item('grok').label} home`)
  })

  it('onboarding ticks the suggested harnesses that are not installed, and installs nothing', () => {
    const { view, actions } = setup({ origin: { kind: 'onboarding', onStart: vi.fn() } })
    expect(SUGGESTED_HARNESSES).toEqual(['claude-code', 'codex', 'opencode'])
    expect(view.selectedKinds).toEqual(['opencode'])
    expect(actions).toEqual([])
    view.clearSelection()
    view.selectSuggested()
    expect(view.selectedKinds).toEqual(['opencode'])
  })

  it('does not install where Podium can’t; an install for an offline machine waits for it', () => {
    const { item, actions, machine } = setup()
    item('antigravity').install()
    expect(actions).toEqual([])
    runInAction(() => {
      machine.online = false
    })
    // An action is a machine command (POD-8074): asked offline, it waits for the machine.
    expect(item('cursor').canInstall).toBe(true)
    item('cursor').install()
    expect(actions.map((call) => [call.harness, call.action])).toEqual([['cursor', 'install']])
    expect(item('cursor').status).toBe('installing')
    expect(item('cursor').installStep?.text).toBe('Waiting for the machine (offline)')
  })

  it('cancels a running install through its command record, and only one it can see', async () => {
    const { item, machine } = setup()
    // Grok installs by the machine's report, with no record of this person's ask: no cancel.
    expect(item('grok').canCancel).toBe(false)
    item('grok').cancel()
    expect(machine.commands.cancels).toEqual([])
    item('cursor').install()
    const record = machine.commands.records[0]
    expect(item('cursor').canCancel).toBe(true)
    item('cursor').cancel()
    await settle()
    expect(machine.commands.cancels).toEqual([record?.id])
    expect(item('cursor').status).toBe('not-installed')
    expect(item('cursor').failure).toBeUndefined()
  })

  it('reads the reads (home, changes) only while the machine is online', () => {
    const { view, machine } = setup()
    view.openDetail('claude-code')
    runInAction(() => {
      machine.online = false
    })
    expect(view.detail?.disabled('changes')).toBe(true)
    expect(view.detail?.disabled('remove-changes')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

describe('agent setup detail', () => {
  const states: [string, AgentInventory][] = [
    ['not installed', notInstalled('codex')],
    ['own', own('codex', 'in')],
    ['managed', managed('codex', 'in')],
    ['managed, paused', managed('codex', 'in', { paused: true })],
    ['vendor updated', managed('codex', 'in', { vendorUpdated: true })],
    [
      'both',
      {
        ...managed('codex', 'in'),
        install: {
          external: { path: '/own/codex', version: '1.0.0' },
          managed: { active: { path: '/s', version: '1.5.0', release: 1 }, paused: false },
        },
      },
    ],
    [
      'shared',
      {
        ...managed('codex', 'in'),
        management: { installable: false },
        install: {
          external: { path: '/own/codex', version: '1.0.0' },
          managed: { active: { path: '/s', version: '1.5.0', release: 1 }, paused: false },
        },
      },
    ],
  ]

  it.each(states)('offers every Settings action for a %s harness', (_name, inventory) => {
    const { view, item } = setup({ agents: [inventory] })
    view.openDetail('codex')
    const detail = view.detail
    if (!detail) throw new Error('no detail')
    expect(detail.sections.flatMap((section) => section.actions)).toEqual(
      expect.arrayContaining([...item('codex').row.actions]),
    )
    expect(detail.sections.flatMap((section) => section.actions)).toHaveLength(
      item('codex').row.actions.length,
    )
  })

  it('names the facts, updates and own-install actions of a harness with both installs', () => {
    const { view } = setup({
      agents: [
        {
          ...managed('codex', 'in'),
          install: {
            external: { path: '/own/codex', version: '1.0.0' },
            managed: {
              active: { path: '/s', version: '1.5.0', release: 1 },
              previousVersion: '1.4.0',
              latest: '1.6.0',
              paused: false,
            },
          },
        },
      ],
    })
    view.openDetail('codex')
    const detail = view.detail
    if (!detail) throw new Error('no detail')
    expect(detail.podiumVersion).toBe('1.5.0')
    expect(detail.ownVersion).toBe('1.0.0')
    expect(detail.latestVersion).toBe('1.6.0')
    expect(detail.autoUpdate).toBe(true)
    expect(detail.item.signIn.stateLabel).toBe('Signed in')
    expect(detail.sections.map((section) => [section.key, section.actions])).toEqual([
      ['updates', ['check', 'back', 'pause']],
      ['own', ['take-settings', 'changes', 'remove-changes']],
      ['home', ['home-info']],
      ['remove', ['remove']],
    ])
    expect(detail.label('pause')).toBe('Turn off automatic updates')
    expect(detail.label('back')).toBe('Go back to 1.4.0')
    expect(detail.label('home-info')).toBe('Podium home…')
  })

  it('asks before removing and shows the running-sessions note', async () => {
    const { view, actions } = setup({ agents: [managed('codex', 'in')] })
    view.openDetail('codex')
    const detail = view.detail
    if (!detail) throw new Error('no detail')
    detail.press('remove')
    expect(actions).toEqual([])
    expect(detail.confirmingRemove).toBe(true)
    expect(detail.removeConfirmation).toContain('Remove Podium’s copy of Codex?')
    detail.confirmRemove()
    expect(actions.map((call) => call.action)).toEqual(['remove'])
    actions[0]?.reply.resolve(ok({ pendingSessions: 2 }))
    await settle()
    expect(detail.pendingSessionsNote).toBe(
      'Removal is waiting for 2 running sessions. Homes and conversations are kept.',
    )
  })

  it('shows the Podium home and deletes it naming its conversations', async () => {
    const { view, actions } = setup({ agents: [managed('codex', 'in')] })
    view.openDetail('codex')
    const detail = view.detail
    if (!detail) throw new Error('no detail')
    detail.press('home-info')
    actions[0]?.reply.resolve(
      ok({ homeExists: true, conversations: [{ id: 'c1', title: 'Fix login' }] }),
    )
    await settle()
    expect(detail.home).toEqual({ exists: true, conversations: [{ id: 'c1', title: 'Fix login' }] })
    expect(detail.sections.find((section) => section.key === 'home')?.actions).toEqual([
      'home-info',
      'remove-home',
    ])
    detail.press('remove-home')
    expect(detail.confirmingRemoveHome).toBe(true)
    expect(detail.removeHomeConfirmation).toContain('Fix login')
    detail.confirmRemoveHome()
    expect(actions[1]).toMatchObject({ action: 'remove-home', confirmedConversations: ['c1'] })
  })
})

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

describe('agent setup sign-in', () => {
  it('keeps unknown sign-in installed, and becomes ready only with a reported login or applicable credential', () => {
    const { view, item, machine, defaults } = setup({
      agents: [own('cursor', 'unknown'), managed('pi', 'unknown')],
      origin: { kind: 'menu', onStart: () => {} },
      focus: 'cursor',
      saved: {
        cursor: [{ id: 'cred_work', label: 'Work key' }],
        pi: [{ id: 'cred_work', label: 'Work key' }],
      },
    })
    const signIn = item('cursor').signIn
    expect(signIn.ready).toBe(false)
    expect(item('cursor').status).toBe('installed')
    expect(item('pi').status).toBe('installed')
    expect(signIn.stateLabel).toBe(
      'Podium can’t see whether you’re signed in to Cursor; the first session asks if needed.',
    )
    expect(view.summary).toContain('2 installed')
    expect(view.summary).not.toContain('ready')
    expect(view.canStart).toBe(true)

    runInAction(() => {
      defaults.value = { cursor: 'cred_deleted' }
    })
    expect(signIn.ready).toBe(false)
    runInAction(() => {
      defaults.value = { cursor: 'cred_work' }
    })
    expect(signIn.ready).toBe(true)
    expect(item('cursor').status).toBe('ready')
    expect(signIn.state).toBe('saved-credential')
    runInAction(() => {
      defaults.value = {}
    })
    machine.patchAgent('cursor', { login: { state: 'out' } })
    expect(item('cursor').status).toBe('needs-sign-in')
    machine.patchAgent('cursor', { login: { state: 'in' } })
    expect(item('cursor').status).toBe('ready')
  })

  it('opens the browser sign-in on this machine and follows the machine’s report', async () => {
    const { item, logins, machine } = setup()
    const signIn = item('claude-code').signIn
    const pending = signIn.signInWithBrowser()
    expect(signIn.state).toBe('opening')
    expect(logins.map((login) => login.harness)).toEqual(['claude-code'])
    logins[0]?.reply.resolve({ sessionId: 'ses_login' as SessionId })
    await pending
    expect(signIn.state).toBe('signing-in')
    expect(signIn.loginSessionId).toBe('ses_login')
    expect(item('claude-code').status).toBe('needs-sign-in')

    machine.patchAgent('claude-code', { login: { state: 'in', account: 'person@example.com' } })
    expect(signIn.state).toBe('signed-in')
    expect(signIn.stateLabel).toBe('Signed in as person@example.com')
    expect(item('claude-code').status).toBe('ready')
    signIn.closeLogin()
    expect(signIn.loginSessionId).toBeNull()
  })

  // POD-7814: the login command is the terminal's only process, so a finished
  // sign-in ends the terminal. Its end becomes the sign-in's result, never the
  // terminal's "no longer running … Restart".
  it('ends a clean sign-in with signed in once the machine reports it', async () => {
    const { item, logins, machine, sessions } = setup()
    const signIn = item('claude-code').signIn
    const pending = signIn.signInWithBrowser()
    logins[0]?.reply.resolve({ sessionId: 'ses_login' as SessionId })
    await pending
    expect(signIn.loginEnding).toBeUndefined()

    sessions.exit('ses_login', 0)
    expect(signIn.loginEnding).toEqual({
      kind: 'checking',
      title: 'Checking the sign-in…',
      detail: 'The sign-in finished. Waiting for Build box to report Claude Code as signed in.',
    })
    expect(signIn.state).toBe('signing-in')
    expect(signIn.stateLabel).toBe('Checking the sign-in…')

    machine.patchAgent('claude-code', { login: { state: 'in', account: 'person@example.com' } })
    expect(signIn.loginEnding).toEqual({
      kind: 'signed-in',
      title: 'Claude Code is signed in',
      detail: 'Signed in as person@example.com on Build box.',
    })
    expect(signIn.state).toBe('signed-in')
    expect(item('claude-code').status).toBe('ready')
    signIn.closeLogin()
    expect(signIn.loginEnding).toBeUndefined()
  })

  it('ends a sign-in that stopped early as not finished, and Try again opens a new one', async () => {
    const { item, logins, sessions } = setup()
    const signIn = item('claude-code').signIn
    const first = signIn.signInWithBrowser()
    logins[0]?.reply.resolve({ sessionId: 'ses_login' as SessionId })
    await first

    sessions.exit('ses_login', 1)
    expect(signIn.loginEnding).toEqual({
      kind: 'failed',
      title: 'Sign-in didn’t finish',
      detail: 'Claude Code’s sign-in stopped with exit code 1.',
    })
    expect(signIn.state).toBe('signed-out')

    const again = signIn.signInWithBrowser()
    // The ended terminal's result stays up while the new one opens.
    expect(signIn.loginSessionId).toBe('ses_login')
    logins[1]?.reply.resolve({ sessionId: 'ses_login_2' as SessionId })
    await again
    expect(signIn.loginSessionId).toBe('ses_login_2')
    expect(signIn.loginEnding).toBeUndefined()
    expect(signIn.state).toBe('signing-in')
  })

  it('says a cancelled or unstarted sign-in, and keeps an earlier login', async () => {
    const { item, logins, machine, sessions } = setup()
    const signIn = item('claude-code').signIn
    const pending = signIn.signInWithBrowser()
    logins[0]?.reply.resolve({ sessionId: 'ses_login' as SessionId })
    await pending
    sessions.exit('ses_login', 130)
    expect(signIn.loginEnding?.title).toBe('Sign-in was cancelled')
    expect(signIn.loginEnding?.detail).toBe('Claude Code’s sign-in stopped before it finished.')
    machine.patchAgent('claude-code', { login: { state: 'in', account: 'person@example.com' } })
    expect(signIn.loginEnding?.kind).toBe('failed')
    expect(signIn.loginEnding?.detail).toBe(
      'Claude Code’s sign-in stopped before it finished. Claude Code is still signed in as person@example.com.',
    )
    sessions.exit('ses_login', -1)
    expect(signIn.loginEnding?.detail).toContain(
      'Claude Code’s sign-in couldn’t start on Build box.',
    )
  })

  it('ends as finished on a harness whose login the machine cannot read', async () => {
    const { item, logins, machine, sessions } = setup()
    const signIn = item('claude-code').signIn
    const pending = signIn.signInWithBrowser()
    logins[0]?.reply.resolve({ sessionId: 'ses_login' as SessionId })
    await pending
    machine.patchAgent('claude-code', { login: { state: 'unknown' } })
    sessions.exit('ses_login', 0)
    expect(signIn.loginEnding?.kind).toBe('finished')
    expect(signIn.loginEnding?.title).toBe('Sign-in finished')
  })

  it('keeps the terminal when nothing reports how it ended', async () => {
    const machine = new Machine()
    machine.setAgents(mixedAgents())
    const view = new AgentSetupView({
      machine: machine as unknown as MachineModel,
      client: {
        machineQueries: { ask: { query: vi.fn() } },
        harnessInstalls: { action: { mutate: vi.fn() } },
        credentials: {
          login: { mutate: vi.fn(async () => ({ sessionId: 'ses_login' as SessionId })) },
        },
      },
      preferences: {
        credentialDefaults: () => ({}),
        saveCredentialDefaults: () => {},
        savedCredentials: () => [],
      },
      origin: { kind: 'settings' },
    })
    const signIn = view.itemFor('claude-code')?.signIn
    await signIn?.signInWithBrowser()
    expect(signIn?.loginSessionId).toBe('ses_login')
    expect(signIn?.loginEnding).toBeUndefined()
  })

  it('keeps the person signed out with the error when sign-in cannot open', async () => {
    const { item, logins } = setup()
    const signIn = item('claude-code').signIn
    const pending = signIn.signInWithBrowser()
    logins[0]?.reply.reject(new Error('Machine login is not available on this server.'))
    await pending
    expect(signIn.state).toBe('signed-out')
    expect(signIn.error).toBe('Machine login is not available on this server.')
  })

  it('saves a credential as the person’s default for every session of that harness', async () => {
    const { item, saves } = setup({
      saved: { 'claude-code': [{ id: 'cred_work', label: 'Work key' }] },
    })
    const signIn = item('claude-code').signIn
    const saved = signIn.choices.find((choice) => choice.kind === 'saved')
    expect(saved?.available).toBe(true)
    expect(saved?.detail).toBe(
      'Every Claude Code session you start uses it, on any machine, not only Build box.',
    )
    await signIn.useSavedCredential('cred_work')
    // The other harness's default is kept.
    expect(saves).toEqual([{ grok: 'cred_other', 'claude-code': 'cred_work' }])
    expect(signIn.state).toBe('saved-credential')
    expect(signIn.stateLabel).toBe('Uses Work key')
    expect(item('claude-code').status).toBe('ready')
  })

  it('offers no saved credential when there is none, and ignores an unknown id', async () => {
    const { item, saves } = setup()
    const signIn = item('claude-code').signIn
    expect(signIn.choices.find((choice) => choice.kind === 'saved')?.available).toBe(false)
    await signIn.useSavedCredential('cred_missing')
    expect(saves).toEqual([])
  })

  it('later changes nothing and leaves the harness in needs sign-in', () => {
    const { item, saves, logins, actions } = setup()
    const signIn = item('claude-code').signIn
    signIn.chooseLater()
    expect(signIn.state).toBe('later')
    expect(signIn.stateLabel).toBe('Sessions ask you to sign in when they start')
    expect(item('claude-code').status).toBe('needs-sign-in')
    expect(item('claude-code').readyToStart).toBe(true)
    expect(saves).toEqual([])
    expect(logins).toEqual([])
    expect(actions).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Hand-back
// ---------------------------------------------------------------------------

describe('agent setup hand-back', () => {
  it('ticks the focused harness and hands it back once installed and signed in', async () => {
    const onStart = vi.fn()
    const { view, actions, machine } = setup({
      origin: { kind: 'menu', onStart },
      focus: 'cursor',
    })
    expect(view.selectedKinds).toEqual(['cursor'])
    expect(actions).toEqual([])
    expect(view.primary).toEqual({ kind: 'start', label: 'Start Cursor', enabled: false })
    view.start()
    expect(onStart).not.toHaveBeenCalled()

    view.installSelected()
    actions[0]?.reply.resolve(ok())
    machine.patchAgent('cursor', managed('cursor', 'out'))
    await settle()
    expect(view.canStart).toBe(false)
    machine.patchAgent('cursor', { login: { state: 'in' } })
    expect(view.canStart).toBe(true)
    expect(view.primary).toEqual({ kind: 'start', label: 'Start Cursor', enabled: true })
    view.start()
    expect(onStart).toHaveBeenCalledWith('cursor')
  })

  it('hands back a signed-out harness once the person chooses later', () => {
    const onStart = vi.fn()
    const { view, item } = setup({ origin: { kind: 'onboarding', onStart }, focus: 'claude-code' })
    expect(view.canStart).toBe(false)
    item('claude-code').signIn.chooseLater()
    expect(view.canStart).toBe(true)
    view.start()
    expect(onStart).toHaveBeenCalledWith('claude-code')
  })

  it('opened from settings, its primary action is Done and it starts nothing', () => {
    const onStart = vi.fn()
    const { view } = setup({ origin: { kind: 'settings', onStart }, focus: 'codex' })
    expect(view.primary).toEqual({ kind: 'done', label: 'Done' })
    expect(view.canStart).toBe(false)
    view.start()
    expect(onStart).not.toHaveBeenCalled()
  })

  it('without a focus harness a menu opening ends with Done', () => {
    const { view } = setup({ origin: { kind: 'menu', onStart: vi.fn() } })
    expect(view.primary).toEqual({ kind: 'done', label: 'Done' })
  })

  it('opened with no focus, the first harness the person installs becomes the one to start', () => {
    const onStart = vi.fn()
    const { view } = setup({ origin: { kind: 'menu', onStart } })
    view.toggle('cursor')
    view.installSelected()
    expect(view.focus).toBe('cursor')
    expect(view.primary).toEqual({ kind: 'start', label: 'Start Cursor', enabled: false })
  })

  it('a single install from the harness page also sets the focus when none is set', () => {
    const { view, item } = setup({ origin: { kind: 'menu', onStart: vi.fn() } })
    item('cursor').install()
    expect(view.focus).toBe('cursor')
  })

  it('setFocus retargets the hand-back to another harness', () => {
    const { view } = setup({ origin: { kind: 'menu', onStart: vi.fn() }, focus: 'cursor' })
    view.setFocus('claude-code')
    expect(view.primary.label).toBe('Start Claude Code')
    view.setFocus(undefined)
    expect(view.primary).toEqual({ kind: 'done', label: 'Done' })
  })

  it('closing drops the opening’s answers, sign-in and selection', async () => {
    const { view, item, logins } = setup({
      origin: { kind: 'menu', onStart: vi.fn() },
      focus: 'cursor',
    })
    const pending = item('claude-code').signIn.signInWithBrowser()
    view.close()
    logins[0]?.reply.resolve({ sessionId: 'ses_late' as SessionId })
    await pending
    expect(item('claude-code').signIn.loginSessionId).toBeNull()
    expect(view.selectedKinds).toEqual([])
  })
})
