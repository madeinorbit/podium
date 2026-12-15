/** An idle normal-buffer PTY with enough history for a large reopen picture.
 * No keyboard input or resize-triggered repaint is needed to seed its frame. */
export const TERMINAL_REOPEN_PROMPT = 'terminal-reopen-history-fixture'
export const TERMINAL_REOPEN_READY = 'Terminal reopen ready'

if (import.meta.main) {
  // The synthetic mission's steward may deliver queued notifications. Drain
  // them without local tty echo so this program's screen really stays idle.
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  // Alternate true-colour cells keep the serialized picture large even when
  // the phone's narrower grid trims the host's fixed history line budget.
  const rows = Array.from({ length: 2_000 }, (_, index) => {
    const text = `History ${String(index + 1).padStart(4, '0')} ${'terminal picture '.repeat(7)}`
    const colored = [...text]
      .map(
        (char, column) =>
          `${column % 2 ? '\x1b[38;2;225;150;25m' : '\x1b[38;2;25;150;225m'}${char}`,
      )
      .join('')
    return `${colored}\x1b[0m\r\n`
  })
  // Distinct bounded OSC 8 links make the visible screen alone exceed the
  // old 1 MiB daemon-frame ceiling, even after all scrollback is trimmed.
  if (!process.argv.includes('--history')) {
    const uriPrefix = `https://example.com/terminal-reopen/${'p'.repeat(1_400)}`
    for (let row = 0; row < 100; row++) {
      const text = `Linked row ${row} ${'terminal picture '.repeat(7)}`
      const linked = [...text]
        .map((char, column) => `\x1b]8;;${uriPrefix}/${row}/${column}\x1b\\${char}`)
        .join('')
      rows.push(`${linked}\x1b]8;;\x1b\\\r\n`)
    }
  }
  process.stdout.write(`${rows.join('')}${TERMINAL_REOPEN_READY}\r\n`)
  process.stdin.resume()
  setInterval(() => {}, 1_000)
}
