/**
 * `holdForTests` IS FOR TESTS ONLY (POD-8102 acceptance 15). A hosted start that names workspaces
 * to hold for its whole life is refused outside `NODE_ENV=test`, before anything opens; no option
 * names one workspace the old way (POD-8095). And no production code sets it: such a process also
 * skips the check before a live load (POD-8180), so only test fixtures may.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asWorkspaceId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import type { IdentitySeam } from './identity/server-identity'
import { startServer } from './server'
import type { StartServerOptions } from './server-options'
import { startSyncProcess } from './sync-process'

describe('the permanent holds of a hosted test server', () => {
  const prior = process.env.NODE_ENV
  afterEach(() => {
    if (prior === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prior
  })

  it('refuses holdForTests outside NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'production'
    await expect(
      startServer({
        apiAndMachineInOneProcessForTests: true,
        port: 0,
        mode: 'hosted',
        holdForTests: [asWorkspaceId('ws_held')],
      }),
    ).rejects.toThrow('holdForTests is for tests only')
  })

  it('refuses effectsRunnerOffForTests outside NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'production'
    await expect(
      startServer({
        apiAndMachineInOneProcessForTests: true,
        port: 0,
        mode: 'hosted',
        effectsRunnerOffForTests: true,
      }),
    ).rejects.toThrow('effectsRunnerOffForTests is for tests only')
  })

  it('refuses a hosted start without its identity seam, and the test-only way around it outside tests (POD-8454)', async () => {
    const seamless = /a hosted server needs its identity seam \(start option workspaces\.identity\)/
    process.env.NODE_ENV = 'test'
    await expect(
      startServer({ apiAndMachineInOneProcessForTests: true, port: 0, mode: 'hosted' }),
    ).rejects.toThrow(seamless)
    await expect(
      startSyncProcess({ location: ':memory:', mode: 'hosted', port: 0 }),
    ).rejects.toThrow(seamless)
    process.env.NODE_ENV = 'production'
    await expect(
      startServer({
        apiAndMachineInOneProcessForTests: true,
        port: 0,
        mode: 'hosted',
        identityWithoutSeamForTests: true,
      }),
    ).rejects.toThrow('identityWithoutSeamForTests is for tests only')
  })

  it('has no start option that names one workspace or one identity (POD-8095)', () => {
    const named = (): StartServerOptions => ({
      mode: 'hosted',
      // @ts-expect-error a process serves many workspaces: no option names one
      workspaceId: 'ws_named',
    })
    const oneIdentity = (seam: IdentitySeam): StartServerOptions => ({
      // @ts-expect-error each workspace's seam comes from `workspaces.identity(id)`
      identity: seam,
    })
    expect([named, oneIdentity]).toHaveLength(2)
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
