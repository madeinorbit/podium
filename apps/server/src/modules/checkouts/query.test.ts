import { asMachineId, asUserId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K, type MachineQueryMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memoryBreakdownRoots } from '../hosts/registry'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { MachineQueryService } from '../machine-queries/service'
import { scanCheckouts } from './query'

const MACHINE = asMachineId('checkout-machine')
const answer = {
  repositories: [{ path: '/repo', kind: 'repository' as const, worktrees: [{ path: '/feature' }] }],
  diagnostics: [],
}

function harness(workspaceId = 'workspace-one') {
  const link = {}
  const state = { linked: true, host: true }
  const sent: ControlMessage[] = []
  const service = new MachineQueryService({
    store: {
      machines: {
        getMachine: async () => ({
          id: MACHINE,
          name: 'Checkout machine',
          serviceAssignment: { agentExecution: state.host },
          revokedAt: null,
        }),
      },
    } as never,
    link: (id) => (id === MACHINE && state.linked ? link : undefined),
    linkSupports: () => true,
    links: { of: async () => undefined, release: async () => {} },
    send: (_id, frame) => {
      sent.push(frame)
      return true
    },
    secretLinkUnsafe: async () => undefined,
    relay: {
      holder: workspaceId,
      workspaceId,
      pipe: {
        call: async () => {
          throw new Error('no relay expected')
        },
        privateTo: () => true,
      },
    },
  })
  const query = async () => {
    await vi.waitFor(() => expect(sent.some((frame) => frame.type === 'machineQuery')).toBe(true))
    return sent.find((frame): frame is MachineQueryMessage => frame.type === 'machineQuery')!
  }
  return { service, state, sent, link, query }
}

afterEach(() => vi.useRealTimers())

describe('checkout.scan', () => {
  it('asks once and returns the unchanged repository and diagnostic shape', async () => {
    const h = harness()
    const pending = scanCheckouts(h.service, MACHINE, {
      roots: ['/repo'],
      includeHome: false,
      maxDepth: 0,
    })
    const query = await h.query()
    expect(query).toMatchObject({
      kind: 'checkout.scan',
      timeoutMs: 10_000,
      request: { roots: ['/repo'], includeHome: false, maxDepth: 0 },
    })
    h.service.onAnswer(MACHINE, { type: 'machineQueryAnswer', id: query.id, ok: true, answer })
    await expect(pending).resolves.toEqual(answer)
    expect(h.service.inFlight).toBe(0)
  })

  it('returns offline immediately without a frame or later delivery', async () => {
    const h = harness()
    h.state.linked = false
    await expect(scanCheckouts(h.service, MACHINE, { roots: ['/repo'] })).resolves.toMatchObject({
      reason: 'machine-offline',
    })
    h.state.linked = true
    expect(h.sent).toEqual([])
    expect(h.service.inFlight).toBe(0)
  })

  it('times out at ten seconds, cancels and ignores a late scan', async () => {
    vi.useFakeTimers()
    const h = harness()
    const pending = scanCheckouts(h.service, MACHINE, { roots: ['/repo'] })
    await vi.advanceTimersByTimeAsync(0)
    const query = h.sent.find(
      (frame): frame is MachineQueryMessage => frame.type === 'machineQuery',
    )!
    expect(query.timeoutMs).toBe(10_000)
    await vi.advanceTimersByTimeAsync(10_001)
    await expect(pending).resolves.toEqual({ reason: 'timeout', message: 'repos scan timed out' })
    expect(h.sent).toContainEqual({ type: 'machineQueryCancel', id: query.id })
    h.service.onAnswer(MACHINE, { type: 'machineQueryAnswer', id: query.id, ok: true, answer })
    expect(h.service.inFlight).toBe(0)
  })

  it('returns a lost link as a value', async () => {
    const h = harness()
    const pending = scanCheckouts(h.service, MACHINE, { roots: ['/repo'] })
    await h.query()
    h.state.linked = false
    h.service.linkEnded(MACHINE, h.link)
    await expect(pending).resolves.toMatchObject({ reason: 'link-lost' })
  })

  it('checks structural hosting for server code and refuses member requests', async () => {
    const h = harness()
    h.state.host = false
    await expect(scanCheckouts(h.service, MACHINE, { roots: [] })).resolves.toMatchObject({
      reason: 'forbidden',
    })
    h.state.host = true
    await expect(
      h.service.ask(K.checkoutScan, MACHINE, { roots: [] }, { member: asUserId('member') }),
    ).rejects.toMatchObject({ reason: 'forbidden' })
    expect(h.sent).toEqual([])
  })

  it('never sends a workspace-one scan through workspace-two links in the same process', async () => {
    const one = harness('workspace-one')
    const two = harness('workspace-two')
    one.state.linked = false
    await expect(
      scanCheckouts(one.service, MACHINE, { roots: ['/workspace-one'] }),
    ).resolves.toMatchObject({ reason: 'machine-offline' })
    expect(
      await two.service.answerRelayed(
        {
          workspaceId: 'workspace-one',
          machineId: MACHINE,
          kind: 'checkout.scan',
          request: { roots: ['/workspace-one'] },
          timeoutMs: 10_000,
        },
        new AbortController().signal,
      ),
    ).toEqual({ held: false })
    expect(one.sent).toEqual([])
    expect(two.sent).toEqual([])
  })

  it.each([
    'machine-offline',
    'timeout',
    'link-lost',
  ] as const)('uses registered memory roots when the scan is %s', async (reason) => {
    const roots = await memoryBreakdownRoots({
      repos: { list: async () => ['/repo'] } as never,
      machines: { defaultMachine: async () => MACHINE },
      machineQueries: {
        ask: async () => {
          throw new MachineQueryRefused(reason)
        },
      } as never,
    })
    expect(roots).toEqual(['/repo'])
  })
})
