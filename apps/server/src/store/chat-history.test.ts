/**
 * A CONVERSATION'S HISTORY FROM BEFORE THE ITEM STORE (POD-9060), on the run's engine: SQLite on
 * the store lane, Postgres on `server-store-pg`.
 *
 * The list of a machine's sessions whose history is not handled, newest first, with each one's
 * lowest stored item; the range check a history upload passes before its file is written and
 * again in the commit that inserts its row; and the state the machine role records.
 */

import {
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { storeSql } from '../test-support/store-sql'
import type { ChatHistoryPack } from './chat-history'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

const MACHINE = asMachineId('history-machine')
const OTHER = asMachineId('history-other')
const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString()

async function open(): Promise<SessionStore> {
  const store = await openTestStore(':memory:')
  stores.push(store)
  return store
}

async function session(
  store: SessionStore,
  id: string,
  createdAt: string,
  machineId: MachineId = MACHINE,
  status: 'live' | 'hibernated' = 'hibernated',
): Promise<SessionId> {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(id),
    ownerUserId: asUserId('user-test-owner'),
    agentKind: 'claude-code',
    cwd: '/w',
    title: id,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'claude-session',
    resumeValue: `native-${id}`,
    status,
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt,
    finalActivityAt: createdAt,
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId,
  })
  return asSessionId(id)
}

const item = (key: string): TranscriptItem => ({
  id: key,
  cursor: `native:${key}`,
  role: 'assistant',
  text: key,
  ts: at(1),
})

async function append(store: SessionStore, sessionId: SessionId, keys: string[]): Promise<void> {
  await storeSql(store).transaction(
    async () => await store.chatItems.append(sessionId, keys.map(item)),
  )
}

/** A pack of rows the pack job wrote (`max_rev > 0`). */
async function packOfRows(
  store: SessionStore,
  sessionId: SessionId,
  first: number,
  last: number,
): Promise<void> {
  await storeSql(store).run(
    sql`INSERT INTO chat_packs (workspace_id, session_id, first_seq, last_seq, max_rev, file_key, bytes, items, sha256)
        VALUES (${store.workspaceId}, ${sessionId}, ${first}, ${last}, ${last - first + 1}, ${`chat/${sessionId}/${first}-rows`}, 10, ${last - first + 1}, 'rows')`,
  )
}

const pack = (first: number, last: number, sha = `sha-${first}`): ChatHistoryPack => ({
  firstSeq: first,
  lastSeq: last,
  sha256: sha,
  fileKey: `chat/x/${first}-${sha}`,
  bytes: 100,
  items: last - first + 1,
})

async function insert(
  store: SessionStore,
  sessionId: SessionId,
  below: number | 'none',
  entry: ChatHistoryPack,
  machineId: MachineId = MACHINE,
) {
  return await store.transact(
    async () => await store.chatHistory.insert(sessionId, machineId, below, entry),
  )
}

describe('chat history', () => {
  it('lists the machine sessions not handled, newest first, 50 at a time, with their join', async () => {
    const store = await open()
    const ids: SessionId[] = []
    for (let n = 0; n < 55; n++) ids.push(await session(store, `s-${n}`, at(n)))
    await session(store, 'elsewhere', at(100), OTHER)
    await append(store, ids[54] as SessionId, ['a', 'b'])
    await packOfRows(store, ids[53] as SessionId, 1, 40)
    await store.transact(
      async () =>
        await store.chatHistory.setState(
          fixtureWriteScope(),
          ids[52] as SessionId,
          MACHINE,
          'done',
        ),
    )

    const first = await store.chatHistory.candidates(MACHINE, undefined, 50)
    expect(first).toHaveLength(50)
    expect(first.map((c) => c.sessionId).slice(0, 3)).toEqual(['s-54', 's-53', 's-51'])
    expect(first[0]).toMatchObject({
      lowestRow: { seq: 1, key: 'a' },
      lowestPack: undefined,
      resumeValue: 'native-s-54',
    })
    expect(first[1]).toMatchObject({
      lowestRow: undefined,
      lowestPack: { firstSeq: 1, fileKey: 'chat/s-53/1-rows' },
    })
    expect(first[2]).toMatchObject({ lowestRow: undefined, lowestPack: undefined })
    const last = first.at(-1)
    if (!last) throw new Error('page')
    const second = await store.chatHistory.candidates(
      MACHINE,
      { createdAt: last.createdAt, id: last.sessionId },
      50,
    )
    expect(second.map((c) => c.sessionId)).toEqual(['s-3', 's-2', 's-1', 's-0'])
  })

  it('a history pack does not move the join; the pack of rows below the rows does', async () => {
    const store = await open()
    const s = await session(store, 's', at(0))
    await append(store, s, ['a', 'b'])
    expect(await insert(store, s, 1, pack(-9, 0))).toEqual({ kind: 'free' })
    const [listed] = await store.chatHistory.candidates(MACHINE, undefined, 50)
    expect(listed?.lowestRow).toMatchObject({ seq: 1, key: 'a' })
    // The join item itself, for the daemon's match by content (POD-9099).
    expect(JSON.parse(listed?.lowestRow?.body ?? '{}')).toMatchObject({ id: 'a' })
    expect(listed?.lowestPack).toBeUndefined()
  })

  it('stores free ranges below the join; the same file again is done', async () => {
    const store = await open()
    const s = await session(store, 's', at(0))
    await append(store, s, ['a'])
    expect(await insert(store, s, 1, pack(-2999, -2000))).toEqual({ kind: 'free' })
    expect(await insert(store, s, 1, pack(-1999, 0))).toEqual({ kind: 'free' })
    expect(await insert(store, s, 1, pack(-2999, -2000))).toEqual({ kind: 'done' })
    expect(await insert(store, s, 1, pack(-1999, 0))).toEqual({ kind: 'done' })
    const rows = await storeSql(store).all<{ first_seq: number; max_rev: number }>(
      sql`SELECT first_seq, max_rev FROM chat_packs WHERE workspace_id = ${store.workspaceId} AND session_id = ${s} ORDER BY first_seq`,
    )
    expect(rows.map((r) => [Number(r.first_seq), Number(r.max_rev)])).toEqual([
      [-2999, 0],
      [-1999, 0],
    ])
  })

  it('takes the newest file first: the join stays, a resumed upload goes on below (POD-9195)', async () => {
    const store = await open()
    const s = await session(store, 's', at(0))
    await append(store, s, ['a'])
    const join = async () =>
      (await store.chatHistory.candidates(MACHINE, undefined, 50))[0]?.lowestRow
    expect(await insert(store, s, 1, pack(-9, 0))).toEqual({ kind: 'free' })
    expect(await insert(store, s, 1, pack(-19, -10))).toEqual({ kind: 'free' })
    // Stopped here. The next pass is told the same join, and sends the same files again.
    expect(await join()).toMatchObject({ seq: 1, key: 'a' })
    expect(await insert(store, s, 1, pack(-9, 0))).toEqual({ kind: 'done' })
    expect(await insert(store, s, 1, pack(-19, -10))).toEqual({ kind: 'done' })
    // A file cut otherwise would double items: refused on either side of what is there.
    expect(await insert(store, s, 1, pack(-25, -15))).toEqual({
      kind: 'refused',
      reason: 'overlap',
    })
    expect(await insert(store, s, 1, pack(-29, -20))).toEqual({ kind: 'free' })
    // An older daemon's oldest file is there already: the files between it and the join fit.
    expect(await insert(store, s, 1, pack(-59, -50))).toEqual({ kind: 'free' })
    expect(await insert(store, s, 1, pack(-39, -30))).toEqual({ kind: 'free' })
    expect(await insert(store, s, 1, pack(-55, -40))).toEqual({
      kind: 'refused',
      reason: 'overlap',
    })
    expect(await insert(store, s, 1, pack(-49, -40))).toEqual({ kind: 'free' })
  })

  it('a done range stays done after the history is handled (a restarted daemon)', async () => {
    const store = await open()
    const s = await session(store, 's', at(0))
    expect(await insert(store, s, 'none', pack(-5, 0))).toEqual({ kind: 'free' })
    await store.transact(
      async () => await store.chatHistory.setState(fixtureWriteScope(), s, MACHINE, 'done'),
    )
    expect(await insert(store, s, 'none', pack(-5, 0))).toEqual({ kind: 'done' })
    expect(await insert(store, s, 'none', pack(-9, -6))).toEqual({
      kind: 'refused',
      reason: 'handled',
    })
  })

  it('refuses: same range other file, overlap, not below, moved join, other machine, no session', async () => {
    const store = await open()
    const s = await session(store, 's', at(0))
    await append(store, s, ['a'])
    expect(await insert(store, s, 1, pack(-9, 0))).toEqual({ kind: 'free' })
    expect(await insert(store, s, 1, pack(-9, 0, 'other'))).toEqual({
      kind: 'refused',
      reason: 'other-file',
    })
    expect(await insert(store, s, 1, pack(-12, -5))).toEqual({
      kind: 'refused',
      reason: 'overlap',
    })
    expect(await insert(store, s, 1, pack(-20, 1))).toEqual({
      kind: 'refused',
      reason: 'not-below',
    })
    // The history was numbered for a session with no stored item; one is stored now.
    expect(await insert(store, s, 'none', pack(-20, -10))).toEqual({
      kind: 'refused',
      reason: 'moved',
    })
    expect(await insert(store, s, 1, pack(-20, -10), OTHER)).toEqual({
      kind: 'refused',
      reason: 'other-machine',
    })
    expect(await insert(store, asSessionId('nobody'), 1, pack(-20, -10))).toEqual({
      kind: 'refused',
      reason: 'no-session',
    })
  })

  it('a lowest stored seq of -40 (a pack of rows) takes history from -41 down', async () => {
    const store = await open()
    const s = await session(store, 's', at(0))
    await packOfRows(store, s, -40, -1)
    expect(await insert(store, s, -40, pack(-50, -40))).toEqual({
      kind: 'refused',
      reason: 'not-below',
    })
    expect(await insert(store, s, -40, pack(-50, -41))).toEqual({ kind: 'free' })
  })

  it('records the state once, only for its machine, and the session row carries it', async () => {
    const store = await open()
    const s = await session(store, 's', at(0))
    const set = (machineId: MachineId, state: 'done' | 'none') =>
      store.transact(
        async () => await store.chatHistory.setState(fixtureWriteScope(), s, machineId, state),
      )
    expect(await set(OTHER, 'done')).toBe(false)
    expect(await set(MACHINE, 'none')).toBe(true)
    expect(await set(MACHINE, 'done')).toBe(false)
    expect((await store.sessions.getSession(s))?.historyState).toBe('none')
    expect(await store.chatHistory.candidates(MACHINE, undefined, 50)).toEqual([])
  })

  it('opens a "none" again only while nothing is stored and the conversation may be older', async () => {
    const store = await open()
    const cases = {
      switched: { opened: true, by: { nativeId: 'unknown', replaced: true } },
      older: { opened: true, by: { nativeId: 'n-old', replaced: false } },
      // The conversation this session started, whether a scan has found it yet or not.
      own: { opened: false, by: { nativeId: 'n-new', replaced: false } },
      unscanned: { opened: false, by: { nativeId: 'unknown', replaced: false } },
      stored: { opened: false, by: { nativeId: 'n-old', replaced: true } },
      handled: { opened: false, by: { nativeId: 'n-old', replaced: true } },
      elsewhere: { opened: false, by: { nativeId: 'n-old', replaced: true } },
    }
    for (const [id, createdAt] of [
      ['n-old', at(1)],
      ['n-new', at(9)],
    ])
      await storeSql(store).run(
        sql`INSERT INTO conversations (workspace_id, id, agent_kind, provider_id, created_at, machine_id)
            VALUES (${store.workspaceId}, ${id}, 'claude-code', 'claude-code-jsonl', ${createdAt}, ${MACHINE})`,
      )
    for (const [name, { opened, by }] of Object.entries(cases)) {
      const s = await session(store, name, at(5), name === 'elsewhere' ? OTHER : MACHINE)
      await store.transact(async () => {
        const state = name === 'handled' ? 'cannot-join' : 'none'
        const home = name === 'elsewhere' ? OTHER : MACHINE
        await store.chatHistory.setState(fixtureWriteScope(), s, home, state)
        if (name === 'stored') await store.chatItems.append(s, [item('x')])
      })
      const reopened = await store.transact(
        async () => await store.chatHistory.reopen(fixtureWriteScope(), s, MACHINE, by),
      )
      expect([name, reopened]).toEqual([name, opened])
      expect((await store.sessions.getSession(s))?.historyState === undefined).toBe(opened)
    }
  })
})
