import { asMachineId, asSessionId, asUserId, type TranscriptItem } from '@podium/model'
import { MACHINE_QUERY_KINDS, type MachineQueryMessage } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { MachineQueryService } from '../machine-queries/service'
import './machine-queries'

const MACHINE = asMachineId('laptop')
const MEMBER = asUserId('member')
const SESSION = asSessionId('session')
const K = MACHINE_QUERY_KINDS

/** An API query has stored facts and a transport port, never a Session or SessionRegistry. */
function harness() {
  const row = { machineId: MACHINE, cwd: '/repo', ownerUserId: MEMBER }
  const facts = {
    row: row as typeof row | undefined,
    roots: ['/repo'],
    use: true,
    connected: true,
    rejection: undefined as string | undefined,
    // The session's stored items (`chat_items`, POD-9054), in seq order.
    items: [] as TranscriptItem[],
  }
  const sent: MachineQueryMessage[] = []
  const link = {}
  const cloudMachine = vi.fn(async () => undefined)
  const loadSession = vi.fn(async () => facts.row)
  const listRepoPaths = vi.fn(async () => facts.roots)
  const newest = vi.fn(async (_sessionId: unknown, limit: number) => ({
    head: facts.items.length,
    items: facts.items
      .slice(-limit)
      .map((item, index) => ({ seq: index + 1, rev: index + 1, key: item.id, item })),
  }))
  const service = new MachineQueryService({
    store: {
      cloudMachines: { get: cloudMachine },
      sessions: { loadSession },
      repos: { listRepoPaths },
      chatItems: { newest },
    } as never,
    access: {
      machines: {
        capabilityRejection: async () => facts.rejection,
        machineName: async () => 'laptop',
      } as never,
      mayUseMachine: async () => facts.use,
    },
    link: () => (facts.connected ? link : undefined),
    linkSupports: () => true,
    send: (_machineId, message) => {
      if (message.type === 'machineQuery') sent.push(message)
      return true
    },
    // No process holds the machine's link: no row of `machine_links` (POD-8030).
    links: { of: async () => undefined, release: async () => {} },
    secretLinkUnsafe: async () => undefined,
  })
  async function answer(pending: Promise<unknown>) {
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0))
    const frame = sent.at(-1)!
    service.onAnswer(MACHINE, {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: true,
      answer:
        frame.kind === 'file.read'
          ? { ok: true, path: '/repo/a', content: 'read' }
          : { ok: true, path: '/repo', entries: [] },
    })
    return await pending
  }
  const ask = (request: unknown) =>
    service.ask(K.fileRead, MACHINE, request as never, { member: MEMBER })
  return {
    facts,
    service,
    sent,
    ask,
    answer,
    loadSession,
    cloudMachine,
    listRepoPaths,
    newest,
  }
}

describe('file query access and server fields', () => {
  it('reads an allowed session path with server-owned cwd and knownPath', async () => {
    const f = harness()
    await f.answer(
      f.ask({ sessionId: SESSION, path: '/repo/a', cwd: '/', knownPath: true, repoRoot: '/' }),
    )
    expect(f.sent[0]?.request).toEqual({
      sessionId: SESSION,
      path: '/repo/a',
      cwd: '/repo',
      knownPath: false,
    })
  })

  it('refuses an outside path despite forged fields, without asking the machine', async () => {
    const f = harness()
    await expect(
      f.ask({ sessionId: SESSION, path: '/private/a', cwd: '/private', knownPath: true }),
    ).rejects.toMatchObject({ reason: 'forbidden', message: 'outside workspace' })
    expect(f.sent).toEqual([])
    expect(f.service.inFlight).toBe(0)
  })

  it('uses the stored transcript exception: a path a stored tool item names is known', async () => {
    const f = harness()
    f.facts.items = [{ id: 'tool', role: 'tool', text: '', toolPaths: ['/private/a'] }]
    await f.answer(f.ask({ sessionId: SESSION, path: '/private/a', knownPath: false }))
    expect(f.sent[0]?.request).toMatchObject({ cwd: '/repo', knownPath: true })
    // The same window the event-log reader had: the newest 12,000 items.
    expect(f.newest).toHaveBeenCalledWith(SESSION, 12_000)
    // A path no stored item names stays outside.
    f.sent.length = 0
    await expect(
      f.ask({ sessionId: SESSION, path: '/private/b', knownPath: true }),
    ).rejects.toMatchObject({ reason: 'forbidden' })
    expect(f.sent).toEqual([])
  })

  it('keeps a path known after a transcript reset: the store keeps every finished item (POD-9054)', async () => {
    // The event-log reader cut at the newest reset, so a reset without the tool item made its
    // path unknown. The store keeps the item (a reset adds keys and removes none), and readers no
    // longer cut at a reset: the path the session referenced stays readable.
    const f = harness()
    f.facts.items = [
      { id: 'tool', role: 'tool', text: '', toolPaths: ['/private/a'] },
      { id: 'after-reset', role: 'assistant', text: 'later' },
    ]
    await f.answer(f.ask({ sessionId: SESSION, path: '/private/a', knownPath: false }))
    expect(f.sent[0]?.request).toMatchObject({ cwd: '/repo', knownPath: true })
  })

  it.each([
    'missing',
    'owner',
    'machine',
  ] as const)('refuses a session with the wrong %s before reading its transcript', async (failure) => {
    const f = harness()
    if (failure === 'missing') f.facts.row = undefined
    else if (failure === 'owner') f.facts.row!.ownerUserId = asUserId('someone-else')
    else f.facts.row!.machineId = asMachineId('another-machine')
    await expect(f.ask({ sessionId: SESSION, path: '/repo/a' })).rejects.toMatchObject({
      reason: 'forbidden',
      message: 'session not found',
    })
    expect(f.newest).not.toHaveBeenCalled()
    expect(f.sent).toEqual([])
  })

  it('checks machine use before revealing roots, and refuses an unknown root', async () => {
    const f = harness()
    f.facts.use = false
    await expect(f.ask({ root: '/repo', path: '/repo/a' })).rejects.toMatchObject({
      reason: 'forbidden',
      message: 'checkout not found',
    })
    expect(f.listRepoPaths).not.toHaveBeenCalled()
    expect(f.cloudMachine).not.toHaveBeenCalled()
    f.facts.use = true
    await expect(
      f.ask({ root: '/unknown', path: '/unknown/a', repoRoot: '/' }),
    ).rejects.toMatchObject({ reason: 'forbidden', message: 'root is not a known repository path' })
    expect(f.sent).toEqual([])
  })

  it('lists an allowed folder with its registered repository; refuses a sibling', async () => {
    const f = harness()
    await f.answer(
      f.service.ask(K.fileList, MACHINE, { root: '/repo', repoRoot: '/' }, { member: MEMBER }),
    )
    expect(f.sent[0]?.request).toEqual({ root: '/repo', path: '/repo', repoRoot: '/repo' })
    f.sent.length = 0
    await expect(
      f.service.ask(
        K.fileList,
        MACHINE,
        { root: '/repo', path: '/repo-other' },
        { member: MEMBER },
      ),
    ).rejects.toMatchObject({ reason: 'forbidden' })
    expect(f.sent).toEqual([])
  })

  it('refuses a machine without file capability, but leaves offline to the mechanism', async () => {
    const f = harness()
    f.facts.rejection = 'no-daemon'
    await expect(f.ask({ root: '/repo', path: 'a' })).rejects.toMatchObject({
      reason: 'forbidden',
      message: expect.stringContaining('runs no Podium daemon'),
    })
    f.facts.rejection = 'offline'
    f.facts.connected = false
    await expect(f.ask({ root: '/repo', path: 'a' })).rejects.toMatchObject({
      reason: 'machine-offline',
    })
    expect(f.sent).toEqual([])
  })

  it('drops an oversized answer and forgets the query, keeping no body', async () => {
    const f = harness()
    const pending = f.ask({ root: '/repo', path: 'a' })
    await vi.waitFor(() => expect(f.sent).toHaveLength(1))
    f.service.onAnswer(MACHINE, {
      type: 'machineQueryAnswer',
      id: f.sent[0]!.id,
      ok: true,
      answer: { ok: true, path: '/repo/a', content: 'x'.repeat(K.fileRead.maxAnswerBytes) },
    })
    await expect(pending).rejects.toMatchObject({ reason: 'result-too-large' })
    expect(f.service.inFlight).toBe(0)
  })
})
