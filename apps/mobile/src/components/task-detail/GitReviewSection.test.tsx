import { storeStats } from '@podium/client-core/perf'
import { useClientRuntime } from '@podium/client-core/react'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import {
  asMachineId,
  type GitRepositoryWire,
  type MachineWire,
} from '@podium/model'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithMobileStore } from '../../client/test-support'

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: vi.fn(async () => {}),
}))

const { DiffLine, GitReviewSection } = await import('./GitReviewSection')

const REMOTE_HOST = asMachineId('remote-host')
const machine = {
  id: REMOTE_HOST,
  name: 'Remote host',
  hostname: 'remote-host',
  online: true,
  hostsServer: true,
  lastSeenAt: new Date().toISOString(),
  use: 'granted',
  serviceAssignment: { server: false, agentExecution: true },
  availability: { epoch: 'boot', server: false, daemon: true, supervisor: true },
  inventory: { os: 'linux', arch: 'x64', tools: [], agents: [] },
} as unknown as MachineWire
const checkout = (path: string): GitRepositoryWire =>
  ({ path, kind: 'repository', branch: 'main', machineId: REMOTE_HOST, worktrees: [] }) as GitRepositoryWire
const storeFixture = {
  machines: [machine],
  repos: [checkout('/repo'), checkout('/remote/repo')],
}

interface MachineQueryInput {
  machineId: string
  kind: string
  request: { op?: string; cwd?: string; args?: Record<string, string>; root?: string; path?: string }
}
function machineAsk(answer: (input: MachineQueryInput) => Promise<unknown>) {
  const ask = vi.fn(async (input: MachineQueryInput) => ({ ok: true, answer: await answer(input) }))
  return { ask, api: { machineQueries: { ask: { query: ask } } } }
}

afterEach(() => {
  cleanup()
  storeStats.enable(false)
})

describe('GitReviewSection accessibility', () => {
  it('uses the existing mobile owner with zero legacy derivations for status and diff reads', async () => {
    const status = vi.fn(async () => ({ ok: true, output: '## main\n M remote.ts' }))
    const diffFile = vi.fn(async () => ({ ok: true, output: '@@ -1 +1 @@\n-old\n+current' }))
    const owners = new Set<ClientRuntime>(),
      machineId = asMachineId('remote-host')
    function CaptureOwner() {
      owners.add(useClientRuntime() as ClientRuntime)
      return null
    }
    const { ask, api } = machineAsk(async ({ kind, request }) => {
      if (kind === 'git.read' && request.op === 'statusProbe') return await status()
      if (kind === 'git.read' && request.op === 'diffFile') return await diffFile()
      throw new Error(`unexpected machine query ${kind} ${JSON.stringify(request)}`)
    })
    storeStats.enable()
    storeStats.reset()
    const view = await renderWithMobileStore(
      <>
        <CaptureOwner />
        <GitReviewSection root="/remote/repo" machineId={machineId} />
      </>,
      { ...storeFixture, api },
    )
    fireEvent.click(await screen.findByLabelText('remote.ts, modified'))
    expect(await screen.findByLabelText('Added line: current')).toBeTruthy()
    await act(async () => view.setMachines([]))
    fireEvent.click(screen.getByLabelText('Refresh changed files'))
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2))
    expect(owners.size).toBe(1)
    expect(ask.mock.calls.map(([input]) => input)).toEqual([
      {
        machineId,
        kind: 'git.read',
        request: { op: 'statusProbe', cwd: '/remote/repo' },
      },
      {
        machineId,
        kind: 'git.read',
        request: { op: 'diffFile', cwd: '/remote/repo', args: { path: 'remote.ts' } },
      },
      {
        machineId,
        kind: 'git.read',
        request: { op: 'statusProbe', cwd: '/remote/repo' },
      },
    ])
    expect(
      storeStats
        .snapshot()
        .runtimes.reduce(
          (sum, row) =>
            sum + row.selectorRuns + Object.values(row.slices).reduce((n, count) => n + count, 0),
          0,
        ),
    ).toBe(0)
  })
  it('renders added and deleted rows with explicit screen-reader semantics', () => {
    render(
      <>
        <DiffLine row={{ kind: 'add', text: 'const ready = true' }} />
        <DiffLine row={{ kind: 'del', text: 'const ready = false' }} />
      </>,
    )

    const added = screen.getByLabelText('Added line: const ready = true')
    const deleted = screen.getByLabelText('Deleted line: const ready = false')
    expect(added.getAttribute('aria-label')).toBe('Added line: const ready = true')
    expect(deleted.getAttribute('aria-label')).toBe('Deleted line: const ready = false')
    expect(added).not.toBe(deleted)
  })

  it('ignores a slow diff from the status generation before Refresh', async () => {
    const status = vi.fn(async () => ({
      ok: true,
      output: '## issue/1835\n M src/a.ts',
    }))
    let resolveOld: ((value: { ok: true; output: string }) => void) | undefined
    const diffFile = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ ok: true; output: string }>((resolve) => {
            resolveOld = resolve
          }),
      )
      .mockResolvedValueOnce({ ok: true, output: '@@ -1 +1 @@\n-old\n+fresh' })
    const { api } = machineAsk(async ({ kind, request }) => {
      if (kind === 'git.read' && request.op === 'statusProbe') return await status()
      if (kind === 'git.read' && request.op === 'diffFile') return await diffFile()
      throw new Error(`unexpected machine query ${kind} ${JSON.stringify(request)}`)
    })

    await renderWithMobileStore(<GitReviewSection root="/repo" />, {
      ...storeFixture,
      api,
    })
    const file = await screen.findByLabelText('src/a.ts, modified')
    fireEvent.click(file)
    await waitFor(() => expect(diffFile).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByLabelText('Refresh changed files'))
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2))
    await act(async () => resolveOld?.({ ok: true, output: '@@ -1 +1 @@\n-old\n+stale' }))

    fireEvent.click(await screen.findByLabelText('src/a.ts, modified'))
    await waitFor(() => expect(diffFile).toHaveBeenCalledTimes(2))
    expect(await screen.findByLabelText('Added line: fresh')).toBeTruthy()
  })

  it('combines both sides of a worktree-only rename through read-only contracts', async () => {
    const diffFile = vi.fn(async () => ({
      ok: true,
      output: '@@ -1 +0,0 @@\n-old contents',
    }))
    const readFile = vi.fn(async () => ({
      ok: true,
      path: 'new.ts',
      content: 'new contents\n',
    }))
    const { ask, api } = machineAsk(async ({ kind, request }) => {
      if (kind === 'git.read' && request.op === 'statusProbe')
        return { ok: true, output: '## main\n R old.ts -> new.ts' }
      if (kind === 'git.read' && request.op === 'diffFile') return await diffFile()
      if (kind === 'file.read') return await readFile()
      throw new Error(`unexpected machine query ${kind} ${JSON.stringify(request)}`)
    })
    await renderWithMobileStore(<GitReviewSection root="/repo" />, {
      ...storeFixture,
      api,
    })

    fireEvent.click(await screen.findByLabelText('new.ts, renamed'))
    await waitFor(() => expect(diffFile).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1))
    expect(ask.mock.calls.map(([input]) => input)).toEqual(
      expect.arrayContaining([
        {
          machineId: REMOTE_HOST,
          kind: 'git.read',
          request: { op: 'statusProbe', cwd: '/repo' },
        },
        {
          machineId: REMOTE_HOST,
          kind: 'git.read',
          request: { op: 'diffFile', cwd: '/repo', args: { path: 'old.ts' } },
        },
        {
          machineId: REMOTE_HOST,
          kind: 'file.read',
          request: { root: '/repo', path: 'new.ts' },
        },
      ]),
    )
    expect(await screen.findByLabelText('Deleted line: old contents')).toBeTruthy()
    expect(await screen.findByLabelText('Added line: new contents')).toBeTruthy()
  })
})
