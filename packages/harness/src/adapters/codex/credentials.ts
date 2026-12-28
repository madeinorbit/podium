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
  codexAccessTokenIssuedMs,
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
 * `last_refresh` for the copy. CODEX SENDS NO LOGIN WITHOUT IT (POD-9360): `get_token_data()` in
 * codex-rs/login/src/auth/manager.rs answers "Token data is not available." for tokens without
 * the field, in every mode, while `codex login status` still says "Logged in". Codex 0.180.0 then
 * gets a 401 for `account/read` and its terminal ends within seconds. In this mode the value is
 * not judged: a year-old one works. The `id_token` is not judged either; one that ended days ago
 * is the usual case, because Codex renews only when the access token needs it (both measured with
 * 0.180.0 against a local server, 2026-12-28).
 */
function lastRefreshOf(contents: string, accessToken: string): string {
  const stated = Date.parse(String(codexFile(contents)?.last_refresh))
  const at = Number.isFinite(stated) ? stated : (codexAccessTokenIssuedMs(accessToken) ?? 0)
  return new Date(at).toISOString()
}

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
        last_refresh: lastRefreshOf(contents, access_token),
      }),
      expiresAt,
    }
  },
  isCopy: (contents) => {
    const tokens = codexTokens(contents)
    return typeof tokens?.access_token === 'string' && !tokens.refresh_token
  },
}

function codexFile(
  contents: string,
): { tokens?: unknown; last_refresh?: unknown } | null | undefined {
  try {
    return JSON.parse(contents) as { tokens?: unknown; last_refresh?: unknown } | null
  } catch {
    return undefined
  }
}

function codexTokens(contents: string): Record<string, unknown> | undefined {
  const tokens = codexFile(contents)?.tokens
  return tokens && typeof tokens === 'object' && !Array.isArray(tokens)
    ? (tokens as Record<string, unknown>)
    : undefined
}

/**
 * When a sandbox's copy ends, if Codex can use it at all: a copy made before POD-9360 has no
 * `last_refresh`, so Codex would send no login with it.
 */
export function codexSandboxCopyEnd(contents: string): number | undefined {
  if (!codexSandboxCopy.isCopy(contents) || !codexFile(contents)?.last_refresh) return undefined
  return codexSandboxCopy.project(contents)?.expiresAt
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
