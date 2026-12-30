import { describe, expect, it } from 'vitest'
import { testAccount, testHarnessContext } from '../../driver/testing/harness-context.js'
import { claudeCodeInstrumentation } from './instrumentation.js'

/** No account folders exist: the payloads below name everything they need. */
const NO_ACCOUNT = testAccount('claude-code', '/nonexistent-podium-home')

const base = { session_id: 'cc1', transcript_path: '/nonexistent.jsonl', cwd: '/tmp' }

/** Hook payload fixtures decode through the section, not past it (POD-4472). */
describe('claudeCodeInstrumentation.payloadCodec', () => {
  const codec = claudeCodeInstrumentation.payloadCodec

  it('reads the snake_case routing fields', () => {
    const payload = { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'go' }
    expect(codec.eventName(payload)).toBe('UserPromptSubmit')
    expect(codec.sessionId(payload)).toBe('cc1')
    expect(codec.transcriptPath(payload)).toBe('/nonexistent.jsonl')
    expect(codec.eventName(null)).toBeUndefined()
  })

  it('decodes lifecycle events with the hook channel', async () => {
    await expect(
      codec.decode({ ...base, hook_event_name: 'SessionStart' }, NO_ACCOUNT),
    ).resolves.toEqual([{ kind: 'session_started', source: 'hook', confidence: 1 }])
    await expect(
      codec.decode({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'go' }, NO_ACCOUNT),
    ).resolves.toEqual([{ kind: 'prompt_submitted', source: 'hook', confidence: 1 }])
    await expect(
      codec.decode({ ...base, hook_event_name: 'SessionEnd' }, NO_ACCOUNT),
    ).resolves.toEqual([{ kind: 'session_ended', source: 'hook', confidence: 1 }])
    await expect(codec.decode(null, NO_ACCOUNT)).resolves.toEqual([])
  })

  it('declares the loopback transport', () => {
    expect(claudeCodeInstrumentation.hookTransport).toBe('loopback-http')
  })

  it('installs per-session settings wiring that carries the endpoint', async () => {
    const installed = await claudeCodeInstrumentation.install({
      sessionId: 's1' as never,
      endpointUrl: 'http://127.0.0.1:1/hooks/s1',
      settingsDir: '/settings',
      harnessContext: testHarnessContext({ kind: 'claude-code' }),
    })
    expect(installed.args).toEqual(['--settings', '/settings/s1.json'])
    expect(installed.file?.path).toBe('/settings/s1.json')
    expect(installed.file?.contents).toContain('http://127.0.0.1:1/hooks/s1')
    expect(installed.degradedReason).toBeUndefined()
  })

  // An older Claude stops at a dialog for a hook it does not know (POD-9458).
  it.each([
    ['2.1.290', false],
    ['2.1.334 (Claude Code)', false],
    ['unknown', false],
    ['2.1.335', true],
    ['2.1.358 (Claude Code)', true],
    ['2.2.0', true],
    ['3.0.1', true],
  ])('installs the Interrupt hook only where it exists: %s', async (version, installed) => {
    const context = testHarnessContext({ kind: 'claude-code' })
    const { file } = await claudeCodeInstrumentation.install({
      sessionId: 's1' as never,
      endpointUrl: 'http://127.0.0.1:1/hooks/s1',
      settingsDir: '/settings',
      harnessContext: { ...context, installation: { ...context.installation, version } },
    })
    const { hooks } = JSON.parse(file?.contents ?? '') as { hooks: object }
    expect('Interrupt' in hooks).toBe(installed)
  })
})
