/**
 * `holdForTests` IS FOR TESTS ONLY (POD-8102 acceptance 15). A hosted start that names workspaces
 * to hold for its whole life is refused outside `NODE_ENV=test`, before anything opens; so is a
 * hosted start that names one workspace the old way. And no production code sets it: such a
 * process also skips the check before a live load (POD-8180), so only test fixtures may.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asWorkspaceId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { startServer } from './server'

describe('the permanent holds of a hosted test server', () => {
  const prior = process.env.NODE_ENV
  afterEach(() => {
    if (prior === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prior
  })

  it('refuses holdForTests outside NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'production'
    await expect(
      startServer({ port: 0, mode: 'hosted', holdForTests: [asWorkspaceId('ws_held')] }),
    ).rejects.toThrow('holdForTests is for tests only')
  })

  it('refuses effectsRunnerOffForTests outside NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'production'
    await expect(
      startServer({ port: 0, mode: 'hosted', effectsRunnerOffForTests: true }),
    ).rejects.toThrow('effectsRunnerOffForTests is for tests only')
  })

  it('refuses a hosted start that names a workspace', async () => {
    await expect(startServer({ port: 0, mode: 'hosted', workspaceId: 'ws_named' })).rejects.toThrow(
      'a hosted server names no workspace at start',
    )
  })

  it('is set by no production code: only the server reads it, only tests and their fixtures set it (POD-8180)', () => {
    const repo = fileURLToPath(new URL('../../../', import.meta.url))
    // Where a server's start options are built: the server, the command line, the config.
    const SCANNED = ['apps/server/src', 'apps/cli/src', 'packages/runtime/src']
    const sources = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        if (statSync(path).isDirectory())
          return name === 'test-support' || name === 'node_modules' ? [] : sources(path)
        return name.endsWith('.ts') && !name.includes('.test.') ? [path] : []
      })
    const naming = SCANNED.flatMap((dir) => sources(join(repo, dir)))
      .filter((path) => readFileSync(path, 'utf8').includes('holdForTests'))
      .map((path) => relative(repo, path))
      .sort()
    expect(naming).toEqual(['apps/server/src/server-options.ts', 'apps/server/src/server.ts'])
  })
})
