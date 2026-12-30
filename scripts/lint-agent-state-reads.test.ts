import { describe, expect, it } from 'vitest'
import {
  CLIENT_SOURCES,
  checkTree,
  findings,
  phaseReads,
  sourceReads,
} from './lint-agent-state-reads'

const path = 'apps/web/src/new-row.tsx'
describe('agent state read boundary', () => {
  it('rejects a new web reader at its file and line', () => {
    for (const read of [
      's.agentState.phase',
      's.agentState?.phase',
      's.agentState!["phase"]',
      'phase === "working"',
      '"errored" === state.phase',
      's.agentPhase',
      'alias.phase',
      'kind === "idle"',
    ]) {
      const source = 'const alias = s.agentState\nconst kind = s.agentPhase\nconst bad = ' + read
      expect(findings([[path, source]]).at(-1)).toContain(path + ':3:')
    }
    expect(findings([[path, '\nconst {phase} = session.agentState']])[0]).toContain(path + ':2:')
  })
  it('allows the owners, tests, request and error content and motion phases', () => {
    for (const file of [
      'packages/model/src/predicates/a.ts',
      'apps/daemon/a.ts',
      'packages/harness/a.ts',
      'apps/web/a.test.tsx',
    ]) {
      expect(phaseReads(file, 's.agentState.phase')).toEqual([])
    }
    expect(
      phaseReads(
        path,
        `
      const phase = motionPhase(session)
      if (phase === 'working') show(s.agentState?.since)
      const question = s.agentState.need
      const retry = s.agentState?.error?.retryable
    `,
      ),
    ).toEqual([])
  })
  it('tracks state aliases, nested bindings and comparisons independently of UI phases', () => {
    expect(phaseReads(path, "state.phase === 'working'")).toEqual([1])
    expect(phaseReads(path, 'const {agentState:{phase: current}} = s')).toEqual([1])
    expect(
      phaseReads(path, "const {phase} = page; session.agentState?.need; page.phase === 'loading'"),
    ).toEqual([])
  })
  it('lets a client take the state from the join alone', () => {
    const feed = 'const word = live\n  .sessionActivityOf(id)?.last?.agent'
    expect(findings([[path, feed]])).toEqual([
      path + ':2: reads sessionActivityOf. Read agentNow, standing or turnFinishedAt.',
    ])
    expect(sourceReads(path, 'agentStateFromRuntime(row.agentState)')).toEqual([
      { line: 1, name: 'agentStateFromRuntime' },
    ])
    for (const [name, files] of Object.entries(CLIENT_SOURCES)) {
      for (const file of files) expect(sourceReads(file, `x.${name}`)).toEqual([])
      expect(sourceReads('apps/server/src/a.ts', `x.${name}`)).toEqual([])
      expect(sourceReads('apps/web/src/a.test.ts', `x.${name}`)).toEqual([])
    }
    expect(sourceReads(path, 'session.agentNow.state; session.standing.word')).toEqual([])
  })
  it('finds no reader in the tree', () => {
    expect(checkTree()).toEqual([])
  }, 30000)
})
