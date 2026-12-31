/**
 * THE HISTORY UPLOAD ROUTE (POD-9060): `PUT /machine-upload/history/:session/:first/:last` on the
 * api role. Every refusal stores nothing (no file, no row); a stored file answers `stored`, the
 * same file again `done`.
 */
import { randomBytes } from 'node:crypto'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import {
  CHAT_HISTORY_BELOW_HEADER,
  chatHistoryUploadPath,
  MACHINE_UPLOAD_MAX_BYTES,
  MACHINE_UPLOAD_SHA256_HEADER,
} from '@podium/protocol/daemon'
import { type ChatPackRow, chatPackSha256, encodeChatPack } from '@podium/runtime/chat-pack'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { storeSql } from '../../test-support/store-sql'
import { registerMachineUploadRoute } from './upload-route'
import { mintMachineUploadToken } from './upload-token'

const MACHINE = asMachineId('upload-machine')
const OTHER = asMachineId('upload-other')
const NOW = Date.UTC(2026, 11, 18, 12)

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

async function machine(store: SessionStore, id: MachineId): Promise<void> {
  await store.machines.upsertMachine({
    id,
    name: id,
    hostname: id,
    tokenHash: `hash-${id}`,
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
}

async function session(store: SessionStore, id: string, machineId: MachineId): Promise<SessionId> {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(id),
    ownerUserId: asUserId('user-test-owner'),
    agentKind: 'claude-code',
    cwd: '/w',
    title: id,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'hibernated',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: new Date(NOW).toISOString(),
    finalActivityAt: new Date(NOW).toISOString(),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId,
  })
  return asSessionId(id)
}

async function fixture() {
  const store = await openTestStore(':memory:')
  stores.push(store)
  await machine(store, MACHINE)
  await machine(store, OTHER)
  const files = new MemoryBlobStorage().forWorkspace(store.workspaceId as never)
  const app = new Hono()
  let now = NOW
  registerMachineUploadRoute(app, {
    workspaceOf: () => ({ id: store.workspaceId, store, files }),
    now: () => now,
  })
  const key = await store.secrets.machineUploadTokenKey()
  const token = (machineId: MachineId = MACHINE, at = NOW) =>
    mintMachineUploadToken(key, { workspaceId: store.workspaceId, machineId }, at).token
  return {
    store,
    files,
    app,
    token,
    setNow: (value: number) => {
      now = value
    },
  }
}

const item = (n: number, text = `m${n}`): TranscriptItem => ({
  id: `item-${n}`,
  cursor: `c:${n}`,
  role: 'assistant',
  text,
})

async function packOf(first: number, last: number, text?: (n: number) => string) {
  const rows: ChatPackRow[] = []
  for (let seq = first; seq <= last; seq++) {
    const entry = item(seq, text?.(seq))
    rows.push({ seq, rev: 0, key: entry.id, body: JSON.stringify(entry) })
  }
  return await encodeChatPack(rows)
}

function put(
  app: Hono,
  sessionId: string,
  pack: { bytes: Uint8Array; firstSeq: number; lastSeq: number; sha256: string },
  options: { token?: string; below?: string; sha?: string } = {},
) {
  return app.request(
    `http://server.test${chatHistoryUploadPath(asSessionId(sessionId), pack.firstSeq, pack.lastSeq)}`,
    {
      method: 'PUT',
      headers: {
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        [MACHINE_UPLOAD_SHA256_HEADER]: options.sha ?? pack.sha256,
        [CHAT_HISTORY_BELOW_HEADER]: options.below ?? 'none',
      },
      body: new Uint8Array(pack.bytes),
    },
  )
}

async function stored(store: SessionStore) {
  const rows = await storeSql(store).all<{ n: number | string }>(
    sql`SELECT COUNT(*) AS n FROM chat_packs WHERE workspace_id = ${store.workspaceId}`,
  )
  return Number(rows[0]?.n ?? 0)
}

async function fileCount(files: ReturnType<MemoryBlobStorage['forWorkspace']>): Promise<number> {
  let n = 0
  for await (const _ of files.list()) n += 1
  return n
}

describe('history upload route', () => {
  it('stores a pack once: stored, then done; the file sits under its pack key', async () => {
    const { app, store, files, token } = await fixture()
    await session(store, 's', MACHINE)
    const pack = await packOf(-9, 0)
    const first = await put(app, 's', pack, { token: token() })
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ ok: true, state: 'stored' })
    const again = await put(app, 's', pack, { token: token() })
    expect(await again.json()).toEqual({ ok: true, state: 'done' })
    expect(await stored(store)).toBe(1)
    expect(await fileCount(files)).toBe(1)
  })

  it('takes no pack while copies of transcripts are off (POD-9520)', async () => {
    const { app, store, files, token } = await fixture()
    await session(store, 's', MACHINE)
    await store.settings.setSettings({
      ...(await store.settings.getSettings()),
      transcripts: { mirror: false },
    })
    const refused = await put(app, 's', await packOf(-9, 0), { token: token() })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ ok: false, reason: 'copies-off' })
    expect(await stored(store)).toBe(0)
    expect(await fileCount(files)).toBe(0)
  })

  const refusals: [
    string,
    number,
    (f: Awaited<ReturnType<typeof fixture>>) => Promise<Response>,
  ][] = [
    [
      'an expired token',
      401,
      async ({ app, store, token, setNow }) => {
        await session(store, 's', MACHINE)
        const minted = token(MACHINE, NOW)
        setNow(NOW + 15 * 60_000 + 1)
        return await put(app, 's', await packOf(-3, 0), { token: minted })
      },
    ],
    [
      "another workspace's token",
      401,
      async ({ app, store }) => {
        await session(store, 's', MACHINE)
        const foreign = mintMachineUploadToken(
          randomBytes(32),
          { workspaceId: 'other-workspace', machineId: MACHINE },
          NOW,
        ).token
        return await put(app, 's', await packOf(-3, 0), { token: foreign })
      },
    ],
    [
      'no token',
      401,
      async ({ app, store }) => {
        await session(store, 's', MACHINE)
        return await put(app, 's', await packOf(-3, 0))
      },
    ],
    [
      'a session on another machine',
      403,
      async ({ app, store, token }) => {
        await session(store, 's', OTHER)
        return await put(app, 's', await packOf(-3, 0), { token: token() })
      },
    ],
    [
      'a revoked machine',
      403,
      async ({ app, store, token }) => {
        await session(store, 's', MACHINE)
        const minted = token()
        await store.machines.revokeMachine(MACHINE)
        return await put(app, 's', await packOf(-3, 0), { token: minted })
      },
    ],
    [
      'a body over the limit',
      413,
      async ({ app, store, token }) => {
        await session(store, 's', MACHINE)
        // Random text does not compress: the file passes 4 MiB.
        const big = await packOf(-5, 0, () => randomBytes(800 * 1024).toString('base64'))
        expect(big.bytes.byteLength).toBeGreaterThan(MACHINE_UPLOAD_MAX_BYTES)
        return await put(app, 's', big, { token: token() })
      },
    ],
    [
      'a sha256 that is not the body',
      400,
      async ({ app, store, token }) => {
        await session(store, 's', MACHINE)
        return await put(app, 's', await packOf(-3, 0), {
          token: token(),
          sha: chatPackSha256(new Uint8Array([1])),
        })
      },
    ],
    [
      'a range other than the file',
      400,
      async ({ app, store, token }) => {
        await session(store, 's', MACHINE)
        const pack = await packOf(-3, 0)
        return await put(app, 's', { ...pack, firstSeq: -4 }, { token: token() })
      },
    ],
    [
      'a range numbered below a join that moved',
      409,
      async ({ app, store, token }) => {
        await session(store, 's', MACHINE)
        await storeSql(store).transaction(
          async () => await store.chatItems.append(asSessionId('s'), [item(100)]),
        )
        // Numbered for a session with no stored item; one is stored now.
        return await put(app, 's', await packOf(-3, 0), { token: token(), below: 'none' })
      },
    ],
    [
      'a range above 0',
      400,
      async ({ app, store, token }) => {
        await session(store, 's', MACHINE)
        return await put(app, 's', await packOf(-3, 1), { token: token() })
      },
    ],
    [
      'a deleted or unknown session',
      404,
      async ({ app, token }) => await put(app, 'nobody', await packOf(-3, 0), { token: token() }),
    ],
  ]

  for (const [name, status, run] of refusals) {
    it(`refuses ${name} and stores nothing`, async () => {
      const f = await fixture()
      const response = await run(f)
      expect(response.status).toBe(status)
      expect((await response.json()) as { ok: boolean }).toMatchObject({ ok: false })
      expect(await stored(f.store)).toBe(0)
      expect(await fileCount(f.files)).toBe(0)
    })
  }
})
