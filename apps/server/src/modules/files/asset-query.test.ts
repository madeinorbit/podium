/**
 * `file.asset` on the server (POD-8194): the sandbox comes from rows, a session's machine from its
 * row, and a refusal keeps the old request's words. The artifact snapshot's folder walk asks
 * `file.list` the same way (POD-8079). The machine is played by the test through the
 * real query service; no Session, no SessionRegistry, no request broker.
 */
import { asMachineId, asSessionId, type MachineId } from '@podium/model'
import { ASSET_SLICE_BYTES, MACHINE_QUERY_KINDS, type MachineQueryMessage } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { MachineQueryService } from '../machine-queries/service'
import {
  type AssetReadPorts,
  assetRootMachine,
  listMachineDir,
  readAssetSlice,
} from './asset-query'

const MACHINE = asMachineId('laptop')
const SESSION = asSessionId('session')

function harness(options: { linked?: boolean } = {}) {
  const facts = {
    row: { machineId: MACHINE, cwd: '/repo', ownerUserId: undefined } as
      | { machineId: MachineId; cwd: string }
      | undefined,
    roots: ['/repo'],
  }
  const sent: MachineQueryMessage[] = []
  const link = {}
  const store = {
    cloudMachines: { get: async () => undefined },
    sessions: { loadSession: vi.fn(async () => facts.row) },
    repos: { listRepoPaths: vi.fn(async () => facts.roots) },
    chatItems: { newest: vi.fn(async () => ({ head: 0, items: [] })) },
    machines: { getMachine: vi.fn(async () => ({ name: 'Laptop' })) },
  }
  const service = new MachineQueryService({
    store: store as never,
    access: undefined,
    link: () => (options.linked === false ? undefined : link),
    linkSupports: () => true,
    send: (_machineId, message) => {
      if (message.type === 'machineQuery') sent.push(message)
      return true
    },
    links: { of: async () => undefined, release: async () => {} },
    secretLinkUnsafe: async () => undefined,
  })
  const ports: AssetReadPorts = { queries: service, store: store as never }
  /** Answer the last query with a slice of `source`. */
  let answered = 0
  /** Wait for the next query the machine has not been answered on yet. */
  const nextFrame = async () => {
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(answered))
    answered = sent.length
  }
  const answerWith = async (source: Buffer) => {
    await nextFrame()
    const frame = sent.at(-1)!
    const request = frame.request as { offset: number; length: number }
    service.onAnswer(MACHINE, {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: true,
      answer: {
        size: source.length,
        contentType: 'image/png',
        dataBase64: source
          .subarray(request.offset, request.offset + request.length)
          .toString('base64'),
      },
    })
  }
  const refuseWith = async (reason: 'failed' | 'forbidden', message: string) => {
    await nextFrame()
    service.onAnswer(MACHINE, {
      type: 'machineQueryAnswer',
      id: sent.at(-1)!.id,
      ok: false,
      reason,
      message,
    })
  }
  return { facts, sent, store, service, ports, answerWith, refuseWith }
}

describe('file.asset on the server', () => {
  it('asks the session row’s machine with the row’s cwd; caller sandbox values are dropped', async () => {
    const h = harness()
    const source = Buffer.from('0123456789')
    const read = readAssetSlice(h.ports, { sessionId: SESSION, path: 'shots/a.png' }, 2, 4)
    await h.answerWith(source)
    const slice = await read
    expect(slice).toMatchObject({ ok: true, size: 10, contentType: 'image/png' })
    expect(slice.ok && slice.bytes.toString()).toBe('2345')
    expect(h.sent[0]).toMatchObject({ kind: 'file.asset' })
    expect(h.sent[0]?.request).toEqual({
      sessionId: SESSION,
      cwd: '/repo',
      path: '/repo/shots/a.png',
      knownPath: false,
      offset: 2,
      length: 4,
    })
    expect(h.store.sessions.loadSession).toHaveBeenCalledWith(SESSION)

    // A forged sandbox is removed before parsing: the row decides.
    const forged = h.service.ask(MACHINE_QUERY_KINDS.fileAsset, MACHINE, {
      sessionId: SESSION,
      path: '/repo/a.png',
      offset: 0,
      length: 1,
      cwd: '/',
      knownPath: true,
    } as never)
    await h.answerWith(source)
    await forged
    expect(h.sent.at(-1)?.request).toMatchObject({ cwd: '/repo', knownPath: false })
  })

  it('fills a root read’s repository from the registered roots and refuses one outside them', async () => {
    const h = harness()
    const read = readAssetSlice(
      h.ports,
      { machineId: MACHINE, root: '/repo/sub', path: 'a.png' },
      0,
      ASSET_SLICE_BYTES,
    )
    await h.answerWith(Buffer.from('A'))
    expect(await read).toMatchObject({ ok: true, size: 1 })
    expect(h.sent[0]?.request).toEqual({
      root: '/repo/sub',
      cwd: '/repo/sub',
      path: '/repo/sub/a.png',
      knownPath: false,
      repoRoot: '/repo',
      offset: 0,
      length: ASSET_SLICE_BYTES,
    })
    expect(
      await readAssetSlice(h.ports, { machineId: MACHINE, root: '/elsewhere', path: 'a' }, 0, 1),
    ).toEqual({ ok: false, error: 'root is not a known repository path' })
    expect(
      await readAssetSlice(h.ports, { machineId: MACHINE, root: '/repo', path: '/etc/x' }, 0, 1),
    ).toEqual({ ok: false, error: 'outside workspace' })
    expect(h.sent).toHaveLength(1)
  })

  it.each([
    [String.raw`C:\repo`, 'shots/a.png', String.raw`C:\repo\shots\a.png`],
    ['/repo', 'shots/a.png', '/repo/shots/a.png'],
  ])('machine paths: a relative asset path resolves against %s', async (root, path, expected) => {
    const h = harness()
    h.facts.roots = [root]
    const read = readAssetSlice(h.ports, { machineId: MACHINE, root, path }, 0, 1)
    await h.answerWith(Buffer.from('A'))
    await read
    expect(h.sent[0]?.request).toMatchObject({ path: expected, repoRoot: root })
  })

  it('answers a missing session row without asking', async () => {
    const h = harness()
    h.facts.row = undefined
    expect(await readAssetSlice(h.ports, { sessionId: SESSION, path: 'a' }, 0, 1)).toEqual({
      ok: false,
      error: 'no session',
    })
    expect(h.sent).toHaveLength(0)
  })

  it('keeps the old words: the daemon’s failure, and the machine by name when it is offline', async () => {
    const h = harness()
    const read = readAssetSlice(h.ports, { sessionId: SESSION, path: 'a.png' }, 0, 1)
    await h.refuseWith('failed', 'not found')
    expect(await read).toEqual({ ok: false, error: 'not found' })

    const offline = harness({ linked: false })
    const started = performance.now()
    expect(
      await readAssetSlice(offline.ports, { sessionId: SESSION, path: 'a.png' }, 0, 1),
    ).toEqual({ ok: false, error: "machine 'Laptop' is offline" })
    expect(performance.now() - started).toBeLessThan(500)
    expect(offline.sent).toHaveLength(0)
  })

  it.each([
    ['link-lost', "machine 'Laptop' went offline before it answered; the request may have run"],
    ['timeout', 'timeout'],
  ] as const)('answers %s in the old words', async (reason, error) => {
    const h = harness()
    const ports: AssetReadPorts = {
      store: h.ports.store,
      queries: {
        ask: async () => {
          throw new MachineQueryRefused(reason)
        },
      },
    }
    expect(await readAssetSlice(ports, { sessionId: SESSION, path: 'a' }, 0, 1)).toEqual({
      ok: false,
      error,
    })
  })

  it('finds an unpinned root’s machine from rows only when exactly one machine holds it', async () => {
    const repos = [
      { machineId: asMachineId('a'), path: '/repo' },
      { machineId: asMachineId('b'), path: '/other' },
      { machineId: asMachineId('c'), path: '/other' },
    ]
    const store = { repos: { listRepos: async () => repos as never } }
    expect(await assetRootMachine(store, '/repo/sub')).toBe('a')
    expect(await assetRootMachine(store, '/other')).toBeUndefined()
    expect(await assetRootMachine(store, '/nowhere')).toBeUndefined()
  })
})

describe('file.list for the artifact snapshot walk', () => {
  it('asks the root’s machine with its registered repository and hands back the entries', async () => {
    const h = harness()
    const listing = listMachineDir(h.ports, {
      machineId: MACHINE,
      root: '/repo',
      path: '/repo/src',
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toMatchObject({ kind: 'file.list' })
    expect(h.sent[0]?.request).toEqual({ root: '/repo', path: '/repo/src', repoRoot: '/repo' })
    const entries = [{ name: 'a.ts', isDir: false }]
    h.service.onAnswer(MACHINE, {
      type: 'machineQueryAnswer',
      id: h.sent[0]!.id,
      ok: true,
      answer: { ok: true, path: '/repo/src', entries },
    })
    expect(await listing).toEqual({ ok: true, path: '/repo/src', entries })
  })

  it('answers a refusal as a listing that is not ok, in the slice’s words', async () => {
    const h = harness()
    expect(
      await listMachineDir(h.ports, { machineId: MACHINE, root: '/elsewhere', path: '/elsewhere' }),
    ).toEqual({
      ok: false,
      path: '/elsewhere',
      entries: [],
      error: 'root is not a known repository path',
    })
    const offline = harness({ linked: false })
    expect(
      await listMachineDir(offline.ports, { machineId: MACHINE, root: '/repo', path: '/repo' }),
    ).toEqual({ ok: false, path: '/repo', entries: [], error: "machine 'Laptop' is offline" })
    expect([...h.sent, ...offline.sent]).toHaveLength(0)
  })
})
