import { MACHINE_QUERY_KINDS, MACHINE_QUERY_REASONS } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  askMachine,
  type MachineQueryApi,
  MachineQueryError,
  machineQueryReasonText,
} from './machine-queries'

const listing = { path: '/home/ada', homePath: '/home/ada', parentPath: '/home', entries: [] }

function api(query: MachineQueryApi['machineQueries']['ask']['query']): MachineQueryApi {
  return { machineQueries: { ask: { query } } }
}

describe('askMachine', () => {
  it('asks the one query and answers with the typed answer', async () => {
    const query = vi.fn(async () => ({ ok: true as const, answer: listing }))
    const answer = await askMachine(api(query), MACHINE_QUERY_KINDS.dirBrowse, 'laptop', {
      path: '/home/ada',
    })
    expect(answer).toEqual(listing)
    expect(query).toHaveBeenCalledWith(
      { machineId: 'laptop', kind: 'dir.browse', request: { path: '/home/ada' } },
      undefined,
    )
  })

  it('throws a refusal with its reason and message', async () => {
    const query = async () => ({
      ok: false as const,
      reason: 'machine-offline' as const,
      message: 'offline',
    })
    await expect(
      askMachine(api(query), MACHINE_QUERY_KINDS.dirBrowse, 'laptop', {}),
    ).rejects.toMatchObject({ reason: 'machine-offline', message: 'offline' })
  })

  it('a web request that did not reach the server is not-connected', async () => {
    const query = async () => {
      throw Object.assign(new Error('fetch failed'), { name: 'TRPCClientError', data: undefined })
    }
    await expect(
      askMachine(api(query), MACHINE_QUERY_KINDS.dirBrowse, 'laptop', {}),
    ).rejects.toMatchObject({ reason: 'not-connected' })
  })

  it('a server refusal of the request itself is thrown as it is', async () => {
    const refusal = Object.assign(new Error('signed out'), {
      name: 'TRPCClientError',
      data: { code: 'UNAUTHORIZED' },
    })
    const query = async () => {
      throw refusal
    }
    await expect(askMachine(api(query), MACHINE_QUERY_KINDS.dirBrowse, 'laptop', {})).rejects.toBe(
      refusal,
    )
  })

  it('an aborted ask is cancelled, and passes the signal on', async () => {
    const abort = new AbortController()
    const query = vi.fn(async () => {
      abort.abort()
      throw new Error('aborted')
    })
    await expect(
      askMachine(api(query), MACHINE_QUERY_KINDS.dirBrowse, 'laptop', {}, { signal: abort.signal }),
    ).rejects.toMatchObject({ reason: 'cancelled' })
    expect(query).toHaveBeenCalledWith(expect.anything(), { signal: abort.signal })
  })

  it('an answer that does not fit the kind is invalid', async () => {
    const query = async () => ({ ok: true as const, answer: { path: 3 } })
    await expect(
      askMachine(api(query), MACHINE_QUERY_KINDS.dirBrowse, 'laptop', {}),
    ).rejects.toMatchObject({ reason: 'invalid' })
  })
})

describe('machineQueryReasonText', () => {
  it('has a sentence for every reason but cancelled', () => {
    for (const reason of [...MACHINE_QUERY_REASONS, 'not-connected' as const]) {
      const text = machineQueryReasonText(new MachineQueryError(reason, ''), 'laptop')
      if (reason === 'cancelled') expect(text).toBeUndefined()
      else expect(text, reason).toMatch(/\S/)
    }
  })

  it('names the machine', () => {
    expect(machineQueryReasonText(new MachineQueryError('machine-offline', ''), 'laptop')).toBe(
      'laptop is offline. Start Podium on it and try again.',
    )
    expect(machineQueryReasonText(new MachineQueryError('timeout', ''), 'laptop')).toBe(
      'laptop did not answer in time.',
    )
  })

  it("shows the machine's own message for failed", () => {
    expect(
      machineQueryReasonText(new MachineQueryError('failed', 'No such folder'), 'laptop'),
    ).toBe('No such folder')
  })

  it("takes the kind's sentence for an answer too large", () => {
    expect(
      machineQueryReasonText(new MachineQueryError('result-too-large', ''), 'laptop', {
        tooLarge: 'The folder has too many entries.',
      }),
    ).toBe('The folder has too many entries.')
  })
})

describe('small member queries offline', () => {
  it.each([
    [MACHINE_QUERY_KINDS.githubStatus, {}],
    [MACHINE_QUERY_KINDS.githubList, {}],
    [MACHINE_QUERY_KINDS.hostMemoryBreakdown, {}],
    [MACHINE_QUERY_KINDS.harnessHomeInfo, { harness: 'codex' }],
    [MACHINE_QUERY_KINDS.harnessChanges, { harness: 'codex' }],
  ] as const)('%s rejects machine-offline without retrying', async (kind, request) => {
    const query = vi.fn(async () => ({
      ok: false as const,
      reason: 'machine-offline' as const,
      message: 'offline',
    }))
    const started = Date.now()
    await expect(askMachine(api(query), kind, 'laptop', request)).rejects.toMatchObject({
      reason: 'machine-offline',
    })
    expect(Date.now() - started).toBeLessThan(200)
    expect(query).toHaveBeenCalledTimes(1)
  })
})
