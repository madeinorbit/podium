import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { fixturePath, redact, type StatusRecording, stateDifference, stateWords } from './record'
import { scenarios } from './scenarios'

function fixture(name: string): StatusRecording {
  return JSON.parse(readFileSync(fixturePath(name), 'utf8'))
}

it('redacts home paths and IDs consistently across hooks, OSC and SDK while keeping prompts', () => {
  const prompt = 'Reply only: ok'
  const path = `${homedir()}/.claude/projects/session-original.jsonl`
  const message = Buffer.from(`Reading ${path} for task-original`).toString('base64')
  const recording: StatusRecording = {
    agent: 'claude-code',
    version: '2.1.358',
    mode: 'terminal',
    scenario: 'redaction',
    entries: [
      { at: 1, from: 'osc', raw: `state=working:id=task-original:title=${message}` },
      {
        at: 2,
        from: 'hook',
        payload: {
          session_id: 'session-original',
          prompt_id: 'prompt-original',
          transcript_path: path,
          prompt,
          background_tasks: [{ id: 'task-original' }],
        },
      },
      {
        at: 3,
        from: 'stream',
        line: {
          session_id: 'session-original',
          prompt_id: 'prompt-original',
          task_id: 'task-original',
        },
      },
      { at: 4, from: 'key', text: prompt },
    ],
  }
  const result = redact(recording)
  const [osc, hook, stream] = result.entries
  if (osc?.from !== 'osc' || hook?.from !== 'hook' || stream?.from !== 'stream') {
    throw new Error('redaction lost entries')
  }
  const { session_id, prompt_id, task_id } = stream.line
  expect(new Set([session_id, prompt_id, task_id]).size).toBe(3)
  expect(JSON.stringify(result)).not.toContain('-original')
  expect(hook.payload).toMatchObject({
    session_id,
    prompt_id,
    prompt,
    transcript_path: `/home/user/.claude/projects/${session_id}.jsonl`,
    background_tasks: [{ id: task_id }],
  })
  expect(osc.raw).toContain(`id=${task_id}:`)
  expect(Buffer.from(osc.raw.split('title=')[1] ?? '', 'base64').toString()).toBe(
    `Reading ${hook.payload.transcript_path} for ${task_id}`,
  )
  expect(result.entries[3]).toEqual(recording.entries[3])
})

describe('recorded Claude state', () => {
  it('has a versioned, public recording of every terminal and SDK scenario', () => {
    expect(scenarios.filter((s) => s.mode === 'terminal')).toHaveLength(13)
    expect(scenarios.filter((s) => s.mode === 'sdk')).toHaveLength(5)
    for (const { name, mode, scenario } of scenarios) {
      const recording = fixture(name)
      expect(recording).toMatchObject({ agent: 'claude-code', mode, scenario })
      expect(recording.version).toMatch(/^\d+\.\d+\.\d+/)
      expect(stateWords(recording).length).toBeGreaterThan(0)
      const decoded = recording.entries.flatMap((entry) =>
        entry.from === 'osc'
          ? [...entry.raw.matchAll(/(?:title|msg)=([^:]+)/g)].map((match) =>
              Buffer.from(match[1] ?? '', 'base64').toString(),
            )
          : [],
      )
      const text = JSON.stringify([recording, ...decoded])
      expect(text).not.toMatch(/\/home\/(?!user\/)|\/Users\/|[\w.+-]+@[\w.-]+\.[a-z]+/i)
      expect(text).not.toMatch(
        /podium-status-|credential_expires_at|oauthAccount|"signature"|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i,
      )
    }
  })

  it('compares state words independently of timestamps and repeated detail reports', () => {
    const original = fixture('plain-turn')
    const replay = structuredClone(original)
    for (const entry of replay.entries) entry.at += 12345
    replay.entries.push({ at: 20000, from: 'osc', raw: 'state=done:app=claude-code:msg=b2s=' })
    expect(stateDifference(original, replay)).toBeUndefined()
    replay.entries.push({ at: 21000, from: 'osc', raw: 'state=blocked:kind=permission' })
    expect(stateDifference(original, replay)).toBe(
      `- fixture: working → done\n+ ${replay.version}: working → done → blocked (permission)`,
    )
    expect(stateWords(fixture('sdk-permission'))).toEqual([
      'running',
      'requires_action',
      'running',
      'idle',
    ])
  })

  it('caught a cancelled child without SubagentStop and child tool use after the parent stopped', () => {
    function hooks(name: string) {
      return fixture(name).entries.flatMap((e) => (e.from === 'hook' ? [e.payload] : []))
    }
    const cancelled = hooks('cancelled-subagent')
    const child = cancelled.find((h) => h.hook_event_name === 'SubagentStart')?.agent_id
    expect(child).toBeTruthy()
    expect(cancelled).toContainEqual(
      expect.objectContaining({
        hook_event_name: 'PostToolUse',
        tool_name: 'TaskStop',
        tool_input: expect.objectContaining({ task_id: child }),
      }),
    )
    expect(
      cancelled.some((h) => h.hook_event_name === 'SubagentStop' && h.agent_id === child),
    ).toBe(false)
    const events = hooks('background-subagent')
    const stop = events.findIndex((h) => h.hook_event_name === 'Stop' && !h.agent_id)
    expect(stop).toBeGreaterThanOrEqual(0)
    expect(
      events
        .slice(stop + 1)
        .some(
          (h) => h.agent_id && ['PreToolUse', 'PostToolUse'].includes(String(h.hook_event_name)),
        ),
    ).toBe(true)
  })
})
