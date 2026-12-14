// @vitest-environment happy-dom

import type { SessionCallbacks, SocketHub } from '@podium/client-core/socket-transport'
import { asSessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { composerInputReady, mountSession } from './session-mount'
import { clearTerminalDiagnostics, terminalDiagnosticsSnapshot } from './terminal-diagnostics'

// happy-dom has no ResizeObserver; DomViewportSource needs one to construct.
function withResizeObserver(): void {
  if (!('ResizeObserver' in globalThis)) {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  }
}

/** Fake hub that exposes the attach + frame callbacks mountSession registers. */
function fakeHub(): {
  hub: SocketHub
  attached: () => void
  frame: (bytes: Uint8Array) => void
} {
  let cbs: SessionCallbacks = {}
  const connection = {
    sendResize: () => {},
    sendInput: () => {},
    requestControl: () => {},
    // POD-3239 B4: the one ask. Inert here — these suites are about frames,
    // readiness and the colour-scheme report, not about sizing.
    sendViewportRequest: () => {},
    redraw: () => {},
    state: () => ({
      role: 'detached',
      cols: 80,
      rows: 24,
      epoch: 0,
      connected: true,
      outputSeen: true,
    }),
  }
  const hub = {
    attach: (_id: string, cb: SessionCallbacks = {}) => {
      cbs = cb
      return connection
    },
    detach: () => {},
  } as unknown as SocketHub
  return {
    hub,
    attached: () => cbs.onAttached?.(),
    frame: (bytes: Uint8Array) => cbs.onFrame?.(bytes),
  }
}

describe('session-mount onReady', () => {
  it('fires once when the session attaches, before any output frame', () => {
    withResizeObserver()
    const { hub, attached } = fakeHub()
    const onReady = vi.fn()
    const mounted = mountSession(document.createElement('div'), {
      hub,
      sessionId: asSessionId('s1'),
      onReady,
    })

    expect(onReady).not.toHaveBeenCalled()
    attached() // server confirms the PTY is bound — usable even with an empty buffer
    expect(onReady).toHaveBeenCalledTimes(1)
    attached() // re-attach (reconnect) does not re-fire
    expect(onReady).toHaveBeenCalledTimes(1)

    mounted.dispose()
  })

  it('still fires on a non-empty frame even if onAttached was missed', () => {
    withResizeObserver()
    const { hub, frame } = fakeHub()
    const onReady = vi.fn()
    const mounted = mountSession(document.createElement('div'), {
      hub,
      sessionId: asSessionId('s1'),
      onReady,
    })

    frame(new Uint8Array()) // empty replay is not "ready"
    expect(onReady).not.toHaveBeenCalled()
    frame(new TextEncoder().encode('hello'))
    expect(onReady).toHaveBeenCalledTimes(1)

    mounted.dispose()
  })

  it('fires via the timeout backstop when the session never attaches or emits', () => {
    vi.useFakeTimers()
    try {
      withResizeObserver()
      const { hub } = fakeHub()
      const onReady = vi.fn()
      const mounted = mountSession(document.createElement('div'), {
        hub,
        sessionId: asSessionId('s1'),
        onReady,
        readyTimeoutMs: 2000,
      })

      expect(onReady).not.toHaveBeenCalled()
      vi.advanceTimersByTime(2000)
      expect(onReady).toHaveBeenCalledTimes(1)

      mounted.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not double-fire: a real attach cancels the timeout backstop', () => {
    vi.useFakeTimers()
    try {
      withResizeObserver()
      const { hub, attached } = fakeHub()
      const onReady = vi.fn()
      const mounted = mountSession(document.createElement('div'), {
        hub,
        sessionId: asSessionId('s1'),
        onReady,
        readyTimeoutMs: 2000,
      })

      attached()
      vi.advanceTimersByTime(5000)
      expect(onReady).toHaveBeenCalledTimes(1)

      mounted.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ready terminal diagnostics', () => {
  it.each([
    ['healthy', 'ready:checked', 1],
    ['no frame', 'anomaly:no-frame-after-ready', 1],
    ['removed input', 'anomaly:missing-input', 0],
  ] as const)('distinguishes %s without capturing terminal content', (condition, event, inputs) => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    clearTerminalDiagnostics()
    withResizeObserver()
    const host = document.createElement('div')
    document.body.append(host)
    const { hub, attached, frame } = fakeHub()
    const mounted = mountSession(host, {
      hub,
      sessionId: asSessionId('ready-check'),
      crop: 'scroll',
    })
    try {
      attached()
      if (condition !== 'no frame') frame(new TextEncoder().encode('private terminal text'))
      if (condition === 'removed input')
        host.querySelector('textarea.xterm-helper-textarea')?.remove()
      vi.advanceTimersByTime(5_500)
      const check = terminalDiagnosticsSnapshot(asSessionId('ready-check')).find(
        (entry) => entry.event === event,
      )
      expect(check).toMatchObject({
        data: {
          source: 'attach',
          firstFrameSeen: condition !== 'no frame',
          frameCount: condition === 'no frame' ? 0 : 1,
          view: { input: { count: inputs }, host: { connected: true } },
        },
      })
      expect(JSON.stringify(check)).not.toContain('private terminal text')
      expect(warn).toHaveBeenCalledTimes(condition === 'healthy' ? 0 : 1)
    } finally {
      mounted.dispose()
      vi.runOnlyPendingTimers()
      host.remove()
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('cancels the observation when an attached pane is disposed', () => {
    vi.useFakeTimers()
    clearTerminalDiagnostics()
    withResizeObserver()
    const { hub, attached } = fakeHub()
    const mounted = mountSession(document.createElement('div'), {
      hub,
      sessionId: asSessionId('disposed-check'),
      crop: 'scroll',
    })
    try {
      attached()
      mounted.dispose()
      vi.advanceTimersByTime(6_000)
      expect(
        terminalDiagnosticsSnapshot(asSessionId('disposed-check')).some(
          (entry) => entry.event === 'ready:checked' || entry.event.startsWith('anomaly:'),
        ),
      ).toBe(false)
    } finally {
      mounted.dispose()
      vi.useRealTimers()
    }
  })
})

describe('composerInputReady', () => {
  const view = (paste: boolean, screen: string) => ({
    bracketedPasteMode: () => paste,
    screenText: (_opts?: { dropDim?: boolean }) => screen,
  })

  it('requires both bracketed-paste transport and an empty Codex composer', () => {
    expect(composerInputReady('codex', view(false, '›\n'))).toBe(false)
    expect(composerInputReady('codex', view(true, 'starting MCP servers…\n'))).toBe(false)
    expect(composerInputReady('codex', view(true, '› already typed\n'))).toBe(false)
    expect(composerInputReady('codex', view(true, 'transcript\n  ›\n  gpt-5.6 · /repo\n'))).toBe(
      true,
    )
  })

  it('falls back to no heuristic for harnesses the client build knows no rules for', () => {
    // Unknown kinds (a newer peer may name anything) and declined sections
    // never borrow another harness's rule.
    expect(composerInputReady('some-future-cli', view(true, '›\n'))).toBe(false)
    expect(composerInputReady('grok', view(true, '›\n'))).toBe(false)
    // Claude declares rules but no input-ready heuristic.
    expect(composerInputReady('claude-code', view(true, '›\n'))).toBe(false)
  })
})
