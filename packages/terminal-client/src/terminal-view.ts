import { TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS } from '@podium/model/browser'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import {
  DEFAULT_FONT_SIZE,
  DEFAULT_LINE_HEIGHT,
  DEFAULT_THEME,
  type TerminalAppearance,
} from './appearance'
import { type FileLinkConfig, makeFileLinkProvider } from './file-link-provider'
import { makeRefLinkProvider, type RefLinkConfig } from './ref-link-provider'
import { RefUnderlineOverlay, type ViewportBufferLike } from './ref-underline-overlay'
import type { TerminalDiagnosticData } from './terminal-diagnostics'
import { wireTouchScroll } from './touch-scroll'
import { makeUrlLinkProvider } from './url-link-provider'
import { computeGrid } from './viewport'
import { wireWheelFallback } from './wheel-fallback'
// xterm renders its rows, cursor, selection overlay and the hidden char-measure /
// helper-textarea elements relative to styles in this sheet. Without it the measure
// element renders visibly (a stray row of `$`/`-`), the selection overlay detaches
// from the grid, the helper textarea sits in the layout (breaking focus + paste), and
// FitAddon cannot measure a cell. Importing it here keeps the component self-contained.
import '@xterm/xterm/css/xterm.css'

export {
  DEFAULT_FONT_SIZE,
  DEFAULT_LINE_HEIGHT,
  DEFAULT_THEME,
  type TerminalAppearance,
} from './appearance'

export interface TerminalViewOptions extends TerminalAppearance {
  cols?: number
  rows?: number
  /** Renderer selection. Crop-and-pan hosts require DOM because xterm's WebGL
   * canvas does not paint cells revealed by an independent overflow viewport. */
  renderer?: 'auto' | 'dom'
  /** Lifecycle/layout facts only; never terminal content or input. */
  diagnostics?: (event: string, data?: TerminalDiagnosticData) => void
}

function boundedDimension(value: number, max: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(max, Math.floor(value))) : 1
}

function monotonicEventTime(event: KeyboardEvent): number | undefined {
  const stamp = event.timeStamp
  if (!Number.isFinite(stamp) || stamp < 0) return undefined
  // Modern browsers use performance.timeOrigin; older WebKit used epoch ms.
  if (stamp > 1_000_000_000_000 && typeof performance !== 'undefined') {
    return Math.max(0, stamp - performance.timeOrigin)
  }
  return stamp
}

/**
 * True when a CSS colour reads as a LIGHT background. Understands #rgb/#rrggbb
 * (the only forms Podium produces); anything else — named colours, rgb(),
 * unset — is treated as dark, matching every built-in surface. Perceived
 * luminance (ITU-R 601 weights) over 0.5 counts as light.
 */
export function isLightBackground(background: string | undefined): boolean {
  if (!background) return false
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(background.trim())
  if (!m) return false
  const hex = m[1] as string
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex
  const r = parseInt(full.slice(0, 2), 16)
  const g = parseInt(full.slice(2, 4), 16)
  const b = parseInt(full.slice(4, 6), 16)
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.5
}

/**
 * The colour-scheme report of contour's mode-2031 extension
 * (vt-extensions/color-palette-update-notifications): `CSI ? 997 ; 1 n` = dark,
 * `CSI ? 997 ; 2 n` = light. Sent as PTY *input* so a subscribed TUI (Claude
 * Code with `theme: auto`) re-queries OSC 11 and repaints in the new colours.
 */
export function colorSchemeReport(background: string | undefined): string {
  return `\x1b[?997;${isLightBackground(background) ? 2 : 1}n`
}

// A terminal in a proportional font is unreadable and misaligns box-drawing. Pin a
// monospace stack that resolves to a real mono font on every platform.
/** The default monospace stack. Exported because the font-readiness probe in
 *  `session-mount` has to ask for each face in it BY NAME (POD-3239 B4). */
export const MONO_STACK =
  "'Geist Mono Variable', ui-monospace, 'SF Mono', 'JetBrains Mono', 'Fira Code', Menlo, 'Cascadia Code', 'DejaVu Sans Mono', Consolas, monospace"

/** Open an external URL in a new tab / the system browser. In installed PWAs,
 *  `window.open(..., '_blank')` is the most reliable handoff to the browser app
 *  (iOS Safari in particular); fall back to an anchor click only if it is blocked. */
function openExternalUrl(uri: string): void {
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    const opened = window.open(uri, '_blank')
    if (opened) {
      try {
        opened.opener = null
      } catch {
        // Some browser WindowProxy implementations reject opener writes.
      }
      return
    }
  }
  if (typeof document === 'undefined') return
  const a = document.createElement('a')
  a.href = uri
  a.target = '_blank'
  a.rel = 'noopener noreferrer external'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/**
 * The horizontal and vertical padding of an element, in px. Zero when the
 * platform cannot answer (no `getComputedStyle`, a detached node) — which is the
 * right failure: an unmeasurable inset is better treated as none than as a guess.
 */
function paddingOf(el: HTMLElement): { x: number; y: number } {
  if (typeof getComputedStyle !== 'function') return { x: 0, y: 0 }
  const style = getComputedStyle(el)
  const px = (value: string): number => {
    const n = Number.parseFloat(value)
    return Number.isFinite(n) ? n : 0
  }
  return {
    x: px(style.paddingLeft) + px(style.paddingRight),
    y: px(style.paddingTop) + px(style.paddingBottom),
  }
}

export class TerminalView {
  private readonly term: Terminal
  private readonly fitAddon: FitAddon
  private readonly cleanup: Array<() => void> = []
  private disposed = false
  private host: HTMLElement | null = null
  // The live onData sink, kept so synthetic input (e.g. the Shift+Enter newline
  // we substitute below) flows through the exact same path as real keystrokes.
  private dataSink:
    | ((data: string, inputEventAt?: number, source?: 'user' | 'terminal') => void)
    | undefined
  private pendingKeyEventAt: number | undefined
  private fileLinkConfig: FileLinkConfig | null = null
  private refLinkConfig: RefLinkConfig | null = null
  // Persistent dotted underline under visible ref tokens (#517) — glanceable,
  // unlike xterm's hover-only link decorations. Created on mount.
  private refOverlay: RefUnderlineOverlay | undefined
  // The live WebGL renderer addon (undefined when GPU is off, WebGL is unavailable, or
  // after a context loss dropped us to the DOM renderer). Kept so repaintRecover() can
  // recover a discarded canvas in place.
  private readonly diagnostics: TerminalViewOptions['diagnostics']
  private readonly renderer: NonNullable<TerminalViewOptions['renderer']>
  private webgl: WebglAddon | undefined
  // True while the running application has DEC private mode 2031 enabled —
  // it asked to be notified of colour-scheme changes (Claude Code enables it
  // in every theme). Only TRACKED here; session-mount owns pushing the
  // CSI ? 997 ; … n report on a live background change, because the report is
  // PTY input and input is controller-only.
  private schemeNotify = false
  // An OSC 52 payload whose direct clipboard write FAILED. The sequence arrives
  // asynchronously over the transport — outside any user gesture — and
  // Safari/Firefox reject gesture-less writeText (Chromium too when the
  // clipboard-write permission is denied); the execCommand fallback needs a
  // gesture as well. So the payload is held here and completed inside the next
  // real gesture on the pane, while the original request is still fresh.
  private pendingCopy: { text: string; at: number } | null = null
  private clipboardInputAt: number | undefined
  private clipboardAttempt = 0
  private clipboardFallback = false
  private clipboardNotice: { el: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null

  constructor(opts: TerminalViewOptions = {}) {
    this.diagnostics = opts.diagnostics
    this.renderer = opts.renderer ?? 'auto'
    this.term = new Terminal({
      // Older servers and persisted session data may predate the wire bounds.
      cols: boundedDimension(opts.cols ?? 80, TERMINAL_MAX_COLS),
      rows: boundedDimension(opts.rows ?? 24, TERMINAL_MAX_ROWS),
      scrollback: 5000,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: opts.fontSize ?? DEFAULT_FONT_SIZE,
      fontFamily: opts.fontFamily ?? MONO_STACK,
      fontWeight: 400,
      fontWeightBold: 600,
      lineHeight: opts.lineHeight ?? DEFAULT_LINE_HEIGHT,
      letterSpacing: 0,
      drawBoldTextInBrightColors: true,
      // Option must stay a "third-level shift" (compose), NOT Meta. On non-US Mac
      // layouts (Swiss, German, French, …) the bracket/brace/pipe/at/hash keys are
      // ALL typed via Option (e.g. Swiss `[`=⌥5, `]`=⌥6, `{`=⌥8, `}`=⌥9). With
      // macOptionIsMeta:true xterm intercepts Option+<key> and sends ESC+<key>
      // (Meta) instead of letting the OS compose the character, so those users can
      // type no brackets at all — coding is impossible. false lets the OS compose;
      // special keys below keyCode 48 (Option+Enter=ESC CR, Option+arrows) still
      // send their Meta sequences, so Claude Code's Option+Enter newline is kept.
      macOptionIsMeta: false,
      scrollSensitivity: 3,
      theme: opts.theme ?? DEFAULT_THEME,
    })
    this.fitAddon = new FitAddon()
    this.term.loadAddon(this.fitAddon)
    // Clickable URLs across single-line, SOFT (reflow) and HARD (agent hang-indent)
    // wraps — replaces WebLinksAddon, which only stitched soft wraps so a Claude-wrapped
    // URL was clickable on its first row only. Opens with window.open('_blank') from the
    // click gesture so installed PWAs hand off to the browser instead of replacing Podium.
    this.term.registerLinkProvider(
      makeUrlLinkProvider(
        () => this.term.buffer.active as unknown as import('./buffer-line').BufferLike,
        () => ({ onOpen: openExternalUrl }),
      ),
    )
    // File-path link provider: styled, path-like runs that resolve to a known
    // transcript path or a cwd-relative path become clickable. Caller configures
    // this by calling setFileLinks(); until then the provider is a no-op.
    this.term.registerLinkProvider(
      makeFileLinkProvider(
        () => this.term.buffer.active as unknown as import('./buffer-line').BufferLike,
        () => this.fileLinkConfig,
      ),
    )
    // Human-facing ref link provider (#474): `PREFIX-N` / `PREFIX-N-LETTER` /
    // `PREFIX-DRAFT-N` tokens whose prefix is a registered repo become clickable,
    // dispatching the same miniview/navigate semantics as markdown ref links.
    // Caller configures this via setRefLinks(); a no-op until then.
    this.term.registerLinkProvider(
      makeRefLinkProvider(
        () => this.term.buffer.active as unknown as import('./buffer-line').BufferLike,
        () => this.refLinkConfig,
      ),
    )
    // OSC 52: the in-terminal application's own "copy to clipboard" (Claude Code's
    // copy action, tmux set-clipboard, …). xterm.js parses the sequence but has NO
    // default handler — without this the agent believes it copied ("sent N chars
    // via OSC 52") while the payload is silently dropped. Write-only: clipboard
    // READ queries ('?') are ignored, an agent must never see the user's clipboard.
    this.term.parser.registerOscHandler(52, (data) => {
      // Output is untrusted, including replayed output. Focus alone is not copy
      // intent: require recent real input on this terminal before even decoding.
      if (!this.canCopyFromTerminal()) return true
      const text = decodeOsc52(data)
      if (text) void this.copyText(text)
      return true
    })
    // DECSET/DECRST ?2031 (contour colour-scheme-update notifications): track
    // whether the running app wants scheme-change reports. Never consume — a
    // set/reset can carry other modes xterm must still process.
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (params.includes(2031)) this.schemeNotify = true
      return false
    })
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (params.includes(2031)) this.schemeNotify = false
      return false
    })
  }

  /** True while the running application has mode 2031 enabled (it asked for
   *  colour-scheme-change reports — see {@link colorSchemeReport}). */
  colorSchemeNotifyEnabled(): boolean {
    return this.schemeNotify
  }

  private emitDiagnostic(event: string, data: TerminalDiagnosticData = {}): void {
    this.diagnostics?.(event, { ...data, view: this.diagnosticSnapshot() })
  }

  /** Layout/renderer facts for post-failure diagnosis. Never includes buffer text or input. */
  diagnosticSnapshot(): TerminalDiagnosticData {
    const hostRect = this.host?.getBoundingClientRect()
    const screen = this.host?.querySelector('.xterm-screen') as HTMLElement | null | undefined
    const screenRect = screen?.getBoundingClientRect()
    const canvases = this.host?.querySelectorAll('.xterm-screen canvas') ?? []
    const canvas = canvases[0] as HTMLCanvasElement | undefined
    const inputs = this.host?.querySelectorAll<HTMLTextAreaElement>(
      'textarea.xterm-helper-textarea',
    )
    const input = inputs?.[0]
    return {
      renderer: this.webgl ? 'webgl' : 'dom',
      font: {
        family: this.term.options.fontFamily,
        size: this.term.options.fontSize,
        lineHeight: this.term.options.lineHeight,
      },
      grid: { cols: this.term.cols, rows: this.term.rows },
      host: this.host
        ? {
            connected: this.host.isConnected,
            visible: this.host.offsetParent !== null,
            clientWidth: this.host.clientWidth,
            clientHeight: this.host.clientHeight,
            rectWidth: hostRect?.width ?? 0,
            rectHeight: hostRect?.height ?? 0,
          }
        : null,
      screen: screen
        ? {
            clientWidth: screen.clientWidth,
            clientHeight: screen.clientHeight,
            rectWidth: screenRect?.width ?? 0,
            rectHeight: screenRect?.height ?? 0,
          }
        : null,
      canvas: canvas
        ? {
            count: canvases.length,
            width: canvas.width,
            height: canvas.height,
            clientWidth: canvas.clientWidth,
            clientHeight: canvas.clientHeight,
          }
        : { count: 0 },
      input: input
        ? {
            count: inputs?.length ?? 0,
            connected: input.isConnected,
            visible: input.offsetParent !== null,
            ariaHidden: input.getAttribute('aria-hidden'),
            disabled: input.disabled,
          }
        : { count: 0 },
      dpr: globalThis.devicePixelRatio ?? 1,
    }
  }

  /** Configure (or clear) clickable file-path links. Highlighted, path-like runs
   *  that resolve to a known path or a path under cwd become clickable. */
  setFileLinks(cfg: FileLinkConfig | null): void {
    this.fileLinkConfig = cfg
  }

  /** Configure (or clear) clickable human-facing ref links (#474). Tokens whose
   *  prefix is registered become clickable; click dispatches onActivate. */
  setRefLinks(cfg: RefLinkConfig | null): void {
    this.refLinkConfig = cfg
    this.refOverlay?.schedule()
  }

  /**
   * Apply appearance changes to the live terminal. xterm applies option writes
   * immediately; a font-metric change (size/family/lineHeight) alters the cell
   * size, so the CALLER must re-fit afterwards (mountSession's setAppearance
   * does) — otherwise the grid no longer matches the container. Undefined
   * fields reset to the defaults, so passing a partial object is a full
   * "set the appearance to exactly this" operation, not a merge.
   */
  setAppearance(a: TerminalAppearance): void {
    if (this.disposed) return
    this.term.options.fontSize = a.fontSize ?? DEFAULT_FONT_SIZE
    this.term.options.fontFamily = a.fontFamily ?? MONO_STACK
    this.term.options.lineHeight = a.lineHeight ?? DEFAULT_LINE_HEIGHT
    this.term.options.theme = a.theme ?? DEFAULT_THEME
    this.forceRepaint()
  }

  mount(el: HTMLElement): void {
    this.host = el
    this.term.open(el)
    // The WebGL renderer must be attached after open(). It is GPU-backed and far
    // cheaper for the high-throughput output agents produce, but can fail (headless,
    // blocklisted GPU) or lose its context (browsers cap live WebGL contexts, which
    // split panes + many tabs can exhaust). Both cases fall back to the DOM renderer.
    this.tryLoadWebgl()
    this.wireRefOverlay(el)
    this.wireClipboard(el)
    // Finger scrolling (#339). xterm's own touch fallback goes dead as soon as
    // the application enables mouse tracking — which Claude Code does — so the
    // pane must translate drags into wheel events itself.
    this.cleanup.push(wireTouchScroll(el, this.term))
    // Wheel fallback (POD-530). Grok's fullscreen TUI (and similar agents) often
    // leave mouse tracking off and give the local viewport nothing to scroll, so
    // a wheel produces zero PTY input. When xterm cannot handle the wheel, inject
    // PageUp/PageDown through the same onData path keystrokes use (never arrows —
    // those browse prompt history in agent TUIs like Grok; POD-552).
    this.cleanup.push(
      wireWheelFallback(this.term, (data) => {
        // Prefer the live onData sink (controller-gated by session-mount). Fall
        // back to term.input so a pre-onData wheel still reaches listeners.
        if (this.dataSink) this.dataSink(data)
        else this.term.input(data)
      }),
    )
  }

  /** Mount the persistent ref-underline layer (#517) into `.xterm-screen` and
   *  keep it in step with the viewport. Placed AFTER tryLoadWebgl so the layer
   *  is a later sibling of the WebGL canvas (and carries a z-index besides). */
  private wireRefOverlay(el: HTMLElement): void {
    const screen = el.querySelector('.xterm-screen') as HTMLElement | null
    if (!screen) return
    const overlay = new RefUnderlineOverlay({
      screen,
      getBuffer: () => this.term.buffer.active as unknown as ViewportBufferLike,
      getCols: () => this.term.cols,
      getRows: () => this.term.rows,
      getIsKnownPrefix: () => this.refLinkConfig?.isKnownPrefix ?? null,
      getResolveStatus: () => this.refLinkConfig?.resolveStatus ?? null,
      beginPaint: () => this.refLinkConfig?.beginPaint?.(),
      endPaint: () => this.refLinkConfig?.endPaint?.(),
    })
    this.refOverlay = overlay
    const subs = [
      this.term.onRender(() => overlay.schedule()),
      this.term.onScroll(() => overlay.schedule()),
      this.term.onResize(() => overlay.schedule()),
    ]
    this.cleanup.push(() => {
      for (const s of subs) s.dispose()
      overlay.dispose()
      this.refOverlay = undefined
    })
  }

  private tryLoadWebgl(): void {
    if (this.renderer === 'dom') {
      this.emitDiagnostic('renderer:dom', { reason: 'renderer-selected' })
      return
    }
    // GPU rendering is on by default, but some GPUs/drivers paint xterm's WebGL glyph
    // atlas without color — output renders monochrome even though the data and theme
    // carry color. The DOM renderer always colors correctly, so offer an escape hatch:
    // `?gpu=off` skips WebGL and keeps DOM (URL-only since POD-329).
    if (!gpuEnabled()) {
      this.emitDiagnostic('renderer:dom', { reason: 'gpu-disabled' })
      return
    }
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => {
        this.emitDiagnostic('anomaly:webgl-context-loss')
        webgl.dispose() // drop back to the DOM renderer
        if (this.webgl === webgl) this.webgl = undefined
        // The lost GL canvas is blank. The DOM renderer that takes over is damage-based
        // and won't repaint cells it considers clean, so without forcing a full repaint
        // the screen stays black (showing only cells that change next) until new output.
        this.forceRepaint()
      })
      this.term.loadAddon(webgl)
      this.webgl = webgl
      this.emitDiagnostic('renderer:webgl-loaded')
    } catch (error) {
      // WebGL unavailable; the DOM renderer stays active
      this.webgl = undefined
      this.emitDiagnostic('renderer:dom', { reason: 'webgl-load-failed', error: String(error) })
    }
  }

  /**
   * Recover a hidden WebGL canvas without replacing its renderer. Swapping the addon
   * does repaint, but xterm does not re-broadcast dimensions to its Viewport, leaving
   * wheel scrolling dead until a real resize. Repeated swaps also churn the browser's
   * limited WebGL contexts and can leave a warm pane blank. Clearing the live addon's
   * atlas drops its render model and redraws the SAME canvas/context, preserving both
   * viewport measurements and context capacity. DOM rendering falls back to refresh().
   */
  repaintRecover(): void {
    if (this.disposed) return
    if (this.webgl) {
      try {
        this.webgl.clearTextureAtlas()
        this.emitDiagnostic('renderer:recovered', { method: 'clear-texture-atlas' })
        return
      } catch (error) {
        // GL gone / mid-teardown — fall through to the DOM-level repaint.
        this.emitDiagnostic('renderer:recover-fallback', { error: String(error) })
      }
    }
    this.emitDiagnostic('renderer:recovered', { method: 'refresh' })
    this.forceRepaint()
  }

  write(data: string | Uint8Array, onParsed?: () => void): void {
    if (this.disposed) return
    this.term.write(data, onParsed)
  }

  clear(): void {
    if (this.disposed) return
    this.term.clear()
  }

  resize(cols: number, rows: number): void {
    cols = boundedDimension(cols, TERMINAL_MAX_COLS)
    rows = boundedDimension(rows, TERMINAL_MAX_ROWS)
    // A resize that lands before the renderer has measured a cell can throw on an
    // undefined dimension; ignore it rather than break the caller's state handler.
    try {
      this.term.resize(cols, rows)
    } catch (error) {
      // renderer not ready; the next fit/resize will reconcile geometry
      this.emitDiagnostic('anomaly:resize-failed', { cols, rows, error: String(error) })
    }
  }

  /**
   * Force a full repaint of the visible buffer. xterm's WebGL and DOM renderers are
   * damage-based: they only redraw cells that changed since the last frame. After the
   * canvas is hidden then revealed (a tab/panel switch), resized/reflowed, or a WebGL
   * context is lost, the GPU backing store can be blank while xterm still considers the
   * unchanged cells "clean" — so they render black until something overwrites them (the
   * "only the animated parts / only my typed text shows, rest is black" symptom). This
   * marks every visible row dirty so the next frame repaints the whole screen from the
   * local buffer, with no agent round-trip.
   */
  forceRepaint(): void {
    if (this.disposed) return
    try {
      this.term.refresh(0, this.term.rows - 1)
    } catch (error) {
      // renderer not ready; the next frame will paint
      this.emitDiagnostic('anomaly:repaint-failed', { error: String(error) })
    }
  }

  /**
   * Measure the grid that would fit the container without changing xterm's
   * current grid. Spectator/crop views use this to report the viewport they
   * would take over with while continuing to render the server's authoritative
   * grid byte-for-byte.
   */
  proposeFit(): { cols: number; rows: number } | undefined {
    // proposeDimensions() returns undefined when the container clientWidth/Height
    // are zero or the cell-size helper element hasn't been measured yet.
    let dims: { cols: number; rows: number } | undefined
    try {
      dims = this.fitAddon.proposeDimensions()
    } catch (error) {
      // FitAddon threw — container not ready
      this.emitDiagnostic('fit:unavailable', { reason: 'propose-threw', error: String(error) })
      return undefined
    }
    if (
      !dims ||
      !Number.isFinite(dims.cols) ||
      !Number.isFinite(dims.rows) ||
      dims.cols < 2 ||
      dims.rows < 2
    ) {
      this.emitDiagnostic('fit:unavailable', { reason: 'invalid-dimensions', dims })
      return undefined
    }
    return {
      cols: boundedDimension(dims.cols, TERMINAL_MAX_COLS),
      rows: boundedDimension(dims.rows, TERMINAL_MAX_ROWS),
    }
  }

  /**
   * Measure how many cells fit in a viewport that is distinct from xterm's host.
   *
   * THE ONE MEASUREMENT SEAM (POD-3239 B3/B4). Under the two-element structure
   * the host is sized BY xterm to cols x cell, so FitAddon — which measures the
   * host's parent — would be measuring its own output. The outer viewport is the
   * box, and this is how the box is read.
   *
   * The viewport's PADDING is subtracted, because padding is not somewhere a
   * cell can go. Measuring the padded rect would over-report the grid by
   * however much padding the surface carries — on the desktop panel, two columns
   * and two rows of terminal that do not exist.
   */
  proposeFitIn(viewport: HTMLElement): { cols: number; rows: number } | undefined {
    if (!this.host) return undefined
    // xterm rounds the WHOLE screen to CSS pixels. Dividing that output by
    // cols/rows feeds the current grid back into its next proposal: at a
    // fractional cell boundary N proposes N+1, and N+1 proposes N. A scrollbar
    // can then wake the observer after every server resize (POD-5560).
    // Use the pinned xterm render-service seam used by FitAddon, but take the
    // primitive device-cell metrics. Its CSS-cell metrics are also derived from
    // the rounded screen in the DOM renderer, so they are not independent.
    const core = this.term as unknown as {
      _core?: {
        _renderService?: {
          dimensions?: { device: { cell: { width: number; height: number } } }
        }
      }
    }
    const deviceCell = core._core?._renderService?.dimensions?.device.cell
    if (!deviceCell) return undefined
    const dpr = globalThis.devicePixelRatio ?? 1
    const cell = {
      width: deviceCell.width / dpr,
      height: deviceCell.height / dpr,
    }
    if (!Number.isFinite(cell.width) || !Number.isFinite(cell.height)) return undefined
    if (cell.width <= 0 || cell.height <= 0) return undefined
    const viewportRect = viewport.getBoundingClientRect()
    const inset = paddingOf(viewport)
    const grid = computeGrid(
      {
        width: Math.max(0, viewportRect.width - inset.x),
        height: Math.max(0, viewportRect.height - inset.y),
      },
      cell,
    )
    if (!Number.isFinite(grid.cols) || !Number.isFinite(grid.rows)) return undefined
    return grid.cols >= 2 && grid.rows >= 2
      ? {
          cols: boundedDimension(grid.cols, TERMINAL_MAX_COLS),
          rows: boundedDimension(grid.rows, TERMINAL_MAX_ROWS),
        }
      : undefined
  }

  /**
   * True when the container element has non-zero layout dimensions — the
   * precondition for a successful `fit()`. Can be used as an early-out
   * before attempting a fit (and as an isolated unit-testable guard).
   */
  isFittable(): boolean {
    if (!this.host) return false
    return this.host.clientWidth > 0 && this.host.clientHeight > 0
  }

  cols(): number {
    return this.term.cols
  }

  rows(): number {
    return this.term.rows
  }

  /** True after the hosted TUI enables DECSET 2004 (paste-ready transport). */
  bracketedPasteMode(): boolean {
    return this.term.modes.bracketedPasteMode
  }

  /**
   * The visible screen as text. With `dropDim`, cells rendered dim (SGR 2 —
   * placeholder/hint text, e.g. Codex's greyed-out composer suggestions) are
   * blanked, so a caller scraping the prompt can't mistake a suggestion for
   * typed input. Default keeps the fast translateToString path.
   */
  screenText(opts?: { dropDim?: boolean }): string {
    const buf = this.term.buffer.active
    let text = ''
    for (let i = 0; i < buf.length; i += 1) {
      const line = buf.getLine(i)
      if (!opts?.dropDim || !line) {
        text += `${line?.translateToString(true) ?? ''}\n`
        continue
      }
      let row = ''
      for (let x = 0; x < line.length; x += 1) {
        const cell = line.getCell(x)
        if (!cell) continue
        if (cell.getWidth() === 0) continue // spacer half of a wide glyph
        const chars = cell.getChars() || ' '
        row += cell.isDim() ? ' '.repeat(chars.length) : chars
      }
      text += `${row.replace(/\s+$/, '')}\n`
    }
    return text
  }

  screenHash(opts?: { dropDim?: boolean }): string {
    const text = this.screenText(opts)
    let h = 0x811c9dc5
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(16)
  }

  onData(
    cb: (data: string, inputEventAt?: number, source?: 'user' | 'terminal') => void,
  ): () => void {
    this.dataSink = cb
    // Xterm's public onData also emits parser replies (DSR, DA, OSC colours)
    // and focus reports. Its pinned core signals real keyboard/paste/mouse
    // input immediately before onData; carry that origin instead of guessing
    // from bytes, which a paste can also contain. Synthetic user input above
    // calls dataSink directly and keeps the default user origin.
    const core = this.term as unknown as {
      _core: { coreService: { onUserInput(cb: () => void): { dispose(): void } } }
    }
    let userInput = false
    const userSub = core._core.coreService.onUserInput(() => {
      userInput = true
    })
    const keySub = this.term.onKey(({ domEvent }) => {
      this.pendingKeyEventAt = monotonicEventTime(domEvent)
    })
    const dataSub = this.term.onData((data) => {
      const source = userInput ? 'user' : 'terminal'
      userInput = false
      const inputEventAt = source === 'user' ? this.pendingKeyEventAt : undefined
      this.pendingKeyEventAt = undefined
      this.dataSink?.(data, inputEventAt, source)
    })
    return () => {
      userSub.dispose()
      keySub.dispose()
      dataSub.dispose()
      this.dataSink = undefined
      this.pendingKeyEventAt = undefined
    }
  }

  /** Fires after xterm's renderer has drawn one or more dirty viewport rows. */
  onRender(cb: () => void): () => void {
    const sub = this.term.onRender(() => cb())
    return () => sub.dispose()
  }

  focus(): void {
    this.term.focus()
  }

  /** Subscribe to viewport scroll changes — fires when the user scrolls back and
   *  when fresh output advances the tail. Returns an unsubscribe. */
  onScroll(cb: () => void): () => void {
    const sub = this.term.onScroll(() => cb())
    return () => sub.dispose()
  }

  /** True when the viewport is pinned to the latest output (nothing below the fold). */
  atBottom(): boolean {
    const buf = this.term.buffer.active
    return buf.viewportY >= buf.baseY
  }

  scrollToBottom(): void {
    this.term.scrollToBottom()
  }

  hasSelection(): boolean {
    return this.term.hasSelection()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const off of this.cleanup.splice(0)) off()
    // term.open() schedules a deferred Viewport.syncScrollArea via setTimeout(0).
    // Disposing synchronously before that timer fires (rapid mount→unmount: a fast
    // tab switch, or React StrictMode's double-invoke) makes it read `dimensions`
    // on a torn-down renderer and throw an *uncaught* TypeError that wedges React's
    // effect flushing — the remounted pane then renders black and live updates
    // (e.g. the title stream) stop. Deferring our dispose by a macrotask lets
    // xterm's earlier-scheduled timer run first (timers are FIFO), so it always
    // sees a live terminal.
    const term = this.term
    setTimeout(() => term.dispose(), 0)
  }

  /**
   * Only COPY needs explicit wiring. A selection in the xterm grid is canvas
   * state, not a DOM selection, so the browser's Cmd+C can't see it — we read it
   * off the terminal and write it to the clipboard ourselves.
   *
   * PASTE is deliberately NOT handled here. xterm's helper textarea already
   * receives the browser `paste` event and inserts the data itself (bracketed
   * when the app enabled mode 2004), needing no clipboard-read permission. If we
   * also intercept Cmd+V/Ctrl+Shift+V and call `readText()`, two pastes fire: the
   * native one, then a second permission-prompted one on top — a visible
   * double-paste (only unmasked once the origin became https; on http `readText`
   * silently returned '' so the bug hid). So paste keys and middle-click fall
   * through to xterm. Mobile tap-to-paste has no native paste event and goes
   * through requestPaste() instead.
   *
   *  - select with the mouse → copy (Linux PRIMARY-style), so "select then paste
   *    elsewhere" just works;
   *  - Cmd+C / Ctrl+Shift+C copies the current selection.
   * Plain Ctrl+C is left alone so it still sends SIGINT to the agent.
   */
  private wireClipboard(el: HTMLElement): void {
    const recordInput = (event: Event): void => {
      if (event.isTrusted && this.hasClipboardFocus()) this.clipboardInputAt = performance.now()
    }
    const inputEvents = [
      'keydown',
      'input',
      'paste',
      'pointerdown',
      'pointerup',
      'mouseup',
      'touchend',
    ]
    for (const type of inputEvents) el.addEventListener(type, recordInput, true)
    const clearIntent = (): void => {
      this.clipboardInputAt = undefined
      this.pendingCopy = null
      this.clipboardAttempt += 1
    }
    const onFocusOut = (): void => {
      // execCommand temporarily selects a helper textarea and restores focus
      // synchronously; that internal focus move must not invalidate its retry.
      if (!this.clipboardFallback) clearIntent()
    }
    const doc = el.ownerDocument
    const win = doc.defaultView
    el.addEventListener('focusout', onFocusOut)
    win?.addEventListener('blur', clearIntent)
    doc.addEventListener('visibilitychange', clearIntent)
    this.cleanup.push(() => {
      for (const type of inputEvents) el.removeEventListener(type, recordInput, true)
      el.removeEventListener('focusout', onFocusOut)
      win?.removeEventListener('blur', clearIntent)
      doc.removeEventListener('visibilitychange', clearIntent)
      clearIntent()
      this.clearClipboardNotice()
    })

    const copySelection = (): void => {
      const text = this.term.getSelection()
      if (text) void writeClipboard(text)
    }

    const onMouseUp = (event: MouseEvent): void => {
      if (!event.isTrusted) return
      if (this.term.hasSelection()) copySelection()
      // No xterm selection = the app owns the mouse (Claude Code's mouse mode).
      // Its OSC 52 lands ~a round-trip AFTER the selecting drag's mouseup, so a
      // failed write is completed by the user's next click/drag on the pane —
      // but only a FRESH payload: an old one must not clobber whatever the user
      // copied elsewhere since.
      else this.flushPendingCopy()
    }
    el.addEventListener('mouseup', onMouseUp)
    this.cleanup.push(() => el.removeEventListener('mouseup', onMouseUp))

    this.term.attachCustomKeyEventHandler((ev): boolean => {
      // Shift+Enter must insert a newline, not submit. A browser sends a bare CR
      // for it (identical to Enter), which Claude Code reads as "send". Substitute
      // the Option+Enter sequence (ESC CR) — Claude Code's newline. Plain Enter
      // still submits; Cmd/Ctrl+Enter are left to the app.
      const shiftEnter =
        ev.key === 'Enter' && ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey
      // Cmd+Backspace must clear the line (macOS "delete to line start"). Substitute
      // Ctrl+U (0x15), the kill-line byte stock terminals send, which Claude Code
      // and readline both honor. Alt+Backspace (delete word) already works via
      // xterm's Meta handling.
      const cmdBackspace =
        ev.key === 'Backspace' && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey
      // Cmd+Left/Right must jump to line start/end (macOS text convention; native
      // terminals map it too). xterm has no encoding for a Meta-modified arrow —
      // the chord dies in its keydown handler. Substitute Ctrl+A / Ctrl+E, the
      // emacs line-motion bytes Claude Code and readline both honor.
      const cmdArrow =
        (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') &&
        ev.metaKey &&
        !ev.ctrlKey &&
        !ev.altKey &&
        !ev.shiftKey
      if (shiftEnter || cmdBackspace || cmdArrow) {
        // preventDefault is load-bearing: returning false only skips xterm's OWN
        // handling of THIS event. Without it the browser still runs the default
        // action — Shift+Enter fires a keypress and inserts a newline into xterm's
        // helper textarea, and xterm's keypress path emits a bare CR, which Claude
        // Code reads as submit right after our newline (the "shift-enter submits
        // anyway" bug; happy-dom fires no default actions, so only a real browser
        // shows it). Swallow keypress/keyup echoes of the chord too.
        if (ev.type === 'keydown') {
          ev.preventDefault()
          this.dataSink?.(
            shiftEnter
              ? '\x1b\r'
              : cmdBackspace
                ? '\x15'
                : ev.key === 'ArrowLeft'
                  ? '\x01'
                  : '\x05',
          )
        }
        return false
      }
      if (ev.type !== 'keydown') return true
      const mod = ev.metaKey || ev.ctrlKey
      const key = ev.key.toLowerCase()
      // Copy: Cmd+C (mac) or Ctrl/Cmd+Shift+C. With an xterm selection, copy it.
      // Without one, the chord still means "copy": in mouse-mode apps (native
      // claude panes) the selection lives in the APP, which already announced it
      // via OSC 52 — if that write failed for want of a gesture, THIS keydown is
      // the gesture; complete it while the original request is still fresh.
      // preventDefault, not just `return false`: returning false only skips
      // xterm's handling — the BROWSER default still runs (Ctrl+Shift+C is
      // Chrome's DevTools inspect-element shortcut; Cmd+C is the native copy,
      // which could clobber the clipboard we just wrote with an empty DOM copy).
      if (mod && key === 'c' && (ev.metaKey || ev.shiftKey)) {
        if (this.term.hasSelection()) {
          ev.preventDefault()
          copySelection()
          return false
        }
        if (ev.isTrusted && this.pendingCopy) {
          ev.preventDefault()
          this.flushPendingCopy()
          return false
        }
      }
      // Paste and everything else are left to xterm / the browser (see above).
      return true
    })
  }

  private hasClipboardFocus(): boolean {
    const doc = this.host?.ownerDocument
    return (
      !!doc &&
      doc.visibilityState === 'visible' &&
      doc.hasFocus() &&
      doc.activeElement === this.term.textarea
    )
  }

  private canCopyFromTerminal(): boolean {
    if (this.disposed || !this.hasClipboardFocus() || this.clipboardInputAt === undefined)
      return false
    const age = performance.now() - this.clipboardInputAt
    return age >= 0 && age <= OSC52_INPUT_WINDOW_MS
  }

  private copyWithFallback(text: string): boolean {
    this.clipboardFallback = true
    try {
      return legacyCopy(text)
    } finally {
      this.clipboardFallback = false
    }
  }

  /** Write app-initiated copy text (OSC 52) to the clipboard; when the browser
   *  refuses the gesture-less write, hold the payload for a gesture to flush. */
  private async copyText(text: string): Promise<void> {
    const attempt = ++this.clipboardAttempt
    const at = performance.now()
    const allowed = (): boolean => attempt === this.clipboardAttempt && this.canCopyFromTerminal()
    this.pendingCopy = null
    const copied = await writeClipboard(text, () => allowed() && this.copyWithFallback(text))
    if (copied) this.showClipboardNotice(text)
    else if (allowed()) this.pendingCopy = { text, at }
  }

  /** Complete a held OSC 52 write. MUST be called from inside a user-gesture
   *  event handler — the synchronous execCommand path is what every browser
   *  permits there. Even explicit copy intent cannot revive a stale payload. */
  private flushPendingCopy(): void {
    const pending = this.pendingCopy
    if (!pending) return
    const age = performance.now() - pending.at
    if (!this.canCopyFromTerminal() || age < 0 || age > OSC52_INPUT_WINDOW_MS) {
      this.pendingCopy = null // stale — drop rather than clobber the clipboard
      return
    }
    if (this.copyWithFallback(pending.text)) {
      this.pendingCopy = null
      this.showClipboardNotice(pending.text)
    }
  }

  private clearClipboardNotice(): void {
    if (!this.clipboardNotice) return
    clearTimeout(this.clipboardNotice.timer)
    this.clipboardNotice.el.remove()
    this.clipboardNotice = null
  }

  private showClipboardNotice(text: string): void {
    const doc = this.host?.ownerDocument
    if (this.disposed || !doc?.body) return
    this.clearClipboardNotice()
    const el = doc.createElement('div')
    el.setAttribute('role', 'status')
    el.setAttribute('data-terminal-clipboard-notice', '')
    el.textContent = `Terminal copied ${Array.from(text).length} characters`
    el.style.cssText =
      'position:fixed;left:50%;bottom:max(24px,env(safe-area-inset-bottom));' +
      'transform:translateX(-50%);z-index:2147483647;max-width:calc(100vw - 32px);' +
      'pointer-events:none;padding:12px 16px;border-radius:12px;background:#16161c;' +
      'border:1px solid #3a3a46;box-shadow:0 12px 40px rgba(0,0,0,0.5);' +
      'color:#d7d7e0;font:13px ui-sans-serif,system-ui,sans-serif'
    doc.body.appendChild(el)
    this.clipboardNotice = { el, timer: setTimeout(() => this.clearClipboardNotice(), 4_000) }
  }

  /** Insert text at the prompt as if pasted — honors the app's bracketed-paste
   *  mode (xterm only wraps in ESC[200~…ESC[201~ when the app enabled it), so a
   *  multi-line paste lands as one block in a shell and one message in an agent. */
  pasteText(text: string): void {
    if (text) this.term.paste(text)
  }

  /**
   * Paste invoked by a tap (the mobile key-bar) rather than a keyboard shortcut.
   *
   * Where the async Clipboard API exists (secure context + Chromium/WebKit), it IS
   * the paste path: the browser shows its one "allow paste" prompt, then the text
   * drops straight into the terminal. We deliberately do NOT also open the capture
   * field here — stacking a permission prompt and then a mini input was confusing
   * (and fired even when the read just came back empty). An empty clipboard or a
   * declined prompt simply pastes nothing; tap again.
   *
   * The capture field is only for browsers with no async clipboard read at all
   * (e.g. Firefox, or a plain-http origin): it reads the `paste` event's
   * clipboardData, which needs no permission — and since there's no prompt before
   * it, the two never stack.
   */
  async requestPaste(): Promise<void> {
    // Touch devices (iOS Safari especially) handle the async Clipboard API badly:
    // readText() forces a permission grant, dismisses the keyboard, then shows
    // iOS's own "Paste" button — so one tap can take three tries. Use the capture
    // field there instead: it reads the plain `paste` event, so iOS shows its
    // native paste callout on a real field directly, with NO clipboard-read
    // permission. Desktop keeps the one-shot Clipboard API (and Cmd+V is handled
    // natively by xterm anyway). typeof, not truthiness: the DOM lib types
    // readText as always-present, but it's undefined at runtime on Firefox / http.
    const coarsePointer =
      typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true
    if (!coarsePointer && typeof navigator.clipboard?.readText === 'function') {
      this.pasteText(await readClipboard())
      return
    }
    this.openPasteCapture()
  }

  /** Fallback paste UI: a focused overlay textarea the user long-presses → Paste
   *  into. Reads from the `paste` event (works without the async Clipboard API),
   *  forwards to the terminal, and dismisses. Escape / backdrop / blur cancels. */
  private openPasteCapture(): void {
    const doc = this.host?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    if (!doc?.body) return

    const backdrop = doc.createElement('div')
    backdrop.setAttribute('role', 'dialog')
    backdrop.setAttribute('aria-label', 'Paste into the terminal')
    backdrop.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;' +
      'justify-content:center;padding:24px;background:rgba(0,0,0,0.55)'

    const box = doc.createElement('div')
    box.style.cssText =
      'display:flex;flex-direction:column;gap:8px;width:100%;max-width:520px;' +
      'padding:14px;border-radius:12px;background:#16161c;border:1px solid #3a3a46;' +
      'box-shadow:0 12px 40px rgba(0,0,0,0.5)'

    const hint = doc.createElement('div')
    hint.textContent = 'Long-press the box → Paste'
    hint.style.cssText = 'font:13px ui-sans-serif,system-ui,sans-serif;color:#9a9aa6'

    const ta = doc.createElement('textarea')
    ta.setAttribute('aria-label', 'Paste target')
    ta.placeholder = 'Paste here…'
    // No virtual keyboard — this field exists only to receive a paste, so the
    // soft keyboard popping up would just be in the way. The long-press → Paste
    // callout still works on a focused editable field.
    ta.inputMode = 'none'
    ta.rows = 3
    ta.style.cssText =
      'width:100%;resize:none;padding:10px;border-radius:8px;border:1px solid #3a3a46;' +
      'background:#0e0e12;color:#d7d7e0;font:13px ui-monospace,monospace'

    let done = false
    const close = (): void => {
      if (done) return
      done = true
      backdrop.remove()
      this.focus()
    }
    const commit = (text: string): void => {
      if (text) this.pasteText(text)
      close()
    }
    ta.addEventListener('paste', (e) => {
      const text = (e as ClipboardEvent).clipboardData?.getData('text') ?? ''
      if (text) {
        e.preventDefault()
        commit(text)
      }
    })
    ta.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent
      if (ke.key === 'Escape') close()
      // Enter (no shift) commits typed/IME-inserted text when no clean paste event fired.
      if (ke.key === 'Enter' && !ke.shiftKey) {
        e.preventDefault()
        commit(ta.value)
      }
    })
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) close()
    })

    box.append(hint, ta)
    backdrop.append(box)
    doc.body.append(backdrop)
    ta.focus()
  }
}

/** WebGL (GPU) rendering is on by default. Disable with `?gpu=off` when a
 *  GPU/driver renders the WebGL atlas without color. URL-only (POD-329: no raw
 *  localStorage outside ui-state / replica adapter). Safe no-op outside a browser. */
function gpuEnabled(): boolean {
  try {
    const loc = (globalThis as { location?: { search?: string } }).location
    if (loc?.search && new URLSearchParams(loc.search).get('gpu') === 'off') return false
  } catch {
    // no DOM (tests / SSR) — leave GPU rendering enabled
  }
  return true
}

/** Permit a remote copy only shortly after real input on the focused terminal. */
const OSC52_INPUT_WINDOW_MS = 5_000
const OSC52_MAX_BYTES = 64 * 1024

/**
 * Decode one OSC 52 payload: `<Pc>;<base64>` where Pc names the target
 * selection(s) (c = clipboard, p = primary, …; empty defaults to clipboard).
 * The browser only has THE clipboard, so any target maps there. Returns the
 * decoded text, or null for anything that must be dropped. Exported for tests.
 */
export function decodeOsc52(data: string): string | null {
  const sep = data.indexOf(';')
  if (sep === -1) return null
  const payload = data.slice(sep + 1)
  // '?' asks the terminal to REPLY with the clipboard contents — never answer
  // (an agent could silently read whatever the user last copied).
  if (payload === '?') return null
  // Bound both the encoded allocation and decoded UTF-8 bytes before copying.
  if (payload.length > Math.ceil(OSC52_MAX_BYTES / 3) * 4) return null
  try {
    const bin = atob(payload)
    if (bin.length > OSC52_MAX_BYTES) return null
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder().decode(bytes) || null
  } catch {
    return null // not valid base64 — drop it
  }
}

/** Returns whether the text reached the clipboard — false means the caller
 *  should retry inside a user gesture (see pendingCopy). */
async function writeClipboard(
  text: string,
  fallback = (): boolean => legacyCopy(text),
): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the execCommand path (e.g. non-secure context / no permission)
  }
  return fallback()
}

async function readClipboard(): Promise<string> {
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText()
  } catch {
    // clipboard read unavailable (non-secure context); caller relies on native paste
  }
  return ''
}

/** Clipboard API needs a secure context; over plain http (e.g. a LAN/tailnet host) it
 *  is absent, so fall back to a throwaway textarea + execCommand inside the user
 *  gesture. Focus must move to the textarea for execCommand to see its selection, so
 *  restore it afterwards — otherwise every copy silently defocuses the terminal. */
function legacyCopy(text: string): boolean {
  try {
    const prevFocus = document.activeElement
    const ta = document.createElement('textarea')
    ta.value = text
    ta.readOnly = true // no soft keyboard, no edit — it only holds the selection
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    ta.setSelectionRange(0, text.length) // iOS Safari ignores select() alone
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    if (prevFocus instanceof HTMLElement) prevFocus.focus()
    return ok
  } catch {
    return false // nothing else we can do
  }
}
