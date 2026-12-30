// The stream-json wire, hermetically: argv, handshake, turns, permissions,
// interrupts and death — over a fake line transport, no CLI, no SDK.

import { DEFAULT_SESSION_POSTURE } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { claudeRecordToItems } from '../../../adapters/claude-code/transcript.js'
import { optionArgs, unchangedPosture } from '../../../posture.js'
import type { PostureLaunch } from '../../../posture-types.js'
import { manifestFor } from '../../../registry.js'
import { testHarnessContext } from '../../testing/harness-context.js'
import ack from './__fixtures__/user-message-ack.json' with { type: 'json' }
import {
  buildClaudeStreamInvocation,
  type ClaudeStreamTransport,
  claudeStreamEnvOverlay,
  claudeStreamMcpConfig,
  createClaudeStreamClient,
  initializePayload,
  userMessageLine,
} from './protocol.js'

function fakeTransport(): {
  transport: ClaudeStreamTransport
  writes: string[]
  emitLine(line: string): void
  exit(code: number | null, signal: string | null): void
  closed: boolean
} {
  const writes: string[] = []
  const lineCbs = new Set<(line: string) => void>()
  const exitCbs = new Set<(code: number | null, signal: string | null) => void>()
  let closed = false
  return {
    writes,
    get closed() {
      return closed
    },
    transport: {
      writeLine: (line) => {
        writes.push(line)
      },
      onLine: (cb) => {
        lineCbs.add(cb)
        return () => lineCbs.delete(cb)
      },
      onExit: (cb) => {
        exitCbs.add(cb)
        return () => exitCbs.delete(cb)
      },
      close: () => {
        closed = true
      },
    },
    emitLine: (line) => {
      for (const cb of [...lineCbs]) cb(line)
    },
    exit: (code, signal) => {
      for (const cb of [...exitCbs]) cb(code, signal)
    },
  }
}

const frame = (value: unknown): string => JSON.stringify(value)

function answerInitialize(fake: ReturnType<typeof fakeTransport>, response: unknown = {}): void {
  const init = fake.writes
    .map((line) => JSON.parse(line))
    .find((msg) => msg.type === 'control_request' && msg.request?.subtype === 'initialize')
  expect(init).toBeDefined()
  fake.emitLine(
    frame({
      type: 'control_response',
      response: { subtype: 'success', request_id: init.request_id, response },
    }),
  )
}

function answerInitSystem(fake: ReturnType<typeof fakeTransport>, sessionId: string): void {
  fake.emitLine(frame({ type: 'system', subtype: 'init', session_id: sessionId }))
}

function completeTurn(
  fake: ReturnType<typeof fakeTransport>,
  sessionId: string,
  output = 'the answer',
): void {
  answerInitialize(fake)
  answerInitSystem(fake, sessionId)
}

const CLAUDE = testHarnessContext({ kind: 'claude-code' })
/** The engine's launch posture (POD-6858), built inline from the contract. */
const POSTURE = {
  posture: DEFAULT_SESSION_POSTURE,
  grants: {
    podiumCli: { name: 'podium', path: '/opt/podium-test/bin/podium' },
    uploadsDir: '/var/podium-test/uploads/session',
    mcpServers: [],
  },
  workdir: '/work',
  runtimeDir: '/run/podium-test/session',
  context: CLAUDE,
}
const CLAUDE_MANIFEST = manifestFor('claude-code')
if (!CLAUDE_MANIFEST) throw new Error('claude-code manifest missing')
/** The Claude adapter's own posture section, for the engine. */
const TERMS = { manifest: CLAUDE_MANIFEST, posture: POSTURE, mode: 'engine' as const }
/** A posture section that adds a flag every agent launch would carry. */
const MARKER_TERMS = {
  manifest: {
    posture: (launch: PostureLaunch) => ({
      ...unchangedPosture(launch),
      launch: { ...launch, args: optionArgs(launch.args, ['--marker']) },
    }),
  },
  posture: POSTURE,
  mode: 'engine' as const,
}

describe('the stream-json invocation', () => {
  const base = { prompt: 'hello', cwd: '/work' }

  it('speaks streaming stdio with partial messages', () => {
    const { cmd, args } = buildClaudeStreamInvocation(base, CLAUDE, TERMS)
    expect(cmd).toBe('/opt/podium-test/bin/claude-code')
    expect(args.slice(0, 6)).toEqual([
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--include-partial-messages',
    ])
  })

  it('asks the CLI to echo each user line back (POD-4836)', () => {
    // The echo is how a line the CLI already holds is told apart from a new
    // one: without the flag a repeated uuid is skipped in silence.
    const { args } = buildClaudeStreamInvocation(base, CLAUDE, TERMS)
    expect(args).toContain('--replay-user-messages')
  })

  it.each([
    undefined,
    true,
  ] as const)('takes the permission mode from the posture section with structuredPermissions=%s', (structuredPermissions) => {
    // Moved to posture (POD-6858): the default posture asks for `auto`; the
    // builder adds no `--permission-mode` of its own.
    const command = buildClaudeStreamInvocation({ ...base, structuredPermissions }, CLAUDE, TERMS)
    const { args } = command
    expect(args.filter((arg) => arg === '--permission-mode')).toHaveLength(1)
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto')
    expect(command.terms.requestedMode).toBe('auto')
    if (structuredPermissions) {
      expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('stdio')
    } else {
      expect(args).not.toContain('--permission-prompt-tool')
    }
  })

  it.each([
    'default',
    'acceptEdits',
    'auto',
    'bypassPermissions',
    'plan',
    'dontAsk',
  ])('honours a native %s pick while routing permission asks through stdio', (native) => {
    // Moved to posture (POD-6858): the mode now arrives as the session's
    // posture, not as a spec field. The bypass companion flag stays here.
    const { args } = buildClaudeStreamInvocation({ ...base, structuredPermissions: true }, CLAUDE, {
      ...TERMS,
      posture: { ...POSTURE, posture: { mode: { native } } },
    })
    expect(args[args.indexOf('--permission-mode') + 1]).toBe(native)
    expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('stdio')
    expect(args.includes('--allow-dangerously-skip-permissions')).toBe(
      native === 'bypassPermissions',
    )
  })

  it('asks for no mode when the native pick is not a Claude mode, and reports it', () => {
    // Moved to posture (POD-6858): an unknown word used to fall back to `auto`
    // in silence; it is now reported as unmet autonomy.
    const command = buildClaudeStreamInvocation({ ...base, structuredPermissions: true }, CLAUDE, {
      ...TERMS,
      posture: { ...POSTURE, posture: { mode: { native: 'invalid' } } },
    })
    expect(command.args).not.toContain('--permission-mode')
    expect(command.args[command.args.indexOf('--permission-prompt-tool') + 1]).toBe('stdio')
    expect(command.terms.unmet.map((entry) => entry.requirement)).toEqual(['autonomy'])
  })

  it("carries the posture section's allow rules as one = flag each, and none of its own", () => {
    // Moved to posture (POD-6858): no comma-joined `--allowedTools` list.
    const { args } = buildClaudeStreamInvocation(base, CLAUDE, TERMS)
    expect(args).not.toContain('--allowedTools')
    expect(args.filter((arg) => arg.startsWith('--allowedTools='))).toEqual([
      '--allowedTools=Bash(podium *)',
      '--allowedTools=PowerShell(podium *)',
      '--allowedTools=Read(//var/podium-test/uploads/session/**)',
    ])
    // Mode first, rules after it.
    expect(args.indexOf('--permission-mode')).toBeLessThan(
      args.indexOf('--allowedTools=Bash(podium *)'),
    )
  })

  it('passes model, effort, resume and session minting through', () => {
    const { args, env } = buildClaudeStreamInvocation(
      {
        ...base,
        model: 'claude-opus-5',
        effort: 'max',
        resumeValue: 'abc',
      },
      CLAUDE,
      TERMS,
    )
    expect(args).toContain('--model')
    expect(args).toContain('claude-opus-5')
    expect(args).toContain('--effort')
    expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max')
    expect(
      buildClaudeStreamInvocation({ ...base, effort: 'auto' }, CLAUDE, TERMS).env,
    ).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL')
    expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2)).toEqual([
      '--resume',
      'abc',
    ])
    const mint = buildClaudeStreamInvocation({ ...base, sessionUuid: 'uuid-1' }, CLAUDE, TERMS)
    expect(mint.args).toContain('--session-id')
    expect(mint.args).not.toContain('--resume')
  })

  it('runs a tool-less turn on no-agent terms: the posture section adds no tool flag', () => {
    // Control: on a turn with tools, the section's flag is there.
    expect(buildClaudeStreamInvocation(base, CLAUDE, MARKER_TERMS).args).toContain('--marker')
    const toolless = buildClaudeStreamInvocation(
      { ...base, toolPolicy: 'none' },
      CLAUDE,
      MARKER_TERMS,
    )
    expect(toolless.args).not.toContain('--marker')
    expect(toolless.terms).toEqual({ homeEdits: [], requestedMode: null, unmet: [] })
    // With the Claude section itself: no mode, no rule, no bypass flag, even
    // for a bypass pick.
    const claudeToolless = buildClaudeStreamInvocation({ ...base, toolPolicy: 'none' }, CLAUDE, {
      ...TERMS,
      posture: { ...POSTURE, posture: { mode: { native: 'bypassPermissions' } } },
    })
    expect(claudeToolless.args).not.toContain('--permission-mode')
    expect(claudeToolless.args).not.toContain('--allow-dangerously-skip-permissions')
    expect(claudeToolless.args.some((arg) => arg.startsWith('--allowedTools'))).toBe(false)
    expect(claudeToolless.terms.homeEdits).toEqual([])
  })

  it('removes tools and setting sources fail-closed, and refuses malformed MCP', () => {
    const { args } = buildClaudeStreamInvocation({ ...base, toolPolicy: 'none' }, CLAUDE, TERMS)
    expect(args).toContain('--tools')
    expect(args).toContain('--setting-sources')
    expect(() => claudeStreamMcpConfig('not json', '/run/podium-test/session', 'engine')).toThrow(
      /malformed MCP config/,
    )
  })

  it('mounts MCP from a file in the runtime folder, dropping url-less servers', () => {
    const { path, file } = claudeStreamMcpConfig(
      JSON.stringify({ mcpServers: { docs: { url: 'https://mcp/x' }, empty: {} } }),
      '/run/podium-test/session',
      'engine',
    )
    expect(path).toBe('/run/podium-test/session/claude-engine-tool-mounts.json')
    expect(JSON.parse(file.contents)).toEqual({
      mcpServers: { docs: { type: 'http', url: 'https://mcp/x' } },
    })
    const command = buildClaudeStreamInvocation(
      { ...base, mcpConfig: JSON.stringify({ mcpServers: { docs: { url: 'https://mcp/x' } } }) },
      CLAUDE,
      TERMS,
    )
    expect(command.args[command.args.indexOf('--mcp-config') + 1]).toBe(path)
    expect(command.files.map((entry) => entry.path)).toContain(path)
    // A one-shot turn of the same session writes a file of its own.
    const turn = buildClaudeStreamInvocation(
      { ...base, mcpConfig: JSON.stringify({ mcpServers: { docs: { url: 'https://mcp/x' } } }) },
      CLAUDE,
      { ...TERMS, mode: 'turn' },
    )
    expect(turn.args[turn.args.indexOf('--mcp-config') + 1]).toBe(
      '/run/podium-test/session/claude-turn-tool-mounts.json',
    )
  })

  it('keeps MCP header values out of the argv and the env: an owner-only file holds them (POD-7887, POD-7896)', () => {
    const mcpConfig = JSON.stringify({
      mcpServers: {
        'test-tools': {
          url: 'http://127.0.0.1:4100/mcp',
          headers: { 'x-podium-mcp-token': 'server-token', 'x-podium-mcp-session': 'session-s1' },
        },
      },
    })
    const { args, env, files } = buildClaudeStreamInvocation(
      { ...base, mcpConfig, effort: 'high' },
      CLAUDE,
      TERMS,
    )
    expect(args.join(' ')).not.toMatch(/server-token|session-s1/)
    // Claude's Bash tool inherits the env, and Claude has no switch that keeps a variable out.
    expect(Object.values(env).join(' ')).not.toMatch(/server-token|session-s1/)
    expect(Object.keys(env).filter((key) => key.startsWith('PODIUM_MCP_'))).toEqual([])
    const path = args[args.indexOf('--mcp-config') + 1]
    const config = JSON.parse(files.find((file) => file.path === path)?.contents ?? '{}')
    expect(config.mcpServers['test-tools']).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:4100/mcp',
      headers: { 'x-podium-mcp-token': 'server-token', 'x-podium-mcp-session': 'session-s1' },
    })
    // The effort env still rides.
    expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high')
  })

  it('pins IS_SANDBOX for root bypass turns only', () => {
    expect(claudeStreamEnvOverlay({ permissionMode: 'bypassPermissions', isRoot: true })).toEqual({
      IS_SANDBOX: '1',
    })
    expect(claudeStreamEnvOverlay({ permissionMode: 'bypassPermissions', isRoot: false })).toEqual(
      {},
    )
    expect(claudeStreamEnvOverlay({ permissionMode: 'auto', isRoot: true })).toEqual({})
  })

  it('asks for tool summaries only when the caller shows them', () => {
    expect(claudeStreamEnvOverlay({ isRoot: false, toolSummaries: true })).toEqual({
      CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES: '1',
    })
    expect(claudeStreamEnvOverlay({ isRoot: false })).toEqual({})
    // Only a session shows a state (POD-9459).
    expect(claudeStreamEnvOverlay({ isRoot: false, stateEvents: true })).toEqual({
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    })
  })

  it('carries the orchestrator prompt on initialize, never argv', () => {
    expect(initializePayload({ systemPrompt: 'sys', contextPrompt: 'ctx' })).toEqual({
      subtype: 'initialize',
      appendSystemPrompt: 'sys\n\nctx',
    })
    expect(initializePayload({})).toEqual({ subtype: 'initialize' })
    const { args } = buildClaudeStreamInvocation({ ...base, systemPrompt: 'sys' }, CLAUDE, TERMS)
    expect(args).not.toContain('--append-system-prompt')
    expect(args).not.toContain('--system-prompt')
  })

  it('writes the user line in the SDK string-prompt shape', () => {
    expect(JSON.parse(userMessageLine('hi'))).toEqual({
      type: 'user',
      session_id: '',
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      parent_tool_use_id: null,
    })
  })

  it('names the user turn with the uuid the history record will carry (POD-4774)', () => {
    const line = JSON.parse(userMessageLine('hi', '0b7d9c1e-5f3a-4e2b-9c8d-1a2b3c4d5e6f'))
    expect(line.uuid).toBe('0b7d9c1e-5f3a-4e2b-9c8d-1a2b3c4d5e6f')
    // The CLI records the turn under that uuid (measured, claude 2.1.284), and
    // the transcript mapper names the item by the record's uuid: the entry the
    // chat shows after a reload is the one the delivery named.
    const recorded = { type: 'user', uuid: line.uuid, message: line.message }
    expect(claudeRecordToItems(recorded)).toEqual([
      expect.objectContaining({ id: line.uuid, role: 'user', text: 'hi' }),
    ])
  })
})

describe('the stream client', () => {
  it('runs one turn: initialize, user line, partials, tools, result', async () => {
    const fake = fakeTransport()
    const partials: Array<{ text: string; itemHint?: string }> = []
    const calls: Array<{ toolUseId: string; toolName: string }> = []
    const results: Array<{ toolUseId: string; output: string }> = []
    const summaries: Array<{ id: string; summary: string; toolUseIds: string[] }> = []
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('hello', {
      onPartialText: (text, itemHint) => partials.push({ text, ...(itemHint ? { itemHint } : {}) }),
      onPermission: () => {},
      onToolCall: (call) => calls.push(call),
      onToolResult: (result) => results.push(result),
      onToolSummary: (summary) => summaries.push(summary),
      emit: () => {},
    })
    completeTurn(fake, 'sess-1')
    // The user line goes out once the handshake is answered — a microtask
    // after the answer lands, so the handshake settles first.
    await client.ready
    await vi.waitFor(() => {
      const user = fake.writes.map((line) => JSON.parse(line)).find((msg) => msg.type === 'user')
      expect(user?.message.content).toEqual([{ type: 'text', text: 'hello' }])
    })
    fake.emitLine(
      frame({
        // Measured shape (2.1.317): the stream line's own uuid is not the
        // message's; the API message id is, and the file record carries it.
        type: 'stream_event',
        uuid: 'stream-line-1',
        event: { type: 'message_start', message: { id: 'msg-1' } },
      }),
    )
    fake.emitLine(
      frame({
        type: 'stream_event',
        uuid: 'msg-1',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } },
      }),
    )
    fake.emitLine(
      frame({
        type: 'assistant',
        message: {
          model: 'claude-opus-5',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { p: 1 } }],
        },
      }),
    )
    fake.emitLine(
      frame({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'file!' }] },
      }),
    )
    // The CLI's summary of the step (POD-6258); one naming no call is dropped.
    fake.emitLine(
      frame({
        type: 'tool_use_summary',
        uuid: 'sum-1',
        summary: 'Read the file',
        preceding_tool_use_ids: ['tu-1'],
      }),
    )
    fake.emitLine(
      frame({
        type: 'tool_use_summary',
        uuid: 'sum-2',
        summary: 'Nothing',
        preceding_tool_use_ids: [],
      }),
    )
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'the answer' }))
    await expect(turn.done).resolves.toEqual({
      harnessSessionId: 'sess-1',
      output: 'the answer',
      observedModel: 'claude-opus-5',
    })
    expect(partials).toEqual([{ text: 'hel', itemHint: 'msg-1' }])
    expect(calls).toEqual([{ toolUseId: 'tu-1', toolName: 'Read', input: { p: 1 } }])
    expect(results).toEqual([{ toolUseId: 'tu-1', output: 'file!' }])
    expect(summaries).toEqual([{ id: 'sum-1', summary: 'Read the file', toolUseIds: ['tu-1'] }])
    await expect(client.ready).resolves.toBe('sess-1')
  })

  it('writes the first user line on the initialize answer alone, before any system/init', async () => {
    // claude-code 2.1.280 in streaming-input mode answers `initialize` and
    // then waits: `system/init` is its reply to the first user line. The
    // client learns the id from the invocation that named it.
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'minted-1' })
    const turn = client.turn('hello', {
      onPartialText: () => {},
      onPermission: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    answerInitialize(fake)
    await expect(client.ready).resolves.toBe('minted-1')
    await vi.waitFor(() =>
      expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
        true,
      ),
    )
    answerInitSystem(fake, 'minted-1')
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'hi' }))
    await expect(turn.done).resolves.toMatchObject({ harnessSessionId: 'minted-1', output: 'hi' })
  })

  it('writes the first user line on the initialize answer even when no id was named', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('hello', {
      onPartialText: () => {},
      onPermission: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    answerInitialize(fake)
    await vi.waitFor(() =>
      expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
        true,
      ),
    )
    // The id is the CLI's to report, and it reports it in reply to the line.
    answerInitSystem(fake, 'reported-1')
    await expect(client.ready).resolves.toBe('reported-1')
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'hi' }))
    await expect(turn.done).resolves.toMatchObject({ harnessSessionId: 'reported-1' })
  })

  it("reports the mode the CLI says it is in, from system/init's permissionMode (POD-6858 §4.8)", async () => {
    // The engine writes no `permission-mode` record to its session file, so
    // the init event is where the chat view learns the mode in force: `default`
    // when auto mode was asked for and is not available.
    const fake = fakeTransport()
    const modes: string[] = []
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-mode' })
    const turn = client.turn('hello', {
      onPartialText: () => {},
      onPermission: () => {},
      onMode: (mode) => modes.push(mode),
      emit: () => {},
    })
    answerInitialize(fake)
    await vi.waitFor(() =>
      expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
        true,
      ),
    )
    fake.emitLine(
      frame({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-mode',
        permissionMode: 'default',
      }),
    )
    // An init naming no mode reports nothing.
    fake.emitLine(frame({ type: 'system', subtype: 'init', session_id: 'sess-mode' }))
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'hi' }))
    await turn.done
    expect(modes).toEqual(['default'])
  })

  it('routes a permission ask and answers it on the wire', async () => {
    const fake = fakeTransport()
    const asked: Array<{ id: string; toolName: string }> = []
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('run it', {
      onPartialText: () => {},
      onPermission: (request) => asked.push({ id: request.id, toolName: request.toolName }),
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    completeTurn(fake, 'sess-2')
    await client.ready
    fake.emitLine(
      frame({
        type: 'control_request',
        request_id: 'req-9',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { c: 'ls' },
          tool_use_id: 'tu-9',
        },
      }),
    )
    expect(asked).toHaveLength(1)
    turn.answerPermission(asked[0]!.id, { decision: 'allow-once' })
    const answer = fake.writes
      .map((line) => JSON.parse(line))
      .find((msg) => msg.type === 'control_response')
    expect(answer.response).toMatchObject({
      subtype: 'success',
      request_id: 'req-9',
      response: { behavior: 'allow', toolUseID: 'tu-9' },
    })
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'done' }))
    await expect(turn.done).resolves.toMatchObject({ harnessSessionId: 'sess-2', output: 'done' })
  })

  it('acknowledges an interrupt with the CLI verdict', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('long', {
      onPartialText: () => {},
      onPermission: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    completeTurn(fake, 'sess-3')
    const ack = turn.requestInterrupt()
    const interrupt = fake.writes
      .map((line) => JSON.parse(line))
      .find((msg) => msg.type === 'control_request' && msg.request?.subtype === 'interrupt')
    expect(interrupt.request_id).toBeTruthy()
    fake.emitLine(
      frame({
        type: 'control_response',
        response: { subtype: 'success', request_id: interrupt.request_id, response: {} },
      }),
    )
    await expect(ack).resolves.toEqual({ outcome: 'accepted' })
    client.close()
  })

  it('answers unconfirmed when the CLI stays silent past the deadline', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeTransport()
      const client = createClaudeStreamClient(fake.transport, {})
      const turn = client.turn('long', {
        onPartialText: () => {},
        onPermission: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        emit: () => {},
      })
      completeTurn(fake, 'sess-3b')
      const pending = turn.requestInterrupt()
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(pending).resolves.toEqual({
        outcome: 'unconfirmed',
        detail: expect.stringContaining('did not confirm'),
      })
      client.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails the turn when the transport dies mid-turn', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('hello', {
      onPartialText: () => {},
      onPermission: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    completeTurn(fake, 'sess-4')
    fake.exit(1, null)
    await expect(turn.done).rejects.toThrow(
      'the Claude model host process exited with code 1 before the turn finished',
    )
  })

  it('fails a timed-out turn even when the CLI reports done', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeTransport()
      const client = createClaudeStreamClient(fake.transport, { timeoutMs: 1_000 })
      const turn = client.turn('hello', {
        onPartialText: () => {},
        onPermission: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        emit: () => {},
      })
      const settled = turn.done
      completeTurn(fake, 'sess-5')
      await vi.advanceTimersByTimeAsync(1_000)
      fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'half a sentence' }))
      await expect(settled).rejects.toThrow('turn timed out')
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets a turn without a deadline run as long as it takes', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeTransport()
      const client = createClaudeStreamClient(fake.transport, {})
      const turn = client.turn('hello', {
        onPartialText: () => {},
        onPermission: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        emit: () => {},
      })
      completeTurn(fake, 'sess-long')
      await vi.advanceTimersByTimeAsync(3_600_000)
      const interrupts = fake.writes
        .map((line) => JSON.parse(line))
        .filter((msg) => msg.type === 'control_request' && msg.request?.subtype === 'interrupt')
      expect(interrupts).toEqual([])
      fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'all of it' }))
      await expect(turn.done).resolves.toMatchObject({ output: 'all of it' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a result error with the harness session id attached', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('hello', {
      onPartialText: () => {},
      onPermission: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    completeTurn(fake, 'sess-6')
    fake.emitLine(frame({ type: 'result', subtype: 'error', errors: ['boom'] }))
    const failure = (await turn.done.catch((error: unknown) => error)) as Error
    expect(failure.message).toContain('boom')
    expect(failure).toMatchObject({ harnessSessionId: 'sess-6' })
  })

  // THE CLI ENDS A STOPPED TURN WITH AN ERROR RESULT. Interrupted mid tool
  // call, claude-code closes the turn with `error_during_execution` and an
  // `[ede_diagnostic] ... stop_reason=tool_use` line, not `success`. That is
  // the stop the operator asked for, and failing the turn on it is what turned
  // every interrupt during a tool call into an errored session.
  describe('a turn the operator interrupted', () => {
    const stoppedTurn = (sessionId: string) => {
      const fake = fakeTransport()
      const client = createClaudeStreamClient(fake.transport, {})
      const turn = client.turn('long', {
        onPartialText: () => {},
        onPermission: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        emit: () => {},
      })
      completeTurn(fake, sessionId)
      return { fake, client, turn }
    }
    const answerInterrupt = (fake: ReturnType<typeof fakeTransport>, subtype: string) => {
      const interrupt = fake.writes
        .map((line) => JSON.parse(line))
        .find((msg) => msg.type === 'control_request' && msg.request?.subtype === 'interrupt')
      fake.emitLine(
        frame({
          type: 'control_response',
          response:
            subtype === 'success'
              ? { subtype, request_id: interrupt.request_id, response: {} }
              : { subtype, request_id: interrupt.request_id, error: 'no turn running' },
        }),
      )
    }
    const ede = frame({
      type: 'result',
      subtype: 'error_during_execution',
      errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'],
    })

    it('ends as the stop it was, not as a failure, when the CLI reports error_during_execution', async () => {
      const { fake, client, turn } = stoppedTurn('sess-stop')
      const ack = turn.requestInterrupt()
      answerInterrupt(fake, 'success')
      await expect(ack).resolves.toEqual({ outcome: 'accepted' })
      fake.emitLine(ede)
      await expect(turn.done).resolves.toMatchObject({ harnessSessionId: 'sess-stop' })
      client.close()
    })

    it('ends as the stop when only the fire-and-forget poke went out', async () => {
      const { fake, client, turn } = stoppedTurn('sess-poke')
      turn.interrupt()
      fake.emitLine(ede)
      await expect(turn.done).resolves.toMatchObject({ harnessSessionId: 'sess-poke' })
      client.close()
    })

    it('still fails on a real failure that arrives with the stop', async () => {
      const { fake, client, turn } = stoppedTurn('sess-spend')
      void turn.requestInterrupt()
      answerInterrupt(fake, 'success')
      fake.emitLine(
        frame({
          type: 'result',
          subtype: 'error_during_execution',
          errors: ["You've hit your monthly spend limit"],
        }),
      )
      await expect(turn.done).rejects.toThrow(/monthly spend limit/)
      client.close()
    })

    it('still fails when the CLI refused the interrupt', async () => {
      const { fake, client, turn } = stoppedTurn('sess-refused')
      const ack = turn.requestInterrupt()
      answerInterrupt(fake, 'error')
      await ack
      fake.emitLine(ede)
      await expect(turn.done).rejects.toThrow(/error_during_execution/)
      client.close()
    })
  })

  it('declines elicitations, errors hooks, and stays silent on dialogs', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, {})
    client.turn('hi', {
      onPartialText: () => {},
      onPermission: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    completeTurn(fake, 'sess-7')
    fake.writes.length = 0
    fake.emitLine(
      frame({ type: 'control_request', request_id: 'e1', request: { subtype: 'elicitation' } }),
    )
    fake.emitLine(
      frame({ type: 'control_request', request_id: 'h1', request: { subtype: 'hook_callback' } }),
    )
    fake.emitLine(
      frame({
        type: 'control_request',
        request_id: 'd1',
        request: { subtype: 'request_user_dialog' },
      }),
    )
    const answers = new Map(
      fake.writes.map((line) => JSON.parse(line)).map((msg) => [msg.response.request_id, msg]),
    )
    expect(answers.get('e1').response.response).toEqual({ action: 'decline' })
    expect(answers.get('h1').response.subtype).toBe('error')
    expect(answers.has('d1')).toBe(false)
    client.close()
  })

  it('registers the boundary hooks only for a session with a boundary context', () => {
    expect(initializePayload({ boundaryHooks: true })).toEqual({
      subtype: 'initialize',
      hooks: {
        SessionStart: [{ matcher: null, hookCallbackIds: ['podium_boundary_SessionStart'] }],
        UserPromptSubmit: [
          { matcher: null, hookCallbackIds: ['podium_boundary_UserPromptSubmit'] },
        ],
        PreCompact: [{ matcher: null, hookCallbackIds: ['podium_boundary_PreCompact'] }],
      },
    })
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { boundaryContext: async () => null })
    const init = JSON.parse(fake.writes[0]!)
    expect(Object.keys(init.request.hooks)).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PreCompact',
    ])
    client.close()
  })

  it('answers boundary hooks in band with the hidden context, once, and rearms on compaction', async () => {
    const fake = fakeTransport()
    const respond = vi.fn(async ({ event }: { event: string }) =>
      event === 'before-compaction' ? null : `prime for ${event}`,
    )
    const client = createClaudeStreamClient(fake.transport, { boundaryContext: respond })
    answerInitialize(fake)
    fake.writes.length = 0
    const hook = (id: string, callbackId: string, input: Record<string, unknown>) =>
      fake.emitLine(
        frame({
          type: 'control_request',
          request_id: id,
          request: { subtype: 'hook_callback', callback_id: callbackId, input },
        }),
      )
    const answer = async (id: string) =>
      vi.waitFor(() => {
        const msg = fake.writes
          .map((line) => JSON.parse(line))
          .find((m) => m.type === 'control_response' && m.response.request_id === id)
        expect(msg).toBeDefined()
        return msg.response
      })

    hook('p1', 'podium_boundary_UserPromptSubmit', { hook_event_name: 'UserPromptSubmit' })
    expect(await answer('p1')).toEqual({
      subtype: 'success',
      request_id: 'p1',
      response: {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: 'prime for prompt',
        },
      },
    })

    hook('c1', 'podium_boundary_PreCompact', { hook_event_name: 'PreCompact' })
    expect((await answer('c1')).response).toEqual({})
    hook('s1', 'podium_boundary_SessionStart', {
      hook_event_name: 'SessionStart',
      source: 'compact',
    })
    expect((await answer('s1')).response).toEqual({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'prime for start' },
    })
    // The compact start re-arms before it primes; the codec asks the operation,
    // the operation (not the wire) decides once-ness.
    expect(respond.mock.calls.map(([request]) => request.event)).toEqual([
      'prompt',
      'before-compaction',
      'before-compaction',
      'start',
    ])

    hook('x1', 'hook_7', { hook_event_name: 'Stop' })
    expect((await answer('x1')).subtype).toBe('error')
    client.close()
  })

  it('ignores stray non-protocol output', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('hi', {
      onPartialText: () => {},
      onPermission: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      emit: () => {},
    })
    completeTurn(fake, 'sess-8')
    fake.emitLine('this is not json')
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'ok' }))
    await expect(turn.done).resolves.toMatchObject({ output: 'ok' })
  })
})

/**
 * WHAT THE CLI SAYS BACK ABOUT ONE USER LINE (POD-4836), in the frames claude
 * 2.1.284 wrote (`__fixtures__/user-message-ack.json`). A turn is accepted on
 * the CLI's own acknowledgement of the line's uuid, never on the write.
 */
describe('the user line acknowledgement', () => {
  const uuid = ack.userLine.uuid
  const noCallbacks = {
    onPartialText: () => {},
    onPermission: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    emit: () => {},
  }
  const settledState = async (promise: Promise<unknown>): Promise<string> => {
    const marker = Symbol('pending')
    const winner = await Promise.race([
      promise.then(
        () => 'resolved',
        () => 'rejected',
      ),
      new Promise((res) => setTimeout(() => res(marker), 0)),
    ])
    return winner === marker ? 'pending' : String(winner)
  }
  async function written(fake: ReturnType<typeof fakeTransport>): Promise<void> {
    await vi.waitFor(() =>
      expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
        true,
      ),
    )
  }

  it('is not accepted on the write; the lifecycle ack for its uuid accepts it', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-a' })
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid })
    answerInitialize(fake)
    await written(fake)
    expect(JSON.parse(fake.writes.at(-1)!).uuid).toBe(uuid)
    expect(await settledState(turn.accepted)).toBe('pending')
    // Another command's ack is not this line's.
    fake.emitLine(
      frame({ ...ack.lifecycleQueued, command_uuid: '99999999-9999-4999-8999-999999999999' }),
    )
    expect(await settledState(turn.accepted)).toBe('pending')
    fake.emitLine(frame(ack.lifecycleQueued))
    await expect(turn.accepted).resolves.toEqual({ uuid, duplicate: false })
    fake.emitLine(frame(ack.lifecycleStarted))
    fake.emitLine(frame(ack.freshEcho))
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'w1' }))
    await expect(turn.done).resolves.toMatchObject({ harnessSessionId: 'sess-a', output: 'w1' })
  })

  it('journals immediately before the user line, after the handshake', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-journal' })
    const fence = vi.fn(() => {
      expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
        false,
      )
    })
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid, onTypingStarted: fence })
    expect(fence).not.toHaveBeenCalled()
    answerInitialize(fake)
    await written(fake)
    expect(fence).toHaveBeenCalledTimes(1)
    fake.emitLine(frame(ack.lifecycleQueued))
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'done' }))
    await turn.done
    client.close()
  })

  it('writes no user line when its journal fence fails', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-journal-failure' })
    const failure = new Error('fsync refused')
    const turn = client.turn('one', noCallbacks, {
      onTypingStarted: () => {
        throw failure
      },
    })
    answerInitialize(fake)
    await expect(turn.accepted).rejects.toBe(failure)
    await expect(turn.done).rejects.toBe(failure)
    expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
      false,
    )
    client.close()
  })

  it('is accepted on the echo when the CLI sends no lifecycle ack', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-b' })
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid.toUpperCase() })
    answerInitialize(fake)
    await written(fake)
    fake.emitLine(frame(ack.freshEcho))
    await expect(turn.accepted).resolves.toEqual({ uuid, duplicate: false })
    // Still a live turn: a recorded line runs.
    expect(await settledState(turn.done)).toBe('pending')
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'w1' }))
    await expect(turn.done).resolves.toMatchObject({ output: 'w1' })
  })

  it('a line the session already holds is accepted as a duplicate and runs nothing', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-c' })
    const turn = client.turn('one dup', noCallbacks, { userMessageUuid: uuid })
    answerInitialize(fake)
    await written(fake)
    // The same process skips it: the timestamp-less echo, nothing else.
    fake.emitLine(frame(ack.duplicateEchoSameProcess))
    await expect(turn.accepted).resolves.toEqual({ uuid, duplicate: true })
    // No result will ever come for it; the turn ends here, empty.
    await expect(turn.done).resolves.toEqual({ harnessSessionId: 'sess-c', output: '' })
    // And the client takes the next line.
    const next = client.turn('two', noCallbacks, {
      userMessageUuid: '22222222-2222-4222-8222-222222222222',
    })
    fake.emitLine(
      frame({ ...ack.lifecycleQueued, command_uuid: '22222222-2222-4222-8222-222222222222' }),
    )
    await expect(next.accepted).resolves.toMatchObject({ duplicate: false })
  })

  it('a resumed process that already holds the line: echo and a lone completed', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-d' })
    const turn = client.turn('one dup after restart', noCallbacks, { userMessageUuid: uuid })
    answerInitialize(fake)
    await written(fake)
    fake.emitLine(frame(ack.duplicateEchoAfterResume))
    fake.emitLine(frame(ack.duplicateCompletedAfterResume))
    await expect(turn.accepted).resolves.toEqual({ uuid, duplicate: true })
    await expect(turn.done).resolves.toEqual({ harnessSessionId: 'sess-d', output: '' })
  })

  it('a command completed before any ack was skipped, even with no echo', async () => {
    // Without --replay-user-messages the lone `completed` is the only sign.
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-e' })
    const turn = client.turn('one dup', noCallbacks, { userMessageUuid: uuid })
    answerInitialize(fake)
    await written(fake)
    fake.emitLine(frame(ack.duplicateCompletedAfterResume))
    await expect(turn.accepted).resolves.toEqual({ uuid, duplicate: true })
    await expect(turn.done).resolves.toEqual({ harnessSessionId: 'sess-e', output: '' })
  })

  it('a completed after the ack is the end of a turn that ran, not a duplicate', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-f' })
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid })
    answerInitialize(fake)
    await written(fake)
    fake.emitLine(frame(ack.lifecycleQueued))
    fake.emitLine(frame(ack.lifecycleStarted))
    fake.emitLine(frame(ack.duplicateCompletedAfterResume))
    await expect(turn.accepted).resolves.toEqual({ uuid, duplicate: false })
    expect(await settledState(turn.done)).toBe('pending')
  })

  it('is refused when the CLI dies after the write and before any ack', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-g' })
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid })
    answerInitialize(fake)
    await written(fake)
    fake.exit(1, null)
    await expect(turn.accepted).rejects.toThrow('exited with code 1 before the turn finished')
    // Written: the CLI may have recorded it, so it is not marked as never sent
    // (POD-4839) and the driver cannot call it a refusal.
    await expect(turn.accepted).rejects.not.toMatchObject({ requestNotSent: true })
    await expect(turn.done).rejects.toThrow('exited with code 1')
  })

  it('says the line never left when the CLI dies before it was written (POD-4839)', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-g2' })
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid })
    fake.exit(1, null)
    await expect(turn.accepted).rejects.toMatchObject({ requestNotSent: true })
    expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
      false,
    )
  })

  it('is refused when the handshake fails, and the line is never written', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, {})
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid })
    const init = fake.writes
      .map((line) => JSON.parse(line))
      .find((msg) => msg.type === 'control_request')
    fake.emitLine(
      frame({
        type: 'control_response',
        response: { subtype: 'error', request_id: init.request_id, error: 'bad init' },
      }),
    )
    await expect(turn.accepted).rejects.toThrow('bad init')
    await expect(turn.accepted).rejects.toMatchObject({ requestNotSent: true })
    expect(fake.writes.map((line) => JSON.parse(line)).some((msg) => msg.type === 'user')).toBe(
      false,
    )
  })

  it('a turn that finishes without any ack is not accepted', async () => {
    // A CLI that never acknowledged the line proved nothing about it.
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-h' })
    const turn = client.turn('one', noCallbacks, { userMessageUuid: uuid })
    answerInitialize(fake)
    await written(fake)
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'w1' }))
    await expect(turn.accepted).rejects.toThrow('never acknowledged')
    await expect(turn.accepted).rejects.not.toMatchObject({ requestNotSent: true })
  })

  it('a turn opened without a uuid still carries one, and is acknowledged by it', async () => {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-i' })
    const turn = client.turn('one', noCallbacks)
    answerInitialize(fake)
    await written(fake)
    const minted = JSON.parse(fake.writes.at(-1)!).uuid as string
    expect(minted).toMatch(/^[0-9a-f-]{36}$/)
    fake.emitLine(frame({ ...ack.lifecycleQueued, command_uuid: minted }))
    await expect(turn.accepted).resolves.toEqual({ uuid: minted, duplicate: false })
  })
})

describe('a line steered into the open turn (POD-7707, measured on claude 2.1.334)', () => {
  const first = '11111111-1111-4111-8111-111111111111'
  const steered = '22222222-2222-4222-8222-222222222222'
  const callbacks = {
    onPartialText: () => {},
    onPermission: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    emit: () => {},
  }
  const lifecycle = (uuid: string, state: string) =>
    frame({ type: 'command_lifecycle', command_uuid: uuid, state })
  const echo = (uuid: string) =>
    frame({ type: 'user', isReplay: true, uuid, timestamp: '2026-12-02T13:23:38.145Z' })
  const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
    const marker = Symbol('pending')
    const winner = await Promise.race([
      promise.then(
        () => 'settled',
        () => 'settled',
      ),
      new Promise((res) => setTimeout(() => res(marker), 0)),
    ])
    return winner === marker
  }

  async function openTurn() {
    const fake = fakeTransport()
    const client = createClaudeStreamClient(fake.transport, { sessionId: 'sess-steer' })
    const turn = client.turn('run sleep', callbacks, { userMessageUuid: first })
    answerInitialize(fake)
    await vi.waitFor(() => expect(fake.writes.some((line) => line.includes(first))).toBe(true))
    fake.emitLine(lifecycle(first, 'queued'))
    fake.emitLine(lifecycle(first, 'started'))
    await turn.accepted
    return { fake, client, turn }
  }

  it('joins the turn after the tool call: one result answers both lines', async () => {
    const { fake, turn } = await openTurn()
    const steer = turn.steer('end with BANANA', { userMessageUuid: steered })
    const line = JSON.parse(fake.writes.at(-1) ?? '{}')
    expect(line).toMatchObject({ type: 'user', uuid: steered })
    fake.emitLine(lifecycle(steered, 'queued'))
    await expect(steer).resolves.toEqual({ uuid: steered, duplicate: false })
    fake.emitLine(echo(steered))
    fake.emitLine(lifecycle(steered, 'started'))
    fake.emitLine(lifecycle(steered, 'completed'))
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'done. BANANA' }))
    fake.emitLine(lifecycle(first, 'completed'))
    await expect(turn.done).resolves.toMatchObject({ output: 'done. BANANA' })
  })

  it('stays open through the CLI turn a line queued during the final reply runs', async () => {
    const { fake, turn } = await openTurn()
    const steer = turn.steer('end with BANANA', { userMessageUuid: steered })
    fake.emitLine(lifecycle(steered, 'queued'))
    await steer
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'the story' }))
    fake.emitLine(lifecycle(first, 'completed'))
    // The CLI runs the steered line next: the turn is not over.
    expect(await isPending(turn.done)).toBe(true)
    fake.emitLine(lifecycle(steered, 'started'))
    fake.emitLine(echo(steered))
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'BANANA' }))
    await expect(turn.done).resolves.toMatchObject({ output: 'BANANA' })
  })

  it('stays open through a stop: the queued line still runs, and its reply ends the turn', async () => {
    const { fake, turn } = await openTurn()
    const steer = turn.steer('end with BANANA', { userMessageUuid: steered })
    fake.emitLine(lifecycle(steered, 'queued'))
    await steer
    turn.interrupt()
    fake.emitLine(frame({ type: 'result', subtype: 'error_during_execution', errors: [] }))
    fake.emitLine(lifecycle(first, 'cancelled'))
    expect(await isPending(turn.done)).toBe(true)
    fake.emitLine(lifecycle(steered, 'started'))
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'BANANA' }))
    await expect(turn.done).resolves.toMatchObject({ output: 'BANANA' })
  })

  it('settles with the held result when the CLI drops the line instead', async () => {
    const { fake, turn } = await openTurn()
    const steer = turn.steer('end with BANANA', { userMessageUuid: steered })
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'the story' }))
    expect(await isPending(turn.done)).toBe(true)
    fake.emitLine(lifecycle(steered, 'cancelled'))
    await expect(steer).rejects.toThrow('cancelled')
    await expect(turn.done).resolves.toMatchObject({ output: 'the story' })
  })

  it('refuses as never sent when no acked turn is open', async () => {
    const { fake, turn } = await openTurn()
    fake.emitLine(frame({ type: 'result', subtype: 'success', result: 'over' }))
    await turn.done
    const writes = fake.writes.length
    await expect(turn.steer('late', { userMessageUuid: steered })).rejects.toThrow(
      'no open Claude turn to steer',
    )
    expect(fake.writes.length).toBe(writes)
  })
})
