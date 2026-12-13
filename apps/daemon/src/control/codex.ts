import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildCodexResponsesBody,
  CODEX_RESPONSES_URL,
  type CodexEffort,
  CodexHttpError,
  codexAccessTokenExpiryMs,
  codexResponsesHeaders,
  harnessAccount,
  hasValidCodexCredential,
  parseCodexAuthContents,
  parseCodexResponsesSse,
  truncateCodexError,
} from '@podium/harness'
import { HarnessAgent } from '@podium/model'
import { MACHINE_QUERY_KINDS, type QueryAnswer, type QueryParsedRequest } from '@podium/protocol'
import { type QueryRunContext, registerQueryKind } from '../machine-queries/kinds'

/**
 * Server-side LLM over this machine's Codex login (POD-4750), the machine query
 * `codex.complete` (POD-8028).
 *
 * The server names the machine from its login catalog; THIS daemon performs
 * the Codex Responses API call with the CLI-maintained token and returns ONLY
 * the model's reply. The token never leaves this machine. The prompt and the
 * answer are in the query's request and answer only: never logged, never saved.
 *
 * Read-only on purpose. OAuth refresh tokens are single-use (rotated on every
 * refresh), so a second refresher racing the Codex CLI over the same auth.json
 * leaves whichever side loses holding an already-used token — which permanently
 * wedges the login until `codex login` (the documented codex race,
 * openai/codex #10332; Hermes inherits the same bug). So the daemon never
 * refreshes or writes this file: it uses the CLI-maintained access token while
 * valid, always re-reads the file fresh so it picks up whatever the CLI last
 * rotated to, and surfaces an actionable error when expired rather than
 * rotating the shared credential. Moved verbatim from
 * `apps/server/src/codex-auth.ts` (deleted); only WHERE the file is read moved.
 */

type FetchLike = typeof fetch

export interface CodexDaemonAuth {
  accessToken: string
  /** Sent as the `chatgpt-account-id` header — the backend requires it. */
  accountId: string
}

/**
 * The daemon's own HTTPS budget (POD-4750 coordinator review: TWO TIMEOUTS).
 * Shorter than the query's 125 s time limit so a slow model comes back as this
 * machine's clear "model timed out" answer instead of a `timeout` refusal.
 */
export const CODEX_DAEMON_HTTP_TIMEOUT_MS = 110_000

/**
 * The account's Codex credential folder (POD-6532, F07). The account half of
 * the harness context (`harnessAccount`, POD-6534): its env is the one the
 * child gets for this credential home, so the daemon's OWN `CODEX_HOME` never
 * redirects which login answers — the Responses call reads the same auth.json
 * the inventory reported and the session runs under. Codex's selector is
 * always set from the home, so the machine env contributes nothing to the
 * folder and none is passed.
 */
function codexCredentialsDir(credentialHome: string | undefined): string {
  const { roots } = harnessAccount(HarnessAgent.enum.codex, credentialHome ?? homedir(), {})
  return roots.credentials ?? roots.state
}

/** `codexHome` is the shared own-login rule's override for the default account. */
export function codexAuthPathFor(credentialHome: string | undefined, codexHome?: string): string {
  return join(codexHome ?? codexCredentialsDir(credentialHome), 'auth.json')
}

/** Cheap sync check so the handler can fail fast with a clear message. */
export function codexLoginPresentOnHost(
  credentialHome: string | undefined,
  codexHome?: string,
): boolean {
  try {
    const path = codexAuthPathFor(credentialHome, codexHome)
    if (!existsSync(path)) return false
    return hasValidCodexCredential(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
}

function readAuthContents(credentialHome: string | undefined, codexHome?: string): string {
  const path = codexAuthPathFor(credentialHome, codexHome)
  try {
    return readFileSync(path, 'utf8')
  } catch {
    throw new CodexDaemonAuthError(
      `Codex isn't logged in on this machine — run \`codex login\` (looked in ${path}).`,
    )
  }
}

/** Actionable, credential-free failure — safe to send back to the server. */
export class CodexDaemonAuthError extends Error {}

/**
 * Resolve a usable token from the CLI-maintained auth file. Never refreshes —
 * see the module header. Each call re-reads the file, so a token a concurrent
 * codex session has rotated in is picked up automatically. After a 401, pass
 * the just-rejected token as `rejectedAccessToken`: if that same value is
 * still sitting in the file it is treated as unusable (and surfaces an error)
 * instead of looping; if the file now holds a different, valid token (the CLI
 * rotated it), that one is used and the retry self-heals.
 */
export async function resolveCodexDaemonAuth(
  credentialHome: string | undefined,
  opts: { codexHome?: string; rejectedAccessToken?: string } = {},
): Promise<CodexDaemonAuth> {
  const contents = readAuthContents(credentialHome, opts.codexHome)
  try {
    JSON.parse(contents)
  } catch {
    throw new CodexDaemonAuthError(
      `Codex auth file is corrupt: ${codexAuthPathFor(credentialHome, opts.codexHome)}`,
    )
  }
  const parsed = parseCodexAuthContents(contents)
  const token = parsed?.accessToken
  const expMs = token ? codexAccessTokenExpiryMs(token) : undefined
  const expired = !token || (expMs !== undefined && expMs <= Date.now())
  const rejected = opts.rejectedAccessToken !== undefined && token === opts.rejectedAccessToken
  if (!expired && !rejected && parsed) return parsed
  throw new CodexDaemonAuthError(
    "Codex access token is expired and Podium won't refresh it — refresh tokens are " +
      'single-use, and rotating one here would invalidate your Codex CLI sessions. Open a ' +
      'Codex session or run `codex login` to refresh it, then retry.',
  )
}

export type CodexCompleteOutcome =
  | { ok: true; text: string; toolCalls: { id: string; name: string; arguments: string }[] }
  | { ok: false; error: string }

/**
 * Run one Responses turn against this machine's login. Injectable fetch +
 * credential home make this unit-testable without a daemon: production passes
 * the management credential home and its own-login Codex home override.
 */
export async function runCodexComplete(
  deps: {
    credentialHome: string | undefined
    codexHome?: string
    fetchImpl?: FetchLike
    timeoutMs?: number
    /** The query's own signal: its time limit, the server's cancel, the end of the link. */
    signal?: AbortSignal
  },
  msg: QueryParsedRequest<typeof MACHINE_QUERY_KINDS.codexComplete>,
): Promise<CodexCompleteOutcome> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const timeoutMs = deps.timeoutMs ?? CODEX_DAEMON_HTTP_TIMEOUT_MS
  const signal = deps.signal
  const effort: CodexEffort = msg.effort
  let auth: CodexDaemonAuth
  try {
    auth = await resolveCodexDaemonAuth(deps.credentialHome, { codexHome: deps.codexHome })
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
  }
  const attempt = async (token: CodexDaemonAuth) => {
    const res = await fetchWithDaemonTimeout(
      fetchImpl,
      CODEX_RESPONSES_URL,
      {
        method: 'POST',
        headers: codexResponsesHeaders(token),
        body: JSON.stringify(buildCodexResponsesBody(msg.model, msg.messages, msg.tools, effort)),
      },
      timeoutMs,
      signal,
    )
    if (!res.ok) {
      throw new CodexHttpError(
        res.status,
        `codex ${res.status}: ${truncateCodexError(await res.text(), 400)}`,
      )
    }
    return parseCodexResponsesSse(await res.text())
  }
  try {
    const first = await attempt(auth)
    return { ok: true as const, text: first.text, toolCalls: first.toolCalls }
  } catch (err) {
    if (err instanceof CodexHttpError && err.status === 401) {
      // The token was rejected. Re-read once: a concurrent CLI session may
      // have rotated a fresh one in (self-heal); if the same value is still
      // there it is unusable — surface, never loop.
      try {
        const rotated = await resolveCodexDaemonAuth(deps.credentialHome, {
          codexHome: deps.codexHome,
          rejectedAccessToken: auth.accessToken,
        })
        const second = await attempt(rotated)
        return { ok: true as const, text: second.text, toolCalls: second.toolCalls }
      } catch (retryErr) {
        return {
          ok: false as const,
          error: retryErr instanceof Error ? retryErr.message : String(retryErr),
        }
      }
    }
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
  }
}

async function fetchWithDaemonTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  ms: number,
  stop: AbortSignal | undefined,
): Promise<Response> {
  const timeout = AbortSignal.timeout(ms)
  try {
    return await fetchImpl(url, {
      ...init,
      signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`codex model timed out after ${Math.round(ms / 1000)}s — ${url}`)
    }
    throw err
  }
}

/**
 * THE QUERY (POD-8028). The account's home (POD-6534): the credential home, else the snapshot's
 * machine home, never the daemon's own `homedir()`. A failure of the model call is the answer's
 * `ok: false` with its sentence, as the old frame carried it.
 */
export async function answerCodexTurn(
  request: QueryParsedRequest<typeof MACHINE_QUERY_KINDS.codexComplete>,
  ctx: Pick<QueryRunContext, 'managementAccount' | 'signal'>,
): Promise<QueryAnswer<typeof MACHINE_QUERY_KINDS.codexComplete>> {
  const account = await ctx.managementAccount?.()
  const outcome: CodexCompleteOutcome = account
    ? await runCodexComplete(
        {
          credentialHome: account.home,
          codexHome: account.ownLoginHomes?.codex,
          signal: ctx.signal,
        },
        request,
      )
    : { ok: false, error: 'Codex call refused: no account home on this machine' }
  return outcome.ok
    ? { ok: true, text: outcome.text, toolCalls: outcome.toolCalls }
    : { ok: false, error: outcome.error }
}

registerQueryKind(MACHINE_QUERY_KINDS.codexComplete, answerCodexTurn)
