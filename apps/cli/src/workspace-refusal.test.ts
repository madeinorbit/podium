import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WORKSPACE_CONNECTION_LIMIT_COPY,
  WORKSPACE_MOVED_COPY,
} from '@podium/client-core/live-connection'
import { afterEach, expect, it, vi } from 'vitest'
import { issueCliMain } from './issue-cli'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each([
  [429, 'workspace_connection_limit', WORKSPACE_CONNECTION_LIMIT_COPY],
  [503, 'workspace_moved', WORKSPACE_MOVED_COPY],
  [503, 'workspace_held_elsewhere', WORKSPACE_MOVED_COPY],
] as const)('prints HTTP %s %s and exits non-zero', async (status, reason, copy) => {
  const root = mkdtempSync(join(tmpdir(), 'podium-workspace-refusal-'))
  const originalExitCode = process.exitCode
  vi.stubEnv('PODIUM_STATE_DIR', root)
  vi.stubEnv('PODIUM_NO_RELAY', '1')
  vi.stubEnv('PODIUM_SESSION_TOKEN', '')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: reason }, { status })),
  )
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    process.exitCode = 0
    await issueCliMain(['list', '--repoPath', '/workspace'])
    expect(stderr).toHaveBeenLastCalledWith(`podium issue: ${copy}`)
    expect(process.exitCode).toBe(1)
  } finally {
    process.exitCode = originalExitCode
    rmSync(root, { recursive: true, force: true })
  }
})
