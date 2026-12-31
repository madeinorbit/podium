/**
 * LONG TOOL OUTPUT BODIES ON THE API ROLE (POD-9059): the daemon's upload (`/machine-upload/
 * chat-body/...`) and the reader's range read (`/files/chat-body/...`). A body is stored once its
 * last part is in and its whole hash checks; the read answers from the database and the file
 * store alone, so it works with the machine off; a reader who may not read the session gets no
 * bytes, and two workspaces never see each other's bodies.
 */
import { createHash } from 'node:crypto'
import { blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asMachineId,
  asSessionId,
  asUserId,
  asWorkspaceId,
  type MachineId,
  OUTPUT_BODY_PART_BYTES,
  type SessionId,
  type WorkspaceId,
} from '@podium/model'
import {
  CHAT_BODY_BYTES_HEADER,
  CHAT_BODY_LOST_REASON_HEADER,
  CHAT_BODY_MEDIA_TYPE_HEADER,
  CHAT_BODY_PREVIEW_HEADER,
  CHAT_BODY_TOTAL_HEADER,
  chatBodyPreviewReadPath,
  chatBodyReadPath,
  chatBodyUploadPath,
} from '@podium/protocol'
import { MACHINE_UPLOAD_SHA256_HEADER } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { mintMachineUploadToken } from '../chat-history/upload-token'
import { bindFileJobStorage } from '../files/job-storage'
import { registerChatBodyReadRoute } from './read-route'
import { registerChatBodyUploadRoute } from './upload-route'

const MACHINE = asMachineId('body-machine')
const OTHER = asMachineId('body-other')
const OWNER = asUserId('user-test-owner')
const NOW = Date.UTC(2026, 11, 18, 12)
const TEXT = 'text/plain; charset=utf-8'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function workspace(blobs = new MemoryBlobStorage(), id?: WorkspaceId) {
  const store = await openTestStore(':memory:', undefined, undefined, id ? { workspace: id } : {})
  stores.push(store)
  for (const id of [MACHINE, OTHER])
    await store.machines.upsertMachine({
      id,
      name: id,
      hostname: id,
      tokenHash: `hash-${id}`,
      ownerUserId: OWNER,
      assignment: { server: false, agentExecution: true },
    })
  const files = blobs.forWorkspace(store.workspaceId as never)
  // Deferred deletion reaches the same files (a session's purge hands its bodies there).
  bindFileJobStorage(
    store.database,
    { forWorkspace: () => files },
    { runWriter: async (fn) => await fn() },
  )
  /** Bytes the read route sent, counted. */
  const read = { bytes: 0 }
  const app = new Hono()
  registerChatBodyUploadRoute(app, {
    workspaceOf: () => ({ id: store.workspaceId, store, files }),
    now: () => NOW,
  })
  registerChatBodyReadRoute(app, {
    workspaceOf: () => ({
      store,
      files,
      // The person is named by a test header; the owner may read, anyone else may not.
      mayReadSession: async (request, sessionId) =>
        request.headers.get('x-test-person') === OWNER &&
        (await store.sessions.getSession(sessionId))?.ownerUserId === OWNER,
    }),
  })
  const key = await store.secrets.machineUploadTokenKey()
  const token = (machineId: MachineId = MACHINE) =>
    mintMachineUploadToken(key, { workspaceId: store.workspaceId, machineId }, NOW).token
  const session = async (id: string, machineId: MachineId = MACHINE): Promise<SessionId> => {
    await seedSessionRow(store, fixtureWriteScope(), {
      id: asSessionId(id),
      ownerUserId: OWNER,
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
  const putPart = (
    sessionId: SessionId,
    body: Uint8Array,
    part: number,
    options: {
      token?: string
      total?: number
      partSha?: string
      hash?: string
      mediaType?: string
      preview?: string
    } = {},
  ) => {
    const offset = part * OUTPUT_BODY_PART_BYTES
    const bytes = body.subarray(offset, Math.min(body.byteLength, offset + OUTPUT_BODY_PART_BYTES))
    return app.request(
      `http://server.test${chatBodyUploadPath(sessionId, options.hash ?? sha(body), part)}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${options.token ?? token()}`,
          [MACHINE_UPLOAD_SHA256_HEADER]: options.partSha ?? sha(bytes),
          [CHAT_BODY_BYTES_HEADER]: String(options.total ?? body.byteLength),
          [CHAT_BODY_MEDIA_TYPE_HEADER]: options.mediaType ?? TEXT,
          ...(options.preview ? { [CHAT_BODY_PREVIEW_HEADER]: options.preview } : {}),
        },
        body: new Uint8Array(bytes),
      },
    )
  }
  const upload = async (
    sessionId: SessionId,
    body: Uint8Array,
    options: { mediaType?: string; preview?: string } = {},
  ) => {
    const parts = Math.max(1, Math.ceil(body.byteLength / OUTPUT_BODY_PART_BYTES))
    let last: Response | undefined
    for (let part = 0; part < parts; part++) last = await putPart(sessionId, body, part, options)
    return last
  }
  const getPreview = async (sessionId: SessionId, hash: string) => {
    const response = await app.request(
      `http://server.test${chatBodyPreviewReadPath(sessionId, hash)}`,
      { headers: { 'x-test-person': OWNER } },
    )
    return { response, bytes: new Uint8Array(await response.arrayBuffer()) }
  }
  const get = async (
    sessionId: SessionId,
    hash: string,
    range?: string,
    person: string = OWNER,
  ) => {
    const response = await app.request(`http://server.test${chatBodyReadPath(sessionId, hash)}`, {
      headers: { 'x-test-person': person, ...(range ? { range } : {}) },
    })
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (response.ok) read.bytes += bytes.byteLength
    return { response, bytes }
  }
  return { store, files, app, token, session, putPart, upload, get, getPreview, read }
}

function output(bytes: number): Uint8Array {
  const out = Buffer.alloc(bytes)
  for (let at = 0, n = 0; at < bytes; n++) at += out.write(`${n}: output line\n`, at)
  return new Uint8Array(out)
}

describe('chat body upload', () => {
  it('stores a body once its last part is in, and the same body again is a no-op', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const body = output(9 * 1024 * 1024)
    const first = await w.putPart(id, body, 0)
    expect(await first.json()).toEqual({ ok: true, state: 'part' })
    expect(await w.store.chatBodies.get(id, sha(body))).toBeUndefined()
    // A part sent again after a link break changes nothing.
    expect((await w.putPart(id, body, 0)).status).toBe(200)
    await w.putPart(id, body, 1)
    const last = await w.putPart(id, body, 2)
    expect(await last.json()).toEqual({ ok: true, state: 'stored' })
    expect(await w.store.chatBodies.get(id, sha(body))).toMatchObject({
      bytes: body.byteLength,
      parts: 3,
      mediaType: TEXT,
    })
    expect((await w.store.chatBodies.get(id, sha(body)))?.lostReason).toBeUndefined()
    const again = await w.upload(id, body)
    expect(await again?.json()).toEqual({ ok: true, state: 'stored' })
  })

  it('answers which parts it has, so a retry sends only the rest', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const body = output(9 * 1024 * 1024)
    await w.putPart(id, body, 0)
    const state = await w.app.request(`http://server.test${chatBodyUploadPath(id, sha(body))}`, {
      headers: { authorization: `Bearer ${w.token()}` },
    })
    expect(await state.json()).toEqual({ ok: true, state: 'missing', have: [0] })
  })

  it('refuses a body whose whole hash does not match, a wrong part, and another machine', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const body = output(10_000)
    const wrongHash = await w.putPart(id, body, 0, { hash: 'f'.repeat(64) })
    expect(wrongHash.status).toBe(400)
    expect((await w.putPart(id, body, 0, { partSha: '0'.repeat(64) })).status).toBe(400)
    expect((await w.putPart(id, body, 0, { token: w.token(OTHER) })).status).toBe(403)
    expect((await w.putPart(id, body, 0, { token: 'mu1.forged' })).status).toBe(401)
    expect(await w.store.chatBodies.get(id, sha(body))).toBeUndefined()
    expect(await w.store.chatBodies.get(id, 'f'.repeat(64))).toBeUndefined()
  })

  it('takes no output while copies of transcripts are off, only the report that says so (POD-9520)', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const kept = output(9000)
    await w.upload(id, kept)
    await w.store.settings.setSettings({
      ...(await w.store.settings.getSettings()),
      transcripts: { mirror: false },
    })
    const body = output(10_000)
    const url = (part?: 'lost') =>
      `http://server.test${chatBodyUploadPath(id, sha(body), part)}`
    const authorization = `Bearer ${w.token()}`
    // The daemon asks before it sends a byte, and is told here.
    const asked = await w.app.request(url(), { headers: { authorization } })
    expect(asked.status).toBe(403)
    expect(await asked.json()).toEqual({ ok: false, reason: 'copies-off' })
    expect((await w.putPart(id, body, 0)).status).toBe(403)
    expect(await w.store.chatBodies.get(id, sha(body))).toBeUndefined()
    const lost = await w.app.request(url('lost'), {
      method: 'PUT',
      headers: { authorization, 'x-podium-lost-reason': 'copies-off' },
    })
    expect(lost.status).toBe(200)
    expect((await w.get(id, sha(body))).response.status).toBe(410)
    // What was stored before stays.
    expect((await w.get(id, sha(kept))).response.status).toBe(200)
  })

  it('takes a lost report, and the read says lost', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const hash = 'a'.repeat(64)
    const lost = await w.app.request(`http://server.test${chatBodyUploadPath(id, hash, 'lost')}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${w.token()}`, [CHAT_BODY_LOST_REASON_HEADER]: 'dropped' },
    })
    expect(await lost.json()).toEqual({ ok: true, state: 'lost' })
    const { response, bytes } = await w.get(id, hash)
    expect(response.status).toBe(410)
    expect(JSON.parse(Buffer.from(bytes).toString())).toEqual({ state: 'lost', reason: 'dropped' })
  })
})

describe('chat body read', () => {
  it('says on its way, then serves the body by range with the machine off', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const body = output(5 * 1024 * 1024)
    const before = await w.get(id, sha(body))
    expect(before.response.status).toBe(404)
    expect(JSON.parse(Buffer.from(before.bytes).toString())).toEqual({ state: 'pending' })
    await w.upload(id, body)
    // Nothing here asks the machine: the read has the database and the file store only.
    const ranged = await w.get(id, sha(body), 'bytes=4194000-4194999')
    expect(ranged.response.status).toBe(206)
    expect(ranged.response.headers.get(CHAT_BODY_TOTAL_HEADER)).toBe(String(body.byteLength))
    expect(Buffer.from(ranged.bytes).equals(Buffer.from(body.subarray(4194000, 4195000)))).toBe(
      true,
    )
    const whole = await w.get(id, sha(body))
    expect(whole.response.status).toBe(200)
    expect(Buffer.from(whole.bytes).equals(Buffer.from(body))).toBe(true)
  })

  it('gives a reader without access no bytes, the same answer as no body', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const body = output(10_000)
    await w.upload(id, body)
    const refused = await w.get(id, sha(body), undefined, 'user-someone-else')
    expect(refused.response.status).toBe(404)
    expect(Buffer.from(refused.bytes).toString()).not.toContain('output line')
    expect(JSON.parse(Buffer.from(refused.bytes).toString())).not.toHaveProperty('state')
  })

  it('keeps two workspaces apart', async () => {
    const blobs = new MemoryBlobStorage()
    const a = await workspace(blobs, asWorkspaceId('ws_body_a'))
    const b = await workspace(blobs, asWorkspaceId('ws_body_b'))
    const inA = await a.session('shared-id')
    const inB = await b.session('shared-id')
    const body = output(10_000)
    await a.upload(inA, body)
    expect((await a.get(inA, sha(body))).response.status).toBe(200)
    const fromB = await b.get(inB, sha(body))
    expect(fromB.response.status).toBe(404)
    expect(JSON.parse(Buffer.from(fromB.bytes).toString())).toEqual({ state: 'pending' })
    // A token of workspace A does not upload into B.
    expect((await b.putPart(inB, body, 0, { token: a.token() })).status).toBe(401)
  })

  it('serves a 5 MB output in ranges: under 100 kB before the first screen', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const body = output(5 * 1024 * 1024)
    await w.upload(id, body)
    // The client's first read: one chunk and its look-ahead.
    const first = await w.get(id, sha(body), `bytes=0-${32 * 1024 + 4096 - 1}`)
    expect(first.response.status).toBe(206)
    expect(w.read.bytes).toBeLessThan(100_000)
  })

  it('refuses an unsatisfiable range', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const body = output(10_000)
    await w.upload(id, body)
    expect((await w.get(id, sha(body), 'bytes=20000-20010')).response.status).toBe(416)
  })
})

describe('chat bodies and session deletion', () => {
  it("the session's purge removes its body rows and their files", async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const keep = await w.session('s2')
    const body = output(9 * 1024 * 1024)
    await w.upload(id, body)
    await w.upload(keep, output(5000))
    const listed = async () => {
      const keys: string[] = []
      for await (const entry of w.files.list(blobKey('chat-bodies'))) keys.push(entry.key)
      return keys
    }
    expect((await listed()).filter((k) => k.startsWith('chat-bodies/s1/'))).toHaveLength(3)
    await w.store.sessions.purgeSession(fixtureWriteScope(), id)
    expect(await w.store.chatBodies.get(id, sha(body))).toBeUndefined()
    await vi.waitFor(async () =>
      expect((await listed()).filter((k) => k.startsWith('chat-bodies/s1/'))).toEqual([]),
    )
    expect((await listed()).filter((k) => k.startsWith('chat-bodies/s2/'))).toHaveLength(1)
    expect(await w.store.chatBodies.get(keep, sha(output(5000)))).toBeDefined()
  })
})

describe('images (POD-9064)', () => {
  const WEBP = 'image/webp'
  /** Stand-ins: the route checks hashes, sizes and media types, never pixels. */
  const preview = new Uint8Array(Buffer.from('RIFF....WEBPVP8 preview bytes'))
  const image = new Uint8Array(Buffer.alloc(300_000, 7))

  it('links the preview, and serves preview and image with the machine revoked', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    expect((await w.upload(id, preview, { mediaType: WEBP }))?.status).toBe(200)
    const last = await w.upload(id, image, { mediaType: 'image/png', preview: sha(preview) })
    expect(await last?.json()).toEqual({ ok: true, state: 'stored' })
    expect(await w.store.chatBodies.get(id, sha(image))).toMatchObject({
      mediaType: 'image/png',
      previewSha256: sha(preview),
    })
    // The machine is gone: the reads have the database and the file store only.
    await w.store.machines.revokeMachine(MACHINE)
    const shown = await w.getPreview(id, sha(image))
    expect(shown.response.status).toBe(200)
    expect(shown.response.headers.get('content-type')).toBe(WEBP)
    expect(Buffer.from(shown.bytes).equals(Buffer.from(preview))).toBe(true)
    const opened = await w.get(id, sha(image))
    expect(opened.response.status).toBe(200)
    expect(opened.response.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(opened.bytes).equals(Buffer.from(image))).toBe(true)
  })

  it('waits for a preview the image names but that is not in yet', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    const refused = await w.upload(id, image, { mediaType: 'image/png', preview: sha(preview) })
    expect(refused?.status).toBe(409)
    expect(await w.store.chatBodies.get(id, sha(image))).toBeUndefined()
    // A body that is not a preview is never linked as one.
    await w.upload(id, output(5000))
    const notPreview = await w.upload(id, image, {
      mediaType: 'image/png',
      preview: sha(output(5000)),
    })
    expect(notPreview?.status).toBe(400)
  })

  it('an image without a preview: the preview read says none', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    await w.upload(id, image, { mediaType: 'image/png' })
    const none = await w.getPreview(id, sha(image))
    expect(none.response.status).toBe(404)
    expect(JSON.parse(Buffer.from(none.bytes).toString())).toEqual({ state: 'none' })
    const pending = await w.getPreview(id, 'b'.repeat(64))
    expect(JSON.parse(Buffer.from(pending.bytes).toString())).toEqual({ state: 'pending' })
  })

  it('an image over 20 MB keeps its preview and its true size', async () => {
    const w = await workspace()
    const id = await w.session('s1')
    await w.upload(id, preview, { mediaType: WEBP })
    const hash = 'c'.repeat(64)
    const trueSize = 23_456_789
    const put = (headers: Record<string, string>) =>
      w.app.request(`http://server.test${chatBodyUploadPath(id, hash, 'preview-only')}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${w.token()}`, ...headers },
      })
    // An image the server would keep whole is not taken as preview-only.
    expect(
      (
        await put({
          [CHAT_BODY_BYTES_HEADER]: '1000',
          [CHAT_BODY_MEDIA_TYPE_HEADER]: 'image/png',
          [CHAT_BODY_PREVIEW_HEADER]: sha(preview),
        })
      ).status,
    ).toBe(400)
    const stored = await put({
      [CHAT_BODY_BYTES_HEADER]: String(trueSize),
      [CHAT_BODY_MEDIA_TYPE_HEADER]: 'image/png',
      [CHAT_BODY_PREVIEW_HEADER]: sha(preview),
    })
    expect(await stored.json()).toEqual({ ok: true, state: 'stored' })
    expect(await w.store.chatBodies.get(id, hash)).toMatchObject({
      bytes: trueSize,
      parts: 0,
      lostReason: 'too-large',
      previewSha256: sha(preview),
    })
    const full = await w.get(id, hash)
    expect(full.response.status).toBe(410)
    expect(JSON.parse(Buffer.from(full.bytes).toString())).toEqual({
      state: 'lost',
      reason: 'too-large',
    })
    const shown = await w.getPreview(id, hash)
    expect(shown.response.status).toBe(200)
    expect(Buffer.from(shown.bytes).equals(Buffer.from(preview))).toBe(true)
  })
})
