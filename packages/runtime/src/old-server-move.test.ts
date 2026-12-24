/**
 * THE MOVE RECORDS OF PODIUM 0.4.0 (POD-9229). `written` is the journal the published 0.4.0 left
 * on a test computer, with its identifiers shortened: one canceled move kept the updated server
 * from starting.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SERVER_TRANSFER_FORMAT_VERSION } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { forgetConfig, loadConfig, saveConfig } from './config'
import { INSTALLATION_META_KEY } from './installation-identity'
import {
  convertOldServerMove,
  finishOldPromotion,
  serveUndecidedMove,
  settleOldServerMove,
  undecidedMoveResponse,
} from './old-server-move'
import { openDatabase } from './sqlite'

const TRANSFER = '11111111-1111-4111-8111-111111111111'
const OWN = `pdm_${'a'.repeat(43)}`
const previousStateDir = process.env.PODIUM_STATE_DIR
let root = ''
let servers: Server[] = []

const journal = () => join(root, '.server-transfer', 'journal.json')
const read = () => JSON.parse(readFileSync(journal(), 'utf8'))
const snapshots = () => join(root, '.server-transfer', 'snapshots', 'operation-1')

function written(state: string, options: { newUrl?: string; copy?: 'initial' | 'final' } = {}) {
  const publicUrl = options.newUrl ?? 'http://new.example:18787'
  return {
    formatVersion: 1,
    state,
    record: {
      operationId: 'operation-1',
      phase: 'switching',
      bytesCopied: 5,
      totalBytes: 5,
      transferId: TRANSFER,
      targetMachineId: 'machine-2',
      publicUrl,
      bindHost: '0.0.0.0',
      port: 18787,
      sourceMachineId: 'machine-1',
      sourceInstanceId: 'default',
      packageDir: join(snapshots(), options.copy ?? 'final'),
      manifest: {
        formatVersion: 1,
        operationId: 'operation-1',
        transferId: TRANSFER,
        sourceInstanceId: 'default',
        sourceMachineId: 'machine-1',
        targetMachineId: 'machine-2',
        sourceFeedId: 'feed-1',
        sourceFeedEpoch: 'epoch-1',
        appVersion: '0.4.0',
        schemaVersion: '20261203084539_person-memory',
        packageBytes: 5,
        files: [{ path: 'podium.db', size: 5, sha256: 'b'.repeat(64), mode: 420 }],
        digest: 'c'.repeat(64),
      },
      idempotencyKey: TRANSFER,
      targetProof: true,
      sourceConnected: false,
      reachabilityToken: 'token-1',
      quiescedMachineIds: ['machine-3'],
      endpointCommittedMachineIds: [],
      offlineMachineIds: [],
      probe: { transferId: '22222222-2222-4222-8222-222222222222', manifestDigest: 'd'.repeat(64) },
    },
    createdAt: '2026-12-24T15:07:34.882Z',
    updatedAt: '2026-12-24T15:08:09.992Z',
  }
}

function leave(record: unknown): string {
  const raw = `${JSON.stringify(record)}\n`
  writeFileSync(journal(), raw)
  return raw
}

function ownDatabase(installationId = OWN): void {
  const db = openDatabase(join(root, 'podium.db'))
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
    INSTALLATION_META_KEY,
    JSON.stringify({ version: 1, installationId, generation: 1 }),
  )
  db.close()
}

async function serverNaming(installationId: string): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ appVersion: '0.4.0', wireVersion: 5, installationId }))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** An address where nothing listens any more. */
async function deadAddress(): Promise<string> {
  const url = await serverNaming(OWN)
  const server = servers.pop()
  await new Promise((resolve) => server?.close(resolve))
  return url
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'podium-old-move-'))
  process.env.PODIUM_STATE_DIR = root
  forgetConfig()
  mkdirSync(join(snapshots(), 'final'), { recursive: true })
  writeFileSync(join(snapshots(), 'final', 'podium.db'), 'a copy')
  saveConfig({ mode: 'all-in-one', port: 18787, publicUrl: 'http://old.example:18787' })
})

afterEach(async () => {
  for (const server of servers) await new Promise((resolve) => server.close(resolve))
  servers = []
  if (previousStateDir === undefined) delete process.env.PODIUM_STATE_DIR
  else process.env.PODIUM_STATE_DIR = previousStateDir
  forgetConfig()
  rmSync(root, { recursive: true, force: true })
})

describe('the record of a move from 0.4.0, at the first start after the update', () => {
  it('nothing on record, or a record of today, is left alone', () => {
    expect(convertOldServerMove(root)).toBeUndefined()
    const raw = leave({ ...written('committing'), formatVersion: SERVER_TRANSFER_FORMAT_VERSION })
    expect(convertOldServerMove(root)).toBeUndefined()
    expect(readFileSync(journal(), 'utf8')).toBe(raw)
  })

  it.each(['aborted', 'committed'])('%s: over, kept as it is in today’s format', (state) => {
    const before = {
      ...written(state, { copy: 'initial' }),
      ...(state === 'aborted'
        ? {
            error: { code: 'internal', message: 'server move canceled' },
            cleanup: { result: 'cleaned' },
          }
        : {}),
    }
    leave(before)
    expect(convertOldServerMove(root)).toBeUndefined()
    expect(read()).toEqual({ ...before, formatVersion: SERVER_TRANSFER_FORMAT_VERSION })
    // Once: a second start finds nothing left to do.
    const raw = readFileSync(journal(), 'utf8')
    expect(convertOldServerMove(root)).toBeUndefined()
    expect(readFileSync(journal(), 'utf8')).toBe(raw)
  })

  it.each([
    'preparing',
    'staged',
    'validated',
    'fence-pending',
    'source-fenced',
  ])('%s: the new computer was never asked to take over, so the move ends here', (state) => {
    leave(written(state))
    expect(convertOldServerMove(root)).toBeUndefined()
    const after = read()
    expect(after).toMatchObject({
      formatVersion: SERVER_TRANSFER_FORMAT_VERSION,
      state: 'aborted',
      error: { code: 'boot-recovery', message: expect.stringContaining('Nothing was moved') },
      // The new computer still holds a copy, and a machine its reports: both are released online.
      cleanup: { result: 'pending' },
      record: {
        phase: 'aborted',
        quiescedMachineIds: ['machine-3'],
        manifest: { transferId: TRANSFER, digest: 'c'.repeat(64) },
        // The name under which the cleanup of today finds the copy.
        packageDir: join(snapshots(), 'package'),
      },
    })
    expect(existsSync(join(snapshots(), 'package', 'podium.db'))).toBe(true)
    expect(existsSync(join(snapshots(), 'final'))).toBe(false)
  })

  it.each([
    'committing',
    'commit-uncertain',
  ])('%s: the new computer may be the server, so nothing is touched', (state) => {
    const raw = leave(written(state))
    expect(convertOldServerMove(root)).toEqual({
      transferId: TRANSFER,
      newUrl: 'http://new.example:18787',
      stoppedAt: '2026-12-24T15:08:09.992Z',
    })
    expect(readFileSync(journal(), 'utf8')).toBe(raw)
    expect(existsSync(join(snapshots(), 'final', 'podium.db'))).toBe(true)
  })

  it('a copy that cannot be renamed keeps no server from starting', () => {
    leave(written('source-fenced'))
    rmSync(join(snapshots(), 'final'), { recursive: true })
    expect(convertOldServerMove(root)).toBeUndefined()
    expect(read()).toMatchObject({ state: 'aborted' })
  })

  it('a record that is not one of 0.4.0 stops the start', () => {
    leave({ ...written('aborted'), state: 'something-else' })
    expect(() => convertOldServerMove(root)).toThrow()
  })
})

describe('podium move-recover after a switch that stopped halfway', () => {
  const settle = (stayHere = false) => settleOldServerMove(root, { stayHere, askTimeoutMs: 1_000 })

  it('has nothing to do without such a move', async () => {
    expect(await settle()).toBeUndefined()
    leave(written('aborted'))
    expect(await settle(true)).toBeUndefined()
  })

  it('finishes the move when the new address serves this very workspace', async () => {
    ownDatabase()
    const newUrl = await serverNaming(OWN)
    leave({ ...written('commit-uncertain', { newUrl }), error: { code: 'x', message: 'y' } })
    expect(await settle()).toMatchObject({
      outcome: 'moved',
      message: expect.stringContaining(newUrl),
    })
    expect(read()).toMatchObject({
      formatVersion: SERVER_TRANSFER_FORMAT_VERSION,
      state: 'committed',
    })
    expect(read().error).toBeUndefined()
    forgetConfig()
    expect(loadConfig()).toMatchObject({ mode: 'daemon', serverUrl: newUrl.replace('http', 'ws') })
    expect(await settle()).toBeUndefined()
  })

  it('never lets the server go on here while the new one serves', async () => {
    ownDatabase()
    const newUrl = await serverNaming(OWN)
    const raw = leave(written('committing', { newUrl }))
    expect(await settle(true)).toMatchObject({ outcome: 'refused' })
    expect(readFileSync(journal(), 'utf8')).toBe(raw)
    expect(loadConfig().mode).toBe('all-in-one')
  })

  it('finishes the move without asking when 0.4.0 had already made this computer a machine', async () => {
    const newUrl = await deadAddress()
    saveConfig({ mode: 'daemon', serverUrl: newUrl.replace('http', 'ws') })
    leave(written('committing', { newUrl }))
    expect(await settle(true)).toMatchObject({ outcome: 'refused' })
    expect(await settle()).toMatchObject({ outcome: 'moved' })
    expect(read().state).toBe('committed')
  })

  it.each([
    ['nobody answers', deadAddress],
    ['another Podium answers', () => serverNaming(`pdm_${'z'.repeat(43)}`)],
  ])('%s: it asks the person first, and stays only when told to', async (_case, address) => {
    ownDatabase()
    const raw = leave(written('committing', { newUrl: await address() }))
    const asked = await settle()
    expect(asked).toMatchObject({ outcome: 'ask' })
    expect(asked?.message).toContain('podium move-recover --stay-here')
    expect(readFileSync(journal(), 'utf8')).toBe(raw)

    expect(await settle(true)).toMatchObject({ outcome: 'stays-here' })
    expect(read()).toMatchObject({
      formatVersion: SERVER_TRANSFER_FORMAT_VERSION,
      state: 'aborted',
      cleanup: { result: 'pending' },
    })
    expect(loadConfig().mode).toBe('all-in-one')
  })

  it('does not guess when a Podium answers and this database cannot be read', async () => {
    const raw = leave(written('committing', { newUrl: await serverNaming(OWN) }))
    expect(await settle()).toMatchObject({ outcome: 'refused' })
    expect(await settle(true)).toMatchObject({ outcome: 'refused' })
    expect(readFileSync(journal(), 'utf8')).toBe(raw)
  })
})

describe('the new server of a move that 0.4.0 never acknowledged', () => {
  const stagePath = () => join(root, '.server-transfer', TRANSFER, 'state.json')
  const publicUrl = 'http://new.example:18787'
  function stage(over: Record<string, unknown> = {}) {
    mkdirSync(join(root, '.server-transfer', TRANSFER), { recursive: true })
    const value = {
      version: 1,
      transferId: TRANSFER,
      state: 'promoted',
      publicUrl,
      servingProof: {},
    }
    writeFileSync(stagePath(), JSON.stringify({ ...value, ...over }))
    saveConfig({ mode: 'server', port: 18787, publicUrl, serverUrl: 'ws://old.example:18787' })
  }

  it('stops calling the old server, once', () => {
    stage()
    expect(finishOldPromotion(root)).toBe(true)
    forgetConfig()
    expect(loadConfig()).toMatchObject({ mode: 'server', publicUrl })
    expect(loadConfig().serverUrl).toBeUndefined()
    expect(JSON.parse(readFileSync(stagePath(), 'utf8'))).toMatchObject({ acknowledged: true })
    expect(finishOldPromotion(root)).toBe(false)
  })

  it.each([
    ['one that had not proven itself', { state: 'promoting' }],
    ['one without its proof', { servingProof: undefined }],
    ['a move of today, which its source still finishes', { version: 2 }],
    ['a move to another address', { publicUrl: 'http://other.example:18787' }],
  ])('leaves %s alone', (_case, over) => {
    stage(over)
    expect(finishOldPromotion(root)).toBe(false)
    expect(loadConfig().serverUrl).toBe('ws://old.example:18787')
  })

  it('a computer that is no server has nothing to finish', () => {
    expect(finishOldPromotion(root)).toBe(false)
  })
})

describe('the address of a server that waits for its old move', () => {
  const move = {
    transferId: TRANSFER,
    newUrl: 'http://new.example:18787',
    stoppedAt: '2026-12-24T15:08:09.992Z',
  }
  const ask = (path: string, accept = '*/*') =>
    undecidedMoveResponse(
      move,
      new Request(`http://old.example${path}`, { headers: { accept } }),
      '0.4.1',
    )

  it('tells a person what happened and what to do', async () => {
    const page = ask('/workspace', 'text/html')
    expect(page.status).toBe(503)
    const text = await page.text()
    expect(text).toContain('This server is paused: a move did not finish')
    expect(text).toContain(`href="${move.newUrl}"`)
    expect(text).toContain('podium move-recover')
  })

  it('names no address it was not given as a link', async () => {
    const page = undecidedMoveResponse(
      { ...move, newUrl: 'javascript:alert("x")' },
      new Request('http://old.example/', { headers: { accept: 'text/html' } }),
      '0.4.1',
    )
    const text = await page.text()
    expect(text).not.toContain('href="javascript')
    expect(text).not.toContain('alert("x")')
  })

  it('sends a website kept by the browser away, so that the page is seen', async () => {
    const worker = ask('/sw.js')
    expect(worker.status).toBe(200)
    expect(await worker.text()).toContain('unregister')
  })

  it('is up for its supervisor, and not a server for anybody else', async () => {
    expect((await ask('/version').json()) as unknown).toEqual({
      appVersion: '0.4.1',
      waitsForMoveDecision: true,
    })
    // A machine that asks where the server is comes back later: 503 ends nothing.
    const where = ask('/live/where')
    expect(where.status).toBe(503)
    expect(await where.json()).toMatchObject({ error: 'server_not_ready' })
  })

  it('serves it over the network and gives the address back', async () => {
    const free = new URL(await deadAddress())
    const notice = serveUndecidedMove(move, {
      hostname: '127.0.0.1',
      port: Number(free.port),
      appVersion: '0.4.1',
    })
    expect(await notice.ready).toBe(true)
    expect((await fetch(`${free.origin}/trpc/issues.list`)).status).toBe(503)
    await notice.stop()
    await expect(fetch(free.origin)).rejects.toThrow()
  })
})
