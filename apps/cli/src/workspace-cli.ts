import { resolveAgentRelay } from '@podium/runtime/config'
import { declareFlags, flagTable, tryParseFlags } from './argv'

/**
 * `podium workspace fetch <issue|session>` — materialize another agent's
 * CURRENT working state (unpushed commits + dirty + untracked files) as a
 * read-only peek worktree on THIS machine. Fully lazy: the source
 * exports on demand and nothing is published or persisted; the source session
 * is never touched. `podium workspace clean` removes the peeks this session made.
 *
 * Both are machine commands on the server (POD-8073): the call waits up to 110 s for the
 * record; one that has not ended answers "not ready" with its step, and asking again waits on
 * the same record.
 */

const HELP = [
  'Usage: podium workspace <command>',
  '',
  '  fetch <issue|session>   Materialize that agent’s current working state',
  '                          (unpushed commits + dirty + untracked files) as a',
  '                          detached read-only peek worktree on this machine.',
  '                          Point-in-time pinning is not provided: you always',
  '                          fetch the state as of now.',
  '  clean                   Remove the peek worktrees this session fetched.',
  '',
  '  Only works inside a Podium-managed agent session (PODIUM_AGENT_RELAY).',
].join('\n')

/** The server's answer when its record had not ended in time (POD-8073). */
type NotReady = { ready: false; recordId: string; step: string; waitingFor: string }

/** EX_TEMPFAIL: not done yet; asking again waits on the same record. */
const NOT_READY_EXIT = 75

const isNotReady = (value: unknown): value is NotReady =>
  typeof value === 'object' && value !== null && (value as { ready?: unknown }).ready === false

const notReady = (r: NotReady, again: string) => ({
  text: `not ready: ${r.step}, waiting for ${r.waitingFor} (record ${r.recordId}). Ask again: ${again}`,
  exitCode: NOT_READY_EXIT,
})

type FetchResult = {
  path: string
  sameMachine: boolean
  sourceMachine: string
  branch: string
  headSha: string
  dirty: boolean
}

async function relay(
  endpoint: string,
  proc: string,
  input: Record<string, unknown>,
  doFetch: typeof fetch,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const res = await doFetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ router: 'workspace', proc, input }),
  })
  if (!res.ok) return { ok: false, error: `relay HTTP ${res.status}` }
  return (await res.json()) as { ok: boolean; result?: unknown; error?: string }
}

/** What each `podium workspace` command accepts (POD-3836): neither takes a flag. */
const WORKSPACE_FLAGS = flagTable(declareFlags({ known: [], booleans: ['help'] }), {
  fetch: {},
  clean: {},
})

export async function runWorkspaceCli(
  argv: string[],
  opts: { relayEndpoint?: string | undefined; fetchImpl?: typeof fetch },
): Promise<{ text: string; exitCode: number }> {
  const [command, ...rest] = argv
  if (!command || command === 'help' || argv.includes('--help') || argv.includes('-h')) {
    return { text: HELP, exitCode: command || argv.length ? 0 : 1 }
  }
  if (command !== 'fetch' && command !== 'clean') {
    return { text: `podium workspace: unknown command ${command} (see --help)`, exitCode: 1 }
  }
  // A flag neither command declares is refused rather than dropped (POD-3836):
  // `fetch` took the first bare token as the ref and ignored everything else.
  const flags = tryParseFlags(rest, WORKSPACE_FLAGS(command), {
    usage: `podium workspace ${command}`,
    keys: 'raw',
  })
  if (flags.error != null) return { text: `podium workspace: ${flags.error}`, exitCode: 1 }
  if (!opts.relayEndpoint) {
    return {
      text: 'podium workspace: PODIUM_AGENT_RELAY is not set — this command only works inside a Podium-managed agent session.',
      exitCode: 1,
    }
  }
  const doFetch = opts.fetchImpl ?? fetch
  try {
    if (command === 'clean') {
      const body = await relay(opts.relayEndpoint, 'clean', {}, doFetch)
      if (!body.ok)
        return { text: `podium workspace: ${body.error ?? 'clean failed'}`, exitCode: 1 }
      if (isNotReady(body.result)) return notReady(body.result, 'podium workspace clean')
      const removed = (body.result as { removed?: string[] } | undefined)?.removed ?? []
      return {
        text: removed.length
          ? `removed ${removed.length} peek worktree${removed.length === 1 ? '' : 's'}:\n${removed.join('\n')}`
          : 'no peek worktrees to remove',
        exitCode: 0,
      }
    }
    const ref = flags.positionals[0]
    if (!ref)
      return { text: 'podium workspace fetch: an issue or session ref is required', exitCode: 1 }
    const body = await relay(opts.relayEndpoint, 'fetch', { ref }, doFetch)
    if (!body.ok) return { text: `podium workspace: ${body.error ?? 'fetch failed'}`, exitCode: 1 }
    if (isNotReady(body.result)) return notReady(body.result, `podium workspace fetch ${ref}`)
    const r = body.result as FetchResult
    if (r.sameMachine) {
      return {
        text: `that agent runs on THIS machine (${r.sourceMachine}) — its worktree is directly readable at:\n${r.path}`,
        exitCode: 0,
      }
    }
    return {
      text: [
        `fetched workspace from ${r.sourceMachine} (branch ${r.branch || '(detached)'}, head ${r.headSha.slice(0, 12)}${r.dirty ? ', includes uncommitted changes' : ', clean tree'})`,
        r.path,
        '',
        'This is a READ-ONLY point-in-time copy (detached worktree) — inspect it, do not edit it.',
        'Remove your peeks when done: podium workspace clean',
      ].join('\n'),
      exitCode: 0,
    }
  } catch (err) {
    return {
      text: `podium workspace: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: 1,
    }
  }
}

/** Entry used by scripts/cli.ts. */
export async function workspaceCliMain(argv: string[]): Promise<void> {
  const out = await runWorkspaceCli(argv, { relayEndpoint: resolveAgentRelay() })
  ;(out.exitCode === 0 ? console.log : console.error)(out.text)
  if (out.exitCode !== 0) process.exitCode = out.exitCode
}
