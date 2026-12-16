/**
 * WHICH DRIVERS CAN COMPACT A SESSION ON REQUEST (POD-7657), as data.
 *
 * Machine inventory reports this per driver and harness before any session
 * exists, so a client can offer the action only where it works. A driver
 * listed here implements {@link AgentSessionHandle.compact}; one that is not
 * leaves it absent. Terminal sessions are not here on purpose: a person there
 * types the harness's own command.
 *
 *  - claude-sdk: a `/compact` user line on the engine's stream (measured on
 *    claude 2.1.3xx: the line is echoed with its uuid, then a compact boundary).
 *  - codex-app-server: `thread/compact/start` (codex 0.169.0 schema).
 *  - opencode-server: `POST /session/{id}/summarize` with the session's model.
 */
import { CLAUDE_CODE_HARNESS_KIND, CODEX_HARNESS_KIND, OPENCODE_HARNESS_KIND } from '@podium/model'
import { canonicalDriverIdOf } from '../driver-alias.js'

const COMPACTABLE: Readonly<Record<string, readonly string[]>> = {
  'claude-sdk': [CLAUDE_CODE_HARNESS_KIND],
  'codex-app-server': [CODEX_HARNESS_KIND],
  'opencode-server': [OPENCODE_HARNESS_KIND],
}

export function compactSupported(harness: string, driver: string): boolean {
  const id = canonicalDriverIdOf(driver)
  return Object.hasOwn(COMPACTABLE, id) && (COMPACTABLE[id]?.includes(harness) ?? false)
}
