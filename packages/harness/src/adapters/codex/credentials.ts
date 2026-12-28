/**
 * Codex credential file — the Inventory credentials section (POD-4414 §4.4,
 * issue 3.3).
 *
 * KNOWLEDGE, not mechanism: `~/.codex/auth.json` backs the portable `codex`
 * bundle, validity is both halves of the refresh lineage, and freshness orders
 * by the token expiry the file carries. The inventory mechanism resolves,
 * reads, writes and guards through this declaration without naming the
 * harness.
 */

import {
  type HarnessCredentials,
  type SandboxCopyDeclaration,
  unsupported,
} from '../../manifest.js'
import {
  codexAccessTokenExpiryMs,
  compareCodexAuthFreshness,
  hasValidCodexCredential,
  readFreshnessFromAuthContents,
  readIdentityFromAuthContents,
} from './auth-identity.js'

/**
 * The mode Codex gives tokens somebody else renews. For a file in this mode Codex never asks for
 * a new token and never withdraws one at `codex logout`, and after a 401 it reads the file again
 * (codex-rs/login/src/auth: `proactive_refresh_reason`, `managed_chatgpt_tokens`,
 * `reload_if_account_id_matches`; read 2026-12-28).
 */
const EXTERNAL_TOKENS_MODE = 'chatgptAuthTokens'

/**
 * A CODEX LOGIN FOR A SANDBOX (POD-9336): the access token, without the refresh token, which
 * works once. OpenAI: "Do not share the same file across concurrent jobs or multiple machines."
 */
export const codexSandboxCopy: SandboxCopyDeclaration = {
  kind: 'codex',
  project: (contents) => {
    const tokens = codexTokens(contents)
    const { id_token, access_token, account_id } = tokens ?? {}
    if (typeof access_token !== 'string' || typeof id_token !== 'string') return undefined
    if (typeof account_id !== 'string' || !access_token || !id_token) return undefined
    const expiresAt = codexAccessTokenExpiryMs(access_token)
    if (expiresAt === undefined) return undefined
    return {
      contents: JSON.stringify({
        auth_mode: EXTERNAL_TOKENS_MODE,
        // Codex requires the field; empty is what it writes itself in this mode.
        tokens: { id_token, access_token, refresh_token: '', account_id },
      }),
      expiresAt,
    }
  },
  isCopy: (contents) => {
    const tokens = codexTokens(contents)
    return typeof tokens?.access_token === 'string' && !tokens.refresh_token
  },
}

function codexTokens(contents: string): Record<string, unknown> | undefined {
  try {
    const tokens = (JSON.parse(contents) as { tokens?: unknown } | null)?.tokens
    return tokens && typeof tokens === 'object' && !Array.isArray(tokens)
      ? (tokens as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export const codexCredentials: HarnessCredentials = {
  sandboxCopy: codexSandboxCopy,
  kinds: ['codex'],
  files: [
    {
      kind: 'codex',
      dirName: '.codex',
      fileName: 'auth.json',
      homeEnvVar: 'CODEX_HOME',
      propagatable: true,
      validate: hasValidCodexCredential,
      freshness: readFreshnessFromAuthContents,
      compareFreshness: compareCodexAuthFreshness,
    },
  ],
  identity: (read) => {
    const raw = read('.codex', 'auth.json')
    return raw ? readIdentityFromAuthContents(raw) : undefined
  },
  transfer: unsupported('Codex credentials live in a plain file; no platform transfer applies'),
}
