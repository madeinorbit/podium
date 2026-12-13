import { asMachineId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { searchMachineFiles } from './file-search'
import type { MachineQueryApi } from './machine-queries'

describe('file search machine query', () => {
  it('asks the named machine for ranked hits and never asks for a full path index', async () => {
    const query = vi.fn(async () => ({ ok: true, answer: { paths: ['src/sample.ts'] } }))
    const api = { machineQueries: { ask: { query } } } as MachineQueryApi
    expect(
      await searchMachineFiles(api, {
        machineId: asMachineId('laptop'),
        root: '/repo',
        query: 'sample',
        limit: 6,
      }),
    ).toEqual({ paths: ['src/sample.ts'] })
    expect(query).toHaveBeenCalledExactlyOnceWith(
      {
        machineId: 'laptop',
        kind: 'file.search',
        request: { cwd: '/repo', query: 'sample', limit: 6 },
      },
      undefined,
    )
  })

  it('offers no paths for an offline or private checkout, while an invalid root keeps its error', async () => {
    const query = vi.fn()
    const api = { machineQueries: { ask: { query } } } as MachineQueryApi
    const input = { machineId: asMachineId('laptop'), root: '/repo', query: 'sample' }
    query.mockResolvedValueOnce({ ok: false, reason: 'machine-offline', message: 'offline' })
    expect(await searchMachineFiles(api, input)).toEqual({ paths: [] })
    query.mockResolvedValueOnce({ ok: false, reason: 'forbidden', message: 'checkout not found' })
    expect(await searchMachineFiles(api, input)).toEqual({ paths: [] })
    query.mockResolvedValueOnce({
      ok: false,
      reason: 'forbidden',
      message: 'root is not a known repository path',
    })
    await expect(searchMachineFiles(api, input)).rejects.toThrow(
      'root is not a known repository path',
    )
  })
})
