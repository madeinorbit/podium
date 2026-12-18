/**
 * Every frame passes the body capture before it leaves (POD-9059): a finished item goes out at
 * once with its preview and reference, never waiting for its body; a running one only loses the
 * source, which never leaves the machine.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FullOutputCarrier, SessionId, TranscriptItem } from '@podium/model'
import { DaemonMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createChatBodyCapture } from './capture'
import { captureFrameBodies } from './frames'
import { ChatBodySpool } from './spool'

const SESSION = 'session-1' as SessionId
const envelope = {
  at: '2026-12-18T10:00:00.000Z',
  provenance: 'live',
  cursor: { segmentId: 'segment-1', components: { seq: 1 } },
  observerGeneration: 1,
  turnEpoch: 1,
} as const
const whole = Array.from({ length: 2000 }, (_, n) => `line ${n}`).join('\n')
const item = {
  id: 'r1',
  role: 'tool',
  text: '',
  toolResult: whole.slice(0, 2000),
  fullOutput: { text: whole },
} as TranscriptItem & FullOutputCarrier

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-body-frames-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('captureFrameBodies', () => {
  it('sends a finished item with its reference and the body waiting', () => {
    const spool = new ChatBodySpool(root)
    const capture = createChatBodyCapture({ spool, transcriptPathOf: () => undefined })
    const sent = captureFrameBodies(
      {
        type: 'runtimeEvent',
        deliveryId: 'd1',
        sessionId: SESSION,
        event: { t: 'item', item: { kind: 'complete', item }, ...envelope },
      } as DaemonMessage,
      capture,
    )
    const out = JSON.parse(JSON.stringify(sent))
    expect(DaemonMessage.safeParse(out).success).toBe(true)
    expect(JSON.stringify(out)).not.toContain('fullOutput')
    expect(out.event.item.item.toolExecution.output.body.bytes).toBe(Buffer.byteLength(whole))
    expect(spool.list()).toHaveLength(1)
  })

  it('takes the source off a running item without storing anything', () => {
    const spool = new ChatBodySpool(root)
    const capture = createChatBodyCapture({ spool, transcriptPathOf: () => undefined })
    const sent = captureFrameBodies(
      {
        type: 'runtimeFineEvent',
        sessionId: SESSION,
        event: { t: 'item', item: { kind: 'partial', item }, ...envelope },
      } as DaemonMessage,
      capture,
    )
    expect(JSON.stringify(sent)).not.toContain('fullOutput')
    expect(spool.list()).toEqual([])
  })
})
