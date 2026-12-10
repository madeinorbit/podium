import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import * as Clipboard from 'expo-clipboard'
import { runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installed, setupFixture } from '../../harness/agent-setup-fixture'
import { AgentSetupPanel } from './AgentSetupPanel'

vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => true) }))
vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: async () => {},
}))
vi.mock('./BottomSheet', () => ({
  BottomSheet: ({
    visible,
    head,
    children,
    footer,
    onClose,
    mode,
  }: {
    visible: boolean
    head: React.ReactNode
    children: React.ReactNode
    footer: React.ReactNode
    onClose: () => void
    mode: string
  }) => (
    <div data-mode={mode}>
      {visible ? (
        <>
          {head}
          {children}
          {footer}
        </>
      ) : (
        <button type="button" onClick={onClose}>
          Finish dismissal
        </button>
      )}
    </div>
  ),
}))
afterEach(cleanup)

function mount(options: Parameters<typeof setupFixture>[0] = {}) {
  const fixture = setupFixture(options)
  const onClose = vi.fn()
  render(<AgentSetupPanel view={fixture.view} onClose={onClose} />)
  return { ...fixture, onClose }
}

describe('phone agent setup', () => {
  it('keeps the platform reason and copies a command separately from opening details', async () => {
    const command = 'curl -fsSL https://x.ai/cli/install.sh | bash'
    const fixture = setupFixture({
      agents: [
        {
          kind: 'grok',
          installed: false,
          login: { state: 'unknown' },
          management: {
            installable: false,
            reasonCode: 'platform-unsupported',
            manualInstall: command,
            manualInstallKind: 'command',
          },
        },
      ],
    })
    runInAction(() => {
      fixture.machine.inventory = {
        os: 'linux',
        arch: 'arm64',
        tools: [],
        agents: fixture.machine.inventory?.agents ?? [],
      }
    })
    render(<AgentSetupPanel view={fixture.view} onClose={() => {}} />)
    expect(screen.getByText('Podium can’t install Grok on Linux arm64 yet.')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy Grok install command' }))
    })
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(command)
    expect(fixture.view.detail).toBeUndefined()
    expect(document.querySelector('button button')).toBeNull()
    expect(screen.getByText('Install it yourself. Podium notices it within a minute.')).toBeTruthy()
  })
  it('groups unknown sign-in as Installed and becomes Ready when a login is reported', () => {
    const { machine, view } = mount({
      agents: [installed('cursor', 'unknown'), installed('claude-code')],
    })
    expect(screen.getByRole('heading', { name: 'Installed' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cursor, installed' }).textContent).toContain(
      'Podium can’t see whether you’re signed in to Cursor; the first session asks if needed.',
    )
    expect(view.summary).toContain('1 ready · 1 installed')
    act(() => machine.patch('cursor', { login: { state: 'in' } }))
    expect(screen.queryByRole('heading', { name: 'Installed' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cursor, ready' })).toBeTruthy()
    expect(view.summary).toContain('2 ready')
  })

  it('shows safe install copy and next steps on the row and sheet instead of adapter diagnostics', () => {
    const diagnostic = 'releases and updater not yet measured for a Podium-managed install'
    mount({
      agents: [
        {
          kind: 'antigravity',
          installed: false,
          login: { state: 'unknown' },
          management: {
            installable: false,
            reasonCode: 'managed-install-unsupported',
            reason: diagnostic,
            manualInstall: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
          },
        },
      ],
    })
    expect(screen.getByText('Podium can’t install Antigravity for you yet.')).toBeTruthy()
    expect(screen.getByText('Install it yourself. Podium notices it within a minute.')).toBeTruthy()
    expect(document.body.textContent).not.toContain(diagnostic)
    fireEvent.click(screen.getByRole('button', { name: 'Antigravity, details' }))
    expect(document.body.textContent).not.toContain(diagnostic)
    expect(screen.getByText(/Podium can’t install Antigravity for you yet/)).toBeTruthy()
  })

  it('shows the shared groups, round selections, and one explicit bulk install', () => {
    const { actions } = mount()
    for (const title of [
      'Installing',
      'Ready',
      'Needs sign-in',
      'Not installed',
      'Can’t install here',
    ])
      expect(screen.getByRole('heading', { name: title })).toBeTruthy()
    expect(actions).toEqual([])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Install Codex' }))
    expect(
      screen.getByRole('checkbox', { name: 'Install Codex' }).getAttribute('aria-checked'),
    ).toBe('true')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Install Grok' }))
    fireEvent.click(screen.getByRole('button', { name: 'Install 2 agents' }))
    expect(actions.map(({ harness, action }) => [harness, action])).toEqual([
      ['codex', 'install'],
      ['grok', 'install'],
    ])
    expect(screen.getAllByRole('progressbar')).toHaveLength(3)
    expect(screen.queryByRole('button', { name: 'Install 2 agents' })).toBeNull()
  })
  it('uses the shared install step, becomes indeterminate for a new file, and cancels explicitly', async () => {
    const { machine, actions } = mount()
    expect(
      screen
        .getByRole('progressbar', { name: 'Downloading · 31 of 50 MB · 62%' })
        .getAttribute('aria-valuenow'),
    ).toBe('62')
    expect(screen.getAllByText('Downloading · 31 of 50 MB · 62%')).toHaveLength(1)
    expect(screen.queryByText('Installing 1.14.2…')).toBeNull()
    act(() =>
      machine.patch('opencode', {
        install: {
          managed: {
            paused: false,
            installing: { progress: { phase: 'download', receivedBytes: 10, totalBytes: 100 } },
          },
        },
      }),
    )
    expect(
      screen.getByRole('progressbar', { name: 'Downloading' }).getAttribute('aria-valuenow'),
    ).toBeNull()
    act(() =>
      machine.patch('opencode', {
        install: { managed: { paused: false, installing: { progress: { phase: 'verify' } } } },
      }),
    )
    expect(
      screen
        .getByRole('progressbar', { name: 'Checking the download' })
        .getAttribute('aria-valuenow'),
    ).toBeNull()
    expect(actions).toEqual([])
    // The person's install is a machine command: its record takes the cancel (POD-8074).
    await act(async () => {
      await machine.commands.transport.sync.submit.mutate({
        mutationId: 'mut_fixture' as never,
        command: 'effects.create',
        version: 1,
        input: {
          id: 'eff_opencode',
          kind: 'harness.install',
          target: { kind: 'machine', id: machine.id },
          input: { harness: 'opencode' },
        },
      })
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel install OpenCode' }))
    await act(async () => {})
    expect(machine.commands.cancels).toEqual(['eff_opencode'])
  })
  it('offers no cancel for an install this person did not ask for', () => {
    const fixture = setupFixture()
    fixture.machine.patch('opencode', { install: { managed: { paused: false, installing: {} } } })
    render(<AgentSetupPanel view={fixture.view} onClose={() => {}} />)
    expect(screen.getAllByRole('progressbar')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Cancel install OpenCode' })).toBeNull()
  })
  it('shows checking before inventory, and queues an install for an offline machine', async () => {
    const { view, machine, actions } = setupFixture()
    runInAction(() => {
      machine.inventory = undefined
    })
    const ui = render(<AgentSetupPanel view={view} onClose={() => {}} />)
    expect(screen.getByText('Checking agents…')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Not installed' })).toBeNull()
    ui.unmount()
    const offline = setupFixture()
    runInAction(() => {
      offline.machine.online = false
    })
    render(<AgentSetupPanel view={offline.view} onClose={() => {}} />)
    expect(
      screen.getByRole('checkbox', { name: 'Install Codex' }).getAttribute('aria-disabled'),
    ).not.toBe('true')
    expect(actions).toEqual([])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Install Codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'Install Codex' }))
    await act(async () => {})
    expect(offline.actions.map((ask) => ask.action)).toEqual(['install'])
    expect(screen.getAllByText(/Waiting for the machine/).length).toBeGreaterThan(0)
  })
  it('moves failures into Didn’t install and lets the person retry', async () => {
    const { actions } = mount()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Install Codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'Install Codex' }))
    await act(async () => actions[0]!.resolve({ ok: false, error: 'No space left' }))
    expect(screen.getByRole('heading', { name: 'Didn’t install' })).toBeTruthy()
    expect(screen.getByText('No space left')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again Codex' }))
    expect(actions.at(-1)?.action).toBe('install')
  })
  it('preserves every detail action and asks before removing a copy or home', async () => {
    const { view, actions } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code, ready' }))
    expect(view.detail?.item.kind).toBe('claude-code')
    expect(
      (screen.getByRole('switch', { name: 'Pause updates' }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy my settings into Podium’s' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Podium’s copy' }))
    expect(actions).toEqual([])
    expect(view.detail?.confirmingRemove).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(actions).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Podium home…' }))
    await act(async () =>
      actions[0]!.resolve({
        ok: true,
        homeExists: true,
        conversations: [{ id: 'conversation', title: 'Upload fix' }],
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete Podium home' }))
    expect(actions).toHaveLength(1)
    expect(screen.getByRole('alert').textContent).toContain('Upload fix')
    const confirm = screen.getByRole('heading', { name: 'Confirm removal' }).parentElement!
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete Podium home' }))
    expect(actions.at(-1)?.action).toBe('remove-home')
  })
  it('offers browser, saved credential and later, and hands back the chosen harness', async () => {
    const onStart = vi.fn()
    const { view, logins, machine, saves } = mount({ origin: { kind: 'menu', onStart } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in Pi' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with your browser' }))
    await act(async () => logins[0]!.resolve({ sessionId: 'login-session' as never }))
    expect(view.itemFor('pi')?.signIn.loginSessionId).toBe('login-session')
    fireEvent.click(screen.getByRole('button', { name: 'Use a saved credential' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Work key' })))
    expect(saves).toEqual([{ pi: 'saved-key' }])
    // A fixture's preference writer does not publish a feed: demonstrate the
    // machine report and the alternative Later choice independently.
    act(() => machine.patch('pi', installed('pi', 'out')))
    fireEvent.click(screen.getByRole('button', { name: 'Later' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start Pi' }))
    expect(onStart).toHaveBeenCalledWith('pi')
  })
  it('retargets handback after installing an agent and leaves Settings with Done', async () => {
    const onStart = vi.fn()
    const { machine, actions, onClose } = mount({ origin: { kind: 'menu', onStart } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Install Codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'Install Codex' }))
    await act(async () => {
      actions[0]!.resolve({ ok: true })
      machine.patch('codex', installed('codex'))
    })
    fireEvent.click(screen.getByRole('button', { name: 'Start Codex' }))
    expect(onStart).toHaveBeenCalledWith('codex')
    fireEvent.click(screen.getByRole('button', { name: 'Finish dismissal' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
