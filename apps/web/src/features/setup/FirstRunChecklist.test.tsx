// @vitest-environment happy-dom
import {
  legacyServerCapabilities,
  ServerCapabilitiesContext,
} from '@podium/client-core/react/server-capabilities'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ChecklistMachine, checklistState } from './first-run-checklist'
import type { FirstRunFacts } from './first-run-facts'

/**
 * THE EMPTY WORKSPACE'S CHECKLIST (POD-8556), driven through its one facts
 * hook: a stranger made a hosted workspace and has nothing in it yet.
 */
const world = vi.hoisted(() => ({
  facts: null as unknown as FirstRunFacts,
  mint: vi.fn(),
  info: vi.fn(),
  setView: vi.fn(),
  setSettingsTab: vi.fn(),
}))

vi.mock('./first-run-facts', () => ({ useFirstRunFacts: () => world.facts }))
vi.mock('@/features/settings/readers', () => ({
  useSettingsCatalog: () => ({ repos: [], machines: [] }),
}))
vi.mock('@/features/settings/stable-access', () => ({
  useSettingsClient: () => ({
    trpc: {
      machines: { pairingCode: { mutate: world.mint } },
      setup: { info: { query: world.info } },
    },
    setView: world.setView,
    setSettingsTab: world.setSettingsTab,
  }),
}))
vi.mock('@/lib/use-harness-descriptors', () => ({ useHarnessDescriptors: () => ({ served: [] }) }))

import { FirstRunChecklistGate } from './FirstRunChecklist'

const HOSTED = {
  ...legacyServerCapabilities,
  hosted: true,
  setupRoutes: false,
  serverUpdates: false,
  serverTransfer: false,
}
const JOIN = 'sh -c \'…\' sh "https://get.example/install.sh" --managed --join pod1.abc'
const laptop = {
  id: 'machine-laptop',
  name: 'laptop',
  // A machine that runs agents: the daemon is assigned (not a server-only host).
  serviceAssignment: { server: false, agentExecution: true },
  online: true,
  inventory: { agents: [{ kind: 'claude-code', installed: true }] },
} as unknown as ChecklistMachine

function facts(
  patch: Partial<Omit<FirstRunFacts, 'state'>> & {
    machines?: ChecklistMachine[]
    sessionStarted?: boolean
    invited?: boolean
  } = {},
): FirstRunFacts {
  const { machines = [], sessionStarted = false, invited = false, ...rest } = patch
  return {
    state: checklistState({ machines, sessionStarted, invited }),
    creator: true,
    hosted: true,
    setupRoutes: false,
    dismissalReady: true,
    dismissed: false,
    setDismissed: vi.fn(),
    ...rest,
  }
}

// A fresh element each render: the gate is a memoised observer, and these
// facts come from a plain mock rather than observables.
function Deck(): ReactNode {
  return (
    <ServerCapabilitiesContext.Provider value={HOSTED}>
      <FirstRunChecklistGate composer={<div data-testid="composer" />} />
    </ServerCapabilitiesContext.Provider>
  )
}
const step = (n: number) =>
  screen.getByTestId('first-run-checklist').querySelector(`[data-step="${n}"]`) as HTMLElement

beforeEach(() => {
  world.facts = facts()
  world.mint.mockReset().mockResolvedValue({ code: 'pod1-code', joinCommand: JOIN })
  world.info.mockReset()
  world.setView.mockReset()
  world.setSettingsTab.mockReset()
})
afterEach(cleanup)

describe('an empty hosted workspace', () => {
  it('opens on the checklist with the join command ready to copy', async () => {
    render(<Deck />)
    expect(screen.queryByTestId('composer')).toBeNull()
    expect(screen.getByTestId('first-run-progress').textContent).toBe('0 of 3 done')
    expect((await screen.findByTestId('first-run-join-command')).textContent).toBe(JOIN)
    expect(world.mint).toHaveBeenCalledTimes(1)
    // Hosted pairing has no public address to look up and no self-hosted controls.
    expect(world.info).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Open Access' })).toBeNull()
    expect(within(step(2)).getByText('Available once a machine is online.')).toBeTruthy()
    expect(within(step(2)).queryByRole('button', { name: 'Start a session' })).toBeNull()
  })

  it('says Cloud sign-in in the desktop app does not pair the computer', async () => {
    render(<Deck />)
    await screen.findByTestId('first-run-join-command')
    const tab = screen.getByRole('tab', { name: 'Desktop app' })
    fireEvent.click(tab)
    // Hosted sign-in registers no machine (ClientRegistrationNotice skips it):
    // the copy sends the reader to the generated join command instead.
    const link = await screen.findByRole('link', { name: 'Download the desktop app' })
    const panel = link.closest('[role="tabpanel"]') as HTMLElement
    expect(panel.textContent).toContain('Signing in does not pair the computer')
    expect(panel.textContent).toContain('run the command from the macOS or Linux tab')
    expect(panel.textContent).not.toContain('pairs the computer it runs on')
    expect(panel.textContent).not.toMatch(/Windows/)
  })
})

describe('steps tick from live data', () => {
  it('ticks the machine when it comes online and offers its agents', async () => {
    const view = render(<Deck />)
    await screen.findByTestId('first-run-join-command')
    world.facts = facts({ machines: [laptop] })
    view.rerender(<Deck />)
    expect(step(1).dataset.done).toBe('true')
    expect(within(step(1)).getByText('laptop is online.')).toBeTruthy()
    expect(screen.getByTestId('first-run-agents').textContent).toBe('laptop can run Claude Code.')
    expect(screen.getByTestId('first-run-progress').textContent).toBe('1 of 3 done')
    fireEvent.click(screen.getByRole('button', { name: 'Start a session' }))
    expect(screen.getByTestId('composer')).toBeTruthy()
  })

  it('ticks the invitation once one was sent', () => {
    world.facts = facts({ invited: true })
    render(<Deck />)
    expect(step(3).dataset.done).toBe('true')
    expect(within(step(3)).queryByRole('button', { name: 'Open Members' })).toBeNull()
  })

  it('opens Members to invite someone', () => {
    render(<Deck />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Members' }))
    expect(world.setSettingsTab).toHaveBeenCalledWith('members')
    expect(world.setView).toHaveBeenCalledWith('settings')
  })

  it('gives way to the composer once a machine is online and a session started', () => {
    world.facts = facts({ machines: [laptop], sessionStarted: true })
    render(<Deck />)
    expect(screen.getByTestId('composer')).toBeTruthy()
    expect(screen.queryByTestId('first-run-checklist')).toBeNull()
  })
})

describe('putting it away', () => {
  it('hides for this person and the composer takes its place', async () => {
    const setDismissed = vi.fn()
    world.facts = facts({ setDismissed })
    const view = render(<Deck />)
    await screen.findByTestId('first-run-join-command')
    fireEvent.click(screen.getByRole('button', { name: 'Hide checklist' }))
    expect(setDismissed).toHaveBeenCalledWith(true)
    world.facts = facts({ dismissed: true })
    view.rerender(<Deck />)
    expect(screen.getByTestId('composer')).toBeTruthy()
  })

  it('shows nothing of itself before the dismissal row has loaded', () => {
    world.facts = facts({ dismissalReady: false })
    render(<Deck />)
    expect(screen.getByTestId('composer')).toBeTruthy()
    expect(world.mint).not.toHaveBeenCalled()
  })

  it('is not shown to someone who joined the workspace', () => {
    world.facts = facts({ creator: false })
    render(<Deck />)
    expect(screen.getByTestId('composer')).toBeTruthy()
  })
})

it('a failed command can be minted again', async () => {
  world.mint.mockRejectedValueOnce(new Error('Too many codes. Try again in a minute.'))
  render(<Deck />)
  await screen.findByText('Too many codes. Try again in a minute.')
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'New code' }))
  })
  expect((await screen.findByTestId('first-run-join-command')).textContent).toBe(JOIN)
  expect(world.mint).toHaveBeenCalledTimes(2)
})
