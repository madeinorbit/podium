// @vitest-environment happy-dom
/**
 * POD-8015 — THE ISSUE PAGE'S MACHINE COMMAND STRIP, ON AN EMPTY DEVICE.
 *
 * A worktree removal's effect record arrives with the device's first download; the strip shows
 * it in its declared words, offers Cancel while it waits, and keeps "Remove worktree" disabled
 * until it has ended. A closed issue with a worktree and no removal offers "Remove worktree".
 */
import { defineCommandStatus } from '@podium/protocol/command-status'
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { IssueViewModel } from '@/app/store'
import { mountOnEmptyDevice, putIssueWithBodies } from '@/test-support/empty-device'
import type { CollectionServer } from '../../../../../../packages/sync/src/conformance/collection-server'
import { CommandStatusStrip } from './CommandStatusStrip'

vi.mock(
  '@/app/store-worklist-pool',
  async () => (await import('@/test-support/empty-device')).emptyDevicePoolHooks,
)
vi.mock('@podium/client-core/react', async (original) =>
  (await import('@/test-support/empty-device')).emptyDeviceCoreHooks(
    await original<typeof import('@podium/client-core/react')>(),
  ),
)

/** A test kind with declared steps (POD-8017): no real kind declares steps yet. */
const INSTALL = defineCommandStatus({
  kind: 'test.install',
  title: 'Install the tool',
  running: 'Installing the tool',
  cancel: 'never',
  stages: { downloading: 'Downloading the installer', verifying: 'Checking the installed version' },
  reasons: {},
})

const ID = 'i1'
const WORKTREE = '/r/.worktrees/issue-i1'

/** The issue as the page hands it to the strip: closed, with its own worktree. */
const issue = {
  id: ID,
  stage: 'done',
  closedReason: 'completed',
  deletedAt: null,
  worktreePath: WORKTREE,
  repoPath: '/r',
} as unknown as IssueViewModel

function world(server: CollectionServer, removal: boolean): void {
  const now = new Date().toISOString()
  putIssueWithBodies(server, ID, {
    seq: 1,
    stage: 'done',
    closedReason: 'completed',
    repoPath: '/r',
    worktreePath: WORKTREE,
  })
  if (!removal) return
  server.put('effect', 'eff_free', {
    id: 'eff_free',
    kind: 'worktree.free',
    target: { kind: 'issue', id: ID },
    machineId: 'm1',
    input: { issueId: ID, worktreePath: WORKTREE },
    cancelRequested: false,
    effect: { status: 'pending' },
    createdBy: null,
    createdAt: now,
    updatedAt: now,
    revision: 1,
  })
}

function runningInstall(server: CollectionServer, stage: string): void {
  const now = new Date().toISOString()
  world(server, false)
  server.put('effect', 'eff_install', {
    id: 'eff_install',
    kind: INSTALL.kind,
    target: { kind: 'issue', id: ID },
    machineId: 'm1',
    input: {},
    cancelRequested: false,
    effect: { status: 'running', stage },
    createdBy: null,
    createdAt: now,
    updatedAt: now,
    revision: 3,
  })
}

describe('the machine command strip', () => {
  it('shows the declared text of the step a running command is at (POD-8017)', async () => {
    await mountOnEmptyDevice(<CommandStatusStrip issue={issue} />, {
      world: (server) => runningInstall(server, 'downloading'),
    })
    const strip = await screen.findByTestId('command-status-strip')
    expect(strip.textContent).toContain('Install the tool')
    expect(strip.textContent).toContain('Downloading the installer')
  })

  it('shows a step its reader does not know by its name (POD-8017)', async () => {
    await mountOnEmptyDevice(<CommandStatusStrip issue={issue} />, {
      world: (server) => runningInstall(server, 'unpacking'),
    })
    const strip = await screen.findByTestId('command-status-strip')
    expect(strip.textContent).toContain('Installing the tool (unpacking)')
  })

  it('shows a waiting removal with Cancel; Remove worktree waits for it', async () => {
    const mounted = await mountOnEmptyDevice(<CommandStatusStrip issue={issue} />, {
      world: (server) => world(server, true),
    })
    const strip = await screen.findByTestId('command-status-strip')
    expect(strip.textContent).toContain('Remove worktree')
    expect(strip.textContent).toMatch(/Waiting for|Queued on/)
    const remove = screen.getByRole('button', { name: 'Remove worktree' })
    expect((remove as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mounted.commands.cancelEffect).toHaveBeenCalledWith('eff_free')
  })

  it('offers Remove worktree on a closed issue with a worktree and asks for it', async () => {
    const mounted = await mountOnEmptyDevice(<CommandStatusStrip issue={issue} />, {
      world: (server) => world(server, false),
    })
    const remove = await screen.findByRole('button', { name: 'Remove worktree' })
    expect((remove as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(remove)
    expect(mounted.commands.removeWorktree).toHaveBeenCalledWith(ID)
  })
})
