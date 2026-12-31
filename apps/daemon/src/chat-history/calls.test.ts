import type { SessionId } from '@podium/model'
import { CHAT_HISTORY_NO_PAGE, type DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, test } from 'vitest'
import { ChatHistoryCallAborted, ChatHistoryCalls } from './calls'

function calls(problems = { accepted: true }) {
  const sent: DaemonMessage[] = []
  let n = 0
  const client = new ChatHistoryCalls({
    send: (message) => sent.push(message),
    problemsAccepted: () => problems.accepted,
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

  test('the newest item of a session is a question of its own on the list (POD-9567)', async () => {
    const { sent, client } = calls()
    const s = 's' as SessionId
    const known = client.newestOf(s)
    expect(sent).toEqual([
      {
        type: 'chatHistoryListRequest',
        requestId: 'q1',
        after: CHAT_HISTORY_NO_PAGE,
        newestOf: 's',
      },
    ])
    const list = { type: 'chatHistoryList' as const, ok: true, sessions: [] }
    client.answer({ ...list, requestId: 'q1', newest: {} })
    await expect(known).resolves.toEqual({})
    // An older server answers the list it knows, without the field.
    const older = client.newestOf(s)
    client.answer({ ...list, requestId: 'q2' })
    await expect(older).resolves.toBeUndefined()
    const refused = client.newestOf(s)
    client.answer({ ...list, requestId: 'q3', ok: false, reason: 'not here' })
    await expect(refused).rejects.toThrow('not here')
  })

  test('a problem goes only to a server that reads it; an older one gets no frame (POD-9195)', async () => {
    const server = { accepted: false }
    const { sent, client } = calls(server)
    await expect(client.problem('s' as SessionId, 'unreadable')).resolves.toBe(false)
    expect(sent).toEqual([])
    server.accepted = true
    const told = client.problem('s' as SessionId, 'unreadable')
    expect(sent).toEqual([
      { type: 'chatHistoryResult', requestId: 'q1', sessionId: 's', state: 'unreadable' },
    ])
    client.answer({ type: 'chatHistoryResultSaved', requestId: 'q1', ok: true })
    await expect(told).resolves.toBe(true)
    const refused = client.problem('s' as SessionId, 'not-sent')
    client.answer({ type: 'chatHistoryResultSaved', requestId: 'q2', ok: false, reason: 'x' })
    await expect(refused).resolves.toBe(false)
  })

  test('a problem still open when the link comes back to an older server is given up, not sent (POD-9195)', async () => {
    const server = { accepted: true }
    const { sent, client } = calls(server)
    const told = client.problem('s' as SessionId, 'unreadable')
    const list = client.list(undefined)
    sent.length = 0
    server.accepted = false
    client.linkUp()
    await expect(told).resolves.toBe(false)
    // The other open question goes on.
    expect(sent).toEqual([{ type: 'chatHistoryListRequest', requestId: 'q2' }])
    client.answer({ type: 'chatHistoryList', requestId: 'q2', ok: true, sessions: [] })
    await expect(list).resolves.toMatchObject({ ok: true })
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
