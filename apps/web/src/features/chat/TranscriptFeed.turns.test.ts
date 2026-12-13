import type { SessionView } from '@podium/client-core/session-values'
import type { ChatRow } from '@podium/client-core/values'
import type { AgentError, TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { processClass, turnClass } from './ChatBlockView'
import {
  isProcessRow,
  processPosition,
  queuedDeliveryLabel,
  retractCaption,
  turnPosition,
  waitingCaption,
} from './TranscriptFeed'

// TURN STRUCTURE (POD-376). What the feed spaces tightly and what it spaces
// apart — the rule that turns thirty-one identical siblings into exchanges.

const item = (patch: Partial<TranscriptItem>): TranscriptItem =>
  ({ id: 'x', role: 'assistant', text: '', ...patch }) as TranscriptItem

const blockRow = (patch: Partial<TranscriptItem>): ChatRow => ({
  kind: 'block',
  block: { item: item(patch) },
  blockIndex: 0,
})

const toolRun = (): ChatRow => ({
  kind: 'tools',
  blocks: [{ item: item({ role: 'tool', toolName: 'Read' }) }],
  blockIndices: [0],
  title: 'Read a file',
})

describe('turnPosition', () => {
  it('binds a tool run to the prose that produced it', () => {
    const run = toolRun()
    expect(turnPosition(run)).toBe('bind')
    expect(turnPosition(blockRow({ role: 'tool', toolName: 'Bash' }))).toBe('bind')
    // The turn's own "Churned for …" divider closes the same unit.
    expect(turnPosition(blockRow({ role: 'system', systemKind: 'duration' }))).toBe('bind')
  })

  it('leaves prose, answers and the operator turn on the feed beat', () => {
    expect(turnPosition(blockRow({ role: 'assistant', text: 'narration' }))).toBeUndefined()
    expect(turnPosition(blockRow({ role: 'assistant', answer: true }))).toBeUndefined()
    expect(turnPosition(blockRow({ role: 'user', text: 'do the thing' }))).toBeUndefined()
  })

  it('keeps a question addressed to the human out of the activity band', () => {
    // It stops the turn and waits, so it is not machine activity however it is
    // shaped — including through an MCP server, on any harness.
    expect(turnPosition(blockRow({ role: 'tool', toolName: 'AskUserQuestion' }))).toBeUndefined()
    expect(
      turnPosition(blockRow({ role: 'tool', toolName: 'mcp__impeccable__interview' })),
    ).toBeUndefined()
  })
})

describe('processPosition', () => {
  it('groups public narration and tools without folding either one', () => {
    const narration = blockRow({ role: 'assistant', text: 'I am checking the parser.' })
    const tools = toolRun()

    expect(isProcessRow(narration)).toBe(true)
    expect(processPosition(narration, undefined)).toBe('start')
    expect(processPosition(tools, narration)).toBe('continue')
    expect(processClass('start')).toContain('transcript-process-start')
    expect(processClass('continue')).toBe('transcript-process-row')
  })

  it('ends the process region before answers, prompts, and human questions', () => {
    const tools = toolRun()
    expect(processPosition(blockRow({ role: 'assistant', answer: true }), tools)).toBeUndefined()
    expect(processPosition(blockRow({ role: 'user', text: 'continue' }), tools)).toBeUndefined()
    expect(
      processPosition(blockRow({ role: 'tool', toolName: 'AskUserQuestion' }), tools),
    ).toBeUndefined()
    expect(
      processPosition(blockRow({ role: 'system', systemKind: 'duration' }), tools),
    ).toBeUndefined()
  })
})

describe('turnClass', () => {
  it('maps a position to the one class that spaces it', () => {
    expect(turnClass('open')).toBe('transcript-turn-open')
    expect(turnClass('bind')).toBe('transcript-turn-bind')
    expect(turnClass(undefined)).toBeUndefined()
  })
})

describe('queuedDeliveryLabel', () => {
  const blocked = (error: AgentError): SessionView =>
    ({ agentState: { phase: 'errored', error } }) as SessionView

  it('says a quota-held message waits for an explicit resume', () => {
    const label = queuedDeliveryLabel(
      blocked({ class: 'usage_limit', retryable: false, detail: 'balance exhausted' }),
    )
    expect(label).toBe(
      'blocked · Usage limit reached: balance exhausted — Fix the provider issue, then choose “Resume the session” to send',
    )
    expect(label).not.toContain('after this turn')
  })

  it('names the login action for an auth-held message', () => {
    expect(
      queuedDeliveryLabel(
        blocked({ class: 'authentication', retryable: false, detail: 'token expired' }),
      ),
    ).toBe(
      'blocked · Provider authentication failed: token expired — Re-authenticate with the provider, then choose “I signed in, retry” to send',
    )
  })

  it('keeps the returned FIFO position in the delivery label', () => {
    expect(queuedDeliveryLabel(undefined, 2)).toBe(
      'pending · sends after this turn · queue position 2',
    )
  })
})

describe('a queued message’s caption (POD-8292)', () => {
  const studio = { machineName: 'studio' } as SessionView

  it('names the machine a withdraw waits for, and says when it could not be withdrawn', () => {
    expect(retractCaption('waiting-for-machine', studio)).toBe('withdrawing, waiting for studio')
    expect(retractCaption('failed', studio)).toBe('could not be withdrawn')
    expect(retractCaption('requested', studio)).toBe('retracting…')
    expect(retractCaption('waiting-for-machine', undefined)).toBe(
      'withdrawing, waiting for its machine',
    )
  })

  it('says why the server cannot hand a message on, and keeps the queue position', () => {
    expect(
      waitingCaption({ waitingReason: 'partition-backlog-full', queuePosition: 2 }, studio, false),
    ).toBe('pending · studio has too much waiting · queue position 2')
  })

  it('without a reason, says where the session stands as before', () => {
    expect(waitingCaption({ queuePosition: 2 }, undefined, false)).toBe(
      'pending · queue position 2',
    )
  })
})
