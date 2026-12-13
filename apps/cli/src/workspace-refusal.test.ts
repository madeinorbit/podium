import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WORKSPACE_CONNECTION_LIMIT_COPY,
  WORKSPACE_MOVED_COPY,
} from '@podium/client-core/workspace-close'
import { afterEach, expect, it, vi } from 'vitest'
import { issueCliMain } from './issue-cli'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each([
  [429, 'workspace_connection_limit', WORKSPACE_CONNECTION_LIMIT_COPY, 1],
  [503, 'workspace_moved', WORKSPACE_MOVED_COPY, 1],
  [503, 'workspace_held_elsewhere', WORKSPACE_MOVED_COPY, 1],
  [
    403,
    'workspace_suspended',
    'This workspace is suspended. Payment is overdue. Check the invoice.',
    51,
  ],
  [410, 'workspace_deleted', 'This workspace was deleted.', 41],
] as const)('prints HTTP %s %s and exits non-zero', async (status, reason, copy, code) => {
  const root = mkdtempSync(join(tmpdir(), 'podium-workspace-refusal-'))
  const originalExitCode = process.exitCode
  vi.stubEnv('PODIUM_STATE_DIR', root)
  vi.stubEnv('PODIUM_NO_RELAY', '1')
  vi.stubEnv('PODIUM_SESSION_TOKEN', '')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        { error: reason, reason: 'billing', message: 'Check the invoice.' },
        { status },
      ),
    ),
  )
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    process.exitCode = 0
    await issueCliMain(
      status === 403 || status === 410 ? ['list'] : ['list', '--repoPath', '/workspace'],
    )
    expect(stderr).toHaveBeenLastCalledWith(`podium issue: ${copy}`)
    expect(process.exitCode).toBe(code)
    expect(fetch).toHaveBeenCalledOnce()
  } finally {
    process.exitCode = originalExitCode
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps a plan limit action-scoped with the ordinary failure exit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'podium-plan-refusal-'))
  const originalExitCode = process.exitCode
  vi.stubEnv('PODIUM_STATE_DIR', root)
  vi.stubEnv('PODIUM_NO_RELAY', '1')
  vi.stubEnv('PODIUM_SESSION_TOKEN', '')
  const planLimit = { code: 'plan_limit_reached', limit: 'members', allowed: 2, current: 2 }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.endsWith('/auth/admin/viewer')
        ? Response.json({ sections: [] })
        : Response.json([{ error: { code: -32003, message: 'Plan limit', data: { planLimit } } }], {
            status: 403,
          }),
    ),
  )
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    process.exitCode = 0
    await issueCliMain(['list', '--repoPath', '/workspace'])
    expect(stderr).toHaveBeenLastCalledWith(
      "podium issue: This workspace's plan allows 2 members. It has 2. Ask a workspace admin to upgrade.",
    )
    expect(process.exitCode).toBe(1)
  } finally {
    process.exitCode = originalExitCode
    rmSync(root, { recursive: true, force: true })
  }
})
