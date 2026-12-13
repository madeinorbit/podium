import { readFileSync } from 'node:fs'
import { types } from 'node:util'
import { asSessionId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { describe, expect, it } from 'vitest'
import { TEST_MACHINE_ID } from '../../../test-support/machine-id'
import { openTestStore } from '../../../test-support/open-test-store'
import { sessionReadPorts } from '../../../test-support/session-facts'
import { type IssueDeps, IssueService } from '.'
import { DEFAULT_ISSUE_REPORT_VISIBILITY } from './reads'
import { issueTestPlumbing } from './test-plumbing'

const source = (relative: string): string =>
  readFileSync(new URL(relative, import.meta.url), 'utf8')

describe('issue tracker capability composition', () => {
  it('exposes all capability interfaces over the same live store', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    // An issue's repo resolves only through a machine that reported it (2b803efb5),
    // so the fixture repo is reported by the host machine.
    await store.repos.addRepo('/repo', TEST_MACHINE_ID)
    const deps: IssueDeps = {
      resolveMachine: async () => TEST_MACHINE_ID,
      store,
      ...sessionReadPorts(() => []),
      getSettings: async () =>
        normalizeSettings({
          gitWorkflow: {
            defaultParentBranch: '',
            autoRebaseBeforeMerge: true,
          },
          sessionDefaults: { agent: 'claude-code' },
        }),
      spawnSession: async () => ({
        sessionId: asSessionId('composition-test'),
        machine: 'machine-under-test',
      }),
      readRepo: async () => ({ ok: true, output: '' }),
      ...issueTestPlumbing(undefined, { store }),
    }
    const tracker = await IssueService.create(deps)
    expect(types.isProxy(tracker)).toBe(false)
    expect('create' in tracker).toBe(false)
    expect(Reflect.get(tracker, 'addComment')).toBeUndefined()
    const capabilities = [
      tracker.crud,
      tracker.hierarchy,
      tracker.commentsMail,
      tracker.attention,
      tracker.gitWorkflow,
      tracker.reports,
    ]
    expect(new Set(capabilities).size).toBe(capabilities.length)
    expect(new Set(capabilities.map((capability) => capability.store)).size).toBe(1)

    expect(await tracker.reports.list()).toEqual([])
    const created = await tracker.crud.create(tracker.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'one store',
      startNow: false,
    })
    expect((await tracker.reports.get(created.id))?.title).toBe('one store')
    await deps.store.close()
  })

  it('has zero IssueService class-inheritance layers and constructs one store', () => {
    const files = [
      'core.ts',
      'reads.ts',
      'crud.ts',
      'hierarchy.ts',
      'mail.ts',
      'attention.ts',
      'workflow.ts',
      // The collaborators workflow.ts was decomposed into (POD-1606, POD-417) are
      // held to the same no-inheritance/one-store rule as the capabilities.
      'assistant.ts',
      'integration.ts',
      'index.ts',
    ]
    const service = files.map((file) => source(file)).join('\n')
    expect(service).not.toMatch(/class\s+\w+\s+extends\s+Issue/)
    expect(service.match(/new IssueStore\(/g)).toHaveLength(1)
    expect(service).not.toContain('installMethods')
    expect(service).not.toContain('Methods.prototype')
  })

  it('binds command handlers to capabilities, never the compatibility service', () => {
    const registry = source('../registry.ts')
    expect(registry).not.toContain('ctx.issues')
    expect(registry).not.toMatch(/import type \{[^}]*IssueService[^}]*\} from ['"]\.\/service['"]/s)
    for (const capability of [
      'ctx.crud',
      'ctx.hierarchy',
      'ctx.commentsMail',
      'ctx.attention',
      'ctx.gitWorkflow',
      'ctx.reports',
    ]) {
      expect(registry).toContain(capability)
    }
  })

  it('defaults every unresolved report leak policy closed', () => {
    expect(DEFAULT_ISSUE_REPORT_VISIBILITY).toEqual({
      crossBoundaryEdges: 'hide',
      counts: 'visible-only',
      tree: 'visible-only',
      graph: 'visible-only',
      doctor: 'visible-only',
      refAllocation: 'opaque',
    })
  })
})
