import { asSessionId } from '@podium/model'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@/components/ui/dialog'

// The real panel opens a terminal against the live store; this dialog's contract
// is about what happens AROUND it, so a marker stands in for the whole thing.
vi.mock('@/features/terminal/AgentPanelBoundary', () => ({
  AgentPanelBoundary: () => <div data-testid="agent-panel" />,
}))

const { SetupLoginTerminalDialog } = await import('./SetupLoginTerminalDialog')

afterEach(cleanup)

/**
 * The surfaces a native login actually finishes through — BrowserOpenOverlay's
 * pending-login card and the sonner toaster — are body children OUTSIDE this
 * dialog's portal. Base UI's modal mode marks every such sibling `inert` (or
 * `aria-hidden` where `inert` is unsupported), which no z-index can outrank.
 */
function outsideSurface(): HTMLElement {
  const node = document.createElement('div')
  node.dataset.testid = 'outside-surface'
  document.body.append(node)
  return node
}

function blocked(node: HTMLElement): boolean {
  return node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true'
}

describe('SetupLoginTerminalDialog', () => {
  it('leaves the browser-open surfaces interactive while the login terminal is open', () => {
    const outside = outsideSurface()
    render(<SetupLoginTerminalDialog sessionId={asSessionId('login-1')} onClose={() => {}} />)
    expect(blocked(outside)).toBe(false)
  })

  // POD-7814: once the login command ends, the terminal's dead-shell pane ("no longer
  // running … Restart") is never the next step; the sign-in's result is.
  it('shows the terminal while the sign-in runs', () => {
    render(<SetupLoginTerminalDialog sessionId={asSessionId('login-1')} onClose={() => {}} />)
    expect(screen.getByTestId('agent-panel')).toBeTruthy()
    expect(screen.getByText('Finish agent sign-in')).toBeTruthy()
  })

  it('replaces the ended terminal with the signed-in result and a Done button', () => {
    const onClose = vi.fn()
    render(
      <SetupLoginTerminalDialog
        sessionId={asSessionId('login-1')}
        onClose={onClose}
        ending={{
          kind: 'signed-in',
          title: 'Codex is signed in',
          detail: 'Signed in as person@example.com on Build box.',
        }}
        onTryAgain={() => {}}
      />,
    )
    expect(screen.queryByTestId('agent-panel')).toBeNull()
    expect(screen.getByText('Codex is signed in')).toBeTruthy()
    expect(screen.getByText('Signed in as person@example.com on Build box.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /restart/i })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('says a sign-in that stopped early did not finish and offers Try again', () => {
    const onTryAgain = vi.fn()
    const { rerender } = render(
      <SetupLoginTerminalDialog
        sessionId={asSessionId('login-1')}
        onClose={() => {}}
        ending={{
          kind: 'failed',
          title: 'Sign-in didn’t finish',
          detail: 'Codex’s sign-in stopped with exit code 1.',
        }}
        onTryAgain={onTryAgain}
      />,
    )
    expect(screen.queryByTestId('agent-panel')).toBeNull()
    expect(screen.getByText('Sign-in didn’t finish')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /restart/i })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onTryAgain).toHaveBeenCalledTimes(1)

    rerender(
      <SetupLoginTerminalDialog
        sessionId={asSessionId('login-1')}
        onClose={() => {}}
        ending={{ kind: 'failed', title: 'Sign-in didn’t finish', detail: 'x' }}
        retrying
        error="No online machine of yours can run codex login"
        onTryAgain={onTryAgain}
      />,
    )
    const opening = screen.getByRole('button', { name: 'Opening sign-in…' }) as HTMLButtonElement
    expect(opening.disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toBe(
      'No online machine of yours can run codex login',
    )
  })

  it('offers Close and Try again while the machine has not confirmed the sign-in', () => {
    render(
      <SetupLoginTerminalDialog
        sessionId={asSessionId('login-1')}
        onClose={() => {}}
        ending={{ kind: 'checking', title: 'Checking the sign-in…', detail: 'x' }}
        onTryAgain={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /restart/i })).toBeNull()
  })

  // POSITIVE CONTROL. Without this the assertion above passes just as happily
  // against a rig that never marks anything — which is the failure mode that let
  // the modal login dialog ship. Same primitives, default modality, and the
  // outside surface must go inert.
  it('is marked inert by the same primitives at their default modality', () => {
    const outside = outsideSurface()
    function ModalPeer(): JSX.Element {
      return (
        <Dialog open>
          <DialogContent>peer</DialogContent>
        </Dialog>
      )
    }
    render(<ModalPeer />)
    expect(blocked(outside)).toBe(true)
  })
})
