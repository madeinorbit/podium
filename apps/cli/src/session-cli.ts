import {
  makeRelayIssueClient,
  newMessageId,
  pendingSendNote,
  repeatUntilAnswered,
} from '@podium/issue-client'
// The tier-1/2/3 session read models. These were three hand-copies here
// (`StatusWire`, `RecapWire`, `ReadWire` — inventory §2.1 #22) because
// `apps/cli` cannot import `apps/server`; `@podium/model` is the shared L0 home
// they were missing (POD-366).
import type {
  IssueId,
  SessionId,
  SessionReadResult,
  SessionRecapResult,
  SessionStatusResult,
} from '@podium/model'
import { CLOUD_PLACE, canonicalIssueCloseReason } from '@podium/model'
import { type SyncSubmitTransport, submitNow } from '@podium/protocol'
import { resolveAgentRelay } from '@podium/runtime/config'
import { declareFlags, flagTable, parseFlags, withUnknownFlagAs } from './argv'
import { operatorIssueClient, workspaceExitCode } from './operator-client'

type SessionResult = {
  ok: boolean
  queued?: boolean
  reason?: string
  disposition?: string
  wakeSelection?: { model: string; effort: string }
}
type SessionProc = { mutate(input: Record<string, unknown>): Promise<SessionResult> }
type SessionQuery = { query(input: Record<string, unknown>): Promise<unknown> }

/** `sessions.title` (#490): the agent names its OWN session — refusal (the user
 *  already named it) comes back as ok:false + reason, not as a thrown error. */
type TitleResult = { ok: boolean; name?: string; reason?: string }

/** `sessions.stop`: clean end; free worktree, keep branch. */
type StopResult = {
  ok: boolean
  reason?: string
  worktreeFreed?: boolean | 'asked'
  deferredKill?: boolean
}

export interface SessionControlClient extends SyncSubmitTransport {
  sessions: {
    sendText: SessionProc
    resumeAndSend: SessionProc
    continue: SessionProc
    /** Read toolkit tiers 1–4 (#237). */
    status: SessionQuery
    read: SessionQuery
    recap: SessionQuery
    ask: { mutate(input: Record<string, unknown>): Promise<unknown> }
    /** Self-titling (#490) — no sessionId: the server binds the CALLING session. */
    title: { mutate(input: Record<string, unknown>): Promise<TitleResult> }
    /** Clean end — no sessionId = stop the CALLING session. */
    stop: { mutate(input: Record<string, unknown>): Promise<StopResult> }
    /** Move a live session to another machine (POD-1386/POD-1424 exposing POD-642's
     *  `sessions.handoff`). Takes a `machineId`; the CLI resolves the name. */
    handoff: { mutate(input: Record<string, unknown>): Promise<HandoffResult> }
  }
  /** Read-only, and here ONLY to turn a human-typed machine name into the id the
   *  handoff contract requires. The list is already scoped to what this session
   *  may see, so resolving against it cannot name a machine it could not name. */
  machines: { list: { query(input?: unknown): Promise<unknown> } }
}

/** `sessions.handoff` output: `newCwd` is the worktree the import resolved on the
 *  target — a per-machine fact no caller can compute. */
type HandoffResult = { ok: boolean; newCwd?: string; notice?: string; reason?: string }

/**
 * What `podium session status` prints.
 *
 * The tier-1 read model itself is {@link SessionStatusResult} in @podium/model — the
 * shared L0 home that retired this file's hand-copied `StatusWire` (POD-366). The
 * runtime-status keys POD-1262 added on main were briefly re-declared here as
 * optional extras; that widening has now collapsed, exactly as it said it would,
 * because the projection carries them (`harness`, `contextUsagePercent`,
 * `nativeSubagents`, `subagents`). The name survives only as the local spelling
 * this file's renderers already use.
 */
export type StatusWire = SessionStatusResult

/** Tier-4 seance wire shape (modules/messages/gate `ask`). */
interface AskWire {
  answered: boolean
  questionId: string
  answer?: string
  ackId?: string
  reason?: string
  clamped?: boolean
  snapshot: { sessionId: SessionId; status: string; phase?: string; issueId?: IssueId } | null
}

function contextLabel(
  percent: number | null | undefined,
  reading?: StatusWire['contextUse'],
): string {
  if (percent == null) return 'unknown'
  return reading
    ? `${percent}% (${reading.state === 'lastKnown' ? 'last known' : 'live'}, observed ${reading.observedAt}, measured ${reading.value.measuredAt})`
    : `${percent}%`
}

/**
 * The subagent fan-out under a session (POD-1262). Native subagents the harness
 * reports by identity are named; the ones it only counts are reported as counted,
 * because "3 active" and "3 active, unnamed" are different facts about the harness.
 */
function renderSubagents(s: StatusWire): string | null {
  const lines: string[] = []
  const native = s.nativeSubagents ?? []
  for (const child of native) {
    lines.push(`  native ${child.id}${child.type ? ` type=${child.type}` : ''}`)
  }
  const unseenNative = s.nativeSubagentCount - native.length
  if (unseenNative > 0) lines.push(`  native ${unseenNative} active (identity unavailable)`)
  for (const child of s.subagents ?? []) {
    lines.push(
      `  session ${child.displayRef ?? child.sessionId} parent=${child.parentSessionId} ` +
        `harness=${child.harness} model=${child.model ?? 'default'} ` +
        `effort=${child.effort ?? 'default'} context=${contextLabel(child.contextUsagePercent, child.contextUse)} ` +
        `${child.status}/${child.phase}`,
    )
  }
  return lines.length ? `subagents:\n${lines.join('\n')}` : null
}

export function renderStatus(s: StatusWire): string {
  const driverSelection =
    s.requestedDriverId && s.requestedDriverId !== s.driverId
      ? `${s.driverId ?? 'unknown'} requested=${s.requestedDriverId} degraded=true`
      : (s.driverId ?? 'unknown')
  return [
    `${s.sessionId} ${s.status}/${s.phase}`,
    `runtime: driver=${driverSelection} harness=${s.harness ?? s.agentKind} model=${s.model ?? 'default'} effort=${s.effort ?? 'default'} context=${contextLabel(s.contextUsagePercent, s.contextUse)}`,
    `placement: machine=${s.machine ?? 'unknown'} account=${s.account ?? 'default'}`,
    `state: nativeSubagentCount=${s.nativeSubagentCount} draft=${s.draft ? 'yes' : 'no'}`,
    renderSubagents(s),
    s.error
      ? `error: ${s.error.class} (${s.error.retryable ? 'retryable' : 'not retryable'})`
      : null,
    s.issue
      ? `issue #${s.issue.seq} [${canonicalIssueCloseReason(s.issue.closedReason) ?? s.issue.closedReason ?? s.issue.stage}] ${s.issue.title}` +
        (s.issue.todos.length
          ? `\n  todos:\n${s.issue.todos.map((t) => `    ${t}`).join('\n')}`
          : '')
      : 'no issue bound',
    s.commits.length ? `commits:\n${s.commits.map((c) => `  ${c}`).join('\n')}` : 'commits: (none)',
    s.files.length
      ? `working tree:\n${s.files.map((f) => `  ${f}`).join('\n')}`
      : 'working tree: clean',
    `unacked messages: ${s.unackedMessages}`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n')
}

function renderRead(r: SessionReadResult): string {
  const body = r.items
    .map((i) => {
      const head = i.toolName ? `${i.role} [${i.toolName}] ${i.toolInput ?? ''}`.trim() : i.role
      return `--- ${head} ---\n${i.text}`.trim()
    })
    .join('\n')
  const truncationNotice = r.truncated ? '(truncated to the per-call cap)' : null
  const tail = [r.cursor && r.hasMore ? `(more: --cursor ${r.cursor})` : null, truncationNotice]
    .filter(Boolean)
    .join(' ')
  return [truncationNotice, body || '(no transcript items)', tail].filter(Boolean).join('\n')
}

function renderRecap(r: SessionRecapResult): string {
  return [
    r.restarted
      ? '(the saved recap position is from an older Podium; this recap starts at the newest items)'
      : null,
    r.recap,
    r.watermark
      ? `(watermark: ${r.watermark} — persisted; next recap covers only what follows)`
      : null,
  ]
    .filter(Boolean)
    .join('\n')
}

function renderAsk(a: AskWire): string {
  if (a.answered) return a.answer ?? '(empty answer)'
  const snap = a.snapshot
    ? ` — session ${a.snapshot.sessionId} is ${a.snapshot.status}${a.snapshot.phase ? `/${a.snapshot.phase}` : ''}`
    : ''
  return `no answer yet (question ${a.questionId} sent${a.clamped ? ', clamped' : ''})${snap}`
}

export class SessionCliError extends Error {}

/**
 * What each `podium session` command accepts (POD-3836).
 *
 * PER COMMAND. The set this replaces was shared by all of them, so `session send
 * --turns 5` and `session continue --force` were accepted and then ignored — and
 * `--force` in particular reads like it did something, since on `stop` it
 * overrides a refusal about unsaved work.
 */
const SESSION_FLAGS = flagTable(
  declareFlags({ known: [], booleans: ['json', 'outside-scope', 'help'] }),
  {
    send: { known: ['text', 'model', 'effort'], booleans: ['wake', 'force-unknown-model'] },
    'resume-and-send': { known: ['text', 'model', 'effort'], booleans: ['force-unknown-model'] },
    continue: {},
    status: {},
    read: { known: ['turns', 'cursor'] },
    recap: { known: ['since'] },
    ask: { known: ['question', 'timeout'] },
    title: {},
    handoff: { known: ['to'] },
    stop: { booleans: ['force'] },
  },
)

export function parseSessionArgs(argv: string[]): {
  command?: string
  args: Record<string, string | boolean>
  positionals: string[]
} {
  const [command, ...rest] = argv
  const { args, positionals } = withUnknownFlagAs(
    (m) => new SessionCliError(m),
    () =>
      parseFlags(rest, SESSION_FLAGS(command), {
        usage: `podium session${command ? ` ${command}` : ''}`,
        keys: 'raw',
      }),
  )
  return { ...(command ? { command } : {}), args, positionals }
}

function helpText(): string {
  return [
    'podium session <command> [arguments]',
    '',
    '  send <session-id> --text <message> [--wake] [--model <slug>] [--effort <level>] [--force-unknown-model] [--outside-scope]',
    '      Submit a real user turn. --wake durably queues it and resumes a parked session.',
    '  resume-and-send <session-id> --text <message> [--model <slug>] [--effort <level>] [--force-unknown-model] [--outside-scope]',
    '      Explicit spelling of send --wake.',
    '      Both commands: --model/--effort apply only when the session is woken.',
    '      Omit them to keep the harness resume behaviour. --force-unknown-model allows',
    '      an unlisted model; it never allows an unknown effort.',
    '  continue <session-id> [--outside-scope]',
    '      Type continue only when the running session is in an errored phase.',
    '  status <session-id|#issue> [--outside-scope]',
    '      Structured peek: actual runtime/context, visible subagents, phase, issue',
    '      state, commits, files, and unacked messages. No transcript text.',
    '  read <session-id> [--turns N] [--cursor C] [--outside-scope]',
    '      Bounded raw-transcript window (newest first page; --cursor pages back).',
    '      Hard-capped per call; every read is event-logged.',
    '  recap <session-id> [--since <watermark>] [--outside-scope]',
    '      Server-side summary since a watermark; returns recap + new watermark.',
    '      The watermark persists per caller, so repeated check-ins pay only for the delta.',
    '  ask <session-id> --question <text> [--timeout SECONDS] [--outside-scope]',
    "      The seance: send a question message (next-turn + wake — resumes a parked session's",
    '      full context), then wait (bounded) for the ack carrying the answer.',
    '  title "<title>"',
    '      Name THIS session (#490) — no session id: it always targets the calling',
    '      session. 3–5 words naming the thing, not the activity; it must distinguish',
    '      this session from the others on the same issue. Re-run to retitle as the',
    '      work becomes clear. A name the USER set always wins and is never overwritten.',
    '      Only works inside a Podium-managed agent session (PODIUM_AGENT_RELAY).',
    '  handoff <session-id> --to <machine> | --to cloud [--json]',
    '      Move a running agent with its conversation, branch and uncommitted files.',
    '      Pick a machine from `podium machine list` or use --to cloud to start a',
    '      sandbox with your login. You need access to both machines and an agent',
    '      that supports handoff.',
    '      Without a worktree, it goes on in the project folder there; its own work gets a',
    '      worktree and a branch. Files other people may have changed stay, and are named.',
    '  stop [<session-id>] [--force] [--outside-scope]',
    '      Cleanly end a session: stop its process, FREE the worktree, KEEP the branch',
    '      + transcript (reversible — resume recreates the worktree from the branch).',
    "      No id = stop THIS session (an agent's last act when done). Unsaved changes",
    '      keep the worktree; --force discards them. Stopping a session outside',
    '      your issue subtree requires --outside-scope (human permission asserted).',
  ].join('\n')
}

export async function runSessionCli(
  argv: string[],
  client: SessionControlClient,
  opts: { hasRelay?: boolean } = {},
): Promise<string> {
  if (argv.includes('--help') || argv.includes('-h')) return helpText()
  const { command, args, positionals } = parseSessionArgs(argv)
  if (!command || command === 'help') return helpText()
  // `podium session title "<title>"` (#490) — the ONLY session command that takes no
  // session id: it names the CALLING session, which the server binds from the relay
  // capability. Accepting an id here would be a lie (the server ignores it) and would
  // suggest an agent can rename its neighbours, which it cannot.
  if (command === 'title') {
    if (opts.hasRelay === false) {
      throw new SessionCliError(
        'PODIUM_AGENT_RELAY is not set — `session title` names the calling session, so it only works inside a Podium-managed agent session.',
      )
    }
    const title = positionals.join(' ').trim()
    if (!title) throw new SessionCliError('title needs a title: podium session title "…"')
    const r = await client.sessions.title.mutate({ name: title })
    if (!r.ok) throw new SessionCliError(r.reason ?? 'the title was not accepted')
    return args.json === true
      ? JSON.stringify({ command, ok: true, name: r.name ?? title })
      : `session titled "${r.name ?? title}"`
  }

  // `podium session stop [<id>]` — no id = stop the CALLING session.
  if (command === 'stop') {
    if (positionals.length > 1) throw new SessionCliError(`unexpected argument: ${positionals[1]}`)
    const sessionId = positionals[0]
    if (!sessionId && opts.hasRelay === false) {
      throw new SessionCliError(
        'PODIUM_AGENT_RELAY is not set — `session stop` without an id stops the calling session, so it only works inside a Podium-managed agent session (or pass an explicit session id).',
      )
    }
    const r = await client.sessions.stop.mutate({
      ...(sessionId ? { sessionId } : {}),
      ...(args.force === true ? { force: true } : {}),
    })
    if (!r.ok) throw new SessionCliError(r.reason ?? 'stop was not accepted')
    const parts = [
      sessionId ? `stopped ${sessionId}` : 'stopped this session',
      r.worktreeFreed === 'asked'
        ? 'worktree removal asked'
        : r.worktreeFreed
          ? 'worktree freed (branch kept)'
          : null,
      r.deferredKill ? 'process will exit after this turn' : null,
      r.reason ?? null,
    ].filter(Boolean)
    return args.json === true
      ? JSON.stringify({
          command: 'stop',
          ok: true,
          ...(sessionId ? { sessionId } : {}),
          worktreeFreed: r.worktreeFreed ?? false,
          deferredKill: r.deferredKill === true,
          ...(r.reason ? { reason: r.reason } : {}),
        })
      : parts.join('; ')
  }

  const sessionId = positionals[0]
  if (!sessionId) {
    throw new SessionCliError(
      `${command} needs a ${command === 'status' ? 'session id or #issue ref' : 'session id'}`,
    )
  }
  if (positionals.length > 1) throw new SessionCliError(`unexpected argument: ${positionals[1]}`)

  /**
   * `podium session handoff <id> --to <machine>` — POD-1386 exposing POD-642's
   * `sessions.handoff` to agents. The user-facing handoff has moved live sessions
   * between machines since POD-642; only the CLI door was missing.
   *
   * THE CLI RESOLVES A NAME AND NOTHING ELSE. It does not pre-check that the
   * target is online, or that `use` is granted, or that the harness is
   * exportable — the coordinator refuses all three, at apply time, with reasons
   * this layer cannot reconstruct (ADR 3 D8/D16: a dispatch-time check is stale
   * by the time a multi-leg transfer applies). A friendly local pre-flight would
   * flatten "refused" and "unreachable" into one client-side guess, which is the
   * distinction POD-381 deliberately kept.
   */
  if (command === 'handoff') {
    const selector = args.to
    if (typeof selector !== 'string' || selector.length === 0) {
      throw new SessionCliError(
        'handoff needs --to <machine> or --to cloud (see `podium machine list`)',
      )
    }
    const { selectMachine, MachineCliError } = await import('./machine-cli')
    let machineId: string = CLOUD_PLACE
    try {
      if (selector !== CLOUD_PLACE) {
        const machines = (await client.machines.list.query()) as Parameters<typeof selectMachine>[0]
        machineId = selectMachine(machines, selector).id
      }
    } catch (error) {
      // Same refusal, this command's error type — `podium session` reports
      // SessionCliError, and leaking a second class here would print the wrong prefix.
      throw error instanceof MachineCliError ? new SessionCliError(error.message) : error
    }
    let r: Awaited<ReturnType<typeof client.sessions.handoff.mutate>>
    try {
      r = await client.sessions.handoff.mutate({ sessionId, machineId })
    } catch (error) {
      // The relay gives up long before a move that first makes a sandbox can end.
      if (error instanceof Error && error.message === 'agent relay timed out')
        throw new SessionCliError(
          `no answer yet: a move can take several minutes, and Podium goes on with it. Do not ask again; \`podium session status ${sessionId}\` shows the machine it is on`,
        )
      throw error
    }
    if (!r.ok) throw new SessionCliError(r.reason ?? 'handoff was not accepted')
    return args.json === true
      ? JSON.stringify({ command, ok: true, sessionId, machineId, newCwd: r.newCwd, notice: r.notice })
      : `handed ${sessionId} to ${selector}${r.newCwd ? ` — now at ${r.newCwd}` : ''}${r.notice ? `\n${r.notice}` : ''}`
  }

  // Read toolkit tiers 1–2 (#237).
  if (command === 'status') {
    const s = (await client.sessions.status.query({ ref: sessionId })) as StatusWire
    return args.json === true ? JSON.stringify({ command, ok: true, data: s }) : renderStatus(s)
  }
  if (command === 'read') {
    if (args.turns !== undefined && !/^\d+$/.test(String(args.turns))) {
      throw new SessionCliError('--turns must be a positive integer')
    }
    const r = (await client.sessions.read.query({
      sessionId,
      ...(args.turns !== undefined ? { turns: Number(args.turns) } : {}),
      ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
    })) as SessionReadResult
    return args.json === true ? JSON.stringify({ command, ok: true, data: r }) : renderRead(r)
  }
  // Tier 3 (#237): delta-priced server-side recap.
  if (command === 'recap') {
    const r = (await client.sessions.recap.query({
      sessionId,
      ...(typeof args.since === 'string' ? { since: args.since } : {}),
    })) as SessionRecapResult
    return args.json === true ? JSON.stringify({ command, ok: true, data: r }) : renderRecap(r)
  }
  // Tier 4 (#237): the seance.
  if (command === 'ask') {
    const question = args.question
    if (typeof question !== 'string' || question.length === 0) {
      throw new SessionCliError('ask needs --question')
    }
    if (question.length > 32_768) throw new SessionCliError('question exceeds 32768 characters')
    if (args.timeout !== undefined && !/^\d+$/.test(String(args.timeout))) {
      throw new SessionCliError('--timeout must be a whole number of seconds')
    }
    const a = (await client.sessions.ask.mutate({
      sessionId,
      question,
      ...(args.timeout !== undefined ? { timeoutSeconds: Number(args.timeout) } : {}),
    })) as AskWire
    return args.json === true ? JSON.stringify({ command, ok: true, data: a }) : renderAsk(a)
  }

  let result: SessionResult
  let action: string
  let messageId: string | undefined
  if (command === 'send' || command === 'resume-and-send') {
    const text = args.text
    if (typeof text !== 'string' || text.length === 0) {
      throw new SessionCliError(`${command} needs --text`)
    }
    if (text.length > 32_768) throw new SessionCliError('message exceeds 32768 characters')
    const wake = command === 'resume-and-send' || args.wake === true
    // The mutationId IS the message id (POD-4763): one for every attempt, so a
    // repeat after a relay timeout is the same message.
    messageId = newMessageId()
    const request = {
      sessionId,
      text,
      mutationId: messageId,
      ...(typeof args.model === 'string' ? { model: args.model } : {}),
      ...(typeof args.effort === 'string' ? { effort: args.effort } : {}),
      ...(args['force-unknown-model'] === true ? { forceUnknownModel: true } : {}),
    }
    const proc = wake ? client.sessions.resumeAndSend : client.sessions.sendText
    result = await repeatUntilAnswered(() => proc.mutate(request))
    action = wake ? 'resume-and-send' : 'send'
  } else if (command === 'continue') {
    // On the sync write entry point (POD-6416), over tRPC or an agent's relay.
    // LEGACY(remove-after: 2027-03): an older server has no `sync.submit` and
    // takes the command's own route.
    result = await submitNow<SessionResult>(
      client,
      'sessions.continue',
      { sessionId },
      {
        action: 'continue this session',
        legacy: async () => await client.sessions.continue.mutate({ sessionId }),
      },
    )
    action = 'continue'
  } else {
    throw new SessionCliError(`unknown command: ${command}\n\n${helpText()}`)
  }

  if (!result.ok) throw new SessionCliError(result.reason ?? `${action} was not accepted`)
  // Honest outcome (#834): `held` (issue-addressed with no live session) and
  // `spawning` are named; a plain session send resolves to delivered/queued.
  // A send still on its way says what happens if it never arrives (POD-4778).
  const outcome =
    result.disposition === 'held'
      ? 'held for the issue’s next session'
      : result.disposition === 'spawning'
        ? 'waking a session to receive it'
        : result.queued || result.disposition === 'queued'
          ? 'queued for delivery'
          : action === 'continue'
            ? 'continued'
            : 'sent'
  const pending =
    result.queued === true || ['held', 'spawning', 'queued'].includes(result.disposition ?? '')
  const text =
    pending && messageId !== undefined
      ? `${outcome} as ${messageId}; ${pendingSendNote(messageId)}`
      : outcome
  const selectionFlags =
    args.model !== undefined || args.effort !== undefined || args['force-unknown-model'] === true
  const warning =
    selectionFlags && !result.wakeSelection
      ? 'Warning: the server did not confirm the wake selection; an older server may have ignored --model/--effort. Check session status.'
      : undefined
  const selectionNote = result.wakeSelection
    ? `wake selection: model=${result.wakeSelection.model} effort=${result.wakeSelection.effort}`
    : undefined
  return args.json === true
    ? JSON.stringify({
        command: action,
        ok: true,
        sessionId,
        queued: result.queued === true,
        ...(result.disposition ? { disposition: result.disposition } : {}),
        ...(result.wakeSelection ? { wakeSelection: result.wakeSelection } : {}),
        ...(warning ? { warning } : {}),
      })
    : [text, selectionNote, warning].filter(Boolean).join('\n')
}

export async function sessionCliMain(argv: string[]): Promise<void> {
  const relay = resolveAgentRelay()
  const outsideScope = argv.includes('--outside-scope')
  const client = (relay
    ? makeRelayIssueClient(relay, { outsideScope })
    : operatorIssueClient()) as unknown as SessionControlClient
  try {
    console.log(await runSessionCli(argv, client, { hasRelay: Boolean(relay) }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: message }))
    else console.error(`podium session: ${message}`)
    process.exitCode = workspaceExitCode(error) ?? 1
  }
}
