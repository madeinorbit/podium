import { describe, expect, it } from 'vitest'
import { parseControlMessage } from '../daemon'
import type { CodexLlmMessageWire } from './codex'
import { MACHINE_QUERY_KINDS } from './machine-queries'

/**
 * Server-side LLM over a catalog Codex login (POD-4750) is the machine query `codex.complete`
 * (POD-8028): asked by server code only, not secret, 125 s, answers up to 1 MiB. The request and
 * answer keep the old frames' fields, less `type` and `requestId`.
 */
describe('codex.complete (POD-8028)', () => {
  const kind = MACHINE_QUERY_KINDS.codexComplete
  const messages: CodexLlmMessageWire[] = [
    { role: 'system', content: 'You are an orchestrator.' },
    { role: 'user', content: 'status please' },
    {
      role: 'assistant',
      content: 'checking',
      toolCalls: [{ id: 'c1', name: 'git', arguments: '{}' }],
    },
    { role: 'tool', content: 'clean', toolCallId: 'c1', name: 'git' },
  ]

  it('is declared as the design says', () => {
    expect(kind.kind).toBe('codex.complete')
    expect(kind.askedBy).toEqual(['server'])
    expect(kind.secret).toBe(false)
    expect(kind.timeoutMs).toBe(125_000)
    expect(kind.maxAnswerBytes).toBe(1024 * 1024)
  })

  it('parses the request and both answers', () => {
    const request = {
      model: 'gpt-5.5',
      messages,
      tools: [{ name: 'git', description: 'run git', parameters: { type: 'object' } }],
      effort: 'medium' as const,
    }
    expect(kind.request.parse(request)).toEqual(request)
    const ok = { ok: true, text: 'all clean', toolCalls: [] }
    expect(kind.answer.parse(ok)).toEqual(ok)
    const failed = {
      ok: false,
      error: 'Codex is not logged in on this machine — run `codex login`.',
    }
    expect(kind.answer.parse(failed)).toEqual(failed)
  })

  it('is no frame of its own: the old request type is not a control message', () => {
    expect(() =>
      parseControlMessage(
        JSON.stringify({
          type: ['codex', 'Complete', 'Request'].join(''),
          requestId: 'cc-1',
          model: 'gpt-5.5',
          messages: [],
          tools: [],
          effort: 'low',
        }),
      ),
    ).toThrow()
  })
})
