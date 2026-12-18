/**
 * A LIVE DIAL'S CONNECT TOKEN IS CHECKED BEFORE ANYTHING ELSE (POD-9106; design POD-9105
 * sections 4 and 11, acceptance 5): a dial without a token, with an expired one, with one for
 * another slot and with one for another workspace is refused `401 connect_token_invalid` before
 * its workspace is bound or loaded, and runs no statement.
 */
import { createHash } from 'node:crypto'
import { asMachineId, firstAdminMemberId } from '@podium/model'
import { CONNECT_TOKEN_INVALID } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ConnectGate,
  createConnectGate,
  mintConnectToken,
} from '../../live-directory/connect-token'
import type { SessionStore } from '../../store'
import { probeStatements, type StatementProbeHolder } from '../../store/executor/statement-probe'
import { openTestStore } from '../../test-support/open-test-store'
import { bindToRegistry, registryHosts } from '../../test-support/ws-binding'
import { SessionRegistry } from '../relay'
import { attachWebSockets, type WsHandle } from './ws-server'

type SocketData = WsHandle['websocket']['data']

const KEYS = { current: 'k'.repeat(48) }
const MACHINE = asMachineId('token-machine')
let store: SessionStore | undefined
let registry: SessionRegistry | undefined
let handle: WsHandle | undefined

afterEach(async () => {
  await handle?.close()
  await registry?.dispose()
  await store?.close()
  handle = registry = store = undefined
  vi.restoreAllMocks()
})

async function start(gate: (workspaceId: string) => ConnectGate) {
  store = await openTestStore(':memory:')
  await store.machines.enrollMachine({
    id: MACHINE,
    name: 'box',
    hostname: 'box',
    tokenHash: createHash('sha256').update('token').digest('hex'),
    ownerUserId: firstAdminMemberId(),
    podiumManaged: true,
    assignment: { server: false, agentExecution: true },
    assignmentEvidence: { version: 1, source: 'test', requestId: 'connect-token-test' },
  })
  registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    installationId: 'token-installation',
  })
  const hosts = registryHosts(registry)
  const liveAcquire = vi.spyOn(hosts.live, 'acquire')
  const dataAcquire = vi.spyOn(hosts.data, 'acquire')
  const bind = vi.fn(bindToRegistry(registry))
  const workspaceId = store.workspaceId
  handle = attachWebSockets(
    hosts,
    { bindWorkspace: bind },
    {
      mode: 'hosted',
      installationId: 'token-installation',
      timers: { setInterval: () => 0, clearInterval: () => {} },
      connectGate: gate(workspaceId),
    },
  )
  const statements: string[] = []
  probeStatements(store as unknown as StatementProbeHolder, (observation) => {
    statements.push(String((observation as { sql?: unknown }).sql ?? 'statement'))
  })
  const ws = handle
  const upgrade = vi.fn(() => true)
  const dial = (path: string) =>
    ws.handleRequest(
      new Request(`https://podium.example${path}`, { headers: { upgrade: 'websocket' } }),
      { port: 0, stop() {}, upgrade, requestIP: () => ({ address: '192.0.2.1' }) } as never,
    )
  return { dial, workspaceId, bind, liveAcquire, dataAcquire, statements, upgrade }
}

const required = (now: () => number) => (_workspaceId: string) =>
  createConnectGate({ keys: KEYS, slot: 'm1', edition: 'hosted', now })

describe('the connect token of a live dial (acceptance 5)', () => {
  const NOW = 1_800_000_000_000
  const token = (
    workspaceId: string,
    over: { slot?: string; use?: 'client' | 'daemon' | 'machine'; at?: number } = {},
  ) =>
    mintConnectToken(
      KEYS,
      {
        workspaceId,
        slot: over.slot ?? 'm1',
        principal: { kind: 'machine', id: MACHINE },
        use: over.use ?? 'daemon',
      },
      over.at ?? NOW,
    ).token

  type Use = 'client' | 'daemon' | 'machine'
  const USES = ['daemon', 'machine', 'client'] as const
  const other = (use: Use): Use => (use === 'client' ? 'daemon' : 'client')
  it.each([
    ['no token', (_id: string, _use: Use) => ''],
    ['an expired token', (id: string, use: Use) => `&t=${token(id, { use, at: NOW - 61_000 })}`],
    ['a token for another slot', (id: string, use: Use) => `&t=${token(id, { use, slot: 'm2' })}`],
    [
      'a token for another workspace',
      (_id: string, use: Use) => `&t=${token('ws_other', { use })}`,
    ],
    ['a token for another use', (id: string, use: Use) => `&t=${token(id, { use: other(use) })}`],
    ['a forged token', (id: string, use: Use) => `&t=${token(id, { use }).slice(0, -2)}xx`],
  ])('refuses a dial with %s before any binding, load or statement', async (name, query) => {
    const { dial, workspaceId, bind, liveAcquire, dataAcquire, statements, upgrade } = await start(
      required(() => NOW),
    )
    // A `/client` socket without a token is told to reload instead (tested below).
    const uses = name === 'no token' ? (['daemon', 'machine'] as const) : USES
    for (const use of uses) {
      const response = await dial(`/${use}?workspace=${workspaceId}${query(workspaceId, use)}`)
      expect(response).toBeInstanceOf(Response)
      expect(response?.status).toBe(401)
      expect(await response?.json()).toMatchObject({ error: CONNECT_TOKEN_INVALID })
    }
    expect(bind).not.toHaveBeenCalled()
    expect(dataAcquire).not.toHaveBeenCalled()
    expect(liveAcquire).not.toHaveBeenCalled()
    expect(upgrade).not.toHaveBeenCalled()
    expect(statements).toEqual([])
  })

  it('lets a dial with a valid token on to its binding', async () => {
    const { dial, workspaceId, bind } = await start(required(() => NOW))
    const response = await dial(`/daemon?workspace=${workspaceId}&t=${token(workspaceId)}`)
    expect(response?.status).not.toBe(401)
    expect(bind).toHaveBeenCalledTimes(1)
  })

  it('a client app from before the directory is told to reload on an open socket, with no lookup', async () => {
    const { dial, workspaceId, bind, dataAcquire, liveAcquire, statements, upgrade } = await start(
      required(() => NOW),
    )
    const response = await dial(`/client?workspace=${workspaceId}`)
    expect(response).toBeUndefined()
    expect(upgrade).toHaveBeenCalledTimes(1)
    const data = (upgrade.mock.calls[0] as unknown as [Request, { data: SocketData }])[1].data
    expect(data.outdated).toMatchObject({
      type: 'peerHelloRejected',
      reason: 'unsupported-version',
    })
    expect(bind).not.toHaveBeenCalled()
    expect(dataAcquire).not.toHaveBeenCalled()
    expect(liveAcquire).not.toHaveBeenCalled()
    expect(statements).toEqual([])
  })

  it('outside a socket upgrade the same dial answers 426 client_update_required', () => {
    const gate = required(() => NOW)('ws_x')
    const answer = gate.check(
      new Request('https://podium.example/client?workspace=ws_x'),
      '/client',
    )
    expect(answer?.status).toBe(426)
    const bad = gate.check(
      new Request(
        `https://podium.example/client?workspace=ws_x&t=${token('ws_x', { use: 'client', slot: 'm9' })}`,
      ),
      '/client',
    )
    expect(bad?.status).toBe(401)
  })
})
