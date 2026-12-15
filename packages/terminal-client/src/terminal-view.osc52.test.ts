// @vitest-environment happy-dom
//
// OSC 52 → system clipboard (#24, #31). An in-terminal app's "copy to clipboard"
// (Claude Code's copy action, tmux set-clipboard) emits ESC ] 52 ; Pc ; <base64>
// BEL|ST. xterm.js parses it but ships NO handler, so without ours the agent
// reports "sent N chars via OSC 52" while the payload is silently dropped.
//
// Only focused terminals with recent trusted input may copy. Browsers can still
// reject an asynchronous write; its retry must expire and lose authorization on blur.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeOsc52, TerminalView } from './terminal-view'

const writeText = vi.fn(() => Promise.resolve())
const execCommand = vi.fn(() => true)
const mounted: Array<{ view: TerminalView; el: HTMLElement }> = []

beforeAll(() => {
  if (!('ResizeObserver' in globalThis)) {
    ;(globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
  document.execCommand = execCommand as unknown as typeof document.execCommand
})

beforeEach(() => {
  writeText.mockClear()
  writeText.mockImplementation(() => Promise.resolve())
  execCommand.mockClear()
  execCommand.mockImplementation(() => true)
})

afterEach(() => {
  for (const { view, el } of mounted.splice(0)) {
    view.dispose()
    el.remove()
  }
  vi.restoreAllMocks()
})

const b64 = (s: string): string =>
  btoa(Array.from(new TextEncoder().encode(s), (byte) => String.fromCharCode(byte)).join(''))

/** happy-dom cannot create browser-trusted events; model that flag explicitly. */
function trusted<T extends Event>(event: T): T {
  Object.defineProperty(event, 'isTrusted', { value: true })
  return event
}

function userInput(el: HTMLElement): void {
  el.querySelector('textarea')?.dispatchEvent(
    trusted(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true })),
  )
}

async function writeOsc(view: TerminalView, text: string): Promise<void> {
  await new Promise<void>((resolve) => view.write(`\x1b]52;c;${b64(text)}\x07`, resolve))
}

function notice(): Element | null {
  return document.querySelector('[data-terminal-clipboard-notice]')
}

describe('decodeOsc52', () => {
  it('decodes the clipboard payload', () => {
    expect(decodeOsc52(`c;${b64('hello osc52')}`)).toBe('hello osc52')
  })

  it('decodes multi-byte UTF-8 payloads', () => {
    expect(decodeOsc52(`c;${b64('héllo — ✓')}`)).toBe('héllo — ✓')
  })

  it('accepts any selection target (browser has only THE clipboard)', () => {
    expect(decodeOsc52(`p;${b64('primary')}`)).toBe('primary')
  })

  it('never answers a clipboard READ query', () => {
    expect(decodeOsc52('c;?')).toBeNull()
  })

  it('drops invalid base64 and malformed bodies without throwing', () => {
    expect(decodeOsc52('c;!!not-base64!!')).toBeNull()
    expect(decodeOsc52('no-separator')).toBeNull()
    expect(decodeOsc52('c;')).toBeNull()
  })

  it('drops payloads beyond the size bound', () => {
    expect(decodeOsc52(`c;${'A'.repeat(87_385)}`)).toBeNull()
    expect(decodeOsc52(`c;${b64('a'.repeat(65_537))}`)).toBeNull()
  })

  it('caps decoded UTF-8 bytes at 64 KiB, including multi-byte characters', () => {
    const text = 'é'.repeat(32_768)
    expect(decodeOsc52(`c;${b64(text)}`)).toBe(text)
    expect(decodeOsc52(`c;${b64(`${text}a`)}`)).toBeNull()
  })
})

function mountView(opts: { recentInput?: boolean } = {}): { view: TerminalView; el: HTMLElement } {
  const view = new TerminalView({ cols: 40, rows: 10 })
  const el = document.createElement('div')
  document.body.appendChild(el)
  view.mount(el)
  mounted.push({ view, el })
  view.focus()
  if (opts.recentInput !== false) userInput(el)
  return { view, el }
}

/** The copy chord as xterm's custom key handler sees it (keydown on the pane). */
function pressCopyChord(el: HTMLElement): KeyboardEvent {
  const ev = trusted(
    new KeyboardEvent('keydown', {
      key: 'c',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  )
  el.querySelector('textarea')?.dispatchEvent(ev)
  return ev
}

describe('TerminalView OSC 52 wiring', () => {
  it('does not write the clipboard while the terminal is unfocused', async () => {
    const { view, el } = mountView()
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    try {
      expect(document.activeElement).toBe(outside)
      await new Promise<void>((resolve) => {
        view.write(`\x1b]52;c;${b64('unrequested command')}\x07`, resolve)
      })
      expect(writeText).not.toHaveBeenCalled()
      expect(execCommand).not.toHaveBeenCalled()
      expect(notice()).toBeNull()
    } finally {
      view.dispose()
      el.remove()
      outside.remove()
    }
  })

  it('does not copy when focused without recent user input', async () => {
    const { view } = mountView({ recentInput: false })
    await writeOsc(view, 'unsolicited')
    expect(writeText).not.toHaveBeenCalled()
    expect(execCommand).not.toHaveBeenCalled()
    expect(notice()).toBeNull()
  })

  it('does not treat synthetic DOM input as user intent', async () => {
    const { view, el } = mountView({ recentInput: false })
    el.querySelector('textarea')?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        keyCode: 13,
        bubbles: true,
      }),
    )
    await writeOsc(view, 'synthetic input')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('does not treat terminal-generated replies as user input', async () => {
    const { view } = mountView({ recentInput: false })
    const reply = vi.fn()
    const off = view.onData(reply)
    await new Promise<void>((resolve) => view.write('\x1b[5n', resolve))
    expect(reply).toHaveBeenCalledWith('\x1b[0n', undefined, 'terminal')
    await writeOsc(view, 'automatic reply')
    expect(writeText).not.toHaveBeenCalled()
    off()
  })

  it('requires new input after the five-second authorization window', async () => {
    const { view, el } = mountView()
    const now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now + 5_001)
    await writeOsc(view, 'too late')
    expect(writeText).not.toHaveBeenCalled()
    clock.mockRestore()
    userInput(el)
    await writeOsc(view, 'requested')
    expect(writeText).toHaveBeenCalledWith('requested')
  })

  it('ignores input received while unfocused and does not authorize on focus alone', async () => {
    const { view, el } = mountView()
    el.querySelector('textarea')?.blur()
    userInput(el)
    view.focus()
    await writeOsc(view, 'refocused')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('revokes intent when the window loses focus', async () => {
    const { view } = mountView()
    window.dispatchEvent(new Event('blur'))
    view.focus()
    await writeOsc(view, 'window refocused')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('blocks background documents and revokes intent when visibility changes', async () => {
    const { view } = mountView()
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await writeOsc(view, 'hidden')
    expect(writeText).not.toHaveBeenCalled()
    document.dispatchEvent(new Event('visibilitychange'))
    visible.mockReturnValue('visible')
    await writeOsc(view, 'visible again')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('requires the document itself to have focus', async () => {
    const { view } = mountView()
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    await writeOsc(view, 'inactive window')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('rejects oversized copies even after focused user input', async () => {
    const { view } = mountView()
    await writeOsc(view, 'a'.repeat(65_537))
    expect(writeText).not.toHaveBeenCalled()
    expect(execCommand).not.toHaveBeenCalled()
    expect(notice()).toBeNull()
  })

  it('a written OSC 52 sequence lands on the clipboard (BEL and ST terminators)', async () => {
    const { view } = mountView()
    view.write(`\x1b]52;c;${b64('via BEL')}\x07`)
    view.write(`\x1b]52;c;${b64('via ST')}\x1b\\`)
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('via ST'))
    expect(writeText).toHaveBeenCalledWith('via BEL')
    expect(notice()?.textContent).toBe('Terminal copied 6 characters')
    view.dispose()
  })

  it('counts Unicode characters in a successful-copy toast and removes it on dispose', async () => {
    const { view } = mountView()
    await writeOsc(view, 'héllo ✓😀')
    expect(notice()?.textContent).toBe('Terminal copied 8 characters')
    expect(notice()?.getAttribute('role')).toBe('status')
    expect(document.activeElement?.tagName).toBe('TEXTAREA')
    view.dispose()
    expect(notice()).toBeNull()
  })

  it('a rejected gesture-less write is completed by the copy chord (execCommand)', async () => {
    writeText.mockImplementation(() => Promise.reject(new Error('NotAllowedError')))
    execCommand.mockImplementation(() => false) // gesture-less fallback fails too
    const { view, el } = mountView()

    view.write(`\x1b]52;c;${b64('held payload')}\x07`)
    await vi.waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'))
    expect(document.querySelector('textarea[readonly]')).toBeNull() // helper cleaned up
    expect(notice()).toBeNull() // a refused write is not a successful copy

    // The chord is a real gesture: execCommand succeeds there.
    execCommand.mockClear()
    execCommand.mockImplementation(() => true)
    const ev = pressCopyChord(el)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(ev.defaultPrevented).toBe(true)
    expect(notice()?.textContent).toBe('Terminal copied 12 characters')
    // The flushed textarea carried the payload.
    // (legacyCopy removes it synchronously; assert via the value seen at copy time)
    view.dispose()
  })

  it('drops a refused copy on blur instead of flushing it after refocus', async () => {
    writeText.mockRejectedValue(new Error('NotAllowedError'))
    execCommand.mockReturnValue(false)
    const { view, el } = mountView()
    await writeOsc(view, 'old pane')
    expect(execCommand).toHaveBeenCalled()
    el.querySelector('textarea')?.blur()
    view.focus()
    execCommand.mockClear()
    execCommand.mockReturnValue(true)
    pressCopyChord(el)
    expect(execCommand).not.toHaveBeenCalled()
    expect(notice()).toBeNull()
  })

  it('does not retry a delayed rejection after focus was lost and new input arrived', async () => {
    let reject!: (error: Error) => void
    writeText.mockImplementation(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail
        }),
    )
    const { view, el } = mountView()
    await writeOsc(view, 'old request')
    expect(writeText).toHaveBeenCalledWith('old request')
    el.querySelector('textarea')?.blur()
    view.focus()
    userInput(el)
    reject(new Error('NotAllowedError'))
    await Promise.resolve()
    await Promise.resolve()
    pressCopyChord(el)
    expect(execCommand).not.toHaveBeenCalled()
    expect(notice()).toBeNull()
  })

  it('does not retry a pending copy after disposal', async () => {
    let reject!: (error: Error) => void
    writeText.mockImplementation(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail
        }),
    )
    const { view } = mountView()
    await writeOsc(view, 'disposed request')
    view.dispose()
    reject(new Error('NotAllowedError'))
    await Promise.resolve()
    await Promise.resolve()
    expect(execCommand).not.toHaveBeenCalled()
    expect(notice()).toBeNull()
  })

  it('the chord flushes once — a second chord with nothing pending falls through', async () => {
    writeText.mockImplementation(() => Promise.reject(new Error('NotAllowedError')))
    execCommand.mockImplementation(() => false)
    const { view, el } = mountView()
    view.write(`\x1b]52;c;${b64('once')}\x07`)
    await vi.waitFor(() => expect(execCommand).toHaveBeenCalled())

    execCommand.mockClear()
    execCommand.mockImplementation(() => true)
    pressCopyChord(el)
    expect(execCommand).toHaveBeenCalledTimes(1)

    execCommand.mockClear()
    const second = pressCopyChord(el)
    expect(execCommand).not.toHaveBeenCalled()
    expect(second.defaultPrevented).toBe(false) // falls through to browser default
    view.dispose()
  })

  it('a fresh held payload is flushed by mouseup; a stale one is dropped', async () => {
    writeText.mockImplementation(() => Promise.reject(new Error('NotAllowedError')))
    execCommand.mockImplementation(() => false)
    const { view, el } = mountView()

    view.write(`\x1b]52;c;${b64('fresh')}\x07`)
    await vi.waitFor(() => expect(execCommand).toHaveBeenCalled())
    execCommand.mockClear()
    execCommand.mockImplementation(() => true)
    el.dispatchEvent(trusted(new MouseEvent('mouseup', { bubbles: true })))
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(notice()?.textContent).toBe('Terminal copied 5 characters')

    // Stale: age the payload past the freshness bound — mouseup must NOT
    // clobber the clipboard, and must clear the payload.
    execCommand.mockImplementation(() => false)
    view.write(`\x1b]52;c;${b64('stale')}\x07`)
    await vi.waitFor(() => expect(execCommand).toHaveBeenCalled())
    execCommand.mockClear()
    execCommand.mockImplementation(() => true)
    const now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now + 5_001)
    try {
      el.dispatchEvent(trusted(new MouseEvent('mouseup', { bubbles: true })))
      expect(execCommand).not.toHaveBeenCalled()
      // …and it was dropped, not merely deferred: the chord finds nothing.
      const ev = pressCopyChord(el)
      expect(execCommand).not.toHaveBeenCalled()
      expect(ev.defaultPrevented).toBe(false)
    } finally {
      clock.mockRestore()
    }
    view.dispose()
  })
})
