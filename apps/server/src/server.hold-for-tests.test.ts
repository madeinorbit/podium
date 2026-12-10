/**
 * `holdForTests` IS FOR TESTS ONLY (POD-8102 acceptance 15). A hosted start that names workspaces
 * to hold for its whole life is refused outside `NODE_ENV=test`, before anything opens; so is a
 * hosted start that names one workspace the old way.
 */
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
})
