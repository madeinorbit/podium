// @vitest-environment happy-dom

import { Terminal } from '@xterm/xterm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalView } from './terminal-view'

afterEach(() => vi.restoreAllMocks())

describe('TerminalView geometry allocation bounds', () => {
  it('bounds the initial grid, including geometry stored by older servers', () => {
    // Just over the cap stays safe even when exercising the vulnerable constructor.
    const view = new TerminalView({ cols: 1001, rows: 501, renderer: 'dom' })
    try {
      expect({ cols: view.cols(), rows: view.rows() }).toEqual({ cols: 1000, rows: 500 })
    } finally {
      view.dispose()
    }
  })

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -10,
  ])('keeps nonpositive or nonfinite dimensions safe: %s', (dimension) => {
    const view = new TerminalView({ cols: dimension, rows: dimension, renderer: 'dom' })
    try {
      view.resize(dimension, dimension)
      // xterm itself has a two-column minimum for wide characters.
      expect({ cols: view.cols(), rows: view.rows() }).toEqual({ cols: 2, rows: 1 })
    } finally {
      view.dispose()
    }
  })

  it.each([
    [1_000_000, 1_000_000],
    [4000, 200_000],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  ])('bounds resize(%s, %s) before xterm allocates', (cols, rows) => {
    const view = new TerminalView({ renderer: 'dom' })
    const original = Terminal.prototype.resize
    const resize = vi.spyOn(Terminal.prototype, 'resize').mockImplementation(function (
      this: Terminal,
      nextCols,
      nextRows,
    ) {
      // Reproduce the unsafe call without allocating an attacker-controlled buffer.
      if (nextCols > 1000 || nextRows > 500) return
      original.call(this, nextCols, nextRows)
    })
    try {
      view.resize(cols, rows)
      expect(resize).toHaveBeenLastCalledWith(1000, 500)
      expect({ cols: view.cols(), rows: view.rows() }).toEqual({ cols: 1000, rows: 500 })
      view.resize(120, 40)
      expect({ cols: view.cols(), rows: view.rows() }).toEqual({ cols: 120, rows: 40 })
    } finally {
      view.dispose()
    }
  })
})
