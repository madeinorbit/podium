/**
 * TRANSCRIPTS KEPT OFF THE SERVER (POD-9520), through the real relay: the switch reaches the
 * machines, in both directions and after an offline change; an older chat is then read from its
 * machine, page by page, and stored nowhere; a chat says when that machine cannot be asked. A
 * hosted server, and one whose environment decides, never follow the switch.
 */
import { firstAdminMemberId, type TranscriptItem } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, CAP_REPO_ROOT_CHECK, CAP_SESSION_ACCESS } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  MACHINE_SETTINGS_CAPABILITY,
  TRANSCRIPT_COPIES_SETTING_KEY,
} from '@podium/protocol/daemon'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { storeSql } from '../../test-support/store-sql'
import { localRefreshOf } from '../local-refresh'
import { CHAT_COPY_RUNTIME_ITEMS } from '../sessions/chat-copy'
import { bindTranscriptCopies, fixedTranscriptCopies, keepsTranscriptCopies } from './copies'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

const CAPS = [
  CAP_SESSION_ACCESS,
  CAP_REPO_ROOT_CHECK,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_QUERIES_V1,
  MACHINE_SETTINGS_CAPABILITY,
]
const reader = { kind: 'user' as const, id: firstAdminMemberId() }
const message = (n: number): TranscriptItem => ({ id: `m${n}`, role: 'user', text: `old ${n}` })

interface OlderAsked {
  readonly before?: number
  readonly limit: number
  readonly join?: { readonly key: string; readonly seq: number }
  readonly agentKind?: string
  readonly resume?: { readonly value: string }
}

async function world() {
  const store = await openTestStore(':memory:')
  // The copy of the event log's items is scheduled by its migration; here it has finished.
  await store.database.jobs.cancel(store.workspaceId, CHAT_COPY_RUNTIME_ITEMS.kind, '')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await localRefreshOf(store).positioned()
  const machine = store.hostMachine!.id
  const frames: ControlMessage[] = []
  const asked: OlderAsked[] = []
  /** The machine's three older messages, numbered below what the server stores. */
  let answer = (request: OlderAsked): unknown => {
    const top = (request.join?.seq ?? 1) - 1
    const rows = [0, 1, 2]
      .map((n) => ({ seq: top - 2 + n, item: message(n) }))
      .filter((row) => request.before === undefined || row.seq < request.before)
    const items = rows.slice(-request.limit)
    return { state: 'read', items, hasMore: items.length < rows.length }
  }
  const connect = async (held: unknown[] = []) => {
    await attachHostDaemon(
      reg,
      (frame) => {
        frames.push(frame)
        if (frame.type !== 'machineQuery') return
        const known = frame.kind === 'transcript.older'
        if (known) asked.push(frame.request as OlderAsked)
        void reg.gateway.routeDaemonFrame(
          machine,
          known
            ? {
                type: 'machineQueryAnswer',
                id: frame.id,
                ok: true,
                answer: answer(frame.request as OlderAsked),
              }
            : { type: 'machineQueryAnswer', id: frame.id, ok: false, reason: 'unknown-kind' },
        )
      },
      { caps: CAPS, repos: ['/r'] },
    )
    await reg.gateway.routeDaemonFrame(machine, {
      type: 'machineSettingsHeld',
      complete: true,
      settings: held,
    } as never)
  }
  await connect()
  const settings = () =>
    frames.filter(
      (frame) =>
        (frame.type === 'machineSettingSet' || frame.type === 'machineSettingDrop') &&
        frame.key === TRANSCRIPT_COPIES_SETTING_KEY,
    )
  const mirror = async (on: boolean) => {
    const current = await reg.services.settings.getSettings()
    await reg.services.settings.setSettingsFor(firstAdminMemberId(), {
      ...current,
      transcripts: { mirror: on },
    })
  }
  /** A session from before the item store: it resumed a conversation and nothing is handled. */
  const older = async () => {
    const { sessionId } = await reg.live.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/r',
      resume: { kind: 'claude-session', value: 'native-old' },
      conversationId: 'native-old' as never,
      machineId: machine,
    })
    return sessionId
  }
  const read = async (sessionId: Awaited<ReturnType<typeof older>>, anchor?: string, limit = 2) =>
    await reg.services.transcripts.read(
      { sessionId, direction: 'before', limit, ...(anchor ? { anchor } : {}) },
      reader,
      { positions: true },
    )
  return {
    store,
    reg,
    machine,
    asked,
    connect,
    settings,
    mirror,
    older,
    read,
    answers: (next: typeof answer) => {
      answer = next
    },
  }
}

describe('the switch reaches the machines', () => {
  it('off sets the machine setting, on drops it; a machine on the default hears nothing', async () => {
    const w = await world()
    expect(w.settings()).toEqual([])
    await w.mirror(false)
    await vi.waitFor(() =>
      expect(w.settings().at(-1)).toMatchObject({
        type: 'machineSettingSet',
        scopeId: w.machine,
        value: { keep: false },
      }),
    )
    await w.mirror(true)
    await vi.waitFor(() =>
      expect(w.settings().at(-1)).toMatchObject({ type: 'machineSettingDrop' }),
    )
    await w.mirror(false)
    await vi.waitFor(() => expect(w.settings()).toHaveLength(3))
    expect(w.settings().at(-1)).toMatchObject({ type: 'machineSettingSet' })
  })

  it('a machine offline during the change learns it at its next connect, both ways', async () => {
    const w = await world()
    w.reg.gateway.detachDaemon(w.machine)
    await w.mirror(false)
    await w.connect()
    await vi.waitFor(() => expect(w.settings().at(-1)).toMatchObject({ type: 'machineSettingSet' }))
    w.reg.gateway.detachDaemon(w.machine)
    await w.mirror(true)
    await w.connect([
      {
        scope: 'machine',
        scopeId: w.machine,
        key: TRANSCRIPT_COPIES_SETTING_KEY,
        revision: 1,
        actedOnRevision: 1,
        outcome: 'done',
      },
    ])
    await vi.waitFor(() =>
      expect(w.settings().at(-1)).toMatchObject({ type: 'machineSettingDrop' }),
    )
  })
})

describe('an older chat while transcripts are kept off the server', () => {
  it('opens from its machine, page by page, and nothing of it is stored', async () => {
    const w = await world()
    await w.mirror(false)
    const sessionId = await w.older()
    const newest = await w.read(sessionId)
    expect(newest).toMatchObject({
      items: [
        { id: 'm1', seq: -1, rev: 0 },
        { id: 'm2', seq: 0, rev: 0 },
      ],
      head: 's:-1',
      tail: 's:0',
      hasMore: true,
      onMachine: 'more',
      historyState: null,
    })
    expect(w.asked.at(-1)).toMatchObject({
      agentKind: 'claude-code',
      resume: { value: 'native-old' },
      limit: 2,
    })
    expect(await w.read(sessionId, newest.head)).toMatchObject({
      items: [{ id: 'm0', seq: -2 }],
      hasMore: false,
      onMachine: 'end',
    })
    for (const table of ['chat_items', 'chat_packs'])
      expect(await storeSql(w.store).all(sql`SELECT 1 FROM ${sql.identifier(table)}`)).toEqual([])
  })

  it('messages stored since come first, without asking the machine, and its own go on below', async () => {
    const w = await world()
    await w.mirror(false)
    const sessionId = await w.older()
    await storeSql(w.store).transaction(async () => {
      await w.store.chatItems.append(sessionId, [
        { id: 'new-1', role: 'user', text: 'now' },
        { id: 'new-2', role: 'assistant', text: 'yes' },
      ])
    })
    const newest = await w.read(sessionId, undefined, 50)
    expect(newest.items.map((item) => item.id)).toEqual(['new-1', 'new-2'])
    expect(newest).toMatchObject({ hasMore: true, onMachine: 'more' })
    expect(w.asked).toEqual([])
    const below = await w.read(sessionId, newest.head, 50)
    expect(below.items.map((item) => item.id)).toEqual(['m0', 'm1', 'm2'])
    expect(w.asked).toEqual([
      expect.objectContaining({
        before: 1,
        join: expect.objectContaining({ key: 'new-1', seq: 1 }),
      }),
    ])
  })

  it('says why when the machine cannot be asked or cannot read it', async () => {
    const w = await world()
    await w.mirror(false)
    const sessionId = await w.older()
    for (const state of ['lost', 'unreadable'] as const) {
      w.answers(() => ({ state, items: [], hasMore: false }))
      expect(await w.read(sessionId)).toMatchObject({ items: [], hasMore: false, onMachine: state })
    }
    w.answers(() => 'nonsense')
    expect(await w.read(sessionId)).toMatchObject({ items: [], onMachine: 'failed' })
    w.reg.gateway.detachDaemon(w.machine)
    expect(await w.read(sessionId)).toMatchObject({
      items: [],
      hasMore: false,
      onMachine: 'offline',
    })
  })

  it('with copies on, the machine is never asked', async () => {
    const w = await world()
    const sessionId = await w.older()
    const page = await w.read(sessionId)
    expect(page).toMatchObject({ items: [], hasMore: false, historyState: null })
    expect(page.onMachine).toBeUndefined()
    expect(w.asked).toEqual([])
  })
})

describe('what decides above the switch', () => {
  it('a hosted server keeps its chats whatever the environment and the switch say', async () => {
    const store = await openTestStore(':memory:')
    try {
      await store.settings.setSettings({
        ...(await store.settings.getSettings()),
        transcripts: { mirror: false },
      })
      expect(await keepsTranscriptCopies(store)).toBe(false)
      bindTranscriptCopies(
        store.database,
        fixedTranscriptCopies({ hosted: true, config: {}, env: { PODIUM_TRANSCRIPT_LAKE: 'off' } }),
      )
      expect(await keepsTranscriptCopies(store)).toBe(true)
    } finally {
      await store.close()
    }
  })

  it.each([
    [{ env: { PODIUM_TRANSCRIPT_LAKE: 'off' }, config: { transcriptLake: 'on' } }, false],
    [{ env: { PODIUM_TRANSCRIPT_LAKE: 'on' }, config: {} }, true],
    [{ env: {}, config: { transcriptLake: 'off' } }, false],
    [{ env: {}, config: {}, option: 'off' }, false],
    [{ env: {}, config: {} }, undefined],
  ] as const)('self-hosted, %j: %s', (input, fixed) => {
    expect(fixedTranscriptCopies({ hosted: false, ...input })).toBe(fixed)
  })
})
