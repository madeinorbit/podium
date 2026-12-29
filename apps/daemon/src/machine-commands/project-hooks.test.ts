import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asRepoId, asSessionId } from '@podium/model'
import { ProjectHookReport } from '@podium/protocol/daemon'
import { afterEach, expect, it } from 'vitest'
import { NO_COMMAND_LINK } from './kinds'
import { PROJECT_HOOK_LIMIT_MS, projectHookCommand } from './project-hooks'

const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})
function fixture() {
  const path = mkdtempSync(join(tmpdir(), 'podium-hooks-'))
  roots.push(path)
  mkdirSync(join(path, '.podium'))
  const body = { sessionId: asSessionId('session'), repoId: asRepoId('repo'), path }
  const ctx = {
    ...NO_COMMAND_LINK,
    signal: new AbortController().signal,
    repeated: false,
    commandId: 'command',
    partition: 'project',
  }
  const material = {
    fetch: async () => ({
      type: 'sessionStartMaterial' as const,
      requestId: 'request',
      ok: true,
      projectEnv: { DEMO: 'fixture-canary' },
    }),
  }
  return { body, ctx, material, path }
}
it('requires a sandbox authorization, runs at the repository root and removes values from both logs', async () => {
  const { body, ctx, material, path } = fixture()
  const setup = projectHookCommand('setup', material, path)
  expect(await setup.run(body, ctx)).toMatchObject({ state: 'succeeded', result: { ran: false } })
  writeFileSync(
    join(path, '.podium/setup'),
    '#!/bin/sh\ntest "$DEMO" = fixture-canary && touch ran\nprintf fixture-\nprintf canary\necho "$DEMO" >&2\nexit 3\n',
    { mode: 0o755 },
  )
  const denied = projectHookCommand(
    'setup',
    { fetch: async () => ({ type: 'sessionStartMaterial', requestId: 'request', ok: false }) },
    path,
  )
  expect(await denied.run(body, ctx)).toMatchObject({ state: 'failed' })
  expect(existsSync(join(path, 'ran'))).toBe(false)
  const outcome = await setup.run(body, ctx)
  expect(outcome).toMatchObject({ state: 'failed', result: { ran: true, failed: true } })
  expect(existsSync(join(path, 'ran'))).toBe(true)
  expect(JSON.stringify(outcome)).not.toContain('fixture-canary')
  const result = ProjectHookReport.parse('result' in outcome && outcome.result)
  expect(result.log).toContain('Exit code 3')
  expect(readFileSync(result.logPath ?? '', 'utf8')).toBe(result.log)
  expect(setup.onRestart).toBe('unknown')
})
it('enforces a shorter resume deadline and stops the script group', async () => {
  expect(PROJECT_HOOK_LIMIT_MS).toEqual({ setup: 1200000, resume: 10000 })
  const { body, ctx, material, path } = fixture()
  writeFileSync(join(path, '.podium/resume'), 'sleep 5\n')
  expect(await projectHookCommand('resume', material, path, 100).run(body, ctx)).toMatchObject({
    state: 'failed',
    result: { log: 'Time limit reached' },
  })
}, 2000)
