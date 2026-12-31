/**
 * THE MACHINE ROLE'S HISTORY ANSWERS (POD-9060): a list page of a machine's sessions whose
 * history is not handled, each with its source and join; the wait while the store copy runs; an
 * upload token; and the result it records, as a ledger commit on a store whose change capture is
 * attached (POD-9119: a bare transaction there is refused and the result rolled back).
 */
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { itemFingerprint } from '@podium/harness/driver'
import {
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { CHAT_HISTORY_NO_PAGE } from '@podium/protocol/daemon'
import { type ChatPackRow, encodeChatPack } from '@podium/runtime/chat-pack'
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { chatPackKey } from '../../store/chat-pack-file'
import { openTestStore } from '../../test-support/open-test-store'
import { recordTestWriter } from '../../test-support/record-writer'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { storeSql } from '../../test-support/store-sql'
import { CHAT_COPY_RUNTIME_ITEMS } from '../sessions/chat-copy'
import { CHAT_HISTORY_COPY_WAIT_MS, ChatHistoryService } from './service'
import { verifyMachineUploadToken } from './upload-token'

const MACHINE = asMachineId('history-machine')
const NOW = Date.UTC(2026, 11, 18, 12)
const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString()

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

async function fixture() {
  const store = await openTestStore(':memory:')
  stores.push(store)
  const files = new MemoryBlobStorage().forWorkspace(store.workspaceId as never)
  const service = new ChatHistoryService({
    store,
    files,
    now: () => NOW,
    writer: fixtureCommitWriter(),
  })
  // The store copy of older items (POD-9054) is scheduled by its migration; here it has finished.
  await store.database.jobs.cancel(store.workspaceId, CHAT_COPY_RUNTIME_ITEMS.kind, '')
  return { store, files, service }
}

async function session(
  store: SessionStore,
  id: string,
  n: number,
  fields: { status?: 'live' | 'hibernated'; machineId?: MachineId; agentKind?: string } = {},
): Promise<SessionId> {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(id),
    ownerUserId: asUserId('user-test-owner'),
    agentKind: (fields.agentKind ?? 'claude-code') as never,
    cwd: '/w',
    title: id,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'claude-session',
    resumeValue: `native-${id}`,
    status: fields.status ?? 'hibernated',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: at(n),
    finalActivityAt: at(n),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: fields.machineId ?? MACHINE,
  })
  return asSessionId(id)
}

const item = (key: string, ts?: string): TranscriptItem => ({
  id: key,
  role: 'assistant',
  text: key,
  ...(ts ? { ts } : {}),
})
/** The join's content: its fingerprint, and its time when it has one (POD-9099). */
const content = (key: string, ts?: string) => ({
  fingerprint: itemFingerprint(item(key)),
  ...(ts ? { ts } : {}),
})

describe('chat history service', () => {
  it('lists sessions newest first with their join, leaving out a running one with no item', async () => {
    const { store, files, service } = await fixture()
    const rows = await session(store, 'rows', 1)
    const packed = await session(store, 'packed', 2)
    await session(store, 'running', 3, { status: 'live' })
    const runningWithItem = await session(store, 'running-item', 4, { status: 'live' })
    await session(store, 'empty', 5)
    await storeSql(store).transaction(async () => {
      await store.chatItems.append(rows, [item('r1', at(60)), item('r2', at(61))])
      await store.chatItems.append(runningWithItem, [item('x')])
    })
    // A session packed by the pack job: its lowest item is the first of its lowest file.
    const packRows: ChatPackRow[] = [-3, -2].map((seq) => ({
      seq,
      rev: seq + 10,
      key: `p${seq}`,
      body: JSON.stringify(item(`p${seq}`)),
    }))
    const encoded = await encodeChatPack(packRows)
    const fileKey = chatPackKey(packed, -3, encoded.sha256)
    await files.put(fileKey, encoded.bytes)
    await storeSql(store).run(
      sql`INSERT INTO chat_packs (workspace_id, session_id, first_seq, last_seq, max_rev, file_key, bytes, items, sha256)
          VALUES (${store.workspaceId}, ${packed}, -3, -2, 8, ${fileKey}, ${encoded.bytes.byteLength}, 2, ${encoded.sha256})`,
    )

    const page = await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId: 'q' })
    expect(page.ok).toBe(true)
    expect(page.next).toBeUndefined()
    expect(page.sessions).toEqual([
      {
        sessionId: 'empty',
        agentKind: 'claude-code',
        cwd: '/w',
        resume: { kind: 'claude-session', value: 'native-empty' },
      },
      expect.objectContaining({
        sessionId: 'running-item',
        join: { key: 'x', seq: 1, ...content('x') },
      }),
      expect.objectContaining({
        sessionId: 'packed',
        join: { key: 'p-3', seq: -3, ...content('p-3') },
      }),
      expect.objectContaining({
        sessionId: 'rows',
        join: { key: 'r1', seq: 1, ...content('r1', at(60)) },
      }),
    ])

    // One of them by its id (POD-9520): the same facts as in the page, on both engines.
    const inPage = await store.chatHistory.candidates(MACHINE, undefined, 50)
    expect(inPage).toHaveLength(5)
    for (const candidate of inPage)
      expect(await store.chatHistory.candidate(candidate.sessionId)).toEqual(candidate)
    expect(inPage[0]).toMatchObject({ machineId: MACHINE })
  })

  it('leaves out only the sessions whose lowest pack is missing or changed, until it is back', async () => {
    const { store, files, service } = await fixture()
    const packs = new Map<string, { key: ReturnType<typeof chatPackKey>; bytes: Uint8Array }>()
    for (const [n, name] of ['good-1', 'missing', 'changed', 'good-2'].entries()) {
      const id = await session(store, name, n + 1)
      const encoded = await encodeChatPack([
        { seq: 1, rev: 1, key: `${name}-1`, body: JSON.stringify(item(`${name}-1`)) },
      ])
      const key = chatPackKey(id, 1, encoded.sha256)
      packs.set(name, { key, bytes: encoded.bytes })
      await storeSql(store).run(
        sql`INSERT INTO chat_packs (workspace_id, session_id, first_seq, last_seq, max_rev, file_key, bytes, items, sha256)
            VALUES (${store.workspaceId}, ${id}, 1, 1, 1, ${key}, ${encoded.bytes.byteLength}, 1, ${encoded.sha256})`,
      )
    }
    const put = async (name: string, from = name) =>
      await files.put(packs.get(name)!.key, packs.get(from)!.bytes)
    await put('good-1')
    await put('good-2')
    // A file that reads as a pack, but is not the one its row names.
    await put('changed', 'good-1')
    const listed = async () => {
      const page = await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId: 'q' })
      expect(page.ok).toBe(true)
      return page.sessions.map((entry) => [entry.sessionId, entry.join?.key])
    }
    expect(await listed()).toEqual([
      ['good-2', 'good-2-1'],
      ['good-1', 'good-1-1'],
    ])
    await put('missing')
    expect(await listed()).toEqual([
      ['good-2', 'good-2-1'],
      ['missing', 'missing-1'],
      ['good-1', 'good-1-1'],
    ])
  })

  it('pages 50 at a time with a cursor, and refuses a cursor it did not make', async () => {
    const { store, service } = await fixture()
    for (let n = 0; n < 51; n++) await session(store, `s-${String(n).padStart(2, '0')}`, n)
    const first = await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId: 'q' })
    expect(first.sessions).toHaveLength(50)
    expect(first.next).toBeDefined()
    const second = await service.list(MACHINE, {
      type: 'chatHistoryListRequest',
      requestId: 'q',
      ...(first.next ? { after: first.next } : {}),
    })
    expect(second.sessions.map((s) => s.sessionId)).toEqual(['s-00'])
    expect(second.next).toBeUndefined()
    const bad = await service.list(MACHINE, {
      type: 'chatHistoryListRequest',
      requestId: 'q',
      after: 'not-a-cursor',
    })
    expect(bad.ok).toBe(false)
  })

  it('while the store copy runs, answers a wait and no session', async () => {
    const { store, service } = await fixture()
    await session(store, 's', 1)
    await store.database.jobs.schedule({
      workspace: store.workspaceId,
      kind: CHAT_COPY_RUNTIME_ITEMS.kind,
      key: '',
      lane: CHAT_COPY_RUNTIME_ITEMS.lane,
      dueAt: 0,
      payloadJson: '{}',
    })
    const page = await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId: 'q' })
    expect(page).toMatchObject({ ok: true, sessions: [], waitMs: CHAT_HISTORY_COPY_WAIT_MS })
  })

  it('names no session while copies of transcripts are off, and all of them once they are on (POD-9520)', async () => {
    const { store, service } = await fixture()
    await session(store, 'old', 1)
    const list = async () =>
      (await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId: 'q' })).sessions.map(
        (s) => s.sessionId,
      )
    const mirror = async (on: boolean) =>
      await store.settings.setSettings({
        ...(await store.settings.getSettings()),
        transcripts: { mirror: on },
      })
    expect(await list()).toEqual(['old'])
    await mirror(false)
    expect(await list()).toEqual([])
    await mirror(true)
    expect(await list()).toEqual(['old'])
  })

  it('mints a token for the machine of the link, good for 15 minutes', async () => {
    const { store, service } = await fixture()
    const answer = await service.uploadToken(MACHINE, {
      type: 'machineUploadTokenRequest',
      requestId: 't',
    })
    expect(answer).toMatchObject({ ok: true, requestId: 't', expiresAt: NOW + 15 * 60_000 })
    const verified = verifyMachineUploadToken(
      await store.secrets.machineUploadTokenKey(),
      answer.token ?? '',
      store.workspaceId,
      NOW + 1,
    )
    expect(verified).toMatchObject({ ok: true, claims: { machineId: MACHINE } })
  })

  it('commits the result on a capturing store; the session record carries it and leaves the list', async () => {
    const { store, files } = await fixture()
    const s = await session(store, 's', 1)
    const later = await session(store, 'later', 2)
    const elsewhere = await session(store, 'elsewhere', 3, { machineId: asMachineId('other') })
    // From here every synced write is captured, and a commit that leaves its capture undrained is
    // refused, as on a registry store in production.
    const { writer, appended } = recordTestWriter(store, { kinds: ['session'] })
    const service = new ChatHistoryService({ store, files, now: () => NOW, writer })

    const saved = await service.result(MACHINE, {
      type: 'chatHistoryResult',
      requestId: 'r',
      sessionId: s,
      state: 'done',
    })
    expect(saved).toEqual({ type: 'chatHistoryResultSaved', requestId: 'r', ok: true })
    expect((await store.sessions.getSession(s))?.historyState).toBe('done')
    // The commit drained the row's capture into a session record change, which is what a synced
    // reader (a client's feed) receives.
    expect(appended).toEqual([
      expect.objectContaining({
        entity: 'session',
        id: s,
        op: 'upsert',
        value: expect.objectContaining({ historyState: 'done' }),
      }),
    ])
    const page = await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId: 'q' })
    expect(page.sessions.map((x) => x.sessionId)).toEqual([later])

    // Another machine's session: nothing changes and nothing is appended.
    const refused = await service.result(MACHINE, {
      type: 'chatHistoryResult',
      requestId: 'e',
      sessionId: elsewhere,
      state: 'none',
    })
    expect(refused).toEqual({ type: 'chatHistoryResultSaved', requestId: 'e', ok: true })
    expect((await store.sessions.getSession(elsewhere))?.historyState).toBeUndefined()
    expect(appended).toHaveLength(1)

    // The same write in a bare transaction is refused on this store: the capture is live.
    await expect(
      store.transact(
        async () => await store.chatHistory.setState(fixtureWriteScope(), later, MACHINE, 'none'),
      ),
    ).rejects.toThrow()
    expect((await store.sessions.getSession(later))?.historyState).toBeUndefined()
  })

  it("a machine's 'none' schedules the fill from the raw copy, when there is one (POD-9204)", async () => {
    const { store, files } = await fixture()
    const bare = await session(store, 'bare', 1)
    const copied = await session(store, 'copied', 2)
    const { resumeValue } = (await store.sessions.getSession(copied)) ?? {}
    if (!resumeValue) throw new Error('the fixture session has a conversation')
    await store.conversations.registry.ensure({
      machineId: MACHINE,
      nativeId: resumeValue,
      providerId: 'claude-code-jsonl',
      path: '/h/copied.jsonl',
      sizeBytes: 10,
    })
    await store.conversations.mirror.setMirrorCursor(MACHINE, resumeValue, 0, 10, at(3))
    const { writer } = recordTestWriter(store, { kinds: ['session'] })
    const service = new ChatHistoryService({ store, files, now: () => NOW, writer })
    const none = async (sessionId: SessionId) =>
      await service.result(MACHINE, {
        type: 'chatHistoryResult',
        requestId: 'r',
        sessionId,
        state: 'none',
      })
    const job = async () =>
      await store.database.jobs.get(store.workspaceId, 'chat.history-from-copy', '')
    await store.database.jobs.cancel(store.workspaceId, 'chat.history-from-copy')

    await none(bare)
    expect(await job()).toBeUndefined()
    await none(copied)
    const scheduled = await job()
    expect(scheduled).toMatchObject({ payloadJson: null, parkedAt: null })
    expect(scheduled?.dueAt ?? 0).toBeGreaterThan(Date.now())
    // Said again, it changes no row and schedules nothing.
    await store.database.jobs.cancel(store.workspaceId, 'chat.history-from-copy')
    await none(copied)
    expect(await job()).toBeUndefined()
  })

  it('keeps asking for a session whose history fails, says why, and takes that back (POD-9195)', async () => {
    const { store, files } = await fixture()
    const s = await session(store, 's', 1)
    const elsewhere = await session(store, 'elsewhere', 2, { machineId: asMachineId('other') })
    const { writer, appended } = recordTestWriter(store, { kinds: ['session'] })
    const service = new ChatHistoryService({ store, files, now: () => NOW, writer })
    const report = async (sessionId: SessionId, state: 'unreadable' | 'not-sent' | 'done') =>
      await service.result(MACHINE, { type: 'chatHistoryResult', requestId: 'r', sessionId, state })
    const stored = async (id: SessionId) => {
      const row = await store.sessions.getSession(id)
      return [row?.historyState, row?.historyProblem]
    }
    const listed = async () =>
      (
        await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId: 'q' })
      ).sessions.map((x) => x.sessionId)

    await report(s, 'unreadable')
    expect(await stored(s)).toEqual([undefined, 'unreadable'])
    expect(appended.at(-1)).toMatchObject({ id: s, value: { historyProblem: 'unreadable' } })
    expect(await listed()).toEqual([s])
    // The same again writes nothing.
    await report(s, 'unreadable')
    expect(appended).toHaveLength(1)
    await report(s, 'done')
    expect(await stored(s)).toEqual(['done', undefined])
    // Handled: no problem any more. Another machine's session: not this machine's to say.
    await report(s, 'not-sent')
    await report(elsewhere, 'not-sent')
    expect(await stored(s)).toEqual(['done', undefined])
    expect(await stored(elsewhere)).toEqual([undefined, undefined])
  })
})

describe('where a session’s chat stands (POD-9567)', () => {
  const ask = (service: ChatHistoryService, newestOf: SessionId, machineId = MACHINE) =>
    service.list(machineId, {
      type: 'chatHistoryListRequest',
      requestId: 'q',
      after: CHAT_HISTORY_NO_PAGE,
      newestOf,
    })

  it('names the newest stored item, for the session’s own machine only', async () => {
    const { store, service } = await fixture()
    const id = await session(store, 'stands', 1, { status: 'live' })
    const answer = { type: 'chatHistoryList', requestId: 'q', ok: true, sessions: [] }
    expect(await ask(service, id)).toEqual({ ...answer, newest: {} })
    await storeSql(store).transaction(
      async () =>
        await store.chatItems.append(id, [
          item('one', at(1)),
          { ...item('two', at(2)), cursor: 'c:2' },
        ]),
    )
    expect(await ask(service, id)).toEqual({
      ...answer,
      newest: { place: { key: 'two', cursor: 'c:2', ...content('two', at(2)) } },
    })
    expect(await ask(service, id, asMachineId('another'))).toMatchObject({ ok: false })
    expect(await ask(service, asSessionId('nobody'))).toMatchObject({ ok: false })
  })

  it('a server that does not know the question reads no page for it either', async () => {
    const { store, service } = await fixture()
    await session(store, 'listed', 1)
    // What such a server sees: the request without the field it drops.
    expect(
      await service.list(MACHINE, {
        type: 'chatHistoryListRequest',
        requestId: 'q',
        after: CHAT_HISTORY_NO_PAGE,
      }),
    ).toEqual({ type: 'chatHistoryList', requestId: 'q', ok: true, sessions: [] })
  })
})
