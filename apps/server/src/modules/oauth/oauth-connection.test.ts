/**
 * ALLOW CREATES THE CONNECTION AND ITS HOME ISSUE (POD-6318 with POD-6313).
 *
 * The consent screen's Allow goes through the REAL connection service: by the
 * time the assistant can exchange its code, the member's connection exists and
 * its home issue is filed, so the assistant's first MCP call finds it.
 */

import { firstAdminMemberId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sessionReadPorts } from '../../test-support/session-facts'
import { AssistantConnectionService } from '../assistant-connections/service'
import { type IssueDeps, IssueService } from '../issues/service'
import { issueTestPlumbing } from '../issues/service/test-plumbing'
import { authorizeAndAllow, CIMD_ID, exchangeCode, type Harness, openHarness } from './test-support'

let h: Harness | undefined

afterEach(async () => {
  await h?.close()
  h = undefined
})

describe('Allow through the real connection service', () => {
  it('files the home issue before the code is exchanged, and reuses it on reconnect', async () => {
    const admin = firstAdminMemberId()
    const NOW = '2026-11-03T12:00:00.000Z'
    let issues: IssueService | undefined
    let service: AssistantConnectionService | undefined
    h = await openHarness(
      { memberEnabled: async (id) => id === admin },
      {
        connections: async (store) => {
          await store.repos.addRepo('/r', store.hostMachineId)
          const deps: IssueDeps = {
            store,
            ...sessionReadPorts(() => []),
            getSettings: async () =>
              normalizeSettings({ sessionDefaults: { agent: 'claude-code' } }),
            spawnSession: vi.fn(),
            repoOp: vi.fn(async () => ({ ok: true, output: '' })),
            resolveMachine: vi.fn(async () => store.hostMachineId),
            ...issueTestPlumbing(),
            now: () => NOW,
          }
          issues = await IssueService.create(deps)
          service = new AssistantConnectionService({
            store,
            issues,
            defaultHomeRepoPath: async () => (await store.repos.listRepoPaths())[0],
            now: () => NOW,
          })
          return service
        },
      },
    )
    const browser = h.browser()
    h.signIn(browser, admin)
    const { callback, verifier } = await authorizeAndAllow(h, browser)

    // Before the code is exchanged, the connection and its home issue exist.
    const [connection] = await service!.listForMember(admin)
    expect(connection).toMatchObject({
      memberId: admin,
      clientId: CIMD_ID,
      clientName: 'Test Assistant',
    })
    const home = await issues!.reports.getMeta(connection!.homeIssueId)
    expect(home).toMatchObject({ title: 'Test Assistant' })

    const exchanged = await exchangeCode(h, callback.searchParams.get('code')!, verifier)
    expect(exchanged.status).toBe(200)

    // Connecting again reuses the same connection and home issue.
    await authorizeAndAllow(h, browser)
    const after = await service!.listForMember(admin)
    expect(after).toHaveLength(1)
    expect(after[0]!.homeIssueId).toBe(connection!.homeIssueId)
  })
})
