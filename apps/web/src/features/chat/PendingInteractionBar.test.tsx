import '@/test-support/mock-core-store-handle'
import type { PendingInteractionWire } from '@podium/protocol'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenTerminalContext } from './open-terminal'
import { PendingInteractionBar } from './PendingInteractionBar'

// ---------------------------------------------------------------------------
// THE BLOCKED-SESSION BAR (POD-2414). §4 promises a blocking ask renders where
// a person is, and answering it from any surface resolves it everywhere. These
// tests hold the two halves the shell owns: it draws only while an ask is open,
// and pressing a button submits the viewmodel's TYPED answer as a
// `session.answer` record (POD-6415) rather than a shape this file invented.
// ---------------------------------------------------------------------------

const answer = vi.fn(async (_sessionId: string, _answer: unknown) => ({ ok: true }))
const rows: PendingInteractionWire[] = []

vi.mock('@/app/store', () => ({
  readFixture: (select: (state: unknown) => unknown) => select({ pendingInteractions: rows }),
}))
// The answer and its wait on the record (`answer-session.ts`) are the hook's;
// this file pins what the bar hands it.
vi.mock('./answer-session', () => ({ useAnswerSession: () => answer }))
// The cards come from the viewmodel the pool's notice view runs; the fixture
// pool declares no notice view, so the rows go through that viewmodel here.
vi.mock('./use-pool-notices', async () => {
  const { pendingInteractionCards } = await import('@podium/client-core/values')
  return {
    usePoolInteractionCards: (id: string) =>
      pendingInteractionCards(rows as never, id).filter((card) => card.surface === 'aggregate'),
  }
})

const login = (id: string): PendingInteractionWire =>
  ({
    id,
    sessionId: 'ses_1',
    kind: 'login',
    payload: { v: 1, provider: 'anthropic', reason: 'auth-expired' },
    askedAt: '2026-08-20T00:00:00.000Z',
    source: 'protocol',
    answerable: 'keystroke-emulated',
    status: 'asked',
    fingerprint: 'fp',
  }) as unknown as PendingInteractionWire

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  rows.length = 0
  answer.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const render = () => act(() => root.render(<PendingInteractionBar sessionId={'ses_1' as never} />))

describe('PendingInteractionBar', () => {
  it('draws nothing while no ask is open', () => {
    render()
    expect(container.textContent).toBe('')
  })

  it('renders a session-blocking ask a session has no other surface for', () => {
    rows.push(login('ixn_1'))
    render()
    expect(container.textContent).toContain('Sign-in needed')
    expect(container.textContent).toContain('anthropic')
    expect(container.querySelector('[data-testid="pending-interaction"]')).not.toBeNull()
  })

  it('submits the TYPED answer the viewmodel decided, never a string this file built', () => {
    rows.push(login('ixn_1'))
    render()
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="pending-interaction-action-completed"]',
    )
    act(() => {
      button?.click()
    })
    expect(answer).toHaveBeenCalledWith('ses_1', {
      via: 'interaction',
      interactionId: 'ixn_1',
      answer: { kind: 'login', outcome: 'completed' },
    })
  })

  it('keeps a failed decision with its request and lets the user retry it', async () => {
    const confirmation = {
      ...login('codex-test:0'),
      kind: 'elicitation',
      answerable: 'structured',
      payload: {
        v: 1,
        message: 'Allow access to the project folder?',
        serverName: 'files',
        requestedSchema: { type: 'object', properties: {} },
      },
    } as const
    rows.push(confirmation, login('other'))
    let refuse!: () => void
    answer.mockImplementationOnce(
      () =>
        new Promise<{ ok: boolean; reason?: string }>((resolve) => {
          refuse = () => resolve({ ok: false, reason: 'Connection interrupted.' })
        }),
    )
    render()
    const button = (action: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-testid="pending-interaction-action-${action}"]`,
      )
    act(() => button('decline')?.click())
    expect(button('decline')?.getAttribute('aria-busy')).toBe('true')
    expect(button('accept')?.disabled).toBe(true)
    expect(button('completed')?.disabled).toBe(false)
    act(() => button('accept')?.click())
    expect(answer).toHaveBeenCalledExactlyOnceWith('ses_1', {
      via: 'interaction',
      interactionId: 'codex-test:0',
      answer: { kind: 'elicitation', action: 'decline' },
    })
    await act(async () => refuse())
    expect(button('decline')?.disabled).toBe(false)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Connection interrupted.')
    await act(async () => button('decline')?.click())
    expect(answer).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('a plan in a terminal: readable, no verdict to press, and the way to the terminal', () => {
    rows.push({
      ...login('ixn_plan'),
      kind: 'plan-approval',
      payload: { v: 1, plan: '1. Add a.txt', autoAcceptOffered: false },
    } as never)
    const open = vi.fn()
    const button = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="pending-interaction-open-terminal"]',
      )
    render()
    expect(container.textContent).toContain('1. Add a.txt')
    expect(container.textContent).toContain('Answer it in the terminal')
    expect(container.querySelector('[data-testid^="pending-interaction-action-"]')).toBeNull()
    // Where no terminal can be shown the card only names it.
    expect(button()).toBeNull()
    act(() =>
      root.render(
        <OpenTerminalContext.Provider value={open}>
          <PendingInteractionBar sessionId={'ses_1' as never} />
        </OpenTerminalContext.Provider>,
      ),
    )
    act(() => button()!.click())
    expect(open).toHaveBeenCalledTimes(1)
    expect(answer).not.toHaveBeenCalled()
  })

  it('ignores another session’s ask', () => {
    rows.push({ ...login('ixn_other'), sessionId: 'ses_2' } as PendingInteractionWire)
    render()
    expect(container.textContent).toBe('')
  })

  it('leaves a readable question to the transcript’s own card', () => {
    // The generic bar must not draw a second, worse copy of the AskUserQuestion
    // card that is already in the feed.
    rows.push({
      ...login('ixn_q'),
      kind: 'question',
      payload: {
        v: 1,
        questions: [
          {
            question: 'Which database?',
            multiSelect: false,
            previewLayout: false,
            options: [{ label: 'Postgres' }],
          },
        ],
      },
    } as unknown as PendingInteractionWire)
    render()
    expect(container.textContent).toBe('')
  })
})
