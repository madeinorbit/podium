import {
  asAccountId,
  asSessionId,
  asThreadId,
  asUserId,
  firstAdminMemberId,
  type TranscriptItem,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import {
  buildBtwDelta,
  buildBtwRecap,
  buildBtwSeed,
  legacyHarnessAllowedTools,
  matchAnswerToOptions,
  NOT_CONFIRMED_MSG,
  SuperagentService,
  transcriptDelta,
} from './modules/superagent'
import { SessionRegistry } from './relay'
import { RepoRegistry } from './repo-registry'
import { memberFacts } from './store/fixtures/test-support'
import { attachDaemonWithInventory, fixtureInventory } from './test-support/daemon-inventory'
import { assignHostMachine, attachHostDaemon } from './test-support/host-daemon'
import { seedLegacyKeyCredential } from './test-support/legacy-key-credential'
import { clientSessionViews } from './test-support/session-views'

const item = (o: Partial<TranscriptItem>): TranscriptItem => ({
  id: 'i',
  role: 'user',
  text: '',
  ...o,
})

describe('transcriptDelta', () => {
  const items = [item({ id: 'a' }), item({ id: 'b' }), item({ id: 'c' })]
  it('returns items after the watermark id', () => {
    expect(transcriptDelta(items, { itemId: 'a' }).map((i) => i.id)).toEqual(['b', 'c'])
  })
  it('returns all when the watermark id is missing (transcript rolled)', () => {
    expect(transcriptDelta(items, { itemId: 'zzz' }).map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })
  it('returns all when there is no watermark yet', () => {
    expect(transcriptDelta(items, {}).map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })
  it('returns empty when caught up', () => {
    expect(transcriptDelta(items, { itemId: 'c' })).toEqual([])
  })
})

describe('buildBtwRecap', () => {
  const items: TranscriptItem[] = [
    item({ id: 'u1', role: 'user', text: 'go' }),
    item({ id: 't1', role: 'tool', toolName: 'Bash', toolInput: 'ls' }),
    item({ id: 't2', role: 'tool', toolName: 'Edit', toolInput: 'path=src/app.ts' }),
    item({ id: 't3', role: 'tool', toolName: 'Edit', toolInput: 'lib/util.ts' }),
    item({ id: 'a1', role: 'assistant', text: 'done' }),
  ]
  it('counts turns and tool calls', () => {
    expect(buildBtwRecap(items)).toContain('Recap: 1 user / 1 assistant turns, 3 tool calls')
  })
  it('renders a tool histogram, busiest first', () => {
    expect(buildBtwRecap(items)).toContain('Tools: Edit×2, Bash×1')
  })
  it('lists files touched by file-editing tools, newest first', () => {
    const recap = buildBtwRecap(items)
    expect(recap).toContain('Files: lib/util.ts, src/app.ts')
  })
  it('omits tool/file lines when there is no tool activity', () => {
    const recap = buildBtwRecap([item({ id: 'u', role: 'user', text: 'hi' })])
    expect(recap).toBe('Recap: 1 user / 0 assistant turns, 0 tool calls')
  })
})

describe('buildBtwSeed', () => {
  const items: TranscriptItem[] = [
    item({ id: 'u1', role: 'user', text: 'do thing', ts: '2026-06-16T07:00:00Z' }),
    item({ id: 't1', role: 'tool', toolName: 'Bash', toolResult: 'x'.repeat(5000) }),
    item({ id: 'a1', role: 'assistant', text: 'done', ts: '2026-06-16T07:01:00Z' }),
    item({ id: 'u2', role: 'user', text: 'next thing', ts: '2026-06-16T07:02:00Z' }),
  ]
  const seed = buildBtwSeed({
    session: {
      sessionId: asSessionId('s1'),
      name: 'feat-x',
      agentKind: 'claude-code',
      cwd: '/repo',
    },
    summary: 'Working on X.',
    items,
    maxChars: 20_000,
  })
  it('marks the section, session, summary, and caught-up watermark', () => {
    expect(seed).toContain('[BTW CONTEXT]')
    expect(seed).toContain('s1')
    expect(seed).toContain('Working on X.')
    expect(seed).toContain('u2') // last item id = caught-up marker
    expect(seed).toContain('Recap:') // deterministic recap embedded
  })
  it('includes every user message verbatim', () => {
    expect(seed).toContain('do thing')
    expect(seed).toContain('next thing')
  })
  it('truncates long tool results and stays within budget', () => {
    expect(seed.length).toBeLessThanOrEqual(20_000)
    expect(seed).not.toContain('x'.repeat(1000))
  })
  it('omits the summary line when none is given', () => {
    expect(buildBtwSeed({ session: { sessionId: asSessionId('s1') }, items })).not.toContain(
      'Summary:',
    )
  })
})

describe('buildBtwDelta', () => {
  it('marks the previous and new watermarks and lists new items', () => {
    const delta = [item({ id: 'n1', role: 'user', text: 'more', ts: '2026-06-16T09:00:00Z' })]
    const msg = buildBtwDelta({
      prev: { itemId: 'u2', ts: '2026-06-16T07:02:00Z' },
      delta,
      now: '2026-06-16T09:01:00Z',
    })
    expect(msg).toContain('[BTW UPDATE @ 2026-06-16T09:01:00Z]')
    expect(msg).toContain('u2') // previous watermark
    expect(msg).toContain('more')
    expect(msg).toContain('n1') // new watermark
  })
})

describe('legacyHarnessAllowedTools', () => {
  const own = ['superagent_search']
  it('allow-lists the full composite tool set (superagent + issue) when known', () => {
    const allowed = legacyHarnessAllowedTools(
      ['superagent_search', 'issue_create', 'issue_list'],
      own,
    )
    expect(allowed).toContain('mcp__podium__issue_create')
    expect(allowed).toContain('mcp__podium__issue_list')
    expect(allowed).toContain('mcp__podium__superagent_search')
    // The read-only builtins are always present alongside the MCP tools.
    expect(allowed).toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob']))
  })
  it('falls back to the superagent own tools when the full set is unknown', () => {
    const allowed = legacyHarnessAllowedTools(undefined, own)
    expect(allowed).toContain('mcp__podium__superagent_search')
    expect(allowed).not.toContain('mcp__podium__issue_create')
  })
})

// Tool-arg wiring for start_agent (issue #60) — a real in-memory registry, driven
// through callMcpTool (the same tools() the API loop uses). The daemon fake
// auto-answers git ops so issues.start can complete.
describe('start_agent tool wiring (issue #60)', () => {
  async function harness() {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    // Sessions are placed only on an assigned machine with a daemon, and issues
    // only on a machine that reported their repo (2b803efb5).
    await assignHostMachine(registry.sessionStore)
    await registry.sessionStore.repos.addRepo('/r', registry.sessionStore.hostMachine!.id)
    await attachDaemonWithInventory(
      registry,
      registry.sessionStore.hostMachine!.id,
      (m) => {
        if (m.type === 'repoOpRequest') {
          queueMicrotask(() =>
            registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
              type: 'repoOpResult',
              requestId: m.requestId,
              ok: true,
              output: '',
            }),
          )
        }
      },
      fixtureInventory({
        // An agent spawn requests a headed terminal driver, which the daemon must
        // advertise (fb68d2f05).
        runtimeDrivers: [
          { harness: 'claude-code', id: 'claude-pty', family: 'terminal' },
          { harness: 'codex', id: 'codex-pty', family: 'terminal' },
        ],
      }),
    )
    const repos = new RepoRegistry(registry, registry.sessionStore)
    const sa = await SuperagentService.create(registry.modules, repos, registry.sessionStore)
    await sa.history(firstAdminMemberId())
    await sa.startBtwTurn({ ownerUserId: firstAdminMemberId(), sessionId: asSessionId('s1') })
    await sa.startBtwTurn({ ownerUserId: firstAdminMemberId(), sessionId: asSessionId('parent') })
    return { registry, sa }
  }

  it('passes title through and attributes spawn to the authenticated global thread', async () => {
    const { registry, sa } = await harness()
    const out = JSON.parse(
      await sa.callMcpTool(
        'start_agent',
        {
          agentKind: 'claude-code',
          cwd: '/w',
          title: 'Investigate flake',
          confirmed: true,
        },
        asThreadId('global'),
      ),
    ) as { sessionId: string; cwd: string; agentKind: string }
    expect(out).toMatchObject({ cwd: '/w', agentKind: 'claude-code' })
    const meta = (await clientSessionViews(registry)).find((s) => s.sessionId === out.sessionId)
    expect(meta?.title).toBe('Investigate flake')
    expect(meta?.spawnedBy).toBe('superagent:global')
  })

  it('gives an agent started in a repo by cwd its own draft task', async () => {
    const { registry, sa } = await harness()
    const out = JSON.parse(
      await sa.callMcpTool(
        'start_agent',
        { agentKind: 'claude-code', cwd: '/r', confirmed: true },
        asThreadId('global'),
      ),
    ) as { sessionId: string }
    const meta = (await clientSessionViews(registry)).find((s) => s.sessionId === out.sessionId)
    expect(meta?.issueId).toBeDefined()
    expect((await registry.issues.reports.get(meta?.issueId ?? ''))?.draft).toBe(true)
  })

  it("opens a non-admin's thread in a terminal as that owner on a shared task", async () => {
    const { registry, sa } = await harness()
    const colleague = asUserId('colleague')
    // The host is the admin's machine: the colleague's run there uses only the
    // colleague's own connection, sent to it, never the admin's native login
    // (design §2.4, §2.5; 26568b8f5f).
    const store = registry.sessionStore
    await memberFacts(store).create(
      {
        id: colleague,
        displayName: 'Colleague',
        role: 'member',
        createdAt: '2026-11-04T00:00:00.000Z',
        disabledAt: null,
      },
      'fixture-only-password-hash',
    )
    const accountId = asAccountId('managed:anthropic')
    await seedLegacyKeyCredential(store, {
      owner: colleague,
      accountKey: accountId,
      type: 'anthropic.api-key',
      secret: 'sk-ant-colleague',
      sentTo: [store.hostMachine!.id],
    })
    const settings = await store.settings.getSettingsFor(colleague)
    await store.settings.setSettingsFor(
      colleague,
      {
        ...settings,
        roles: { ...settings.roles, coding: { ...settings.roles.coding, accountId } },
      },
      '2026-11-04T00:00:00.000Z',
    )
    const task = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Admin work',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, task.id, {
      worktreePath: '/r/.worktrees/a',
    })
    const threadId = 'concierge_colleague'
    await registry.sessionStore.superagent.upsertSuperagentThread({
      id: threadId,
      ownerUserId: colleague,
      kind: 'concierge',
      repoPath: '/r/.worktrees/a',
    })
    await registry.sessionStore.superagent.updateSuperagentThreadBinding(threadId, {
      agentKind: 'claude-code',
      harnessSessionId: 'native-colleague',
    })

    const { sessionId } = await sa.openInTerminal({
      ownerUserId: colleague,
      threadId: asThreadId(threadId),
    })

    const issueId = await registry.modules.sessions.readSessionIssueId(sessionId)
    // Shared tasks admit every active member (bf835836e5); the session stays
    // private to the thread's owner even on somebody else's task and machine.
    expect(issueId).toBe(task.id)
    expect((await store.sessions.getSession(sessionId))?.ownerUserId).toBe(colleague)
    expect((await store.issues.getIssue(task.id))?.ownerUserId).toBe(firstAdminMemberId())
  })

  it('tags spawnedBy with the executing thread when known', async () => {
    const { registry, sa } = await harness()
    const out = JSON.parse(
      await sa.callMcpTool('start_agent', { agentKind: 'shell', cwd: '/w' }, asThreadId('btw_s1')),
    ) as { sessionId: string }
    expect(
      (await clientSessionViews(registry)).find((s) => s.sessionId === out.sessionId)?.spawnedBy,
    ).toBe('superagent:btw_s1')
  })

  it("issueId on a started issue spawns in the issue's worktree", async () => {
    const { registry, sa } = await harness()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/issue-1-x',
      stage: 'planning',
    })
    const out = JSON.parse(
      await sa.callMcpTool(
        'start_agent',
        {
          agentKind: 'claude-code',
          cwd: '/ignored',
          issueId: issue.id,
          confirmed: true,
        },
        asThreadId('global'),
      ),
    ) as { sessionId: string; cwd: string }
    expect(out.cwd).toBe('/r/.worktrees/issue-1-x')
    const meta = (await clientSessionViews(registry)).find((s) => s.sessionId === out.sessionId)
    expect(meta?.cwd).toBe('/r/.worktrees/issue-1-x')
    expect(meta?.spawnedBy).toBe('superagent:global')
  })

  it('unstarted issue spawn preserves the exact initiating superagent thread', async () => {
    const { registry, sa } = await harness()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login',
      startNow: false,
    })
    const out = JSON.parse(
      await sa.callMcpTool(
        'start_agent',
        {
          agentKind: 'claude-code',
          cwd: '/ignored',
          issueId: issue.id,
          confirmed: true,
        },
        asThreadId('btw_parent'),
      ),
    ) as { sessionId?: string; cwd: string }
    expect(out.cwd).toBe('/r/.worktrees/issue-1-fix-login')
    expect(out.sessionId).toBeDefined()
    const meta = (await clientSessionViews(registry)).find((s) => s.sessionId === out.sessionId)
    // IssueService owns worktree creation, but the initiating thread remains the parent.
    expect(meta?.spawnedBy).toBe('superagent:btw_parent')
    expect((await registry.issues.reports.get(issue.id))?.stage).toBe('in_progress')
  })

  it('works with issueId alone — cwd is optional when the issue provides it', async () => {
    const { registry, sa } = await harness()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/issue-1-x',
      stage: 'planning',
    })
    const out = JSON.parse(
      await sa.callMcpTool(
        'start_agent',
        {
          agentKind: 'claude-code',
          issueId: issue.id,
          confirmed: true,
        },
        asThreadId('global'),
      ),
    ) as { sessionId: string; cwd: string }
    expect(out.cwd).toBe('/r/.worktrees/issue-1-x')
    expect(
      (await clientSessionViews(registry)).find((s) => s.sessionId === out.sessionId)?.cwd,
    ).toBe('/r/.worktrees/issue-1-x')
  })

  it('rejects a call with neither cwd nor issueId, spawning nothing', async () => {
    const { registry, sa } = await harness()
    const out = await sa.callMcpTool('start_agent', { agentKind: 'claude-code', confirmed: true })
    expect(out).toMatch(/pass cwd or issueId/)
    expect(await clientSessionViews(registry)).toHaveLength(0)
  })

  // Fail-closed identity (issue #67): a thread-blind MCP call can't be told apart
  // from a concierge one, so spawn-capable tools refuse without confirmed:true.
  it('fails closed on identity-less start-capable calls without confirmed', async () => {
    const { registry, sa } = await harness()
    expect(await sa.callMcpTool('start_agent', { agentKind: 'claude-code', cwd: '/w' })).toBe(
      NOT_CONFIRMED_MSG,
    )
    expect(await clientSessionViews(registry)).toHaveLength(0)
  })

  it('leaves non-spawning tools ungated for identity-less callers', async () => {
    const { sa } = await harness()
    expect(JSON.parse(await sa.callMcpTool('list_sessions', {}))).toEqual([])
  })

  it('does not gate start-capable tools on known non-concierge threads', async () => {
    const { registry, sa } = await harness()
    const out = JSON.parse(
      await sa.callMcpTool('start_agent', { agentKind: 'shell', cwd: '/w' }, asThreadId('global')),
    ) as { sessionId: string }
    expect(
      (await clientSessionViews(registry)).find((s) => s.sessionId === out.sessionId)?.spawnedBy,
    ).toBe('superagent:global')
  })

  it('mints stable opaque per-thread MCP tokens and resolves them back', async () => {
    const { sa } = await harness()
    const tok = sa.mcpThreadToken(asThreadId('concierge_abc'))
    expect(tok).not.toContain('concierge_abc') // opaque, not the raw threadId
    expect(sa.mcpThreadToken(asThreadId('concierge_abc'))).toBe(tok) // stable per thread
    expect(sa.mcpThreadToken(asThreadId('btw_s1'))).not.toBe(tok)
    expect(sa.threadForMcpToken(tok)).toBe('concierge_abc')
    expect(sa.threadForMcpToken('no-such-token')).toBeUndefined()
  })

  it('rejects an unknown issue ref without spawning anything', async () => {
    const { registry, sa } = await harness()
    const out = await sa.callMcpTool('start_agent', {
      agentKind: 'claude-code',
      cwd: '/w',
      issueId: 'iss_nope',
      confirmed: true,
    })
    expect(out).toMatch(/unknown issue/)
    expect(await clientSessionViews(registry)).toHaveLength(0)
  })
})

describe('matchAnswerToOptions', () => {
  const labels = ['Yes, deploy', 'No, wait', 'Rollback']
  it('takes bare 1-based numbers, incl. comma-separated multi-select', () => {
    expect(matchAnswerToOptions('2', labels)).toEqual([2])
    expect(matchAnswerToOptions('1, 3', labels)).toEqual([1, 3])
  })
  it('rejects out-of-range numbers', () => {
    expect(matchAnswerToOptions('4', labels)).toEqual([])
  })
  it('matches an exact label case-insensitively', () => {
    expect(matchAnswerToOptions('no, wait', labels)).toEqual([2])
  })
  it('matches a UNIQUE substring, and refuses an ambiguous one', () => {
    expect(matchAnswerToOptions('rollback', labels)).toEqual([3])
    expect(matchAnswerToOptions(',', labels)).toEqual([]) // in every label
  })
  it('dedupes repeated indices in a multi-select answer', () => {
    expect(matchAnswerToOptions('2,2', labels)).toEqual([2])
    expect(matchAnswerToOptions('1, 2, 1', labels)).toEqual([1, 2])
  })
})

// Session-steering belt (issue #62) — a real in-memory registry driven through
// callMcpTool, with a daemon fake that records inputs and answers transcript reads.
/**
 * WHAT THE TOOL BELT HANDS ON (POD-4279, POD-4292).
 *
 * `answer_question` and `continue_session` used to be pinned by the keystrokes
 * the server typed into the agent's PTY: the option digit, the multi-select
 * digits paced one at a time then Tab and the confirming CR, and a raw
 * `continue\r`. The server no longer types into an agent session:
 *  - an answer goes to the driver under the AUTHORITATIVE interaction id
 *    (526bac498 POD-4292, 04b056a50 POD-4279): the options come from the open
 *    interaction row, not the transcript tail, and the choice leaves as ONE
 *    `runtimeAnswerRequest`. The key script (digits, Tab, CR, Esc) is the
 *    terminal driver's `menuScriptFor`, pinned end to end in
 *    store/terminal-answer-contract.test.ts;
 *  - continue rides the receipt seam as a contract send of `continue` with the
 *    `auto_continue` origin (6fb9727bd, d43ac0682 POD-4279); only a plain shell
 *    keeps the raw keystroke.
 * What stays the tool belt's own is pinned unchanged: the live-menu gate, label
 * matching, the single-select truncation note, the unmatched-answer report with
 * the option list, and "no bytes on a refusal".
 */
type AnswerRequest = Extract<ControlMessage, { type: 'runtimeAnswerRequest' }>
type ContractSend = Extract<
  ControlMessage,
  { type: 'runtimeSendRequest' | 'runtimeDurableSendRequest' }
>

describe('session-steering tool belt (issue #62)', () => {
  const st = (phase: string, extra?: object) =>
    ({ phase, since: 't', nativeSubagentCount: 0, ...extra }) as never
  // The shape the claude-code classifier produces for a live on-screen
  // AskUserQuestion menu (agent-bridge ask_user_tool → needs_user/question).
  const pendingQuestion = st('needs_user', { need: { kind: 'question' } })

  async function harness(opts?: { waitPollMs?: number; transcriptItems?: TranscriptItem[] }) {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const inputs: string[] = []
    const answers: AnswerRequest[] = []
    const sends: ContractSend[] = []
    const spawns = new Map<string, number | undefined>()
    await attachHostDaemon(registry, (m) => {
      if (m.type === 'input') inputs.push(Buffer.from(m.data, 'base64').toString())
      if (m.type === 'spawn') spawns.set(m.sessionId, m.observationGeneration)
      if (m.type === 'runtimeSendRequest' || m.type === 'runtimeDurableSendRequest') sends.push(m)
      // The driver applies the answer and says so, as a real daemon does.
      if (m.type === 'runtimeAnswerRequest') {
        answers.push(m)
        queueMicrotask(() =>
          registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
            type: 'runtimeAnswerResult',
            requestId: m.requestId,
            sessionId: m.sessionId,
            outcome: { ok: true },
          }),
        )
      }
      if (m.type === 'repoOpRequest') {
        queueMicrotask(() =>
          registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
            type: 'repoOpResult',
            requestId: m.requestId,
            ok: true,
            output: '',
          }),
        )
      }
      if (m.type === 'transcriptRead') {
        queueMicrotask(() =>
          registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
            type: 'transcriptReadResult',
            requestId: m.requestId,
            sessionId: m.sessionId,
            items: opts?.transcriptItems ?? [],
            hasMore: false,
          }),
        )
      }
    })
    const repos = new RepoRegistry(registry, registry.sessionStore)
    const sa = await SuperagentService.create(registry.modules, repos, registry.sessionStore, {
      waitPollMs: opts?.waitPollMs ?? 5,
    })
    await sa.history(firstAdminMemberId())
    const spawn = async (live = false): Promise<string> => {
      const { sessionId } = await registry.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/w',
      })
      if (live)
        await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
          type: 'bind',
          sessionId,
          cmd: 'claude',
          cwd: '/w',
          agentKind: 'claude-code',
          geometry: { cols: 80, rows: 24 },
        })
      return sessionId
    }
    const answer = async (input: { sessionId: string; answer: string }) => {
      const threadId = asThreadId('answer_test')
      if (!(await registry.sessionStore.superagent.getSuperagentThread(threadId))) {
        const { sessionId } = await registry.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/w',
          spawnedBy: `superagent:${threadId}`,
        })
        await registry.sessionStore.superagent.upsertSuperagentThread({
          id: threadId,
          ownerUserId: firstAdminMemberId(),
          kind: 'global',
        })
        await registry.sessionStore.superagent.updateSuperagentThreadBinding(threadId, {
          podiumSessionId: sessionId,
        })
      }
      return await sa.callMcpTool('answer_question', input, threadId)
    }

    /**
     * The terminal driver's ask, as it reaches the server: an `interaction`
     * runtime event carrying the driver's own id, fenced by the spawn's
     * observation generation. This is what opens the authoritative row
     * `answer_question` answers against.
     */
    const ask = async (sessionId: string, multiSelect = false, id = 'ask-1') => {
      const observerGeneration = spawns.get(sessionId)
      if (observerGeneration === undefined) throw new Error('spawn was not fenced')
      await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
        type: 'runtimeEvent',
        deliveryId: `ask-${id}`,
        sessionId: asSessionId(sessionId),
        event: {
          t: 'interaction',
          ev: {
            ev: 'asked',
            interaction: {
              id,
              sessionId: asSessionId(sessionId),
              kind: 'question',
              payload: {
                v: 1,
                questions: [
                  {
                    question: 'Deploy now?',
                    multiSelect,
                    previewLayout: false,
                    options: [{ label: 'Yes' }, { label: 'No' }, { label: 'Later' }],
                  },
                ],
              },
              askedAt: '2026-01-01T00:00:00.000Z',
              source: 'screen-classifier',
              answerable: 'keystroke-emulated',
            },
          },
          at: '2026-01-01T00:00:00.000Z',
          provenance: 'live',
          cursor: { segmentId: `ask-${sessionId}`, components: { seq: 1 } },
          observerGeneration,
          turnEpoch: 0,
        },
      })
      await vi.waitFor(async () =>
        expect(
          await registry.modules.sessions.pendingQuestion?.(asSessionId(sessionId)),
        ).toMatchObject({ id }),
      )
    }

    const metaOf = async (id: string) =>
      (await clientSessionViews(registry)).find((s) => s.sessionId === id)
    // The tools act for a thread's owner (POD-6284): a thread-blind belt reaches
    // no session at all. These tests drive the belt as the boot-seeded `global`
    // thread, whose owner is the one who owns the sessions `spawn` creates.
    const tool = async (
      name: string,
      args: Record<string, unknown>,
      threadId = asThreadId('global'),
    ) => await sa.callMcpTool(name, args, threadId)
    return { registry, sa, inputs, answers, sends, spawn, ask, answer, metaOf, tool }
  }

  const askItem = (multiSelect = false): TranscriptItem =>
    item({
      id: 'q1',
      role: 'tool',
      toolName: 'AskUserQuestion',
      toolInputJson: JSON.stringify({
        questions: [
          {
            question: 'Deploy now?',
            multiSelect,
            options: [{ label: 'Yes' }, { label: 'No' }, { label: 'Later' }],
          },
        ],
      }),
    })

  const markPending = (h: Awaited<ReturnType<typeof harness>>, sessionId: string) =>
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: pendingQuestion,
    })

  it('answer_question matches a label and hands the driver that option under the interaction id', async () => {
    const h = await harness()
    const sessionId = await h.spawn(true)
    await markPending(h, sessionId)
    await h.ask(sessionId)
    const out = await h.answer({ sessionId, answer: 'No' })
    expect(JSON.parse(out)).toEqual({ answered: true, choices: [{ optionIndices: [2] }] })
    expect(h.answers).toHaveLength(1)
    expect(h.answers[0]).toMatchObject({
      sessionId,
      interactionId: 'ask-1',
      answer: { kind: 'question', selections: [{ optionIndices: [2] }] },
    })
    // The driver owns the menu keys; the server types nothing.
    expect(h.inputs).toEqual([])
  })

  it('answer_question hands a multi-select answer on as one deduped selection', async () => {
    const h = await harness()
    const sessionId = await h.spawn(true)
    await markPending(h, sessionId)
    await h.ask(sessionId, true)
    const out = await h.answer({ sessionId, answer: '1,3,3' })
    expect(JSON.parse(out)).toEqual({
      answered: true,
      choices: [{ optionIndices: [1, 3], multiSelect: true }],
    })
    // One answer, both picks, the repeat folded. The paced digits and the Tab
    // and confirming CR they need are the driver's menu script now
    // (store/terminal-answer-contract.test.ts pins `1`, `2`, Tab, CR).
    expect(h.answers).toHaveLength(1)
    expect(h.answers[0]).toMatchObject({
      interactionId: 'ask-1',
      answer: { kind: 'question', selections: [{ optionIndices: [1, 3] }] },
    })
    expect(h.inputs).toEqual([])
  })

  it('answer_question refuses when no question is pending (stale menu in the tail)', async () => {
    // The gate (issue #62 review): a stale, already-answered AskUserQuestion still
    // sits in the transcript tail while the agent WORKS — digits (or a submitting
    // Enter) must never reach the PTY, and the result must not claim success.
    const h = await harness({ transcriptItems: [askItem()] })
    const sessionId = await h.spawn(true)
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: st('working'),
    })
    const out = await h.answer({ sessionId, answer: 'Yes' })
    expect(out).toBe('no pending question (phase=working)')
    expect(h.inputs).toEqual([]) // zero PTY input
    // No agentState at all (phase unknown) is refused the same way.
    const h2 = await harness({ transcriptItems: [askItem()] })
    const s2 = await h2.spawn(true)
    expect(await h2.answer({ sessionId: s2, answer: 'Yes' })).toBe(
      'no pending question (phase=unknown)',
    )
  })

  it('answer_question notes single-select truncation instead of silently dropping picks', async () => {
    const h = await harness()
    const sessionId = await h.spawn(true)
    await markPending(h, sessionId)
    await h.ask(sessionId, false)
    const out = JSON.parse(await h.answer({ sessionId, answer: '1,3' }))
    expect(out).toEqual({
      answered: true,
      choices: [{ optionIndices: [1] }],
      note: 'single-select — used first of 1,3',
    })
    // Only the first pick reaches the driver.
    expect(h.answers.map((a) => a.answer)).toEqual([
      { kind: 'question', selections: [{ optionIndices: [1] }] },
    ])
    expect(h.inputs).toEqual([])
  })

  it('answer_question rejects option indices beyond the native menu 1-9 range', async () => {
    const tenOptions = item({
      id: 'q1',
      role: 'tool',
      toolName: 'AskUserQuestion',
      toolInputJson: JSON.stringify({
        questions: [
          {
            question: 'Pick a branch',
            options: Array.from({ length: 10 }, (_, i) => ({ label: `branch-${i + 1}` })),
          },
        ],
      }),
    })
    const h = await harness({ transcriptItems: [tenOptions] })
    const sessionId = await h.spawn(true)
    markPending(h, sessionId)
    const out = await h.answer({ sessionId, answer: '10' })
    expect(out).toMatch(/option 10 is beyond the native menu's 1-9 range/)
    expect(h.inputs).toEqual([]) // nothing typed — no false success
  })

  it('answer_question reports unmatched answers with the option list, and missing prompts', async () => {
    const h = await harness()
    const sessionId = await h.spawn(true)
    await markPending(h, sessionId)
    await h.ask(sessionId)
    expect(await h.answer({ sessionId, answer: 'maybe' })).toMatch(
      /could not match "maybe".*1\) Yes, 2\) No, 3\) Later/,
    )
    expect(h.answers).toEqual([])
    // Phase says pending but there is no structured prompt to answer from. The
    // options no longer come from the transcript tail (526bac498): the classifier
    // state alone opens the aggregate's own OPTIONLESS question row, and the belt
    // refuses against it with the (empty) option list — the refusal, and "no
    // bytes, no answer", are what the old "no pending AskUserQuestion" pinned.
    const empty = await harness()
    const s2 = await empty.spawn(true)
    await markPending(empty, s2)
    expect(await empty.answer({ sessionId: s2, answer: 'Yes' })).toBe(
      'could not match "Yes" to the options: ',
    )
    expect(empty.answers).toEqual([])
    expect(empty.inputs).toEqual([])
  })

  it('answer_question rejects an unknown session', async () => {
    const h = await harness()
    expect(await h.answer({ sessionId: asSessionId('nope'), answer: '1' })).toBe('unknown session')
  })

  it('answer_question fails closed without a bound transport identity', async () => {
    const h = await harness({ transcriptItems: [askItem()] })
    const sessionId = await h.spawn(true)
    await markPending(h, sessionId)
    const threadId = asThreadId('answer_without_transport')
    await h.registry.sessionStore.superagent.upsertSuperagentThread({
      id: threadId,
      ownerUserId: firstAdminMemberId(),
      kind: 'btw',
    })
    expect(await h.sa.callMcpTool('answer_question', { sessionId, answer: 'Yes' }, threadId)).toBe(
      'failed: answer caller identity unavailable',
    )
    expect(h.inputs).toEqual([])
  })

  it('resume_and_send accepts a message for a not-yet-live session (durable queue)', async () => {
    const h = await harness()
    const sessionId = await h.spawn() // starting: goes through the queue
    const out = await h.tool('resume_and_send', { sessionId, text: 'carry on' })
    expect(out).toMatch(/^sent/)
    expect((await h.metaOf(sessionId))?.queuedMessageCount).toBe(1)
  })

  it('resume_and_send fails on an unknown session', async () => {
    const h = await harness()
    expect(await h.tool('resume_and_send', { sessionId: asSessionId('nope'), text: 'x' })).toBe(
      'unknown session',
    )
  })

  it("continue_session sends 'continue' through the contract to an errored live session only", async () => {
    const h = await harness()
    const sessionId = await h.spawn(true)
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: st('errored'),
    })
    expect(await h.tool('continue_session', { sessionId })).toBe('sent continue')
    // One contract send of the retry text, stamped as an auto-continue — and no
    // PTY bytes (d43ac0682: only a plain shell keeps the raw keystroke).
    await vi.waitFor(() => expect(h.sends).toHaveLength(1))
    // The retry text in the short frame (POD-4868).
    expect(h.sends[0]).toMatchObject({
      sessionId,
      text: expect.stringMatching(
        /^\[podium message (msg_\S+) · from system:auto-continue · to your session\]\ncontinue\n\[end podium message \1\]$/,
      ),
      origin: 'auto_continue',
    })
    expect(h.inputs).toEqual([])
    // Not errored anymore → refused, with the gate surfaced.
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: st('idle'),
    })
    expect(await h.tool('continue_session', { sessionId })).toMatch(/errored phase/)
  })

  it('continue_session rejects an unknown session', async () => {
    const h = await harness()
    expect(await h.tool('continue_session', { sessionId: asSessionId('nope') })).toBe(
      'unknown session',
    )
  })

  it('hibernate_session parks a live session with a resume ref', async () => {
    const h = await harness()
    const sessionId = await h.spawn(true)
    await h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: asSessionId(sessionId),
      resume: { kind: 'claude-session', value: 'r1' },
    })
    expect(await h.tool('hibernate_session', { sessionId })).toBe('hibernated')
    expect((await h.metaOf(sessionId))?.status).toBe('hibernated')
  })

  it('hibernate_session surfaces the registry refusal reasons', async () => {
    const h = await harness()
    expect(await h.tool('hibernate_session', { sessionId: asSessionId('nope') })).toBe(
      'unknown session',
    )
    const sessionId = await h.spawn(true) // live but no resume ref yet
    expect(await h.tool('hibernate_session', { sessionId })).toMatch(/failed: no resume ref/)
  })

  it("snooze_session supports 'next-message' (null) and ISO timestamps; clear_snooze undoes", async () => {
    const h = await harness()
    const sessionId = await h.spawn()
    expect(
      await h.tool('snooze_session', { sessionId, until: 'next-message' }, asThreadId('global')),
    ).toBe(JSON.stringify({ snoozedUntil: null }))
    expect((await h.metaOf(sessionId))?.snoozedUntil).toBeNull()
    // A FUTURE deadline. It used to be a fixed past date and still round-tripped,
    // because the projection read a `snoozedUntil` MIRROR on the live session that
    // never lapsed. POD-1076 deleted the mirror, so the projection reads the
    // `snoozes` table — which prunes lapsed timed snoozes on read, as it always
    // documented. The behaviour is strictly more correct (a client already ignores
    // lapsed snoozes at render time) and the assertion now needs a real deadline.
    const iso = '2999-07-03T05:00:00.000Z'
    await h.tool('snooze_session', { sessionId, until: iso }, asThreadId('global'))
    expect((await h.metaOf(sessionId))?.snoozedUntil).toBe(iso)
    expect(await h.tool('clear_snooze', { sessionId }, asThreadId('global'))).toBe('snooze cleared')
    expect((await h.metaOf(sessionId))?.snoozedUntil).toBeUndefined()
  })

  it('a LAPSED timed snooze is not projected — the pruning read is now the only source', async () => {
    // The counterfactual for the date change above, pinned so the two cannot drift:
    // an expired deadline must not surface. Before POD-1076 this could not be
    // asserted, because the mirror held the stale value until the next restart.
    const h = await harness()
    const sessionId = asSessionId(await h.spawn())
    // Through the SERVICE, not the store: a direct store write is invisible to the
    // projection's overlay cache, which is the same rule `IssueService.rows` has
    // always had. Driving the real entry point is also what makes this a test of
    // the shipped path rather than of the repository.
    await h.registry.modules.sessions.setSnooze(h.registry.modules.sessions.serverWriter, {
      userId: firstAdminMemberId(),
      sessionId,
      until: '2020-01-01T00:00:00.000Z',
    })
    expect((await h.metaOf(sessionId))?.snoozedUntil).toBeUndefined()
    // …while an open-ended snooze (null) never lapses by time. The counterfactual
    // that keeps the assertion above from passing for the wrong reason: if the
    // projection had simply stopped carrying snoozes, this would fail too.
    // The snooze is a change-log commit (POD-6920): the read follows it.
    await h.registry.modules.sessions.setSnooze(h.registry.modules.sessions.serverWriter, {
      userId: firstAdminMemberId(),
      sessionId,
      until: null,
    })
    expect((await h.metaOf(sessionId))?.snoozedUntil).toBeNull()
  })

  it('snooze_session rejects garbage untils and unknown sessions', async () => {
    const h = await harness()
    const sessionId = await h.spawn()
    expect(await h.tool('snooze_session', { sessionId, until: 'whenever' })).toMatch(
      /invalid until/,
    )
    expect((await h.metaOf(sessionId))?.snoozedUntil).toBeUndefined()
    expect(
      await h.tool('snooze_session', {
        sessionId: asSessionId('nope'),
        until: 'next-message',
      }),
    ).toBe('unknown session')
    expect(await h.tool('clear_snooze', { sessionId: asSessionId('nope') })).toBe('unknown session')
  })

  it('rename_session sets the user-facing name', async () => {
    const h = await harness()
    const sessionId = await h.spawn()
    expect(await h.tool('rename_session', { sessionId, name: 'auth fix' })).toBe('renamed')
    expect((await h.metaOf(sessionId))?.name).toBe('auth fix')
    expect(await h.tool('rename_session', { sessionId: asSessionId('nope'), name: 'x' })).toBe(
      'unknown session',
    )
  })

  it('set_work_state validates against the protocol WorkState enum', async () => {
    const h = await harness()
    const sessionId = await h.spawn()
    expect(await h.tool('set_work_state', { sessionId, workState: 'testing' })).toBe(
      JSON.stringify({ workState: 'testing' }),
    )
    expect((await h.metaOf(sessionId))?.workState).toBe('testing')
    expect(await h.tool('set_work_state', { sessionId, workState: 'shipping' })).toMatch(
      /invalid workState/,
    )
    expect((await h.metaOf(sessionId))?.workState).toBe('testing') // unchanged
    expect(
      await h.tool('set_work_state', {
        sessionId: asSessionId('nope'),
        workState: 'done',
      }),
    ).toBe('unknown session')
  })

  it('wait_for_session resolves early on the next phase event, with the verdict', async () => {
    const h = await harness({ waitPollMs: 5 })
    const sessionId = await h.spawn(true)
    // Seed a phase so the NEXT one is a real transition (prev==null logs nothing).
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: st('working'),
    })
    const p = h.tool('wait_for_session', { sessionId, timeoutSeconds: 10 })
    await new Promise((r) => setTimeout(r, 15))
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: st('idle', { idle: { kind: 'done' } }),
    })
    expect(JSON.parse(await p)).toEqual({ phase: 'idle', verdict: 'done' })
  })

  it('wait_for_session returns instantly when the session is already settled', async () => {
    const h = await harness({ waitPollMs: 60_000 }) // a poll sleep would blow the test timeout
    const sessionId = await h.spawn(true)
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: st('idle', { idle: { kind: 'question' } }),
    })
    const t0 = Date.now()
    const out = await h.tool('wait_for_session', { sessionId, timeoutSeconds: 120 })
    expect(JSON.parse(out)).toEqual({ phase: 'idle', verdict: 'question' })
    expect(Date.now() - t0).toBeLessThan(1000) // no wait, no poll
  })

  it('wait_for_session times out quietly with the last-known phase (never throws)', async () => {
    const h = await harness({ waitPollMs: 5 })
    const sessionId = await h.spawn(true)
    h.registry.gateway.routeDaemonFrame(h.registry.sessionStore.hostMachine!.id, {
      type: 'sessionAgentState',
      deliveryId: 'test-agent-state',
      sessionId: asSessionId(sessionId),
      state: st('working'),
    })
    expect(await h.tool('wait_for_session', { sessionId, timeoutSeconds: 0 })).toBe(
      'timeout after 0s (session still working)',
    )
  })

  it('wait_for_session rejects an unknown session', async () => {
    const h = await harness()
    expect(await h.tool('wait_for_session', { sessionId: asSessionId('nope') })).toBe(
      'unknown session',
    )
  })

  it('list_sessions rows carry spawnedBy + snoozedUntil', async () => {
    const h = await harness()
    const { sessionId } = await h.registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      spawnedBy: 'user',
    })
    await h.registry.modules.sessions.setSnooze(h.registry.modules.sessions.serverWriter, {
      userId: firstAdminMemberId(),
      sessionId,
      until: null,
    })
    const rows = JSON.parse(await h.tool('list_sessions', {}, asThreadId('global'))) as Array<
      Record<string, unknown>
    >
    expect(rows[0]).toMatchObject({ sessionId, spawnedBy: 'user', snoozedUntil: null })
  })
})

/**
 * THE TURN REAPER MUST STOP BEFORE THE STORE CLOSES (POD-2772).
 *
 * `reapStaleTurns` runs on a `setInterval` and reads `listPendingTurns` on every
 * tick. `SuperagentService` has always had a `dispose()` that clears it — but the
 * service is built from `registry.modules`, so it exists only AFTER the registry,
 * which means it is not one of the modules `SessionRegistry.dispose()` names, and
 * nothing else was calling it. Every close path therefore left the interval armed
 * over a store it had just closed, and each e2e file ended with two or three
 * `RangeError: Cannot use a closed database` thrown from inside the timer. Vitest
 * counts those as unhandled errors and fails the FILE, so a lane whose every
 * assertion passed still reported red.
 *
 * Asserted on the STORE READ rather than on a `dispose()` spy: a spy proves the
 * call was made, and what the bug was actually about is whether anything still
 * touches the database after it is gone.
 */
describe('superagent turn reaper disposal (POD-2772)', () => {
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('stops reading the store once the registry it was adopted by is disposed', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const store = registry.sessionStore
    const repos = new RepoRegistry(registry, store)
    // Fast enough to observe within a test, slow enough to tick more than once.
    const sa = await SuperagentService.create(registry.modules, repos, store, { reapIntervalMs: 5 })
    registry.adoptSuperagent(sa)

    let reads = 0
    const readPendingTurns = store.superagent.listPendingTurns.bind(store.superagent)
    store.superagent.listPendingTurns = async () => {
      reads += 1
      return await readPendingTurns()
    }

    // FIRST prove the reaper is actually running, or the assertion below passes
    // for the wrong reason on any change that stops it from ever starting.
    await settle(60)
    expect(reads).toBeGreaterThan(0)

    await registry.dispose()
    const readsAtDisposal = reads
    // The real shutdown order: `registry.dispose()` sits in the persist list
    // directly above `store.close()`. A tick after this line is the RangeError.
    await store.close()
    await settle(60)

    expect(reads).toBe(readsAtDisposal)
  })
})
