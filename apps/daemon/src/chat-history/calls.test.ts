import type { SessionId } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, test } from 'vitest'
import { ChatHistoryCallAborted, ChatHistoryCalls } from './calls'

function calls() {
  const sent: DaemonMessage[] = []
  let n = 0
  const client = new ChatHistoryCalls({
    send: (message) => sent.push(message),
    newId: () => `q${++n}`,
  })
  return { sent, client }
}

describe('history backfill calls', () => {
  test('each answer goes to the call that asked, by id and type', async () => {
    const { sent, client } = calls()
    const list = client.list('cursor')
    const result = client.result('s' as SessionId, 'done')
    expect(sent).toEqual([
      { type: 'chatHistoryListRequest', requestId: 'q1', after: 'cursor' },
      { type: 'chatHistoryResult', requestId: 'q2', sessionId: 's', state: 'done' },
    ])
    // An answer of the wrong type for an id is dropped.
    client.answer({ type: 'chatHistoryResultSaved', requestId: 'q1', ok: true })
    client.answer({ type: 'chatHistoryResultSaved', requestId: 'q2', ok: true })
    client.answer({ type: 'chatHistoryList', requestId: 'q1', ok: true, sessions: [] })
    await expect(list).resolves.toMatchObject({ requestId: 'q1', sessions: [] })
    await expect(result).resolves.toMatchObject({ requestId: 'q2', ok: true })
  })

  test('an open call is asked again on a new link; an answered one is not', async () => {
    const { sent, client } = calls()
    const token = client.uploadToken()
    const list = client.list(undefined)
    client.answer({ type: 'chatHistoryList', requestId: 'q2', ok: true, sessions: [] })
    await list
    sent.length = 0
    client.linkUp()
    expect(sent).toEqual([{ type: 'machineUploadTokenRequest', requestId: 'q1' }])
    client.answer({
      type: 'machineUploadToken',
      requestId: 'q1',
      ok: true,
      token: 't',
      expiresAt: 1,
    })
    await expect(token).resolves.toMatchObject({ token: 't' })
  })

  test('an aborted call is given up and not asked again', async () => {
    const { sent, client } = calls()
    const stop = new AbortController()
    const list = client.list(undefined, stop.signal)
    stop.abort()
    await expect(list).rejects.toBeInstanceOf(ChatHistoryCallAborted)
    sent.length = 0
    client.linkUp()
    expect(sent).toEqual([])
  })
})
