import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { testAccount } from '../../driver/testing/harness-context.js'
import { withHomeScope } from '../../harness-context.js'
import { acceptAgentObservation, initialAgentState, reduceAgentState } from '../../observer.js'
import { agentStateProviderFor } from '../../registry.js'
import { codexStateProvider } from '../codex/state-provider.js'
import { grokStateProvider } from '../grok/state-provider.js'
import {
  ClaudeCausalObserver,
  captureClaudeTranscript,
  classifyClaudeTranscriptState,
  classifyIdleTranscript,
  claudeCodeStateProvider,
  claudePromptHookFingerprint,
  claudeTranscriptSegmentId,
  parseClaudeTranscriptSegmentId,
  translateClaudeHookPayload,
} from './state-provider.js'

/** No account folders exist: the payloads below name everything they need. */
const NO_ACCOUNT = testAccount('claude-code', '/nonexistent-podium-home')

const URL = 'http://127.0.0.1:45777/hooks/s1'

describe('claude-code instrumentation', () => {
  it('injects --settings pointing at the generated file', () => {
    const instr = claudeCodeStateProvider.instrumentation({
      endpointUrl: URL,
      settingsPath: '/tmp/podium/hooks/s1.json',
    })
    expect(instr.args).toEqual(['--settings', '/tmp/podium/hooks/s1.json'])
    expect(instr.file?.path).toBe('/tmp/podium/hooks/s1.json')
  })

  it('seedTheme writes theme:auto into the per-session settings; off/absent leaves the key out', () => {
    const parse = (seedTheme?: boolean) =>
      JSON.parse(
        claudeCodeStateProvider.instrumentation({
          endpointUrl: URL,
          settingsPath: '/x.json',
          ...(seedTheme === undefined ? {} : { seedTheme }),
        }).file?.contents ?? '',
      ) as { theme?: string; hooks: unknown }
    expect(parse(true).theme).toBe('auto')
    // Off or absent = the user's native theme behaviour, untouched.
    expect(parse(false).theme).toBeUndefined()
    expect(parse().theme).toBeUndefined()
    // Hooks wiring is identical in both modes.
    expect(parse(true).hooks).toEqual(parse(false).hooks)
  })

  it('carries the launch terms that are settings keys, with or without the theme seed (POD-6858, POD-6884)', () => {
    for (const seedTheme of [true, false, undefined]) {
      const settings = JSON.parse(
        claudeCodeStateProvider.instrumentation({
          endpointUrl: URL,
          settingsPath: '/x.json',
          ...(seedTheme === undefined ? {} : { seedTheme }),
        }).file?.contents ?? '',
      ) as Record<string, unknown>
      expect(settings).toMatchObject({
        skipAutoPermissionPrompt: true,
        skipDangerousModePermissionPrompt: true,
        enableAllProjectMcpServers: true,
      })
    }
  })

  it('settings file is valid JSON wiring every lifecycle event to the http endpoint', () => {
    const instr = claudeCodeStateProvider.instrumentation({
      endpointUrl: URL,
      settingsPath: '/x.json',
    })
    const settings = JSON.parse(instr.file?.contents ?? '') as {
      hooks: Record<string, { matcher?: string; hooks: { type: string; url: string }[] }[]>
    }
    for (const event of [
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PermissionRequest',
      'Notification',
      'Stop',
      'StopFailure',
      'TaskCreated',
      'TaskCompleted',
      'SubagentStart',
      'SubagentStop',
      'PreCompact',
      'PostCompact',
      'SessionEnd',
    ]) {
      const groups = settings.hooks[event]
      expect(groups, `missing hooks for ${event}`).toBeDefined()
      for (const g of groups ?? []) {
        expect(g.hooks).toEqual([{ type: 'http', url: URL }])
      }
    }
    // PreToolUse watches every tool (no matcher) so a tool starting reads as
    // working immediately; translate() routes AskUserQuestion → needs_user and
    // the rest → activity. Notification stays scoped to permission prompts.
    expect(settings.hooks.PreToolUse?.[0]?.matcher).toBeUndefined()
    expect(settings.hooks.Notification?.[0]?.matcher).toBe('permission_prompt')
  })
})

describe('agentStateProviderFor', () => {
  it('claude-code, grok, codex and opencode get providers; shell does not', () => {
    expect(agentStateProviderFor('claude-code')).toBe(claudeCodeStateProvider)
    expect(agentStateProviderFor('codex')).toBe(codexStateProvider)
    expect(agentStateProviderFor('grok')).toBe(grokStateProvider)
    expect(agentStateProviderFor('opencode')).toBeDefined()
    expect(agentStateProviderFor('cursor')).toBeDefined()
    expect(agentStateProviderFor('shell')).toBeUndefined()
  })
})

const base = { session_id: 'cc1', transcript_path: '/nonexistent.jsonl', cwd: '/tmp' }

describe('translateClaudeHookPayload', () => {
  const t = (extra: Record<string, unknown>) => translateClaudeHookPayload({ ...base, ...extra })

  it('maps lifecycle events', async () => {
    expect(await t({ hook_event_name: 'SessionStart', source: 'startup' })).toEqual([
      { kind: 'session_started' },
    ])
    expect(await t({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })).toEqual([
      { kind: 'prompt_submitted' },
    ])
    expect(await t({ hook_event_name: 'PostToolUse', tool_name: 'Bash' })).toEqual([
      { kind: 'activity' },
    ])
    expect(await t({ hook_event_name: 'SessionEnd', reason: 'other' })).toEqual([
      { kind: 'session_ended' },
    ])
    expect(await t({ hook_event_name: 'PreCompact', trigger: 'auto' })).toEqual([
      { kind: 'compaction', phase: 'start' },
    ])
    expect(await t({ hook_event_name: 'PostCompact', trigger: 'auto' })).toEqual([
      { kind: 'compaction', phase: 'end' },
    ])
    expect(await t({ hook_event_name: 'TaskCreated' })).toEqual([{ kind: 'task_delta', delta: 1 }])
    expect(await t({ hook_event_name: 'TaskCompleted' })).toEqual([
      { kind: 'task_delta', delta: -1 },
    ])
  })

  it('SubagentStart/Stop carry agent_id + agent_type into task_delta', async () => {
    // Captured shape (Claude 2.1.212): SubagentStart/Stop include agent_id +
    // agent_type; parent session_id is shared (no separate subagent session).
    expect(
      await t({
        hook_event_name: 'SubagentStart',
        agent_id: 'ad7e66922f0d8ff7a',
        agent_type: 'Explore',
      }),
    ).toEqual([
      {
        kind: 'task_delta',
        delta: 1,
        agentId: 'ad7e66922f0d8ff7a',
        agentType: 'Explore',
      },
    ])
    expect(
      await t({
        hook_event_name: 'SubagentStop',
        agent_id: 'ad7e66922f0d8ff7a',
        agent_type: 'Explore',
        agent_transcript_path: '/tmp/subagents/agent-ad7e66922f0d8ff7a.jsonl',
      }),
    ).toEqual([
      {
        kind: 'task_delta',
        delta: -1,
        agentId: 'ad7e66922f0d8ff7a',
        agentType: 'Explore',
      },
    ])
  })

  it('SubagentStart without agent_id still emits anonymous task_delta', async () => {
    expect(await t({ hook_event_name: 'SubagentStart' })).toEqual([
      { kind: 'task_delta', delta: 1 },
    ])
  })

  it('real SubagentStart/Stop payloads rewire count + identity (Phase-1 capture)', async () => {
    // Exact fields from live Claude 2.1.212 capture (Explore Task spawn).
    // TaskCreated/TaskCompleted never arrived — these hooks own the count.
    const capturedStart = {
      session_id: '5c3c0a43-fb06-4131-acb5-728e8ab8f524',
      transcript_path: '/tmp/5c3c0a43-fb06-4131-acb5-728e8ab8f524.jsonl',
      cwd: '/tmp',
      prompt_id: 'a35a709c-b91a-45a6-aa11-4c85f294d6c0',
      agent_id: 'ad7e66922f0d8ff7a',
      agent_type: 'Explore',
      hook_event_name: 'SubagentStart',
    }
    const capturedStop = {
      session_id: '5c3c0a43-fb06-4131-acb5-728e8ab8f524',
      transcript_path: '/tmp/5c3c0a43-fb06-4131-acb5-728e8ab8f524.jsonl',
      cwd: '/tmp',
      prompt_id: 'a35a709c-b91a-45a6-aa11-4c85f294d6c0',
      permission_mode: 'bypassPermissions',
      agent_id: 'ad7e66922f0d8ff7a',
      agent_type: 'Explore',
      hook_event_name: 'SubagentStop',
      agent_transcript_path:
        '/tmp/5c3c0a43-fb06-4131-acb5-728e8ab8f524/subagents/agent-ad7e66922f0d8ff7a.jsonl',
      last_assistant_message: 'PONG',
    }

    let state = reduceAgentState(
      initialAgentState('2026-07-18T00:00:00.000Z'),
      { kind: 'prompt_submitted' },
      '2026-07-18T00:00:00.000Z',
    )
    for (const event of await translateClaudeHookPayload(capturedStart)) {
      state = reduceAgentState(state, event, '2026-07-18T00:00:01.000Z')
    }
    // Count rewire: was always 0 before (TaskCreated dead); now moves with real hooks.
    expect(state.nativeSubagentCount).toBe(1)
    expect(state.nativeSubagents).toEqual([{ id: 'ad7e66922f0d8ff7a', type: 'Explore' }])
    expect(state.nativeSubagentCount).toBe(state.nativeSubagents?.length ?? 0)

    // M4 debounce gate: turn_completed while subagent live stays working.
    state = reduceAgentState(state, { kind: 'turn_completed' }, '2026-07-18T00:00:02.000Z')
    expect(state).toMatchObject({
      phase: 'working',
      awaitingSubagents: true,
      nativeSubagentCount: 1,
    })

    for (const event of await translateClaudeHookPayload(capturedStop)) {
      state = reduceAgentState(state, event, '2026-07-18T00:00:03.000Z')
    }
    expect(state.nativeSubagentCount).toBe(0)
    expect(state.nativeSubagents).toBeUndefined()
    expect(state).toMatchObject({ phase: 'idle', idle: { kind: 'done' } })
  })

  it('AskUserQuestion PreToolUse → needs_user question with the question text', async () => {
    const events = await t({
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which auth method?', header: 'Auth' }] },
    })
    expect(events).toEqual([
      { kind: 'needs_user', need: 'question', summary: 'Which auth method?' },
    ])
  })

  // POD-1273 — what the card is drawn from. The ask is carried, not summarized,
  // because a PENDING AskUserQuestion is never in the transcript the chat's card
  // is otherwise built from.
  describe('the carried interview', () => {
    const askHook = (questions: unknown) => ({
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions },
    })
    const needOf = async (questions: unknown) => {
      const [event] = await translateClaudeHookPayload(askHook(questions))
      return event as { interview?: { questions: unknown[] }; summary?: string }
    }

    it('carries every question and option the card has to render', async () => {
      const need = await needOf([
        {
          question: 'Which way?',
          header: 'Route',
          multiSelect: true,
          options: [{ label: 'Left', description: 'the short one' }, { label: 'Right' }],
        },
        { question: 'When?', options: [{ label: 'Now' }] },
      ])
      expect(need.interview?.questions).toEqual([
        {
          question: 'Which way?',
          header: 'Route',
          multiSelect: true,
          options: [{ label: 'Left', description: 'the short one' }, { label: 'Right' }],
        },
        { question: 'When?', options: [{ label: 'Now' }] },
      ])
    })

    // The layout predicate reads PRESENCE, and the layout decides which
    // keystrokes answer the question (POD-770) — so a preview may be clipped but
    // must never be emptied, or the card would type an answer nobody gave.
    it('clips a huge preview without ever emptying it', async () => {
      const need = await needOf([
        { question: 'Which?', options: [{ label: 'A', preview: 'x'.repeat(50_000) }] },
      ])
      const preview = (need.interview?.questions[0] as { options: { preview?: string }[] })
        .options[0]?.preview
      expect(preview).toBeDefined()
      expect(preview?.length).toBeLessThan(50_000)
      expect(preview?.length).toBeGreaterThan(0)
    })

    it('caps the lists so a malformed input cannot put an unbounded payload on the wire', async () => {
      const options = Array.from({ length: 200 }, (_, i) => ({ label: `opt ${i}` }))
      const questions = Array.from({ length: 200 }, (_, i) => ({
        question: `q ${i}`,
        options,
      }))
      const need = await needOf(questions)
      expect(need.interview?.questions.length).toBeLessThanOrEqual(8)
      const first = need.interview?.questions[0] as { options: unknown[] }
      expect(first.options.length).toBeLessThanOrEqual(12)
    })

    it('drops a question it cannot render rather than half-drawing it', async () => {
      const need = await needOf([
        { question: 'no options at all' },
        { question: 'Which way?', options: [{ label: 'Left' }] },
      ])
      expect(need.interview?.questions).toEqual([
        { question: 'Which way?', options: [{ label: 'Left' }] },
      ])
    })

    // The sidebar's one line still comes off the RAW input, so a wait whose ask
    // could not be parsed is still NAMED — the behaviour before the card had a
    // payload to draw from.
    it('still names the wait when nothing could be parsed', async () => {
      const need = await needOf([{ question: 'no options at all' }])
      expect(need.summary).toBe('no options at all')
      expect(need.interview).toBeUndefined()
    })
  })

  it('one interview announced three times stays a question, not a permission prompt', async () => {
    // Captured from Claude Code 2.1.233 — byte-identical behaviour on 2.1.232 and
    // 2.1.231, and unaffected by permission mode. ONE AskUserQuestion produces:
    // PreToolUse (carries the question), PermissionRequest (the CLI gates the
    // interview through the same channel as Bash — the "permission" granted IS
    // the answer), and ~6s later a dialog-host Notification whose message names
    // nothing at all. Last-write-wins let the emptiest of the three decide, so
    // every interview reached the sidebar as "needs permission".
    const questions = [
      {
        question: 'Do you prefer tabs or spaces for indentation?',
        header: 'Indentation',
        options: [{ label: 'Spaces' }, { label: 'Tabs' }],
        multiSelect: false,
      },
    ]
    const interview = [
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: { questions },
        tool_use_id: 'toolu_01T52TtebrpJUWzk2CtVLe1r',
      },
      // No tool_use_id on this one — the permission channel does not carry it.
      {
        hook_event_name: 'PermissionRequest',
        tool_name: 'AskUserQuestion',
        tool_input: { questions },
      },
      {
        hook_event_name: 'Notification',
        message: 'Claude needs your permission',
        notification_type: 'permission_prompt',
      },
    ]

    let state = reduceAgentState(
      initialAgentState('2026-08-17T14:55:30.000Z'),
      { kind: 'prompt_submitted' },
      '2026-08-17T14:55:30.000Z',
    )
    const afterEachHook: (typeof state.need)[] = []
    for (const [index, payload] of interview.entries()) {
      for (const event of await translateClaudeHookPayload(payload)) {
        state = reduceAgentState(state, event, `2026-08-17T14:55:3${index + 1}.000Z`)
      }
      afterEachHook.push(state.need)
    }

    // Every channel that names the interview carries the WHOLE ask, not just the
    // headline: a pending AskUserQuestion never reaches the transcript, so this
    // is the only copy the chat's card can be drawn from (POD-1273).
    const asked = {
      kind: 'question',
      summary: 'Do you prefer tabs or spaces for indentation?',
      interview: {
        questions: [
          {
            question: 'Do you prefer tabs or spaces for indentation?',
            header: 'Indentation',
            multiSelect: false,
            options: [{ label: 'Spaces' }, { label: 'Tabs' }],
          },
        ],
      },
    }
    expect(afterEachHook).toEqual([asked, asked, asked])
    // The wait is dated from the hook that opened it, not from the last echo.
    expect(state).toMatchObject({ phase: 'needs_user', since: '2026-08-17T14:55:31.000Z' })
  })

  it('a subjectless Notification opens a wait but never overwrites a described one', async () => {
    const notification = {
      hook_event_name: 'Notification',
      message: 'Claude needs your permission',
      notification_type: 'permission_prompt',
    }
    const fold = async (state: ReturnType<typeof initialAgentState>, payload: unknown) => {
      for (const event of await translateClaudeHookPayload(payload)) {
        state = reduceAgentState(state, event, '2026-08-17T14:55:32.000Z')
      }
      return state
    }

    // Nothing pending: dialogs that touch no tool (plan approval, a paused
    // session) announce themselves ONLY here, so this must still open the wait.
    const working = reduceAgentState(
      initialAgentState('2026-08-17T14:55:30.000Z'),
      { kind: 'prompt_submitted' },
      '2026-08-17T14:55:30.000Z',
    )
    expect(await fold(working, notification)).toMatchObject({
      phase: 'needs_user',
      need: { kind: 'permission', summary: 'Claude needs your permission' },
    })

    // A described permission ask keeps its subject — the boilerplate must not
    // flatten "Bash: git push" back down to "Claude needs your permission".
    const described = await fold(working, {
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'git push' },
    })
    expect(await fold(described, notification)).toMatchObject({
      need: { kind: 'permission', summary: 'Bash', ask: { toolName: 'Bash', detail: 'git push' } },
    })
  })

  it('non-question PreToolUse is just activity', async () => {
    expect(await t({ hook_event_name: 'PreToolUse', tool_name: 'Bash' })).toEqual([
      { kind: 'activity' },
    ])
  })

  it('PermissionRequest / Notification → needs_user permission', async () => {
    // A bare PermissionRequest still names its tool: `ask` marks the structured
    // channel, and the subject degrades to the tool name when there is no input.
    expect(await t({ hook_event_name: 'PermissionRequest', tool_name: 'Bash' })).toEqual([
      { kind: 'needs_user', need: 'permission', summary: 'Bash', ask: { toolName: 'Bash' } },
    ])
    expect(
      await t({
        hook_event_name: 'Notification',
        message: 'Claude needs your permission to use Bash',
      }),
    ).toEqual([
      {
        kind: 'needs_user',
        need: 'permission',
        // Subjectless even when the message happens to name a tool: the wording
        // is the CLI's to change, and the reducer must not weigh prose.
        subjectless: true,
        summary: 'Claude needs your permission to use Bash',
      },
    ])
  })

  it('PermissionRequest carries the ask subject off tool_input', async () => {
    expect(
      await t({
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'git worktree add ../wt', description: 'Create a worktree' },
      }),
    ).toEqual([
      {
        kind: 'needs_user',
        need: 'permission',
        summary: 'Bash',
        // `command`, not `description`: the command is what is being consented to.
        ask: { toolName: 'Bash', detail: 'git worktree add ../wt' },
      },
    ])
  })

  it('flags an always-allow offer without naming which rule', async () => {
    const [event] = await t({
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      permission_suggestions: [
        { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], behavior: 'allow' },
      ],
    })
    expect(event).toMatchObject({ ask: { canAlwaysAllow: true } })
    // The rules themselves never cross the boundary — only that one exists.
    expect(JSON.stringify(event)).not.toContain('ruleContent')
  })

  it('collapses a multi-line command and bounds a long one', async () => {
    const [multi] = await t({
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'cat <<EOF\nline one\nline two\nEOF' },
    })
    expect(multi).toMatchObject({ ask: { detail: 'cat <<EOF line one line two EOF' } })

    const [long] = await t({
      hook_event_name: 'PermissionRequest',
      tool_name: 'Write',
      tool_input: { file_path: `/tmp/${'a'.repeat(400)}` },
    })
    const detail = (long as { ask?: { detail?: string } }).ask?.detail ?? ''
    expect(detail).toHaveLength(300)
    expect(detail.endsWith('…')).toBe(true)
  })

  it('omits the subject when the input matches no known field, rather than guessing', async () => {
    expect(
      await t({
        hook_event_name: 'PermissionRequest',
        tool_name: 'mcp__linear__create_issue',
        tool_input: { teamId: 'abc', priority: 2 },
      }),
    ).toEqual([
      {
        kind: 'needs_user',
        need: 'permission',
        summary: 'mcp__linear__create_issue',
        ask: { toolName: 'mcp__linear__create_issue' },
      },
    ])
  })

  it('the Notification fallback reports no subject — it never carries the tool call', async () => {
    const [event] = await t({
      hook_event_name: 'Notification',
      message: 'Claude needs your permission to use Bash',
    })
    expect(event).not.toHaveProperty('ask')
  })

  it('StopFailure → turn_failed; retryable only for transient classes', async () => {
    expect(await t({ hook_event_name: 'StopFailure', error_type: 'rate_limit' })).toEqual([
      { kind: 'turn_failed', errorClass: 'rate_limit', retryable: true },
    ])
    expect(await t({ hook_event_name: 'StopFailure', error_type: 'billing_error' })).toEqual([
      { kind: 'turn_failed', errorClass: 'billing_error', retryable: false },
    ])
    // unknown payload shape → still errored, conservatively retryable
    expect(await t({ hook_event_name: 'StopFailure' })).toEqual([
      { kind: 'turn_failed', errorClass: 'unknown', retryable: true },
    ])
  })

  it('StopFailure as Claude Code 2.1.323 sends it: the class is `error`, the sentence its detail', async () => {
    // Recorded on a live drive (credential management Task 13): a session on a
    // Claude token the provider rejected. Read as `unknown` before, so Podium
    // could not tell a rejected credential from any other failure.
    expect(
      await t({
        hook_event_name: 'StopFailure',
        error: 'authentication_failed',
        last_assistant_message: 'Please run /login · API Error: 401 OAuth access token is invalid.',
      }),
    ).toEqual([
      {
        kind: 'turn_failed',
        errorClass: 'authentication_failed',
        retryable: false,
        detail: 'Please run /login · API Error: 401 OAuth access token is invalid.',
      },
    ])
  })

  it('Stop (unreadable transcript) → turn_completed without verdict', async () => {
    expect(await t({ hook_event_name: 'Stop', stop_hook_active: false })).toEqual([
      { kind: 'turn_completed' },
    ])
  })

  it('garbage payloads translate to nothing', async () => {
    expect(await translateClaudeHookPayload(null)).toEqual([])
    expect(await translateClaudeHookPayload('x')).toEqual([])
    expect(await translateClaudeHookPayload({ hook_event_name: 'SomethingNew' })).toEqual([])
  })

  it('keeps identity-shaped provider payload fields inert', async () => {
    const events = await claudeCodeStateProvider.translate(
      {
        hook_event_name: 'SessionStart',
        userId: 'user:forged',
        owner: 'attacker.test',
        account: { id: 'acct-forged' },
      },
      NO_ACCOUNT,
    )
    expect(events).toEqual([{ kind: 'session_started', source: 'hook', confidence: 1 }])
    expect(JSON.stringify(events)).not.toMatch(/forged|attacker|userId|owner|account/)
  })
})
describe('ClaudeCausalObserver', () => {
  const at = '2026-07-18T12:00:00.000Z'
  const idle = { phase: 'idle' as const, since: at, workingMsTotal: 0, nativeSubagentCount: 0 }
  const observer = (state: Parameters<typeof reduceAgentState>[0] = idle, generation = 7) =>
    new ClaudeCausalObserver({
      podiumSessionId: asSessionId('podium-1'),
      observerGeneration: generation,
      bindingVersion: 3,
      providerSessionId: 'claude-1',
      transcriptPath: '/exact/claude-1.jsonl',
      bootstrapState: state,
      bootstrapOffset: 100,
      now: () => at,
    })
  const hook = (hook_event_name: string, extra: Record<string, unknown> = {}) => ({
    hook_event_name,
    session_id: 'claude-1',
    transcript_path: '/exact/claude-1.jsonl',
    ...extra,
  })

  it('emits exactly one bootstrap snapshot with the exact binding and no live edge', () => {
    const causal = observer()
    expect(causal.bootstrap()).toMatchObject({
      podiumSessionId: 'podium-1',
      provider: 'claude-code',
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observerGeneration: 7,
      provenance: 'bootstrap',
      transitionKind: 'snapshot',
      priorPhase: 'unknown',
      nextPhase: 'idle',
      turnEpoch: 0,
      inputOrigin: 'provider',
      providerCursor: {
        segmentId: 'claude:claude-1:/exact/claude-1.jsonl',
        components: { transcript: 100 },
      },
    })
    expect(causal.bootstrap()).toBeNull()
  })

  it('folds frozen history and reconnect into snapshots, then emits one real working+terminal turn', async () => {
    const first = observer()
    expect(first.bootstrap()?.provenance).toBe('bootstrap')
    expect(await first.observeHook(hook('Stop', { prompt_id: 'old' }), 100)).toBeNull()
    const restarted = observer(idle, 8)
    expect(restarted.bootstrap()).toMatchObject({
      observerGeneration: 8,
      provenance: 'bootstrap',
      transitionKind: 'snapshot',
    })
    expect(await restarted.observeHook(hook('SessionStart'), 100)).toBeNull()
    restarted.recordInputOrigin('human')
    expect(
      await restarted.observeHook(hook('UserPromptSubmit', { prompt_id: 'prompt-1' }), 120),
    ).toMatchObject({
      transitionKind: 'turn_opened',
      inputOrigin: 'human',
      turnEpoch: 1,
      priorPhase: 'idle',
      nextPhase: 'working',
      providerPromptId: 'prompt-1',
    })
    expect(await restarted.observeHook(hook('Stop', { prompt_id: 'prompt-1' }), 180)).toMatchObject(
      {
        transitionKind: 'turn_terminal',
        inputOrigin: 'human',
        turnEpoch: 1,
        priorPhase: 'working',
        nextPhase: 'idle',
        state: { idle: { kind: 'done' } },
      },
    )
  })

  it('bounds pending input origins and seen hook identities', async () => {
    const causal = observer()
    causal.bootstrap()
    for (let index = 0; index < 100; index += 1) causal.recordInputOrigin('human')
    expect(causal.pendingInputOriginCount).toBe(64)

    for (let index = 0; index < 400; index += 1) {
      await causal.observeHook(
        hook('PreToolUse', { prompt_id: 'p1', tool_use_id: `tool-${index}` }),
        100 + index,
      )
    }
    expect(causal.seenRecordCount).toBe(256)
  })

  it('makes terminal absorbing: duplicate stop and late same-epoch hooks emit nothing', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110, 'controller')
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 120)).not.toBeNull()
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 120)).toBeNull()
    expect(
      await causal.observeHook(
        hook('PreToolUse', { prompt_id: 'p1', tool_use_id: 'late-tool' }),
        130,
      ),
    ).toBeNull()
    expect(
      await causal.observeHook(hook('SubagentStart', { prompt_id: 'p1', agent_id: 'late' }), 140),
    ).toBeNull()
  })

  it('allows only matching child bookkeeping to close a terminal epoch', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    await causal.observeHook(hook('SubagentStart', { prompt_id: 'p1', agent_id: 'child-1' }), 120)
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 130)).toMatchObject({
      transitionKind: 'turn_terminal',
      nextPhase: 'working',
      state: { awaitingSubagents: true, nativeSubagentCount: 1 },
    })
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p1', agent_id: 'other' }), 140),
    ).toBeNull()
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p1', agent_id: 'child-1' }), 150),
    ).toMatchObject({
      transitionKind: 'subagent_bookkeeping',
      priorPhase: 'working',
      nextPhase: 'idle',
      state: { nativeSubagentCount: 0, idle: { kind: 'done' } },
    })
  })

  /**
   * THE BACKGROUNDED FORK. A child spawned in one turn can finish under a later
   * one, or under none at all — `/code-review` launched in the background is the
   * live case. The observer used to mirror the reducer's identity list into its
   * own `activeChildren` set and clear that set on every UserPromptSubmit, while
   * the reducer deliberately carries the list across turns. From the next turn
   * on, the two disagreed about exactly the children that outlive their turn:
   * `closing` computed false, and the child's own SubagentStop — the only hook
   * that can settle an `awaitingSubagents` hold — was dropped by the epoch gate.
   * The count never reached zero, so `turn_completed` rewrote every subsequent
   * Stop into `working`. POD-1581-A read working for 7.5 hours after its turn
   * ended, and terminal proof refused to park it the whole time. [POD-1610]
   */
  it('settles a child that outlives the turn that spawned it [POD-1610]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    await causal.observeHook(
      hook('SubagentStart', { prompt_id: 'p1', agent_id: 'fork-1', agent_type: 'general-purpose' }),
      120,
    )
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 130)).toMatchObject({
      nextPhase: 'working',
      state: { awaitingSubagents: true, nativeSubagentCount: 1 },
    })

    // A SECOND turn opens while the fork is still running — in the live case an
    // unrelated background task's notification arrived as a new prompt.
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p2' }), 140)
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p2' }), 150)).toMatchObject({
      nextPhase: 'working',
      state: { awaitingSubagents: true, nativeSubagentCount: 1 },
    })

    // The fork finishes. Its stop carries the SPAWNING turn's prompt id, which is
    // no longer the parent's — the fence and the epoch gate both used to drop it.
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p1', agent_id: 'fork-1' }), 160),
    ).toMatchObject({
      transitionKind: 'subagent_bookkeeping',
      priorPhase: 'working',
      nextPhase: 'idle',
      state: { nativeSubagentCount: 0, idle: { kind: 'done' } },
    })
  })

  it('counts a stale-prompt-id child stop down mid-turn without ending the turn [POD-1610]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    await causal.observeHook(hook('SubagentStart', { prompt_id: 'p1', agent_id: 'fork-1' }), 120)
    await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 130)
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p2' }), 140)
    // The fork lands while p2 is still in flight. The count comes down; the turn
    // stays open, so this must NOT settle anything to idle.
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p1', agent_id: 'fork-1' }), 150),
    ).toMatchObject({
      transitionKind: 'subagent_bookkeeping',
      nextPhase: 'working',
      state: { nativeSubagentCount: 0 },
    })
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p2' }), 160)).toMatchObject({
      transitionKind: 'turn_terminal',
      nextPhase: 'idle',
    })
  })

  /**
   * Holding a child must not cost the session POD-593's revival. `closing` now
   * lasts as long as the child does, so barring revival while it is set would
   * discard every hook of every turn taken while a backgrounded fork runs — the
   * question below would never surface, which is POD-593's own failure moved to
   * a new trigger rather than fixed. [POD-1610]
   */
  it('still revives an unwitnessed turn while a child is held [POD-1610]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    await causal.observeHook(hook('SubagentStart', { prompt_id: 'p1', agent_id: 'fork-1' }), 120)
    await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 130)

    // p2's UserPromptSubmit never reached us. Its permission prompt proves the
    // turn anyway, and the operator has to see the question.
    expect(
      await causal.observeHook(
        hook('PermissionRequest', { prompt_id: 'p2', tool_name: 'Bash' }),
        140,
      ),
    ).toMatchObject({
      transitionKind: 'turn_opened',
      turnEpoch: 2,
      providerPromptId: 'p2',
      nextPhase: 'needs_user',
    })
    // The hold survives the revival — the child is still out there.
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p1', agent_id: 'fork-1' }), 150),
    ).toMatchObject({ transitionKind: 'subagent_bookkeeping', state: { nativeSubagentCount: 0 } })
    // And a straggler from the turn the terminal closed is still absorbed.
    expect(
      await causal.observeHook(hook('PostToolUse', { prompt_id: 'p1', tool_use_id: 't' }), 160),
    ).toBeNull()
  })

  /** A hold with no named children is one no SubagentStop can ever match, so
   *  restoring an absorbing `closing` over it left the observer holding a
   *  terminal nothing could end — it dropped the inherited turn's own hooks, its
   *  Stop included, and the branch that would clear the flag sits below that
   *  drop. Unguarded, every expectation below is null. [POD-1610] */
  it('does not restore an absorbing terminal over a nameless hold [POD-1610]', async () => {
    const anonymousHold = {
      phase: 'working' as const,
      since: at,
      workingMsTotal: 0,
      nativeSubagentCount: 1,
      awaitingSubagents: true,
    }
    const causal = new ClaudeCausalObserver({
      podiumSessionId: asSessionId('podium-1'),
      observerGeneration: 7,
      bindingVersion: 3,
      providerSessionId: 'claude-1',
      transcriptPath: '/exact/claude-1.jsonl',
      bootstrapState: anonymousHold,
      bootstrapOffset: 100,
      now: () => at,
      acceptedCheckpoint: {
        schemaVersion: 1,
        podiumSessionId: asSessionId('podium-1'),
        provider: 'claude-code',
        providerSessionId: 'claude-1',
        bindingVersion: 3,
        lifecycleObservationGeneration: 7,
        providerCursor: {
          segmentId: 'claude:claude-1:/exact/claude-1.jsonl',
          components: { transcript: 100, hook: 4 },
        },
        bootstrapCursor: null,
        lastAcceptedLiveCursor: null,
        turnEpoch: 1,
        providerTurnId: null,
        providerPromptId: 'p1',
        turnState: anonymousHold,
        terminalFence: {
          turnEpoch: 1,
          providerCursor: {
            segmentId: 'claude:claude-1:/exact/claude-1.jsonl',
            components: { transcript: 100, hook: 4 },
          },
          verdict: 'done',
          transitionId: 'fence-1',
          closing: true,
        },
        providerAt: null,
        acceptedAt: at,
        lastLiveReceiptAt: at,
        lastTransitionId: 'fence-1',
        acceptedTransitionIds: ['fence-1'],
      } satisfies SessionObservationCheckpointV1,
    })
    causal.bootstrap()
    // Nothing can name the child, so the terminal must not absorb: the inherited
    // turn's own hooks still reach the reducer…
    expect(
      await causal.observeHook(hook('PostToolUse', { prompt_id: 'p1', tool_use_id: 't' }), 200),
    ).toMatchObject({ transitionKind: 'activity', turnEpoch: 1, nextPhase: 'working' })
    // …and so does the Stop that ends it, which is what the freeze swallowed.
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 210)).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 1,
    })
  })

  /** The exemption is keyed on a child the identity list still names, so a stop
   *  for an unknown child cannot use it to walk past a closed terminal — nor can
   *  a replay of one that already landed. */
  it('admits no child stop the identity list does not name [POD-1610]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    await causal.observeHook(hook('SubagentStart', { prompt_id: 'p1', agent_id: 'fork-1' }), 120)
    await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 130)
    // Unknown child, foreign prompt id: no way in.
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p9', agent_id: 'ghost' }), 140),
    ).toBeNull()
    // A stop with no agent id at all names nothing and is likewise refused.
    expect(await causal.observeHook(hook('SubagentStop', { prompt_id: 'p9' }), 150)).toBeNull()
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p1', agent_id: 'fork-1' }), 160),
    ).toMatchObject({ nextPhase: 'idle' })
    // Replayed after it landed: the list no longer names it.
    expect(
      await causal.observeHook(hook('SubagentStop', { prompt_id: 'p1', agent_id: 'fork-1' }), 170),
    ).toBeNull()
  })

  // A daemon restart mid-turn re-bootstraps from a transcript-tail guess. When that
  // guess is 'idle' the epoch the agent is actually in was never opened here, and
  // before POD-593 every hook it went on to emit was discarded for the life of the
  // session: working agents reported idle and their questions never surfaced.
  it('revives an epoch it never saw open from in-flight hook evidence [POD-593]', async () => {
    const causal = observer()
    causal.bootstrap()
    expect(
      await causal.observeHook(
        hook('PostToolUse', { prompt_id: 'live-turn', tool_use_id: 'tool-1' }),
        110,
      ),
    ).toMatchObject({
      transitionKind: 'turn_opened',
      turnEpoch: 1,
      priorPhase: 'idle',
      nextPhase: 'working',
      providerPromptId: 'live-turn',
      inputOrigin: 'unknown',
    })
    // Revived once, the epoch behaves like any other: further activity while
    // already working stays the usual no-op instead of opening a turn per hook.
    expect(
      await causal.observeHook(
        hook('PreToolUse', { prompt_id: 'live-turn', tool_use_id: 'tool-2' }),
        120,
      ),
    ).toBeNull()
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'live-turn' }), 130)).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 1,
      nextPhase: 'idle',
    })
  })

  // Claude compacts between turns (idle auto-compaction, manual /compact): the
  // hooks name the summary's fresh prompt id and no Stop follows. Reviving a
  // turn on them read working forever; they now leave the settled state alone.
  it('leaves an idle compaction idle and opens no turn for it [POD-2231]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 120)
    expect(
      await causal.observeHook(hook('PreCompact', { prompt_id: 'summary', trigger: 'auto' }), 130),
    ).toBeNull()
    expect(
      await causal.observeHook(hook('PostCompact', { prompt_id: 'summary', trigger: 'auto' }), 140),
    ).toBeNull()
    // The finished turn's stragglers stay absorbed; real work under the
    // summary's id is a new turn.
    expect(
      await causal.observeHook(hook('PostToolUse', { prompt_id: 'p1', tool_use_id: 't' }), 150),
    ).toBeNull()
    expect(
      await causal.observeHook(
        hook('PostToolUse', { prompt_id: 'summary', tool_use_id: 't2' }),
        155,
      ),
    ).toMatchObject({ transitionKind: 'turn_opened', turnEpoch: 2, nextPhase: 'working' })
  })

  // The reviewer's sequence: the person answers while Claude compacts, and the
  // submit carries the summary's prompt id. It must open a turn whose Stop lands.
  it('opens the turn a prompt submitted during an idle compaction starts [POD-2231]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 120)
    await causal.observeHook(hook('PreCompact', { prompt_id: 'summary', trigger: 'auto' }), 130)
    expect(
      await causal.observeHook(
        hook('UserPromptSubmit', { prompt_id: 'summary', prompt: 'next question' }),
        135,
      ),
    ).toMatchObject({ transitionKind: 'turn_opened', turnEpoch: 2, nextPhase: 'working' })
    expect(
      await causal.observeHook(hook('PostCompact', { prompt_id: 'summary', trigger: 'auto' }), 140),
    ).toBeNull()
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'summary' }), 150)).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 2,
      priorPhase: 'working',
      nextPhase: 'idle',
    })
  })

  it('keeps a mid-turn compaction working inside its turn [POD-2231]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    expect(
      await causal.observeHook(hook('PreCompact', { prompt_id: 'p1', trigger: 'auto' }), 120),
    ).toMatchObject({ transitionKind: 'activity', turnEpoch: 1, nextPhase: 'compacting' })
    expect(
      await causal.observeHook(hook('PostCompact', { prompt_id: 'p1', trigger: 'auto' }), 130),
    ).toMatchObject({ transitionKind: 'activity', turnEpoch: 1, nextPhase: 'working' })
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 140)).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 1,
      nextPhase: 'idle',
    })
  })

  // Emitting the revival is only half the fix — the server's durable gate fences a
  // new epoch on exactly +1 AND transitionKind 'turn_opened', so a revival shaped
  // as a bare activity edge would be rejected 'noncausal_epoch_open' and the
  // session would stay just as frozen. Drive the real gate, not a stand-in.
  it('emits a revival the durable acceptance gate accepts [POD-593]', async () => {
    const causal = observer()
    const lease = {
      provider: 'claude-code' as const,
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observationGeneration: 7,
    }
    const boot = causal.bootstrap()
    if (!boot) throw new Error('expected bootstrap snapshot')
    const booted = acceptAgentObservation(null, lease, boot, at)
    expect(booted.kind).toBe('snapshot_applied')
    if (booted.kind === 'rejected') throw new Error(booted.rejectionReason)

    const revived = await causal.observeHook(
      hook('PostToolUse', { prompt_id: 'live-turn', tool_use_id: 'tool-1' }),
      110,
    )
    if (!revived) throw new Error('expected a revival observation')
    const accepted = acceptAgentObservation(booted.checkpoint, lease, revived, at)
    expect(accepted.kind).toBe('live_transition_accepted')
    if (accepted.kind === 'rejected') throw new Error(accepted.rejectionReason)
    expect(accepted.checkpoint.turnState.phase).toBe('working')
    // The whole symptom was this staying null while the agent worked.
    expect(accepted.checkpoint.lastLiveReceiptAt).not.toBeNull()
  })

  // The question/permission path is the reason this matters most: needs_user rides
  // the same gate, so a frozen session could not report that it was waiting on a human.
  it('revives on a permission request so a waiting agent still surfaces [POD-593]', async () => {
    const causal = observer()
    causal.bootstrap()
    expect(
      await causal.observeHook(
        hook('PermissionRequest', { prompt_id: 'live-turn', tool_name: 'Bash' }),
        110,
      ),
    ).toMatchObject({
      transitionKind: 'turn_opened',
      turnEpoch: 1,
      nextPhase: 'needs_user',
      state: { need: { kind: 'permission', summary: 'Bash' } },
    })
  })

  // Revival must not become a back door around the absorbing terminal: the
  // discriminator is whether the hook names a turn OTHER than the one that closed.
  it('refuses to revive on stragglers from the turn terminal already closed [POD-593]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 120)).not.toBeNull()
    // Same turn → still absorbed.
    expect(
      await causal.observeHook(hook('PostToolUse', { prompt_id: 'p1', tool_use_id: 't' }), 130),
    ).toBeNull()
    // Unattributable → cannot prove a new turn, still absorbed.
    expect(await causal.observeHook(hook('PostToolUse', { tool_use_id: 'anon' }), 140)).toBeNull()
    // A terminal hook must never open a turn, however it is labelled.
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'p2' }), 150)).toBeNull()
    // A genuinely different turn → revived.
    expect(
      await causal.observeHook(hook('PostToolUse', { prompt_id: 'p2', tool_use_id: 't2' }), 160),
    ).toMatchObject({ transitionKind: 'turn_opened', turnEpoch: 2, providerPromptId: 'p2' })
  })

  // POD-593's revival keys on the hook naming a DIFFERENT prompt than the one the
  // checkpoint holds, which is exactly what the commonest freeze cannot supply: a
  // server restart mid-turn leaves the still-running turn's own prompt id in the
  // checkpoint, so every hook it emits matches and none of them revive anything.
  // The row then reads idle for the rest of that turn — 65 minutes, in the report.
  // Fixed upstream of revival: an epoch nothing ever fenced is still open, so the
  // hooks are never gated out in the first place and the epoch is not inflated.
  const restartMidTurn = (
    checkpoint: SessionObservationCheckpointV1,
    state: Parameters<typeof reduceAgentState>[0] = idle,
  ) =>
    new ClaudeCausalObserver({
      podiumSessionId: asSessionId('podium-1'),
      observerGeneration: 8,
      bindingVersion: 3,
      providerSessionId: 'claude-1',
      transcriptPath: '/exact/claude-1.jsonl',
      bootstrapState: state,
      bootstrapOffset: 900,
      acceptedCheckpoint: checkpoint,
      bootstrapAdvanced: true,
      now: () => at,
    })

  it('keeps a turn nothing ever fenced open when the boot tail guesses idle [POD-765]', async () => {
    const lease = {
      provider: 'claude-code' as const,
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observationGeneration: 7,
    }
    const causal = observer()
    const boot = causal.bootstrap()
    if (!boot) throw new Error('expected bootstrap snapshot')
    const booted = acceptAgentObservation(null, lease, boot, at)
    if (booted.kind === 'rejected') throw new Error(booted.rejectionReason)
    const opened = await causal.observeHook(
      hook('UserPromptSubmit', { prompt_id: 'live-turn' }),
      110,
    )
    if (!opened) throw new Error('expected an opening observation')
    const working = acceptAgentObservation(booted.checkpoint, lease, opened, at)
    if (working.kind === 'rejected') throw new Error(working.rejectionReason)
    // The state the restart inherits: mid-turn, and no terminal ever accepted.
    expect(working.checkpoint).toMatchObject({
      turnEpoch: 1,
      terminalFence: null,
      providerPromptId: 'live-turn',
      turnState: { phase: 'working' },
    })

    // The transcript tail lags the live turn, so boot classification resolves no
    // verdict and hands back a bare idle. That guess used to close the epoch.
    const restarted = restartMidTurn(working.checkpoint)
    const restartLease = { ...lease, observationGeneration: 8 }
    const snapshot = restarted.bootstrap()
    if (!snapshot) throw new Error('expected a restart snapshot')
    const guessed = acceptAgentObservation(working.checkpoint, restartLease, snapshot, at)
    if (guessed.kind === 'rejected') throw new Error(guessed.rejectionReason)
    expect(guessed.checkpoint.turnState.phase).toBe('idle')
    expect(guessed.checkpoint.turnState.idle).toBeUndefined()
    expect(guessed.checkpoint.terminalFence).toBeNull()

    // The turn is still running and says so with the prompt id the checkpoint
    // already names — the case revival is structurally unable to admit.
    const live = await restarted.observeHook(
      hook('PostToolUse', { prompt_id: 'live-turn', tool_use_id: 'tool-1' }),
      950,
    )
    expect(live).toMatchObject({
      transitionKind: 'activity',
      turnEpoch: 1,
      priorPhase: 'idle',
      nextPhase: 'working',
    })
    if (!live) throw new Error('expected a live observation')
    const recovered = acceptAgentObservation(guessed.checkpoint, restartLease, live, at)
    expect(recovered.kind).toBe('live_transition_accepted')
    if (recovered.kind === 'rejected') throw new Error(recovered.rejectionReason)
    expect(recovered.checkpoint.turnState.phase).toBe('working')
    // The whole symptom was this staying frozen at the restart's guess.
    expect(recovered.checkpoint.lastLiveReceiptAt).not.toBeNull()
  })

  // A restart mid-turn rebuilds the unfenced turn as bare idle with its epoch
  // still open. A compaction there is mid-turn work, not idle housekeeping: it
  // must resume working, and keep the epoch open for the turn's Stop. [POD-2231]
  const restartedMidTurn = async (compactBeforeRestart: boolean) => {
    const lease = {
      provider: 'claude-code' as const,
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observationGeneration: 7,
    }
    const causal = observer()
    const boot = causal.bootstrap()
    if (!boot) throw new Error('expected bootstrap snapshot')
    const booted = acceptAgentObservation(null, lease, boot, at)
    if (booted.kind === 'rejected') throw new Error(booted.rejectionReason)
    const opened = await causal.observeHook(
      hook('UserPromptSubmit', { prompt_id: 'live-turn' }),
      110,
    )
    if (!opened) throw new Error('expected an opening observation')
    let accepted = acceptAgentObservation(booted.checkpoint, lease, opened, at)
    if (accepted.kind === 'rejected') throw new Error(accepted.rejectionReason)
    if (compactBeforeRestart) {
      const compacting = await causal.observeHook(
        hook('PreCompact', { prompt_id: 'live-turn', trigger: 'auto' }),
        120,
      )
      if (!compacting) throw new Error('expected a compacting observation')
      accepted = acceptAgentObservation(accepted.checkpoint, lease, compacting, at)
      if (accepted.kind === 'rejected') throw new Error(accepted.rejectionReason)
      expect(accepted.checkpoint.turnState.phase).toBe('compacting')
    }
    const restarted = restartMidTurn(accepted.checkpoint)
    const snapshot = restarted.bootstrap()
    if (!snapshot) throw new Error('expected a restart snapshot')
    expect(snapshot.state.phase).toBe('idle')
    return restarted
  }

  it('compacts a turn the restart rebuilt as idle back to working [POD-2231]', async () => {
    const restarted = await restartedMidTurn(false)
    const compacting = await restarted.observeHook(
      hook('PreCompact', { prompt_id: 'live-turn', trigger: 'auto' }),
      950,
    )
    expect(compacting).toMatchObject({ turnEpoch: 1, nextPhase: 'compacting' })
    expect(compacting?.state.compactingFrom).toBeUndefined()
    expect(
      await restarted.observeHook(
        hook('PostCompact', { prompt_id: 'live-turn', trigger: 'auto' }),
        960,
      ),
    ).toMatchObject({ transitionKind: 'activity', turnEpoch: 1, nextPhase: 'working' })
    // The epoch stayed open: the turn's own Stop still ends it.
    expect(
      await restarted.observeHook(hook('Stop', { prompt_id: 'live-turn' }), 980),
    ).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 1,
      priorPhase: 'working',
      nextPhase: 'idle',
    })
  })

  it('resumes working when a restart lands mid-compaction [POD-2231]', async () => {
    const restarted = await restartedMidTurn(true)
    expect(
      await restarted.observeHook(
        hook('PostCompact', { prompt_id: 'live-turn', trigger: 'auto' }),
        950,
      ),
    ).toMatchObject({
      transitionKind: 'activity',
      turnEpoch: 1,
      priorPhase: 'idle',
      nextPhase: 'working',
    })
    expect(
      await restarted.observeHook(hook('Stop', { prompt_id: 'live-turn' }), 960),
    ).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 1,
      priorPhase: 'working',
      nextPhase: 'idle',
    })
  })

  // An idle compaction leaves the fenced, finished turn as the checkpoint, so a
  // restart in the middle of it rebuilds nothing live: PostCompact after the
  // restart is absorbed and the session stays idle. [POD-2231]
  it('keeps an idle compaction idle across a restart [POD-2231]', async () => {
    const lease = {
      provider: 'claude-code' as const,
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observationGeneration: 7,
    }
    const causal = observer()
    const boot = causal.bootstrap()
    if (!boot) throw new Error('expected bootstrap snapshot')
    let accepted = acceptAgentObservation(null, lease, boot, at)
    for (const [name, offset] of [
      ['UserPromptSubmit', 110],
      ['Stop', 120],
    ] as const) {
      const observed = await causal.observeHook(hook(name, { prompt_id: 'p1' }), offset)
      if (!observed || accepted.kind === 'rejected') throw new Error('expected a live turn')
      accepted = acceptAgentObservation(accepted.checkpoint, lease, observed, at)
    }
    if (accepted.kind === 'rejected') throw new Error(accepted.rejectionReason)
    // Whatever PreCompact emits is what the restart inherits (it used to be a
    // revived compacting turn).
    const compacting = await causal.observeHook(
      hook('PreCompact', { prompt_id: 'summary', trigger: 'auto' }),
      130,
    )
    if (compacting) accepted = acceptAgentObservation(accepted.checkpoint, lease, compacting, at)
    if (accepted.kind === 'rejected') throw new Error(accepted.rejectionReason)

    for (const bootstrapAdvanced of [true, false]) {
      const restarted = new ClaudeCausalObserver({
        podiumSessionId: asSessionId('podium-1'),
        observerGeneration: 8,
        bindingVersion: 3,
        providerSessionId: 'claude-1',
        transcriptPath: '/exact/claude-1.jsonl',
        bootstrapState: idle,
        bootstrapOffset: 900,
        acceptedCheckpoint: accepted.checkpoint,
        bootstrapAdvanced,
        now: () => at,
      })
      restarted.bootstrap()
      const ended = await restarted.observeHook(
        hook('PostCompact', { prompt_id: 'summary', trigger: 'auto' }),
        950,
      )
      expect(ended?.nextPhase ?? 'idle').toBe('idle')
      expect(restarted.openTurnEpoch).toBeNull()
    }
  })

  // The other half: a turn that genuinely ended leaves BOTH a fence and an idle
  // verdict, so the same restart must keep absorbing its stragglers. Without this
  // the fix would be a back door around the terminal for every replayed hook.
  it('still absorbs stragglers when the inherited turn was properly fenced [POD-765]', async () => {
    const lease = {
      provider: 'claude-code' as const,
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observationGeneration: 7,
    }
    const causal = observer()
    const boot = causal.bootstrap()
    if (!boot) throw new Error('expected bootstrap snapshot')
    const booted = acceptAgentObservation(null, lease, boot, at)
    if (booted.kind === 'rejected') throw new Error(booted.rejectionReason)
    const opened = await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    if (!opened) throw new Error('expected an opening observation')
    const working = acceptAgentObservation(booted.checkpoint, lease, opened, at)
    if (working.kind === 'rejected') throw new Error(working.rejectionReason)
    const stopped = await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 120)
    if (!stopped) throw new Error('expected a terminal observation')
    const closed = acceptAgentObservation(working.checkpoint, lease, stopped, at)
    if (closed.kind === 'rejected') throw new Error(closed.rejectionReason)
    expect(closed.checkpoint.terminalFence).toMatchObject({ turnEpoch: 1 })
    expect(closed.checkpoint.turnState.idle).toBeDefined()

    const restarted = restartMidTurn(closed.checkpoint, stopped.state)
    expect(restarted.bootstrap()).not.toBeNull()
    expect(
      await restarted.observeHook(hook('PostToolUse', { prompt_id: 'p1', tool_use_id: 't' }), 950),
    ).toBeNull()
    expect(await restarted.observeHook(hook('Stop', { prompt_id: 'p1' }), 960)).toBeNull()
    // A genuinely different turn still revives, exactly as POD-593 left it.
    expect(
      await restarted.observeHook(hook('PostToolUse', { prompt_id: 'p2', tool_use_id: 't2' }), 970),
    ).toMatchObject({ transitionKind: 'turn_opened', turnEpoch: 2, providerPromptId: 'p2' })
  })

  // Subagent identity lives on the hook channel alone, so a restart that
  // reconciles the transcript's account of the turn used to publish "no
  // children" over children that were still running. Nothing recovered it: with
  // the identity list gone, the child's own SubagentStop reduced to nothing and
  // the count stayed zero for the rest of the session, blanking every subagent
  // surface and letting terminal proof call the parent done. [POD-1130]
  it('keeps live subagents across a restart that reconciles the transcript [POD-1130]', async () => {
    const lease = {
      provider: 'claude-code' as const,
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observationGeneration: 7,
    }
    const causal = observer()
    const boot = causal.bootstrap()
    if (!boot) throw new Error('expected bootstrap snapshot')
    const booted = acceptAgentObservation(null, lease, boot, at)
    if (booted.kind === 'rejected') throw new Error(booted.rejectionReason)
    const opened = await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)
    if (!opened) throw new Error('expected an opening observation')
    const working = acceptAgentObservation(booted.checkpoint, lease, opened, at)
    if (working.kind === 'rejected') throw new Error(working.rejectionReason)
    const spawned = await causal.observeHook(
      hook('SubagentStart', {
        prompt_id: 'p1',
        agent_id: 'child-1',
        agent_type: 'general-purpose',
      }),
      120,
    )
    if (!spawned) throw new Error('expected a subagent observation')
    const withChild = acceptAgentObservation(working.checkpoint, lease, spawned, at)
    if (withChild.kind === 'rejected') throw new Error(withChild.rejectionReason)
    const stopped = await causal.observeHook(hook('Stop', { prompt_id: 'p1' }), 130)
    if (!stopped) throw new Error('expected a terminal observation')
    const held = acceptAgentObservation(withChild.checkpoint, lease, stopped, at)
    if (held.kind === 'rejected') throw new Error(held.rejectionReason)
    // The hook channel's account of the hold: still working, child still named.
    expect(held.checkpoint.turnState).toMatchObject({
      phase: 'working',
      awaitingSubagents: true,
      nativeSubagentCount: 1,
      nativeSubagents: [{ id: 'child-1', type: 'general-purpose' }],
    })

    // The restart's tail classification re-reads that same Stop and rebuilds the
    // turn from it — with no idea a child is running.
    const restarted = restartMidTurn(held.checkpoint)
    const restartLease = { ...lease, observationGeneration: 8 }
    const snapshot = restarted.bootstrap()
    if (!snapshot) throw new Error('expected a restart snapshot')
    expect(snapshot.state).toMatchObject({
      phase: 'working',
      awaitingSubagents: true,
      nativeSubagentCount: 1,
      nativeSubagents: [{ id: 'child-1', type: 'general-purpose' }],
    })
    const reconciled = acceptAgentObservation(held.checkpoint, restartLease, snapshot, at)
    if (reconciled.kind === 'rejected') throw new Error(reconciled.rejectionReason)
    expect(reconciled.checkpoint.turnState.nativeSubagentCount).toBe(1)
    expect(reconciled.checkpoint.terminalFence).toBeNull()

    // And the count can still come back down, which is what the wipe destroyed.
    const settled = await restarted.observeHook(
      hook('SubagentStop', { prompt_id: 'p1', agent_id: 'child-1' }),
      950,
    )
    expect(settled).toMatchObject({
      transitionKind: 'subagent_bookkeeping',
      state: { nativeSubagentCount: 0 },
    })
    if (!settled) throw new Error('expected child bookkeeping')
    expect(acceptAgentObservation(reconciled.checkpoint, restartLease, settled, at).kind).not.toBe(
      'rejected',
    )
  })

  it('opens epochs only on exact-session provider-confirmed prompts and preserves input origins', async () => {
    const causal = observer({ ...idle, idle: { kind: 'done' as const } })
    causal.bootstrap()
    causal.recordInputOrigin('mail')
    expect(await causal.observeHook(hook('PostToolUse', { tool_use_id: 'noise' }), 110)).toBeNull()
    expect(
      await causal.observeHook(
        { ...hook('UserPromptSubmit', { prompt_id: 'wrong' }), session_id: 'other' },
        120,
      ),
    ).toBeNull()
    expect(
      await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'mail-prompt' }), 130),
    ).toMatchObject({ inputOrigin: 'mail', turnEpoch: 1 })
    const system = observer()
    system.bootstrap()
    expect(
      await system.observeHook(
        hook('UserPromptSubmit', { prompt_id: 'system-prompt', promptSource: 'system' }),
        110,
      ),
    ).toMatchObject({ inputOrigin: 'system' })
  })

  it('anchors no-ID prompts to physical records plus canonical payloads', async () => {
    const causal = observer()
    causal.bootstrap()
    const firstPayload = hook('UserPromptSubmit', { prompt: 'first real prompt' })
    const firstFingerprint = claudePromptHookFingerprint(firstPayload)
    if (!firstFingerprint) throw new Error('expected prompt fingerprint')
    const firstIdentity = { recordBoundary: 120, payloadFingerprint: firstFingerprint }
    expect(
      await causal.observeHook(firstPayload, 120, undefined, undefined, firstIdentity),
    ).toMatchObject({ transitionKind: 'turn_opened', turnEpoch: 1 })
    expect(
      await causal.observeHook(firstPayload, 120, undefined, undefined, firstIdentity),
    ).toBeNull()
    expect(await causal.observeHook(hook('Stop'), 130)).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 1,
    })

    const secondPayload = hook('UserPromptSubmit', { prompt: 'second real prompt' })
    const secondFingerprint = claudePromptHookFingerprint(secondPayload)
    if (!secondFingerprint) throw new Error('expected prompt fingerprint')
    expect(
      await causal.observeHook(secondPayload, 170, undefined, undefined, {
        recordBoundary: 170,
        payloadFingerprint: secondFingerprint,
      }),
    ).toMatchObject({ transitionKind: 'turn_opened', turnEpoch: 2 })
  })

  it('opens an unflushed reminder prompt from the live hook identity', async () => {
    const causal = observer()
    causal.bootstrap()
    const payload = hook('UserPromptSubmit', {
      promptSource: 'system',
      prompt: '<system-reminder>You have new Podium mail.</system-reminder>',
    })
    const fingerprint = claudePromptHookFingerprint(payload)
    if (!fingerprint) throw new Error('expected reminder fingerprint')

    expect(await causal.observeHook(payload, 100)).toMatchObject({
      transitionKind: 'turn_opened',
      turnEpoch: 1,
      inputOrigin: 'system',
      providerPromptId: 'fingerprint:' + fingerprint,
      providerCursor: { components: { transcript: 100, hook: 1 } },
    })
    expect(await causal.observeHook(payload, 100)).toBeNull()
    expect(await causal.observeHook(hook('Stop'), 100)).toMatchObject({
      transitionKind: 'turn_terminal',
      turnEpoch: 1,
      providerCursor: { components: { transcript: 100, hook: 2 } },
    })
  })

  it('rejects mismatched prompt IDs without poisoning the valid hook identity', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'current' }), 110)
    const tool = {
      prompt_id: 'wrong',
      tool_use_id: 'tool-1',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Proceed?' }] },
    }
    expect(await causal.observeHook(hook('PreToolUse', tool), 120)).toBeNull()
    expect(
      await causal.observeHook(hook('PreToolUse', { ...tool, prompt_id: 'current' }), 120),
    ).toMatchObject({
      sourceEventKind: 'PreToolUse',
      transitionKind: 'activity',
      nextPhase: 'needs_user',
    })
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'wrong' }), 130)).toBeNull()
    expect(await causal.observeHook(hook('Stop', { prompt_id: 'current' }), 130)).toMatchObject({
      transitionKind: 'turn_terminal',
    })
  })

  it('settles scheduled self-wake and attributes its next confirmed prompt to auto_continue', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'loop-1' }), 110, 'human')
    expect(
      await causal.observeHook(
        hook('Stop', { prompt_id: 'loop-1', scheduled_self_wake: true }),
        120,
      ),
    ).toMatchObject({ transitionKind: 'turn_terminal', nextPhase: 'idle' })
    expect(
      await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'loop-2' }), 130),
    ).toMatchObject({ transitionKind: 'turn_opened', turnEpoch: 2, inputOrigin: 'auto_continue' })
  })
  it('links a fresh transcript segment to the accepted restart cursor and permits later epochs', async () => {
    const causal = observer()
    causal.bootstrap()
    causal.acknowledgeCursor({
      segmentId: 'claude:claude-1:/previous/transcript.jsonl',
      components: { transcript: 900 },
    })
    const opened = await causal.observeHook(
      hook('UserPromptSubmit', { prompt_id: 'fresh-1' }),
      causal.nextHookOffset(12),
      'steward',
    )
    expect(opened).toMatchObject({
      transitionKind: 'turn_opened',
      providerCursor: {
        segmentId: 'claude:claude-1:/exact/claude-1.jsonl',
        predecessorSegmentId: 'claude:claude-1:/previous/transcript.jsonl',
      },
    })
    await causal.observeHook(hook('Stop', { prompt_id: 'fresh-1' }), 14)
    expect(
      await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'fresh-2' }), 15),
    ).toMatchObject({ turnEpoch: 2, transitionKind: 'turn_opened' })
    expect(await causal.observeHook(hook('Stop'), 16)).toMatchObject({
      turnEpoch: 2,
      transitionKind: 'turn_terminal',
    })
  })

  it('links a same-file truncation as a successor segment', async () => {
    const causal = observer()
    causal.bootstrap()
    const baseSegment = claudeTranscriptSegmentId('claude-1', {
      path: '/exact/claude-1.jsonl',
      device: '7',
      inode: '11',
    })
    await causal.observeHook(
      hook('UserPromptSubmit', { prompt_id: 'before-truncate' }),
      120,
      undefined,
      baseSegment,
    )
    const terminal = await causal.observeHook(
      hook('Stop', { prompt_id: 'before-truncate' }),
      10,
      undefined,
      baseSegment,
    )
    expect(terminal?.providerCursor).toMatchObject({
      predecessorSegmentId: baseSegment,
      components: { transcript: 10, hook: 2 },
    })
    expect(terminal?.providerCursor.segmentId.startsWith(`${baseSegment}:after:`)).toBe(true)
  })

  it('keeps same-EOF hooks strictly ordered across restart without advancing the byte boundary', async () => {
    const lease = {
      provider: 'claude-code' as const,
      providerSessionId: 'claude-1',
      bindingVersion: 3,
      observationGeneration: 7,
    }
    const causal = observer()
    const bootstrap = causal.bootstrap()
    if (!bootstrap) throw new Error('expected bootstrap observation')
    const bootResult = acceptAgentObservation(null, lease, bootstrap, at)
    if (bootResult.kind === 'rejected') throw new Error(bootResult.rejectionReason)
    const opened = await causal.observeHook(
      hook('UserPromptSubmit', { prompt_id: 'same-eof' }),
      100,
    )
    expect(opened?.providerCursor.components).toEqual({ transcript: 100, hook: 1 })
    if (!opened) throw new Error('expected opening observation')
    const openResult = acceptAgentObservation(bootResult.checkpoint, lease, opened, at)
    if (openResult.kind === 'rejected') throw new Error(openResult.rejectionReason)
    const terminal = await causal.observeHook(hook('Stop', { prompt_id: 'same-eof' }), 100)
    if (!terminal) throw new Error('expected terminal observation')
    expect(terminal?.providerCursor.components).toEqual({ transcript: 100, hook: 2 })
    const terminalResult = acceptAgentObservation(openResult.checkpoint, lease, terminal, at)
    if (terminalResult.kind === 'rejected') throw new Error(terminalResult.rejectionReason)

    const restarted = new ClaudeCausalObserver({
      podiumSessionId: asSessionId('podium-1'),
      observerGeneration: 8,
      bindingVersion: 3,
      providerSessionId: 'claude-1',
      transcriptPath: '/exact/claude-1.jsonl',
      bootstrapState: terminal.state,
      bootstrapOffset: 100,
      acceptedCheckpoint: terminalResult.checkpoint,
      now: () => at,
    })
    expect(restarted.bootstrap()?.providerCursor.components).toEqual({ transcript: 100, hook: 2 })
    expect(
      await restarted.observeHook(hook('UserPromptSubmit', { prompt_id: 'after-restart' }), 120),
    ).toMatchObject({
      turnEpoch: 2,
      providerCursor: { components: { transcript: 120, hook: 3 } },
    })
  })

  it('follows its own transcript across buckets but not onto another file [POD-390]', async () => {
    const causal = observer()
    causal.bootstrap()
    await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p1' }), 110)

    // A hook naming some OTHER transcript must not walk the binding onto it,
    // even though it carries this session's id (a subagent's, say).
    expect(
      await causal.observeHook(
        { ...hook('Stop', { prompt_id: 'p1' }), transcript_path: '/exact/other-agent.jsonl' },
        120,
      ),
    ).toBeNull()
    expect(causal.currentTranscriptPath).toBe('/exact/claude-1.jsonl')

    // Claude re-buckets this conversation on a cwd move: same filename (its
    // native id), new directory. That one is followed, and the terminal lands.
    const moved = '/worktree/claude-1.jsonl'
    expect(
      await causal.observeHook(
        { ...hook('Stop', { prompt_id: 'p1' }), transcript_path: moved },
        130,
      ),
    ).toMatchObject({ transitionKind: 'turn_terminal', priorPhase: 'working', nextPhase: 'idle' })
    expect(causal.currentTranscriptPath).toBe(moved)
  })

  it('captures only complete JSONL boundaries and recognizes a prompt when a torn record completes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-claude-capture-'))
    const path = join(dir, 'claude.jsonl')
    const prompt = `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'continue' },
    })}\n`
    const torn = '{"type":"assistant"'
    await writeFile(path, `${prompt}${torn}`)
    const first = await captureClaudeTranscript(path)
    expect(first.boundary).toBe(Buffer.byteLength(prompt))
    expect(first.prompts).toEqual([
      expect.objectContaining({ offset: 0, origin: 'unknown', hasAssistantOutputAfter: false }),
    ])

    const completion =
      ',"message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}\n'
    await appendFile(path, completion)
    const second = await captureClaudeTranscript(path)
    expect(second.boundary).toBe(Buffer.byteLength(`${prompt}${torn}${completion}`))
    expect(second.prompts).toEqual([
      expect.objectContaining({ offset: 0, origin: 'unknown', hasAssistantOutputAfter: true }),
    ])
    expect(second.fileIdentity).toBe(first.fileIdentity)
    expect(parseClaudeTranscriptSegmentId(claudeTranscriptSegmentId('claude-1', second))).toEqual({
      path,
      device: second.device,
      inode: second.inode,
    })
    expect(second).toMatchObject({ path, device: expect.any(String), inode: expect.any(String) })
  })

  it('captures metadata and pure system reminders as causal prompt evidence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-claude-reminder-evidence-'))
    const path = join(dir, 'claude.jsonl')
    const reminder = '<system-reminder>You have new Podium mail.</system-reminder>'
    const record = JSON.stringify({
      type: 'user',
      isMeta: true,
      promptSource: 'system',
      message: { role: 'user', content: reminder },
    })
    try {
      await writeFile(path, record + '\n')
      const capture = await captureClaudeTranscript(path)
      const hookFingerprint = claudePromptHookFingerprint({ prompt: reminder })
      expect(capture).toMatchObject({
        promptCount: 1,
        firstPrompt: { origin: 'system', payloadFingerprint: hookFingerprint },
        latestPrompt: { origin: 'system', payloadFingerprint: hookFingerprint },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('classifies a bounded tail while incrementally scanning only the accepted large-prefix gap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-claude-large-gap-'))
    const path = join(dir, 'claude.jsonl')
    const prefix = `${'x'.repeat(2 * 1024 * 1024)}\n`
    const promptRecord = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'gap prompt' },
    })
    await writeFile(path, `${prefix}${promptRecord}`)
    const capture = await captureClaudeTranscript(path, {
      promptScanStart: Buffer.byteLength(prefix),
    })
    expect(capture.boundary).toBe(Buffer.byteLength(`${prefix}${promptRecord}`))
    expect(capture.promptCount).toBe(1)
    expect(capture.prompts).toEqual([])
    expect(capture.latestPrompt).toMatchObject({
      offset: Buffer.byteLength(prefix),
      recordBoundary: capture.boundary,
      hasAssistantOutputAfter: false,
    })

    await appendFile(path, '\n{"type":"assistant"')
    const torn = await captureClaudeTranscript(path, {
      promptScanStart: capture.boundary,
      promptScanIdentity: capture,
    })
    expect(torn.boundary).toBe(capture.boundary + 1)
    expect(torn.prompts).toEqual([])
    expect(torn.promptCount).toBe(0)
  })

  it('detects same-path replacement and scans the successor from byte zero', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-claude-replacement-'))
    const path = join(dir, 'claude.jsonl')
    const replacement = join(dir, 'replacement.jsonl')
    await writeFile(path, `${JSON.stringify({ type: 'bridge-session' })}\n`)
    const accepted = await captureClaudeTranscript(path)
    const prompt = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'replacement prompt' },
    })
    await writeFile(replacement, prompt)
    await rename(replacement, path)

    const captured = await captureClaudeTranscript(path, {
      promptScanStart: accepted.boundary,
      promptScanIdentity: accepted,
    })
    expect(captured.fileIdentity).not.toBe(accepted.fileIdentity)
    expect(captured.promptCount).toBe(1)
    expect(captured.latestPrompt).toMatchObject({ offset: 0, recordBoundary: captured.boundary })
  })
})
const assistantLine = (blocks: unknown[]) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: blocks } })
const userLine = (content: unknown) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content } })
const text = (t: string) => ({ type: 'text', text: t })

describe('classifyIdleTranscript', () => {
  const parse = (lines: string[]) => lines.map((l) => JSON.parse(l) as unknown)

  it('plan mode at stop → approval, regardless of text', () => {
    const records = parse([assistantLine([text('All tests pass.')])])
    expect(classifyIdleTranscript(records, 'plan')).toEqual({
      kind: 'approval',
      summary: 'plan awaiting approval',
    })
  })

  for (const marker of [
    '[Request interrupted by user]',
    '[Request interrupted by user for tool use]',
  ]) {
    it(`terminal Claude interrupt marker "${marker}" → interrupted`, () => {
      const records = parse([
        assistantLine([text('Should I continue?')]),
        userLine(marker),
        '{"type":"summary"}',
      ])
      expect(classifyIdleTranscript(records, 'plan')).toEqual({
        kind: 'interrupted',
        summary: 'request interrupted by user',
      })
    })
  }

  // The real mid-tool shape: the tool is rejected, then the marker lands as a
  // lone text block. Before POD-605 the "for tool use" wording failed the
  // equality check, so the classifier fell through to the working branches off
  // the pre-tool preamble ("Let me check the config") and the transcript tail
  // kept a running timer for a session that had already stopped.
  it('mid-tool interrupt → interrupted, not working off the pre-tool preamble', () => {
    const records = parse([
      assistantLine([text('Let me check the config.')]),
      assistantLine([{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          is_error: true,
          content:
            "The user doesn't want to proceed with this tool use. The tool use was rejected.",
        },
      ]),
      userLine([{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({
      kind: 'interrupted',
      summary: 'request interrupted by user',
    })
  })

  it('trailing question → question with the asking line as summary', () => {
    const records = parse([
      assistantLine([text('Done with part one.')]),
      assistantLine([text('I can use JWT or sessions.\nWhich approach do you prefer?')]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({
      kind: 'question',
      summary: 'Which approach do you prefer?',
    })
  })

  it('optional follow-up language does not require input by itself', () => {
    const records = parse([
      assistantLine([text('Let me know if you want me to also update the docs')]),
    ])
    expect(classifyIdleTranscript(records, 'default')?.kind).toBe('done')
  })

  it('projects Claude login-expired transcript errors as non-retryable authentication', () => {
    const records = parse([
      userLine('Reply with exactly CLAUDE_HEADED_ONE'),
      JSON.stringify({
        type: 'assistant',
        error: 'authentication_failed',
        isApiErrorMessage: true,
        message: {
          role: 'assistant',
          content: [text('Login expired · Please run /login')],
        },
      }),
    ])

    expect(classifyClaudeTranscriptState(records, 'default')).toMatchObject({
      status: 'resolved',
      label: 'error',
      errorClass: 'authentication',
      retryable: false,
    })
  })

  it('completed work plus optional follow-up is finished', () => {
    const records = parse([assistantLine([text('Done. Tests pass. Want me to push?')])])
    expect(classifyClaudeTranscriptState(records, 'default')).toMatchObject({
      status: 'resolved',
      label: 'idle.finished',
    })
  })

  it('required-action language buried before a completed ending is finished', () => {
    const report = [
      'The implementation is merged and the issue is closed; pushing remains your call.',
      'Verification detail: the completed classifier behavior remains stable. '.repeat(20),
      'All requested work is complete. No further action is needed.',
    ].join('\n')
    const records = parse([assistantLine([text(report)])])

    expect(classifyClaudeTranscriptState(records, 'default')).toMatchObject({
      status: 'resolved',
      label: 'idle.finished',
    })
  })

  it('ambiguous terminal question is marked for semantic classification internally', () => {
    const records = parse([
      userLine('Plan the migration'),
      assistantLine([text('There are two viable paths. Should we use A or B?')]),
    ])
    expect(classifyClaudeTranscriptState(records, 'default')).toMatchObject({
      status: 'needs_semantic_classification',
      candidateLabels: expect.arrayContaining(['idle.needs_input.text_question', 'idle.finished']),
    })
  })

  it('declarative ending → done', () => {
    const records = parse([assistantLine([text('Committed. All 42 tests pass.')])])
    expect(classifyIdleTranscript(records, 'default')).toEqual({ kind: 'done' })
  })

  it('stopping with items left on the todo list → open_todos (POD-415)', () => {
    // The classifier has produced this label since June; the adapter used to
    // flatten it to a bare 'done', which is why the kind the wire and four UI
    // surfaces already understood was never reported by anyone.
    const records = parse([
      userLine('Ship the migration'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'todo1',
          name: 'TodoWrite',
          input: {
            todos: [
              { content: 'write the migration', status: 'completed' },
              { content: 'backfill the column', status: 'pending' },
            ],
          },
        },
      ]),
      userLine([{ type: 'tool_result', tool_use_id: 'todo1', content: 'Todos updated' }]),
      assistantLine([text('Migration written.')]),
    ])
    expect(classifyClaudeTranscriptState(records, 'default')).toMatchObject({
      status: 'resolved',
      label: 'idle.needs_input.open_todo_list',
    })
    expect(classifyIdleTranscript(records, 'default')).toEqual({
      kind: 'open_todos',
      summary: 'open todo list',
    })
  })

  it('the CURRENT todo tools count too: TaskCreate/TaskUpdate, not just TodoWrite (POD-415)', () => {
    // Real shapes off this host's transcripts: the create's INPUT has no id (the
    // RESULT names it), and the list is incremental — created here, ticked off
    // over later turns — so the fold spans the window, not the current turn.
    const records = parse([
      userLine('Ship the migration'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'c1',
          name: 'TaskCreate',
          input: { subject: 'write the migration', description: 'the up/down pair' },
        },
      ]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          content: 'Task #1 created successfully: write the migration',
        },
      ]),
      assistantLine([
        {
          type: 'tool_use',
          id: 'c2',
          name: 'TaskCreate',
          input: { subject: 'backfill the column', description: 'batched' },
        },
      ]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: 'c2',
          content: 'Task #2 created successfully: backfill the column',
        },
      ]),
      assistantLine([
        {
          type: 'tool_use',
          id: 'u1',
          name: 'TaskUpdate',
          input: { taskId: '1', status: 'completed' },
        },
      ]),
      userLine([{ type: 'tool_result', tool_use_id: 'u1', content: 'Updated task #1 status' }]),
      userLine('and now stop'),
      assistantLine([text('Migration written.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({
      kind: 'open_todos',
      summary: 'open todo list',
    })
  })

  it('a Task list ticked all the way through → plain done', () => {
    const created = (n: number, id: string, subject: string) => [
      assistantLine([
        { type: 'tool_use', id, name: 'TaskCreate', input: { subject, description: subject } },
      ]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: id,
          content: `Task #${n} created successfully: ${subject}`,
        },
      ]),
    ]
    const records = parse([
      userLine('Ship it'),
      ...created(1, 'c1', 'write the migration'),
      ...created(2, 'c2', 'backfill the column'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'u1',
          name: 'TaskUpdate',
          input: { taskId: '1', status: 'completed' },
        },
        {
          type: 'tool_use',
          id: 'u2',
          name: 'TaskUpdate',
          input: { taskId: '2', status: 'completed' },
        },
      ]),
      userLine([
        { type: 'tool_result', tool_use_id: 'u1', content: 'Updated task #1 status' },
        { type: 'tool_result', tool_use_id: 'u2', content: 'Updated task #2 status' },
      ]),
      assistantLine([text('Both done. All 42 tests pass.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({ kind: 'done' })
  })

  it('an in-progress task left open still counts as open', () => {
    const records = parse([
      userLine('Ship it'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'c1',
          name: 'TaskCreate',
          input: { subject: 'backfill', description: 'batched' },
        },
      ]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          content: 'Task #1 created successfully: backfill',
        },
      ]),
      assistantLine([
        {
          type: 'tool_use',
          id: 'u1',
          name: 'TaskUpdate',
          input: { taskId: '1', status: 'in_progress' },
        },
      ]),
      userLine([{ type: 'tool_result', tool_use_id: 'u1', content: 'Updated task #1 status' }]),
      assistantLine([text('Backfill started.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')?.kind).toBe('open_todos')
  })

  it('a deleted task is off the list, not an open todo', () => {
    const records = parse([
      userLine('Ship it'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'c1',
          name: 'TaskCreate',
          input: { subject: 'spike', description: 'maybe' },
        },
      ]),
      userLine([
        { type: 'tool_result', tool_use_id: 'c1', content: 'Task #1 created successfully: spike' },
      ]),
      assistantLine([
        {
          type: 'tool_use',
          id: 'u1',
          name: 'TaskUpdate',
          input: { taskId: '1', status: 'deleted' },
        },
      ]),
      userLine([{ type: 'tool_result', tool_use_id: 'u1', content: 'Deleted task #1' }]),
      assistantLine([text('Dropped the spike. Shipped the rest.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({ kind: 'done' })
  })

  it('an update that only changes the owner leaves the status alone', () => {
    const records = parse([
      userLine('Ship it'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'c1',
          name: 'TaskCreate',
          input: { subject: 'backfill', description: 'batched' },
        },
      ]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          content: 'Task #1 created successfully: backfill',
        },
      ]),
      assistantLine([
        {
          type: 'tool_use',
          id: 'u1',
          name: 'TaskUpdate',
          input: { taskId: '1', status: 'completed' },
        },
      ]),
      userLine([{ type: 'tool_result', tool_use_id: 'u1', content: 'Updated task #1 status' }]),
      assistantLine([
        {
          type: 'tool_use',
          id: 'u2',
          name: 'TaskUpdate',
          input: { taskId: '1', owner: 'someone' },
        },
      ]),
      userLine([{ type: 'tool_result', tool_use_id: 'u2', content: 'Updated task #1' }]),
      assistantLine([text('Backfilled. All 42 tests pass.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({ kind: 'done' })
  })

  it('"Task #9 created successfully" in some other tool output counts for nothing', () => {
    const records = parse([
      userLine('Ship it'),
      assistantLine([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'cat log' } }]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: 'b1',
          content: 'Task #9 created successfully: not a real task',
        },
      ]),
      assistantLine([text('Read the log. All 42 tests pass.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({ kind: 'done' })
  })

  it('an ask the human must act on beats a leftover todo (POD-415)', () => {
    // The open-todos branch sits ABOVE the required-action branch, so once the
    // count started firing this ordering had to be guarded — a turn that asks
    // for a decision must stay attention, not go quiet.
    const records = parse([
      userLine('Ship it'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'c1',
          name: 'TaskCreate',
          input: { subject: 'backfill', description: 'batched' },
        },
      ]),
      userLine([
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          content: 'Task #1 created successfully: backfill',
        },
      ]),
      assistantLine([text('I need you to run the migration on staging before I continue.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')?.kind).toBe('question')
  })

  it('every todo completed → plain done, no open_todos verdict', () => {
    const records = parse([
      userLine('Ship the migration'),
      assistantLine([
        {
          type: 'tool_use',
          id: 'todo1',
          name: 'TodoWrite',
          input: { todos: [{ content: 'write the migration', status: 'completed' }] },
        },
      ]),
      userLine([{ type: 'tool_result', tool_use_id: 'todo1', content: 'Todos updated' }]),
      assistantLine([text('Migration written. All 42 tests pass.')]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toEqual({ kind: 'done' })
  })

  it('unresolved trailing tool-use-only assistant records are working internally', () => {
    const records = parse([
      assistantLine([text('Should I delete the legacy table?')]),
      assistantLine([{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }]),
    ])
    expect(classifyIdleTranscript(records, 'default')).toBeUndefined()
    expect(classifyClaudeTranscriptState(records, 'default')).toMatchObject({
      status: 'resolved',
      label: 'working.waiting_on_shell',
    })
  })

  it('no assistant text at all → undefined', () => {
    expect(classifyIdleTranscript(parse(['{"type":"summary"}']), 'default')).toBeUndefined()
    expect(classifyIdleTranscript([], 'default')).toBeUndefined()
  })
})

describe('Stop payload end-to-end with a real transcript file', () => {
  it('reads the tail and classifies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-agent-state-'))
    const transcript = join(dir, 't.jsonl')
    await writeFile(
      transcript,
      [
        '{"type":"user","message":{"role":"user","content":"hi"}}',
        assistantLine([text('Want me to proceed with the migration?')]),
      ].join('\n'),
    )
    const events = await translateClaudeHookPayload({
      hook_event_name: 'Stop',
      transcript_path: transcript,
      permission_mode: 'default',
      stop_hook_active: false,
    })
    expect(events).toEqual([
      {
        kind: 'turn_completed',
        verdict: { kind: 'question', summary: 'Want me to proceed with the migration?' },
      },
    ])
  })

  it('does not run semantic classification for ambiguous stopped turns yet', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-agent-state-'))
    const transcript = join(dir, 't.jsonl')
    await writeFile(
      transcript,
      [
        '{"type":"user","message":{"role":"user","content":"Plan the migration"}}',
        assistantLine([text('There are two viable paths. Should we use A or B?')]),
      ].join('\n'),
    )
    const events = await translateClaudeHookPayload({
      hook_event_name: 'Stop',
      transcript_path: transcript,
      permission_mode: 'default',
      stop_hook_active: false,
    })
    expect(events).toEqual([{ kind: 'turn_completed' }])
  })

  it('classifies a terminal interrupt marker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-agent-state-'))
    const transcript = join(dir, 't.jsonl')
    await writeFile(
      transcript,
      [
        assistantLine([text('I can continue with the migration.')]),
        userLine([{ type: 'text', text: '[Request interrupted by user]' }]),
      ].join('\n'),
    )
    const events = await translateClaudeHookPayload({
      hook_event_name: 'Stop',
      transcript_path: transcript,
      permission_mode: 'default',
      stop_hook_active: false,
    })
    expect(events).toEqual([
      {
        kind: 'turn_completed',
        verdict: { kind: 'interrupted', summary: 'request interrupted by user' },
      },
    ])
  })

  it('a turn that ends by scheduling its own wakeup stays working (it will self-resume, not await the user) — even with trailing courtesy text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'podium-agent-state-'))
    const transcript = join(dir, 't.jsonl')
    await writeFile(
      transcript,
      [
        '{"type":"user","message":{"role":"user","content":"keep looping"}}',
        assistantLine([
          { type: 'tool_use', id: 'w1', name: 'ScheduleWakeup', input: { delaySeconds: 600 } },
        ]),
        userLine([{ type: 'tool_result', tool_use_id: 'w1', content: 'Next wakeup scheduled' }]),
        // A /loop tick often prints a one-line recap AFTER scheduling. That trailing
        // "complete" text must NOT flip the verdict back to idle/finished.
        assistantLine([text('Iteration complete; loop armed.')]),
      ].join('\n'),
    )
    const events = await translateClaudeHookPayload({
      hook_event_name: 'Stop',
      transcript_path: transcript,
      permission_mode: 'default',
      stop_hook_active: false,
    })
    expect(events).toEqual([{ kind: 'activity' }])
  })
})

describe('bootEvents', () => {
  it('fresh spawn → session_started (idle, no verdict)', async () => {
    const events = await claudeCodeStateProvider.bootEvents?.({ cwd: '/proj', account: NO_ACCOUNT })
    expect(events).toEqual([{ kind: 'session_started', source: 'classifier', confidence: 0.3 }])
  })

  it('resume → classifies the tail and stamps the last DATED record time, not the mtime', async () => {
    const home = await mkdtemp(join(tmpdir(), 'podium-boot-home-'))
    const cwd = '/home/dev/my.app'
    const config = join(home, 'selected')
    const projectDir = join(config, 'projects', '-home-dev-my-app')
    await mkdir(projectDir, { recursive: true })
    const transcript = join(projectDir, 'conv1.jsonl')
    const realActivity = '2026-06-19T17:45:23.251Z'
    await writeFile(
      transcript,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: realActivity,
          message: {
            role: 'assistant',
            content: [text('Should I also migrate the staging database?')],
          },
        }),
        // Claude appends timestamp-less metadata (bridge-session etc.) on resume/
        // reattach. These bump the file mtime to "now" but are NOT activity — recency
        // must come from the last DATED record, not the mtime.
        JSON.stringify({ type: 'bridge-session', sessionId: 'conv1', bridgeSessionId: 'cse_x' }),
      ].join('\n'),
    )
    const events = await claudeCodeStateProvider.bootEvents?.({
      cwd,
      resumeValue: 'conv1',
      account: withHomeScope('claude-code', testAccount('claude-code', home), config),
    })
    expect(events).toEqual([
      {
        kind: 'turn_completed',
        source: 'classifier',
        confidence: 0.3,
        verdict: { kind: 'question', summary: 'Should I also migrate the staging database?' },
        at: realActivity,
      },
    ])
  })

  it('resume onto a PENDING AskUserQuestion menu → needs_user/question (same wire shape as the live hook path), stamped with the record time [#63]', async () => {
    const home = await mkdtemp(join(tmpdir(), 'podium-boot-home-'))
    const cwd = '/home/dev/my.app'
    const projectDir = join(home, '.claude', 'projects', '-home-dev-my-app')
    await mkdir(projectDir, { recursive: true })
    const transcript = join(projectDir, 'conv-ask.jsonl')
    const realActivity = '2026-06-21T09:00:00.000Z'
    await writeFile(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'pick one' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: realActivity,
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'ask1',
                name: 'AskUserQuestion',
                input: { questions: [{ question: 'Which database?', header: 'DB' }] },
              },
            ],
          },
        }),
      ].join('\n'),
    )
    const events = await claudeCodeStateProvider.bootEvents?.({
      cwd,
      resumeValue: 'conv-ask',
      account: testAccount('claude-code', home),
    })
    // Must match the LIVE PreToolUse translation shape (needs_user/question), not a
    // turn_completed 'question' verdict: idle/question after a restart hid the menu

    expect(events).toEqual([
      {
        kind: 'needs_user',
        need: 'question',
        summary: 'Which database?',
        at: realActivity,
        source: 'classifier',
        confidence: 0.3,
      },
    ])
    // Parity through the reducer: the boot seed and the live hook event land on the
    // same phase/need.
    const now = '2026-06-21T10:00:00.000Z'
    const booted = reduceAgentState(initialAgentState(now), (events ?? [])[0]!, now)
    const liveEvents = await translateClaudeHookPayload({
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which database?', header: 'DB' }] },
    })
    const live = reduceAgentState(initialAgentState(now), liveEvents[0]!, now)
    expect(booted.phase).toBe('needs_user')
    expect(booted.phase).toBe(live.phase)
    expect('need' in booted && booted.need).toEqual('need' in live && live.need)
  })

  it('resume onto an ANSWERED AskUserQuestion → neither needs_user nor an idle question verdict', async () => {
    const home = await mkdtemp(join(tmpdir(), 'podium-boot-home-'))
    const cwd = '/home/dev/my.app'
    const projectDir = join(home, '.claude', 'projects', '-home-dev-my-app')
    await mkdir(projectDir, { recursive: true })
    const transcript = join(projectDir, 'conv-answered.jsonl')
    const realActivity = '2026-06-21T09:05:00.000Z'
    await writeFile(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'pick one' } }),
        assistantLine([
          {
            type: 'tool_use',
            id: 'ask1',
            name: 'AskUserQuestion',
            input: { questions: [{ question: 'Which database?', header: 'DB' }] },
          },
        ]),
        userLine([{ type: 'tool_result', tool_use_id: 'ask1', content: 'Postgres' }]),
        JSON.stringify({
          type: 'assistant',
          timestamp: realActivity,
          message: { role: 'assistant', content: [text('Done — Postgres it is.')] },
        }),
      ].join('\n'),
    )
    const events = await claudeCodeStateProvider.bootEvents?.({
      cwd,
      resumeValue: 'conv-answered',
      account: testAccount('claude-code', home),
    })
    expect(events).toHaveLength(1)
    expect(events?.[0]).toMatchObject({
      kind: 'turn_completed',
      verdict: { kind: 'done' },
      at: realActivity,
    })
  })

  it('resume with a missing/unclassifiable transcript falls back to session_started', async () => {
    const home = await mkdtemp(join(tmpdir(), 'podium-boot-home-'))
    const events = await claudeCodeStateProvider.bootEvents?.({
      cwd: '/proj',
      resumeValue: 'nope',
      account: testAccount('claude-code', home),
    })
    expect(events).toEqual([{ kind: 'session_started', source: 'classifier', confidence: 0.3 }])
  })

  it('resume → a transcript that does NOT yield a verdict still stamps the last DATED record time (a reattach must never restamp recency to "now")', async () => {
    const home = await mkdtemp(join(tmpdir(), 'podium-boot-home-'))
    const cwd = '/home/dev/my.app'
    const projectDir = join(home, '.claude', 'projects', '-home-dev-my-app')
    await mkdir(projectDir, { recursive: true })
    const transcript = join(projectDir, 'conv2.jsonl')
    const realActivity = '2026-06-20T10:11:12.131Z'
    // Autonomous-continuation text classifies as needs_semantic_classification →
    // no verdict; the existing code would fall back to a bare session_started
    // (since=now), restamping this session to the reattach time and jumping it to
    // the top of NEEDS YOUR ATTENTION. It must carry the real last-activity time.
    await writeFile(
      transcript,
      JSON.stringify({
        type: 'assistant',
        timestamp: realActivity,
        message: {
          role: 'assistant',
          content: [text("I'll continue and report back when it finishes.")],
        },
      }),
    )
    const events = await claudeCodeStateProvider.bootEvents?.({
      cwd,
      resumeValue: 'conv2',
      account: testAccount('claude-code', home),
    })
    expect(events).toEqual([
      { kind: 'session_started', at: realActivity, source: 'classifier', confidence: 0.3 },
    ])
  })
})

/**
 * A USER INTERRUPT FIRES NO HOOK (POD-4633). Measured on Claude Code 2.1.280:
 * Esc mid-turn sends no Stop, so an epoch only a Stop could close stayed open,
 * the session read Working, and every later message waited its turn. What Claude
 * does leave is (a) once it has started answering, an interrupt record carrying
 * the interrupted turn's own prompt id, written ~0.2 s after the Esc, and
 * (b) before any output, nothing at all — it takes the turn back and returns the
 * prompt to its input box, which only the screen shows.
 */
describe('Claude user interrupt [POD-4633]', () => {
  const at = '2026-09-23T10:00:00.000Z'
  const idle = { phase: 'idle' as const, since: at, workingMsTotal: 0, nativeSubagentCount: 0 }
  const lease = {
    provider: 'claude-code' as const,
    providerSessionId: 'claude-1',
    bindingVersion: 3,
    observationGeneration: 7,
  }
  const observer = () =>
    new ClaudeCausalObserver({
      podiumSessionId: asSessionId('podium-1'),
      observerGeneration: 7,
      bindingVersion: 3,
      providerSessionId: 'claude-1',
      transcriptPath: '/exact/claude-1.jsonl',
      bootstrapState: idle,
      bootstrapOffset: 100,
      now: () => at,
    })
  const hook = (hook_event_name: string, extra: Record<string, unknown> = {}) => ({
    hook_event_name,
    session_id: 'claude-1',
    transcript_path: '/exact/claude-1.jsonl',
    ...extra,
  })
  const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`
  const prompt = (promptId: string, text: string) =>
    line({ type: 'user', promptId, message: { role: 'user', content: text } })
  const thinking = line({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }] },
  })
  const answer = (text: string) =>
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
  const marker = (promptId: string, text = '[Request interrupted by user]') =>
    line({ type: 'user', promptId, message: { role: 'user', content: [{ type: 'text', text }] } })

  /** Bootstrap, open epoch 1 for prompt `p-1`, and run both through the real gate. */
  async function openTurn() {
    const causal = observer()
    const boot = causal.bootstrap()
    if (!boot) throw new Error('expected bootstrap snapshot')
    const booted = acceptAgentObservation(null, lease, boot, at)
    if (booted.kind === 'rejected') throw new Error(booted.rejectionReason)
    const opened = await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p-1' }), 110)
    if (!opened) throw new Error('expected an opening observation')
    const working = acceptAgentObservation(booted.checkpoint, lease, opened, at)
    if (working.kind === 'rejected') throw new Error(working.rejectionReason)
    return { causal, checkpoint: working.checkpoint }
  }

  describe('transcript capture', () => {
    it('reports an interrupt record that ends the transcript, with its prompt id', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'podium-claude-interrupt-'))
      const path = join(dir, 'claude.jsonl')
      try {
        const body =
          prompt('p-1', 'Write the numbers from 1 to 2000') +
          thinking +
          answer('1\n2\n3') +
          marker('p-1')
        await writeFile(path, body)
        const capture = await captureClaudeTranscript(path)
        expect(capture.terminalInterrupt).toEqual({
          promptId: 'p-1',
          recordBoundary: Buffer.byteLength(body),
        })
        expect(capture.assistantOutputInRange).toBe(true)

        // The mid-tool wording counts too, after the refused tool's result.
        const toolBody =
          prompt('p-2', 'run it') +
          line({
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
            },
          }) +
          line({
            type: 'user',
            promptId: 'p-2',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 't1', content: 'rejected' }],
            },
          }) +
          marker('p-2', '[Request interrupted by user for tool use]')
        await writeFile(path, toolBody)
        expect((await captureClaudeTranscript(path)).terminalInterrupt).toEqual({
          promptId: 'p-2',
          recordBoundary: Buffer.byteLength(toolBody),
        })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('reports no interrupt once a later prompt or answer follows it', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'podium-claude-interrupt-'))
      const path = join(dir, 'claude.jsonl')
      try {
        await writeFile(
          path,
          prompt('p-1', 'first') + answer('1') + marker('p-1') + prompt('p-2', 'second'),
        )
        expect((await captureClaudeTranscript(path)).terminalInterrupt).toBeNull()
        await appendFile(path, answer('hi'))
        expect((await captureClaudeTranscript(path)).terminalInterrupt).toBeNull()
        // An interrupt taken back before any output leaves the prompt alone.
        await writeFile(path, prompt('p-3', 'stopped early'))
        const early = await captureClaudeTranscript(path)
        expect(early.terminalInterrupt).toBeNull()
        expect(early.assistantOutputInRange).toBe(false)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it("reads the open turn's own range, past Claude's large attachment records", async () => {
      // Measured on 2.1.280: each prompt is followed by 130–160 KB of attachment
      // records (tool and skill listings, prompt snapshots). A turn's records then
      // sit outside the bounded classification tail, which saw neither the
      // prompt nor a marker a snapshot had followed.
      const dir = await mkdtemp(join(tmpdir(), 'podium-claude-interrupt-'))
      const path = join(dir, 'claude.jsonl')
      const attachment = line({
        type: 'attachment',
        attachment: { type: 'skill_listing', content: 'x'.repeat(160 * 1024) },
      })
      const before = prompt('p-0', 'earlier') + answer('done')
      const turnStart = Buffer.byteLength(before)
      try {
        await writeFile(path, before + prompt('p-1', 'stopped early') + attachment)
        const early = await captureClaudeTranscript(path, { promptScanStart: turnStart })
        expect(early.assistantOutputInRange).toBe(false)
        expect(early.terminalInterrupt).toBeNull()

        const body =
          before + prompt('p-1', 'stopped late') + attachment + answer('1\n2') + marker('p-1')
        await writeFile(path, body + attachment)
        expect((await captureClaudeTranscript(path)).terminalInterrupt).toBeNull()
        const late = await captureClaudeTranscript(path, { promptScanStart: turnStart })
        expect(late.terminalInterrupt).toEqual({
          promptId: 'p-1',
          recordBoundary: Buffer.byteLength(body),
        })
        expect(late.assistantOutputInRange).toBe(true)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  describe('interrupt record', () => {
    it('ends the open turn as interrupted, and the durable gate accepts it', async () => {
      const { causal, checkpoint } = await openTurn()
      const ended = causal.observeInterrupt({
        kind: 'marker',
        promptId: 'p-1',
        recordBoundary: 400,
      })
      expect(ended).toMatchObject({
        transitionKind: 'turn_terminal',
        provenance: 'live',
        turnEpoch: 1,
        priorPhase: 'working',
        nextPhase: 'idle',
        providerPromptId: 'p-1',
        state: { phase: 'idle', idle: { kind: 'interrupted' } },
        providerCursor: { components: { transcript: 400 } },
      })
      if (!ended) throw new Error('expected a terminal observation')
      const accepted = acceptAgentObservation(checkpoint, lease, ended, at)
      if (accepted.kind === 'rejected') throw new Error(accepted.rejectionReason)
      expect(accepted.checkpoint.terminalFence).toMatchObject({
        turnEpoch: 1,
        verdict: 'interrupted',
      })

      // Terminal is absorbing: the same record cannot end it twice.
      expect(
        causal.observeInterrupt({ kind: 'marker', promptId: 'p-1', recordBoundary: 400 }),
      ).toBeNull()
      // And the next real prompt opens epoch 2 behind it.
      const next = await causal.observeHook(hook('UserPromptSubmit', { prompt_id: 'p-2' }), 450)
      if (!next) throw new Error('expected the next turn to open')
      expect(acceptAgentObservation(accepted.checkpoint, lease, next, at).kind).toBe(
        'live_transition_accepted',
      )
    })

    it('ends the turn even when the last hook was read past the record', async () => {
      const { causal } = await openTurn()
      // A hook captured after Claude had already flushed the record leaves the
      // observer's offset beyond it. The fence still has to advance the cursor.
      await causal.observeHook(hook('PreToolUse', { prompt_id: 'p-1', tool_use_id: 't1' }), 500)
      const ended = causal.observeInterrupt({
        kind: 'marker',
        promptId: 'p-1',
        recordBoundary: 400,
      })
      expect(ended).toMatchObject({ transitionKind: 'turn_terminal', nextPhase: 'idle' })
      expect(ended?.providerCursor.components.transcript).toBe(500)
    })

    it("does not end a turn on another turn's record, or with no turn open", async () => {
      const { causal } = await openTurn()
      expect(
        causal.observeInterrupt({ kind: 'marker', promptId: 'p-0', recordBoundary: 400 }),
      ).toBeNull()
      expect(
        causal.observeInterrupt({ kind: 'marker', promptId: null, recordBoundary: 400 }),
      ).toBeNull()
      await causal.observeHook(hook('Stop', { prompt_id: 'p-1' }), 420)
      expect(
        causal.observeInterrupt({ kind: 'marker', promptId: 'p-1', recordBoundary: 440 }),
      ).toBeNull()
    })
  })

  describe('turn taken back before any output', () => {
    it('ends the open turn as interrupted when it never got an answer', async () => {
      const { causal, checkpoint } = await openTurn()
      expect(causal.openTurnStart).toBe(110)
      const ended = causal.observeInterrupt({ kind: 'rewound', turnEpoch: 1, answered: false })
      expect(ended).toMatchObject({
        transitionKind: 'turn_terminal',
        turnEpoch: 1,
        nextPhase: 'idle',
        state: { idle: { kind: 'interrupted' } },
      })
      if (!ended) throw new Error('expected a terminal observation')
      expect(acceptAgentObservation(checkpoint, lease, ended, at).kind).toBe(
        'live_transition_accepted',
      )
    })

    it('never ends a turn that has answered, or any turn but the one Stop was sent in', async () => {
      const { causal } = await openTurn()
      expect(causal.observeInterrupt({ kind: 'rewound', turnEpoch: 1, answered: true })).toBeNull()
      expect(causal.observeInterrupt({ kind: 'rewound', turnEpoch: 0, answered: false })).toBeNull()
      expect(causal.observeInterrupt({ kind: 'rewound', turnEpoch: 2, answered: false })).toBeNull()
    })
  })
})
