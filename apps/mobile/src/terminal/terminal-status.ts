/**
 * THE PANE'S WAITING SENTENCES, AS ONE PURE DECISION (POD-393 / POD-1613).
 *
 * An offline machine and four waits, five sentences, at most one on screen at
 * a time — the web pane
 * documents each in place. The mapping lives here because TWO renderers speak
 * it now: the react-native-web pane and the native pane's DOM component (which
 * renders the same words in plain HTML inside its webview). Copy that lived in
 * two render trees would drift; a shared decision cannot.
 *
 * Order is the contract:
 *   0. Machine offline          → "<machine> is offline. No live terminal until
 *      it reconnects." (POD-7760: a running session whose machine is known and
 *      offline gets no picture and no output, so every wait below would wait
 *      for nothing. The web's offline bar says the same; the name and the
 *      offline fact are the ones the phone's chat banner reads.)
 *   1. Not connected            → "Connecting terminal…"   (the socket's wait)
 *   2. Spawn unconfirmed        → "Starting agent…"        (the SERVER's wait —
 *      naming the attach here would describe a step that has not begun)
 *   3. Attach not confirmed     → "Attaching terminal…"
 *   4. Attached, PTY silent     → "Attached — no output yet…" (the CHILD's wait:
 *      `outputSeen` is the server's durable "has this PTY ever spoken", so this
 *      is a fact, not a guess from an empty screen [POD-385])
 *   5. Otherwise                → nothing; the terminal is the affordance.
 */
export interface TerminalStatusInput {
  /** The offline machine's name, for a running session; null when it is online or unknown. */
  offlineMachine?: string | null
  connected: boolean
  spawnPending: boolean
  ready: boolean
  outputSeen: boolean
}

export function terminalStatusLine(input: TerminalStatusInput): string | null {
  if (input.offlineMachine)
    return `${input.offlineMachine} is offline. No live terminal until it reconnects.`
  if (!input.connected) return 'Connecting terminal…'
  if (input.spawnPending) return 'Starting agent…'
  if (!input.ready) return 'Attaching terminal…'
  if (!input.outputSeen) return 'Attached — no output yet…'
  return null
}
