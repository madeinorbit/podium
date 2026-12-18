/**
 * THE HISTORY BACKFILL'S CALLS AS THE RELAY WIRES THEM (POD-9119): a call the service refuses is
 * logged with the machine and the session and answered `ok: false`, never swallowed; an answer
 * the link cannot carry is logged.
 */
import { asMachineId, asSessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import { chatHistoryLinkHandlers } from './link-handlers'

const MACHINE = asMachineId('history-machine')
const SESSION = asSessionId('s-refused')

function harness(history: Parameters<typeof chatHistoryLinkHandlers>[0]['history']) {
  const sent: Array<{ machineId: string; message: ControlMessage }> = []
  const warnings: Array<{ msg: string; fields: Record<string, unknown> | undefined }> = []
  const ports = chatHistoryLinkHandlers({
    history,
    toMachine: async (machineId, message) => {
      sent.push({ machineId, message })
    },
    log: { warn: (msg, fields) => warnings.push({ msg, fields }) },
  })
  return { ports, sent, warnings }
}

const refusing = (err: Error) => ({
  uploadToken: async () => {
    throw err
  },
  list: async () => {
    throw err
  },
  result: async () => {
    throw err
  },
})

describe('chatHistoryLinkHandlers', () => {
  it('logs a refused result with its session and answers the daemon ok: false', async () => {
    const err = new Error('write refused: undrained capture')
    err.name = 'UndrainedChangeCapture'
    const { ports, sent, warnings } = harness(refusing(err))

    await ports.onResult(MACHINE, {
      type: 'chatHistoryResult',
      requestId: 'r1',
      sessionId: SESSION,
      state: 'done',
    })

    expect(warnings).toEqual([
      {
        msg: 'a history backfill call was refused',
        fields: { machineId: MACHINE, what: 'result', sessionId: SESSION, state: 'done', err },
      },
    ])
    expect(sent).toEqual([
      {
        machineId: MACHINE,
        message: {
          type: 'chatHistoryResultSaved',
          requestId: 'r1',
          ok: false,
          reason:
            'the server could not answer: UndrainedChangeCapture: write refused: undrained capture',
        },
      },
    ])
  })

  it('answers a refused list and upload token ok: false too', async () => {
    const { ports, sent, warnings } = harness(refusing(new Error('x'.repeat(3000))))

    await ports.onListRequest(MACHINE, { type: 'chatHistoryListRequest', requestId: 'l1' })
    await ports.onUploadTokenRequest(MACHINE, {
      type: 'machineUploadTokenRequest',
      requestId: 't1',
    })

    expect(warnings.map((w) => w.fields?.what)).toEqual(['list', 'upload token'])
    expect(sent.map((s) => s.message)).toEqual([
      expect.objectContaining({
        type: 'chatHistoryList',
        requestId: 'l1',
        ok: false,
        sessions: [],
      }),
      expect.objectContaining({ type: 'machineUploadToken', requestId: 't1', ok: false }),
    ])
    // The reason stays inside the protocol's bound.
    for (const { message } of sent)
      expect((message as { reason: string }).reason).toHaveLength(2000)
  })

  it('sends a saved result as the service answered it', async () => {
    const { ports, sent, warnings } = harness({
      ...refusing(new Error('unused')),
      result: async (_machineId, msg) => ({
        type: 'chatHistoryResultSaved',
        requestId: msg.requestId,
        ok: true,
      }),
    })

    await ports.onResult(MACHINE, {
      type: 'chatHistoryResult',
      requestId: 'r2',
      sessionId: SESSION,
      state: 'none',
    })

    expect(warnings).toEqual([])
    expect(sent).toEqual([
      {
        machineId: MACHINE,
        message: { type: 'chatHistoryResultSaved', requestId: 'r2', ok: true },
      },
    ])
  })

  it('logs an answer the link cannot carry', async () => {
    const warnings: Array<Record<string, unknown> | undefined> = []
    const ports = chatHistoryLinkHandlers({
      history: {
        ...refusing(new Error('unused')),
        result: async (_machineId, msg) => ({
          type: 'chatHistoryResultSaved',
          requestId: msg.requestId,
          ok: true,
        }),
      },
      toMachine: async () => {
        throw new Error('link closed')
      },
      log: { warn: (_msg, fields) => warnings.push(fields) },
    })

    await ports.onResult(MACHINE, {
      type: 'chatHistoryResult',
      requestId: 'r3',
      sessionId: SESSION,
      state: 'done',
    })

    expect(warnings).toEqual([expect.objectContaining({ what: 'result', sessionId: SESSION })])
  })
})
