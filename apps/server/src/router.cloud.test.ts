import { asMachineId, asUserId, firstAdminMemberId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { SessionRegistry } from './live/relay'
import { appRouter } from './router'
import { permissiveFixturePrincipal } from './test-support/capabilities'
import { requestPartsOf } from './test-support/request-parts'

describe('cloud router', () => {
  it('serves cloud reads only', () => {
    const procedures = Object.entries(appRouter._def.procedures).filter(([name]) =>
      name.startsWith('cloud.'),
    )
    expect(procedures.map(([name]) => name)).toEqual([
      'cloud.projectEnvironment',
      'cloud.projectLog',
      'cloud.capabilities',
      'cloud.deletePreview',
      'cloud.agentSetup',
      'cloud.settings',
    ])
    const procedure = procedures[0]?.[1] as unknown as { _def?: { type?: string } } | undefined
    expect(procedure?._def?.type).toBe('query')
  })

  it('reports cloud machines disabled when no hosted provider is configured', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const admin = asUserId(
        (await registry.sessionStore.users.earliestAdmin())?.id ?? firstAdminMemberId(),
      )
      const operator = userCommandPrincipal(registry.workspaceId, admin, 'admin').capability
      const call = appRouter.createCaller({
        ...requestPartsOf(registry),
        repos: registry.services.repos,
        capability: operator,
        principal: permissiveFixturePrincipal(registry.workspaceId, operator),
      })

      const store = registry.sessionStore
      const machine = store.hostMachine?.id ?? asMachineId('fixture')
      await store.repos.addRepo('/workspace/demo', machine, 'https://git.example.com/team/demo')
      const repoId = await store.repos.resolveRepoIdForPath('/workspace/demo', machine)
      const input = { repoId, name: 'PREVIEW_KEY', scope: 'personal' as const }
      await expect(
        call.credentials.projectEnvironment({ ...input, secret: 'fixture-value' }),
      ).resolves.toEqual({ ok: true })
      await expect(call.cloud.projectEnvironment({ repoId })).resolves.toEqual({
        personal: ['PREVIEW_KEY'],
        workspace: [],
      })
      await call.credentials.projectEnvironment({ ...input, secret: null })
      await expect(call.cloud.projectEnvironment({ repoId })).resolves.toEqual({
        personal: [],
        workspace: [],
      })
      await expect(call.cloud.agentSetup()).resolves.toBeNull()
      await expect(call.cloud.settings()).resolves.toEqual({
        githubApp: false,
        canSetSleepAfter: true,
        admin: { providers: [], limits: null },
      })
      await expect(call.cloud.capabilities()).resolves.toMatchObject({
        enabled: false,
        sizes: [],
        sandboxChoices: [],
      })
    } finally {
      await registry.dispose()
    }
  })
})
