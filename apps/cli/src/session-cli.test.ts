import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ALL_ISSUE_STATUSES, isIssueStage } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  parseSessionArgs,
  renderStatus,
  runSessionCli,
  type SessionControlClient,
} from './session-cli'

/** Every send carries the message id its CLI minted (POD-4763). */
const MESSAGE_ID = expect.stringMatching(
  /^msg_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
)

const STATUS = {
  sessionId: 's1',
  agentKind: 'claude-code',
  status: 'live',
  phase: 'working',
  machine: 'buildbox',
  harness: 'claude-code',
  driverId: 'claude-pty',
  requestedDriverId: 'opencode-server',
  model: 'claude-opus-4-8',
  effort: 'high',
  contextUsagePercent: 22.3,
  account: 'native:claude-code',
  error: null,
  draft: true,
  nativeSubagentCount: 2,
  nativeSubagents: [{ id: 'native-1', type: 'Explore' }],
  subagents: [
    {
      sessionId: 'child1',
      displayRef: 'POD-7-B',
      parentSessionId: 's1',
      harness: 'codex',
      model: 'gpt-5.7',
      effort: 'medium',
      contextUsagePercent: 10,
      status: 'live',
      phase: 'working',
    },
  ],
  issue: { seq: 7, stage: 'in_progress', title: 'T', todos: ['[ ] a'] },
  commits: ['abc123 feat: x'],
  files: ['## branch', ' M a.ts'],
  unackedMessages: 2,
}

const READ = {
  items: [{ role: 'assistant', text: 'hello' }],
  cursor: 'c9',
  hasMore: true,
  truncated: false,
}

const RECAP = {
  sessionId: 's1',
  recap: 'Recap: 1 user / 1 assistant turns, 0 tool calls',
  watermark: 'w2',
  newItems: 2,
  delta: true,
}

const NOW_ISO = '2026-08-02T12:00:00.000Z'

const ASK = {
  answered: true,
  questionId: 'msg_q1',
  answer: 'the port is 18787',
  ackId: 'msg_a1',
  snapshot: { sessionId: 's1', status: 'live', phase: 'working' },
}

function client(
  result: {
    ok: boolean
    queued?: boolean
    reason?: string
    wakeSelection?: { model: string; effort: string }
  } = { ok: true },
  ask: unknown = ASK,
  title: { ok: boolean; name?: string; reason?: string } = { ok: true, name: 'Named thing' },
  status: unknown = STATUS,
  stop: {
    ok: boolean
    reason?: string
    worktreeFreed?: boolean | 'asked'
    deferredKill?: boolean
  } = { ok: true, worktreeFreed: true, deferredKill: true },
  handoff: { ok: boolean; newCwd?: string; reason?: string } = {
    ok: true,
    newCwd: '/home/till/podium-repos/podium-abc/.worktrees/issue-7',
  },
) {
  return {
    sessions: {
      sendText: { mutate: vi.fn(async () => result) },
      resumeAndSend: { mutate: vi.fn(async () => result) },
      continue: { mutate: vi.fn(async () => result) },
      status: { query: vi.fn(async (): Promise<unknown> => status) },
      read: { query: vi.fn(async (): Promise<unknown> => READ) },
      recap: { query: vi.fn(async (): Promise<unknown> => RECAP) },
      ask: { mutate: vi.fn(async (): Promise<unknown> => ask) },
      title: { mutate: vi.fn(async () => title) },
      stop: { mutate: vi.fn(async () => stop) },
      handoff: { mutate: vi.fn(async () => handoff) },
    },
    machines: { list: { query: vi.fn(async (): Promise<unknown> => MACHINES) } },
  } satisfies SessionControlClient
}

/** Two visible machines, so name resolution has something to get wrong. */
const MACHINES = [
  {
    id: 'm-here',
    name: 'ludovico',
    hostname: 'ludovico',
    online: true,
    lastSeenAt: NOW_ISO,
    use: 'granted',
  },
  {
    id: 'm-there',
    name: 'quiet-box',
    hostname: 'quiet-box.example.net',
    online: true,
    lastSeenAt: NOW_ISO,
    use: 'granted',
  },
]

describe('podium session CLI', () => {
  it('parses boolean flags without consuming positionals', () => {
    expect(parseSessionArgs(['send', '--wake', 's1', '--text', 'hello'])).toEqual({
      command: 'send',
      args: { wake: true, text: 'hello' },
      positionals: ['s1'],
    })
  })

  describe('handoff', () => {
    it('sends Cloud as a place even with no other machine', async () => {
      const c = client()
      await runSessionCli(['handoff', 's1', '--to', 'cloud'], c)
      expect(c.machines.list.query).not.toHaveBeenCalled()
      expect(c.sessions.handoff.mutate).toHaveBeenCalledWith({
        sessionId: 's1',
        machineId: 'cloud',
      })
    })

    it('resolves the machine name to an id and reports where the session landed', async () => {
      const c = client()
      await expect(runSessionCli(['handoff', 's1', '--to', 'quiet-box'], c)).resolves.toBe(
        'handed s1 to quiet-box — now at /home/till/podium-repos/podium-abc/.worktrees/issue-7',
      )
      expect(c.sessions.handoff.mutate).toHaveBeenCalledWith({
        sessionId: 's1',
        machineId: 'm-there',
      })
    })

    it('needs a target', async () => {
      await expect(runSessionCli(['handoff', 's1'], client())).rejects.toThrow(
        /handoff needs --to <machine>/u,
      )
    })

    it('says that a slow move goes on when the relay stops waiting', async () => {
      const c = client()
      c.sessions.handoff.mutate.mockRejectedValueOnce(new Error('agent relay timed out'))
      await expect(runSessionCli(['handoff', 's1', '--to', 'cloud'], c)).rejects.toThrow(
        /no answer yet: .*Podium goes on with it.*podium session status s1/u,
      )
    })

    it('refuses an unknown machine name without calling handoff', async () => {
      const c = client()
      await expect(runSessionCli(['handoff', 's1', '--to', 'quiet'], c)).rejects.toThrow(
        /no visible machine named 'quiet'/u,
      )
      expect(c.sessions.handoff.mutate).not.toHaveBeenCalled()
    })

    it('surfaces the server refusal rather than reconstructing one locally', async () => {
      // The coordinator refuses at apply time and owns the reason (offline vs
      // denied vs unexportable harness). The CLI must pass it through verbatim.
      const c = client(undefined, undefined, undefined, undefined, undefined, {
        ok: false,
        reason: 'handoff target unreachable',
      })
      await expect(runSessionCli(['handoff', 's1', '--to', 'quiet-box'], c)).rejects.toThrow(
        'handoff target unreachable',
      )
    })
  })

  it('sends a real turn to a running session', async () => {
    const c = client()
    await expect(runSessionCli(['send', 's1', '--text', 'hello'], c)).resolves.toBe('sent')
    expect(c.sessions.sendText.mutate).toHaveBeenCalledWith({
      mutationId: MESSAGE_ID,
      sessionId: 's1',
      text: 'hello',
    })
    expect(c.sessions.resumeAndSend.mutate).not.toHaveBeenCalled()
  })

  it('[POD-4763] repeats a send that got no answer under the same message id', async () => {
    const c = client()
    c.sessions.sendText.mutate.mockRejectedValueOnce(new Error('agent relay timed out'))
    await expect(runSessionCli(['send', 's1', '--text', 'hello'], c)).resolves.toBe('sent')
    const [first, second] = c.sessions.sendText.mutate.mock.calls.map(
      (call) => (call as unknown[])[0],
    )
    expect(second).toEqual(first)
    expect(first).toMatchObject({ mutationId: MESSAGE_ID })
  })

  it('wake-send uses the durable resumeAndSend path', async () => {
    const c = client({ ok: true, queued: true })
    await expect(runSessionCli(['send', 's1', '--text', 'continue', '--wake'], c)).resolves.toMatch(
      /^queued for delivery as (msg_[0-9a-f-]{36}); if it cannot be delivered you will be told at your next turn — 'podium mail status \1' shows where it is$/,
    )
    expect(c.sessions.resumeAndSend.mutate).toHaveBeenCalledWith({
      mutationId: MESSAGE_ID,
      sessionId: 's1',
      text: 'continue',
    })
  })

  it.each([
    ['send', '--wake'],
    ['resume-and-send'],
  ])('passes explicit wake flags through %s', async (...command) => {
    const c = client({ ok: true, queued: true })
    await runSessionCli(
      [
        ...command,
        's1',
        '--text',
        'hello',
        '--model',
        'gpt-5.6',
        '--effort',
        'high',
        '--force-unknown-model',
      ],
      c,
    )
    expect(c.sessions.resumeAndSend.mutate).toHaveBeenCalledWith({
      sessionId: 's1',
      text: 'hello',
      mutationId: MESSAGE_ID,
      model: 'gpt-5.6',
      effort: 'high',
      forceUnknownModel: true,
    })
  })

  it.each([
    ['send', '--wake'],
    ['resume-and-send'],
  ])('%s prints the selection the server applied', async (...command) => {
    const out = await runSessionCli(
      [...command, 's1', '--text', 'hello', '--model', 'gpt-5.6', '--effort', 'high'],
      client({ ok: true, wakeSelection: { model: 'gpt-5.6', effort: 'high' } }),
    )
    expect(out).toContain('wake selection: model=gpt-5.6 effort=high')
    expect(out).not.toContain('Warning:')
  })

  it.each([
    ['send', '--wake'],
    ['resume-and-send'],
  ])('%s warns when an older server does not echo the selection', async (...command) => {
    const out = await runSessionCli(
      [...command, 's1', '--text', 'hello', '--model', 'gpt-5.6'],
      client(),
    )
    expect(out).toContain('Warning: the server did not confirm the wake selection')
    expect(out).toContain('an older server may have ignored --model/--effort')
  })

  it('includes the confirmed selection or missing-echo warning in JSON', async () => {
    const argv = ['resume-and-send', 's1', '--text', 'hello', '--model', 'gpt-5.6', '--json']
    const confirmed = JSON.parse(
      await runSessionCli(
        argv,
        client({
          ok: true,
          wakeSelection: { model: 'gpt-5.6', effort: 'auto' },
        }),
      ),
    )
    expect(confirmed.wakeSelection).toEqual({ model: 'gpt-5.6', effort: 'auto' })
    expect(confirmed.warning).toBeUndefined()
    expect(JSON.parse(await runSessionCli(argv, client())).warning).toContain(
      'an older server may have ignored --model/--effort',
    )
  })

  it('continue uses the phase-gated session operation', async () => {
    const c = client()
    await expect(runSessionCli(['continue', 's1'], c)).resolves.toBe('continued')
    expect(c.sessions.continue.mutate).toHaveBeenCalledWith({ sessionId: 's1' })
  })

  it('surfaces a rejected session operation', async () => {
    await expect(
      runSessionCli(
        ['send', 's1', '--text', 'hello'],
        client({ ok: false, reason: 'not running' }),
      ),
    ).rejects.toThrow('not running')
  })

  it('help documents direct, wake, and continue semantics', async () => {
    const out = await runSessionCli(['help'], client())
    expect(out).toContain('send <session-id>')
    expect(out).toContain('resume-and-send')
    expect(out).toContain('continue <session-id>')
    for (const command of ['send', 'resume-and-send']) {
      const usage = out.split('\n').find((line) => line.startsWith(`  ${command} `))
      expect(usage).toContain('--model <slug>')
      expect(usage).toContain('--effort <level>')
      expect(usage).toContain('--force-unknown-model')
    }
    expect(out).toContain('apply only when the session is woken')
  })
})

// — clean end; no id = self-stop.
describe('podium session stop', () => {
  it('self-stop sends no sessionId and reports deferred kill + worktree free', async () => {
    const c = client()
    const out = await runSessionCli(['stop'], c, { hasRelay: true })
    expect(c.sessions.stop.mutate).toHaveBeenCalledWith({})
    expect(out).toContain('stopped this session')
    expect(out).toContain('worktree freed')
    expect(out).toContain('after this turn')
  })

  it('reports the stored removal request in text and JSON', async () => {
    const c = client({ ok: true }, ASK, undefined, STATUS, { ok: true, worktreeFreed: 'asked' })
    expect(await runSessionCli(['stop', 's9'], c)).toContain('worktree removal asked')
    expect(JSON.parse(await runSessionCli(['stop', 's9', '--json'], c)).worktreeFreed).toBe('asked')
  })

  it('stop with an id targets that session and passes --force', async () => {
    const c = client()
    await runSessionCli(['stop', 's9', '--force'], c)
    expect(c.sessions.stop.mutate).toHaveBeenCalledWith({ sessionId: 's9', force: true })
  })

  it('self-stop without relay is refused', async () => {
    await expect(runSessionCli(['stop'], client(), { hasRelay: false })).rejects.toThrow(
      /PODIUM_AGENT_RELAY is not set/,
    )
  })

  it('surfaces a refused stop (unsaved work)', async () => {
    const c = client({ ok: true }, ASK, { ok: true, name: 'x' }, STATUS, {
      ok: false,
      reason: 'refusing stop: unsaved changes',
    })
    await expect(runSessionCli(['stop', 's1'], c)).rejects.toThrow(/unsaved changes/)
  })

  it('documents stop in help', async () => {
    const out = await runSessionCli(['help'], client())
    expect(out).toContain('stop [<session-id>]')
    expect(out).toContain('--force')
  })
})

// #490 — `podium session title "…"`. The one session command with no session id:
// the server binds the CALLING session from the relay capability.
describe('podium session title (#490)', () => {
  it('sends the title with NO session id — it can only ever name the caller', async () => {
    const c = client()
    const out = await runSessionCli(['title', 'Session name source column'], c, { hasRelay: true })
    expect(c.sessions.title.mutate).toHaveBeenCalledWith({ name: 'Session name source column' })
    expect(out).toContain('Named thing')
  })

  it('accepts an unquoted multi-word title rather than silently taking the first word', async () => {
    const c = client({ ok: true }, ASK, { ok: true, name: 'Merge lock lease expiry' })
    await runSessionCli(['title', 'Merge', 'lock', 'lease', 'expiry'], c, { hasRelay: true })
    expect(c.sessions.title.mutate).toHaveBeenCalledWith({ name: 'Merge lock lease expiry' })
  })

  it('PRINTS the refusal when the user already named the session', async () => {
    const c = client({ ok: true }, ASK, {
      ok: false,
      reason:
        'this session was named by the user ("Mike\'s pet session") — an agent cannot rename it',
    })
    await expect(runSessionCli(['title', 'Something else'], c, { hasRelay: true })).rejects.toThrow(
      /named by the user/,
    )
  })

  it('requires the relay — outside an agent session there is no calling session to name', async () => {
    await expect(runSessionCli(['title', 'X'], client(), { hasRelay: false })).rejects.toThrow(
      /PODIUM_AGENT_RELAY is not set/,
    )
  })

  it('needs a title, and documents itself in --help', async () => {
    await expect(runSessionCli(['title'], client(), { hasRelay: true })).rejects.toThrow(
      /needs a title/,
    )
    expect(await runSessionCli(['help'], client())).toContain('title "<title>"')
  })
})

describe('podium session status/read (#237 read toolkit)', () => {
  it.each(ALL_ISSUE_STATUSES)('status names the bound task as %s', async (status) => {
    const out = await runSessionCli(
      ['status', 's1'],
      client(undefined, undefined, undefined, {
        ...STATUS,
        issue: {
          ...STATUS.issue,
          stage: isIssueStage(status) ? status : 'done',
          closedReason: isIssueStage(status) ? undefined : status,
        },
      }),
    )
    expect(out).toContain(`issue #7 [${status}] T`)
  })

  it('status canonicalizes legacy cancelled tasks', async () => {
    const out = await runSessionCli(
      ['status', 's1'],
      client(undefined, undefined, undefined, {
        ...STATUS,
        issue: { ...STATUS.issue, stage: 'done', closedReason: 'wontfix' },
      }),
    )
    expect(out).toContain('issue #7 [cancelled] T')
  })
  it('status renders phase, issue, commits, files, and the unacked count', async () => {
    const c = client()
    const out = await runSessionCli(['status', 's1'], c)
    expect(c.sessions.status.query).toHaveBeenCalledWith({ ref: 's1' })
    expect(out).toContain('live/working')
    expect(out).toContain(
      'runtime: driver=claude-pty requested=opencode-server degraded=true harness=claude-code model=claude-opus-4-8 effort=high context=22.3%',
    )
    expect(out).toContain('placement: machine=buildbox account=native:claude-code')
    expect(out).toContain('nativeSubagentCount=2 draft=yes')
    expect(out).toContain('native native-1 type=Explore')
    expect(out).toContain('native 1 active (identity unavailable)')
    expect(out).toContain('session POD-7-B parent=s1 harness=codex')
    expect(out).toContain('issue #7 [in_progress] T')
    expect(out).toContain('abc123 feat: x')
    expect(out).toContain('unacked messages: 2')
    expect(out).not.toContain('transcript')
  })

  it('status visibly renders error state details', async () => {
    const c = client(undefined, undefined, undefined, {
      ...STATUS,
      phase: 'errored',
      error: { class: 'rate_limit', retryable: true },
      draft: false,
      nativeSubagentCount: 0,
    })
    const out = await runSessionCli(['status', 's1'], c)
    expect(out).toContain('live/errored')
    expect(out).toContain('error: rate_limit (retryable)')
    expect(out).toContain('nativeSubagentCount=0 draft=no')
  })

  it('status accepts an issue ref and needs exactly one positional', async () => {
    const c = client()
    await runSessionCli(['status', '#7'], c)
    expect(c.sessions.status.query).toHaveBeenCalledWith({ ref: '#7' })
    await expect(runSessionCli(['status'], c)).rejects.toThrow(/needs a session id or #issue/)
  })

  it('read forwards turns/cursor, validates --turns, and renders the paging hint', async () => {
    const c = client()
    const out = await runSessionCli(['read', 's1', '--turns', '5', '--cursor', 'c3'], c)
    expect(c.sessions.read.query).toHaveBeenCalledWith({ sessionId: 's1', turns: 5, cursor: 'c3' })
    expect(out).toContain('hello')
    expect(out).toContain('--cursor c9')
    expect(out).not.toContain('(truncated to the per-call cap)')

    const capped = client()
    capped.sessions.read.query.mockImplementation(async () => ({ ...READ, truncated: true }))
    const cappedOut = await runSessionCli(['read', 's1'], capped)
    expect(cappedOut.split('\n')[0]).toBe('(truncated to the per-call cap)')
    expect(cappedOut).toContain('\n(more: --cursor c9) (truncated to the per-call cap)')

    await expect(runSessionCli(['read', 's1', '--turns', 'lots'], c)).rejects.toThrow(
      /positive integer/,
    )
  })
})

describe('podium session recap/ask (#237 read toolkit tiers 3–4)', () => {
  it('recap forwards --since and renders the recap + persisted-watermark hint', async () => {
    const c = client()
    const out = await runSessionCli(['recap', 's1', '--since', 'w1'], c)
    expect(c.sessions.recap.query).toHaveBeenCalledWith({ sessionId: 's1', since: 'w1' })
    expect(out).toContain('Recap: 1 user / 1 assistant turns')
    expect(out).toContain('watermark: w2')
  })

  it('recap without --since relies on the server-persisted watermark', async () => {
    const c = client()
    await runSessionCli(['recap', 's1'], c)
    expect(c.sessions.recap.query).toHaveBeenCalledWith({ sessionId: 's1' })
  })

  it('ask sends the question with a bounded timeout and prints the answer', async () => {
    const c = client()
    const out = await runSessionCli(['ask', 's1', '--question', 'which port?', '--timeout', '5'], c)
    expect(c.sessions.ask.mutate).toHaveBeenCalledWith({
      sessionId: 's1',
      question: 'which port?',
      timeoutSeconds: 5,
    })
    expect(out).toBe('the port is 18787')
  })

  it('ask renders "no answer yet" + snapshot when the bounded wait expires', async () => {
    const c = client(
      { ok: true },
      {
        answered: false,
        questionId: 'msg_q1',
        snapshot: { sessionId: 's1', status: 'live', phase: 'working' },
      },
    )
    const out = await runSessionCli(['ask', 's1', '--question', 'q'], c)
    expect(out).toContain('no answer yet')
    expect(out).toContain('live/working')
  })

  it('ask validates --question and --timeout', async () => {
    const c = client()
    await expect(runSessionCli(['ask', 's1'], c)).rejects.toThrow(/needs --question/)
    await expect(
      runSessionCli(['ask', 's1', '--question', 'q', '--timeout', 'soon'], c),
    ).rejects.toThrow(/whole number/)
  })
})

// Real-binary smoke (repo norm: skip-if-absent, same pattern as mail-cli):
// drive the actual runnable CLI entry with bun. Help must render without a
// server; unknown commands must exit non-zero.
const cliEntry = join(__dirname, '../../../scripts/cli.ts')
const hasBun = (() => {
  try {
    execFileSync('bun', ['--version'], { stdio: 'ignore' })
    return existsSync(cliEntry)
  } catch {
    return false
  }
})()

describe.skipIf(process.env.PODIUM_REAL_CLI !== '1' || !hasBun)(
  'podium session real-binary smoke',
  () => {
    it('renders help (status/read verbs included) without a server', () => {
      const out = execFileSync('bun', [cliEntry, 'session', '--help'], { encoding: 'utf8' })
      expect(out).toContain('podium session <command>')
      expect(out).toContain('status <session-id|#issue>')
      expect(out).toContain('read <session-id>')
      expect(out).toContain('recap <session-id>')
      expect(out).toContain('ask <session-id> --question')
    })

    it('fails fast on an unknown session command', () => {
      expect(() =>
        execFileSync('bun', [cliEntry, 'session', 'bogus'], { encoding: 'utf8', stdio: 'pipe' }),
      ).toThrow()
    })
  },
)

/**
 * `podium session handoff --to <machine>` — the cases main's POD-1424 block covered that
 * the rewrite's own `handoff` describe (above) did not. The duplicate assertions were
 * dropped with the duplicate implementation; these two are ported onto the strings the
 * surviving implementation actually emits (POD-1579).
 */
describe('podium session handoff (additional coverage)', () => {
  it('--json reports the machine it resolved to and where the session landed', async () => {
    const out = await runSessionCli(['handoff', 's1', '--to', 'quiet-box', '--json'], client())
    expect(JSON.parse(out)).toEqual({
      command: 'handoff',
      ok: true,
      sessionId: 's1',
      machineId: 'm-there',
      newCwd: '/home/till/podium-repos/podium-abc/.worktrees/issue-7',
    })
  })

  it('accepts an id and a hostname for the same machine', async () => {
    const byId = client()
    await runSessionCli(['handoff', 's1', '--to', 'm-there'], byId)
    expect(byId.sessions.handoff.mutate).toHaveBeenCalledWith({
      sessionId: 's1',
      machineId: 'm-there',
    })
    const byHost = client()
    await runSessionCli(['handoff', 's1', '--to', 'quiet-box.example.net'], byHost)
    expect(byHost.sessions.handoff.mutate).toHaveBeenCalledWith({
      sessionId: 's1',
      machineId: 'm-there',
    })
  })

  it('lists handoff in the help', async () => {
    const out = await runSessionCli(['--help'], client())
    expect(out).toContain('handoff <session-id> --to <machine>')
  })
})

describe('misplaced flags on podium session (POD-3836)', () => {
  const sendText = { mutate: vi.fn() }
  const client = {
    sessions: {
      sendText,
      resumeAndSend: { mutate: vi.fn() },
      continue: { mutate: vi.fn() },
      status: { query: vi.fn() },
      read: { query: vi.fn() },
      recap: { query: vi.fn() },
      ask: { mutate: vi.fn() },
      title: { mutate: vi.fn() },
      stop: { mutate: vi.fn() },
      handoff: { mutate: vi.fn() },
    },
    machines: { list: { query: vi.fn() } },
  } as never

  it('refuses a flag that belongs to another session command', async () => {
    // --turns is `read`'s; on `send` it did nothing.
    await expect(
      runSessionCli(['send', 's1', '--text', 'hi', '--turns', '5'], client),
    ).rejects.toThrow(/unknown flag --turns/)
    expect(sendText.mutate).not.toHaveBeenCalled()
  })

  it('names the nearest declared flag on a typo', async () => {
    await expect(runSessionCli(['send', 's1', '--txt', 'hi'], client)).rejects.toThrow(
      /unknown flag --txt \(did you mean --text\?\)/,
    )
  })

  it('refuses --force on a command that cannot honour it', async () => {
    // Only `stop` takes --force; `continue --force` used to be accepted and ignored.
    await expect(runSessionCli(['continue', 's1', '--force'], client)).rejects.toThrow(
      /unknown flag --force/,
    )
  })
})

it('prints the saved context percent with freshness and both observation and measurement times', () => {
  const observedAt = '2026-12-10T12:00:01.000Z'
  const measuredAt = '2026-12-10T12:00:00.000Z'
  const contextUse = {
    state: 'lastKnown' as const,
    observedAt,
    value: { usedTokens: null, capacityTokens: null, percent: 42, measuredAt },
  }
  expect(renderStatus({ ...STATUS, contextUsagePercent: 42, contextUse } as never)).toContain(
    `context=42% (last known, observed ${observedAt}, measured ${measuredAt})`,
  )
  expect(renderStatus({ ...STATUS, contextUsagePercent: null } as never)).toContain(
    'context=unknown',
  )
})
