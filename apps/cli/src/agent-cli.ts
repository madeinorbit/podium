/**
 * `podium agent` — cross-harness subagent spawn + bounded await (#237)
 *   spawn --harness <claude-code|codex|...> (--issue <ref> | --new "title" [--repo <path>])
 *         --prompt "…" [--title "…"] [--worktree] [--model M] [--effort E]
 *         [--profile <name>] [--credential <label|id|none>]
 *         [--workflow-run-id X] [--workflow-step-id Y]
 *   await <sessionId> [--timeout <seconds>]
 *
 * The child is a FULL Podium session (real PTY, visible in the UI, human-
 * attachable) spawned on the target issue; the caller becomes its parent
 * (spawnedBy provenance → parent-grade clamps: interrupt + wake). Drive the
 * child with ordinary `podium mail send`; `await` is BOUNDED — it returns the
 * child's ack/settle result or "still working" + a status snapshot, never hangs.
 * The workflow flags are #285 pass-through metadata (uninterpreted).
 * `--title` is the spawner-prescribed child session name
 * (curated name slot); distinct from `--new "title"` which names the ISSUE.
 */

import {
  type CommandStatusClient,
  commandText,
  isEnded,
  makeRelayIssueClient,
  newRequestId,
  pendingSendNote,
  readCommand,
  repeatUntilAnswered,
} from '@podium/issue-client'
import { CLOUD_PLACE, cloudPlaceFromFlags, type IssueId, type SessionId } from '@podium/model'
import { resolveAgentRelay } from '@podium/runtime/config'
import { flagTable } from './argv'
import { MailCliError, MESSAGING_GLOBAL_FLAGS, parseMailArgs } from './mail-cli'
import { operatorIssueClient, workspaceExitCode } from './operator-client'
import { renderStatus, type StatusWire } from './session-cli'

type Proc = { mutate(input?: unknown): Promise<unknown> }
type Query = { query(input?: unknown): Promise<unknown> }

export interface AgentClient {
  messages: {
    spawnAgent: Proc
    awaitAgent: Proc
  }
  sessions: {
    status: Query
  }
  /** The start's record (`effects.wait`), when the server serves it. */
  effects?: CommandStatusClient['effects']
}

/**
 * Where a spawn's start stands (POD-8365): the spawn answers before its `session.launch` record
 * runs, so this reads the record once, in the words every client app shows ("Waiting for
 * <machine> (offline)"), and says how to follow it. The child is already spawned, so a failed
 * read only drops the words.
 */
async function startLine(client: AgentClient, effectId: string): Promise<string> {
  const follow = `follow: podium command show ${effectId} --wait`
  if (client.effects === undefined) return follow
  try {
    const reply = await readCommand(client, effectId)
    const line = commandText(reply).line
    return isEnded(reply.record.effect.status) ? line : `${line} (${follow})`
  } catch {
    return follow
  }
}

function helpText(): string {
  return [
    'podium agent <command> [arguments]',
    '',
    '  spawn --prompt "…" (--issue <ref> | --new "title" [--repo <path>])',
    '        [--title "…"] [--harness <claude-code|codex|grok|opencode|cursor>]',
    '        [--profile <name>] [--worktree] [--model M] [--effort E] [--force-unknown-model]',
    '        [--credential <label | id | none>] [--workflow-run-id X] [--workflow-step-id Y]',
    '        [--machine cloud [--sandbox task|own|parent|<id>] [--size small|medium|large]',
    '        [--provider <id>]]',
    '      Spawn a full Podium agent session on an issue; the prompt is its first',
    '      turn and you become its parent (interrupt + wake rights). An issue is',
    '      never created implicitly — --new is the explicit create path.',
    '      --title names the child session (sidebar label) at spawn; omit to let',
    '      the child self-title. --new names the ISSUE, not the session.',
    '      --profile starts from that agent profile (see `podium profile list`);',
    "      without it the issue's profile, harness, model and effort apply",
    "      (a different --harness drops the issue's model and effort).",
    '      --harness/--model/--effort go on top. With --workflow-run-id and',
    '      --workflow-step-id, a step that names an agent profile starts from it',
    '      as the run pinned it.',
    '      --model/--effort are checked against the live model catalog; pass',
    '      --force-unknown-model to spawn a deliberately unlisted model slug.',
    '      --credential picks the login or key the child runs on: a credential',
    '      label (any case) or id that the person you act for can use, or `none`',
    "      for the harness's own login on the machine. Without it the person's",
    '      default for that harness applies. An unknown or ambiguous label is',
    '      refused before anything starts.',
    "      --machine cloud runs the child in a cloud sandbox: the task's by default",
    '      (one is made when it has none), or the one --sandbox names. --sandbox own',
    '      gives this child its own, on a branch of its own cut from the task branch;',
    '      its commits come back as that branch each time it settles, never merged.',
    '      Agents get 10 spawns per target issue per UTC day; the output shows',
    '      how many are used. A refusal starts nothing and exits 1 with the reason',
    "      on stderr (--json: ok:false on stdout). Check each spawn's exit status.",
    '      The spawn answers before the child starts: `start:` says where its start',
    '      stands (waiting for an offline machine, or how it ended). Follow it with',
    '      `podium command show <id> --wait`.',
    '  await <sessionId> [--timeout <seconds, default 30, max 300>]',
    '      Bounded wait: returns the child\'s ack or settle state, or "still',
    '      working" plus a status snapshot at the deadline. Never hangs. Done means',
    '      that nothing of the child runs any more, its own commands included.',
    '  status <sessionId|issue-ref>',
    '      Report actual harness/model/effort/context, phase, issue state, and',
    '      every visible native or Podium child subagent.',
    '',
    'Drive a running child with `podium mail send --to <sessionId> …`;',
    'cancel = `podium mail send --urgency interrupt` (parent-grade).',
  ].join('\n')
}

/**
 * What each `podium agent` command accepts (POD-3836). `spawn`'s list used to
 * live inline in its own case arm and applied to spawn ALONE, so a spawn flag
 * typed on `await` or `status` was accepted there and ignored.
 */
const AGENT_FLAGS = flagTable(MESSAGING_GLOBAL_FLAGS, {
  spawn: {
    known: [
      'harness',
      'issue',
      'new',
      'repo',
      'prompt',
      'title',
      'model',
      'effort',
      'profile',
      'credential',
      'machine',
      'sandbox',
      'size',
      'provider',
      'workflow-run-id',
      'workflow-step-id',
    ],
    booleans: ['worktree', 'force-unknown-model'],
  },
  await: { known: ['timeout'] },
  status: {},
})

/** What a child left running after its turn, in words; '' for nothing. */
function leftRunning(
  left: { agents: number; commands: number; timers: number } | undefined,
): string {
  if (!left) return ''
  return (['agents', 'commands', 'timers'] as const)
    .filter((kind) => left[kind] > 0)
    .map((kind) => `${left[kind]} ${left[kind] === 1 ? kind.slice(0, -1) : kind}`)
    .join(', ')
}

export async function runAgentCli(argv: string[], client: AgentClient): Promise<string> {
  if (argv.includes('--help') || argv.includes('-h')) return helpText()
  const { command, args, positionals } = parseMailArgs(argv, {
    tool: 'agent',
    flagsFor: AGENT_FLAGS,
  })
  if (!command || command === 'help') return helpText()
  const asJson = args.json === true
  const done = (text: string, data: unknown): string =>
    asJson ? JSON.stringify({ command, ok: true, data }) : text

  switch (command) {
    case 'spawn': {
      const prompt = args.prompt
      if (typeof prompt !== 'string' || !prompt) throw new MailCliError('spawn needs --prompt')
      if (typeof args.issue !== 'string' && typeof args.new !== 'string') {
        throw new MailCliError('spawn needs --issue <ref> or --new "title"')
      }
      // A child runs where its task is; the cloud is the one place it may be sent to by name.
      if (args.machine !== undefined && args.machine !== CLOUD_PLACE) {
        throw new MailCliError(
          'spawn takes --machine cloud only; a child runs on the machine its issue is on',
        )
      }
      const cloud = cloudPlaceFromFlags(args)
      // One id for every attempt (POD-4763): a rerun after a relay timeout
      // answers with the child the first attempt started, not a second child.
      const request = {
        requestId: newRequestId(),
        prompt,
        ...(typeof args.issue === 'string' ? { issue: args.issue } : {}),
        ...(typeof args.new === 'string' ? { newTitle: args.new } : {}),
        ...(typeof args.repo === 'string' ? { repo: args.repo } : {}),
        ...(typeof args.harness === 'string' ? { harness: args.harness } : {}),
        ...(typeof args.title === 'string' ? { title: args.title } : {}),
        ...(args.worktree === true ? { worktree: true } : {}),
        ...(typeof args.model === 'string' ? { model: args.model } : {}),
        ...(typeof args.effort === 'string' ? { effort: args.effort } : {}),
        ...(args['force-unknown-model'] === true ? { force: true } : {}),
        ...(typeof args['workflow-run-id'] === 'string'
          ? { workflowRunId: args['workflow-run-id'] }
          : {}),
        ...(typeof args['workflow-step-id'] === 'string'
          ? { workflowStepId: args['workflow-step-id'] }
          : {}),
        ...(typeof args.profile === 'string' ? { agentProfile: args.profile } : {}),
        ...(typeof args.credential === 'string' ? { credential: args.credential } : {}),
        ...(cloud ? { cloud } : {}),
      }
      const r = (await repeatUntilAnswered(() => client.messages.spawnAgent.mutate(request))) as {
        ok: boolean
        sessionId: SessionId
        issueId: IssueId
        issueSeq: number
        cwd: string
        agentId: string
        harness: string
        model: string | null
        effort: string | null
        machine: string | null
        /** The task as this caller's message to the child (POD-4778). */
        promptMessageId?: string
        /** Today's budgeted spawns on the target issue; absent for operator spawns. */
        spawnBudget?: { used: number; limit: number }
        /** The start's `session.launch` record: it may still wait for its machine. */
        effectId?: string
      }
      const start = r.effectId === undefined ? undefined : await startLine(client, r.effectId)
      return done(
        `spawned ${r.agentId} on issue #${r.issueSeq} (${r.cwd})\n` +
          `  harness=${r.harness} model=${r.model ?? 'default'} effort=${r.effort ?? 'default'} machine=${r.machine ?? 'unknown'}\n` +
          (start ? `  start:  ${start}\n` : '') +
          (r.promptMessageId
            ? `  task:   ${r.promptMessageId} — ${pendingSendNote(r.promptMessageId)}\n`
            : '') +
          (r.spawnBudget
            ? `  budget: spawn ${r.spawnBudget.used}/${r.spawnBudget.limit} today on #${r.issueSeq} (per issue, resets 00:00 UTC)\n`
            : '') +
          `  drive:  podium mail send --to ${r.sessionId} --body "…"\n` +
          `  await:  podium agent await ${r.sessionId}`,
        r,
      )
    }
    case 'status': {
      const ref = positionals[0]
      if (!ref) throw new MailCliError('status needs a session id or issue ref')
      if (positionals.length > 1) throw new MailCliError(`unexpected argument: ${positionals[1]}`)
      const status = (await client.sessions.status.query({ ref })) as StatusWire
      return done(renderStatus(status), status)
    }
    case 'await': {
      const sessionId = positionals[0]
      if (!sessionId) throw new MailCliError('await needs a session id')
      const timeout = typeof args.timeout === 'string' ? Number(args.timeout) : undefined
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0 || timeout > 300)) {
        throw new MailCliError('--timeout must be 0-300 seconds')
      }
      const r = (await client.messages.awaitAgent.mutate({
        sessionId,
        ...(timeout !== undefined ? { timeoutSeconds: timeout } : {}),
      })) as {
        done: boolean
        result: string
        ack?: { id: string; body: string }
        snapshot?: {
          status?: string
          state?: string
          waitingOn?: { agents: number; commands: number; timers: number }
          need?: { kind?: string; summary?: string }
          error?: { class?: string; retryable?: boolean }
        } | null
      }
      const state = r.snapshot
        ? `${r.snapshot.status}${r.snapshot.state ? `/${r.snapshot.state}` : ''}`
        : ''
      if (r.result === 'acked' && r.ack) {
        return done(`acked (${r.ack.id}): ${r.ack.body}`, r)
      }
      // Actionable terminal states — parent must see blocked vs done vs gone
      // at a glance (docs/agent-comms-target.html §09-D overnight-stall fix).
      if (r.result === 'blocked') {
        if (r.snapshot?.state === 'error') {
          const err = r.snapshot?.error
          const detail = err?.class
            ? `${err.class}${err.retryable ? ' (retryable)' : ''}`
            : 'errored'
          return done(`blocked: child errored — ${detail}${state ? ` [${state}]` : ''}`, r)
        }
        const need = r.snapshot?.need
        const detail = need?.summary
          ? need.summary
          : need?.kind === 'permission'
            ? 'needs permission'
            : 'needs a question answered'
        return done(`blocked: ${detail}${state ? ` [${state}]` : ''}`, r)
      }
      if (r.result === 'done') {
        return done(`done${state ? ` (${state})` : ''}`, r)
      }
      if (r.result === 'gone') {
        if (!r.snapshot) return done('gone: session no longer exists', r)
        return done(`gone (exited without reporting)${state ? ` [${state}]` : ''}`, r)
      }
      if (r.result === 'unknown') {
        return done(`state unknown (${state}) — nothing heard from it; read status`, r)
      }
      const left = leftRunning(r.snapshot?.waitingOn)
      if (left)
        return done(`still working: its turn ended and left ${left} running — re-run await`, r)
      return done(`still working (${state}) — re-run await or read status`, r)
    }
    default:
      throw new MailCliError(`unknown command: ${command}\n\n${helpText()}`)
  }
}

export async function agentCliMain(argv: string[]): Promise<void> {
  const relay = resolveAgentRelay()
  const outsideScope = argv.includes('--outside-scope')
  const client = (relay
    ? makeRelayIssueClient(relay, { outsideScope })
    : operatorIssueClient()) as unknown as AgentClient
  try {
    console.log(await runAgentCli(argv, client))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: message }))
    else console.error(`podium agent: ${message}`)
    process.exitCode = workspaceExitCode(error) ?? 1
  }
}
