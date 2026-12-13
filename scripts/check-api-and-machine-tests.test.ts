import { describe, expect, it } from 'vitest'
import { ALLOWED_HELPERS, ALLOWED_TESTS, isTestPath, judge } from './check-api-and-machine-tests'

describe('the api-and-machine test option allowlist (POD-8168)', () => {
  it('refuses the option in a production file', () => {
    const verdict = judge([...ALLOWED_HELPERS, ...ALLOWED_TESTS, 'apps/server/src/installation.ts'])
    expect(verdict.unlisted).toEqual(['apps/server/src/installation.ts'])
  })

  it('refuses an unlisted test file and names a listed file that stopped writing it', () => {
    const [first, ...rest] = ALLOWED_TESTS
    const verdict = judge([...ALLOWED_HELPERS, ...rest, 'apps/server/src/new.test.ts'])
    expect(verdict.unlisted).toEqual(['apps/server/src/new.test.ts'])
    expect(verdict.stale).toEqual([first])
  })

  it('accepts the definition sites and the lists as they are', () => {
    const verdict = judge([
      'apps/server/src/server.ts',
      'apps/server/src/server-options.ts',
      ...ALLOWED_HELPERS,
      ...ALLOWED_TESTS,
    ])
    expect(verdict).toEqual({ unlisted: [], stale: [], notTests: [] })
  })

  it('lists test files and test helpers only', () => {
    for (const file of [...ALLOWED_HELPERS, ...ALLOWED_TESTS])
      expect(isTestPath(file), file).toBe(true)
    expect(isTestPath('apps/server/src/server.ts')).toBe(false)
  })
})
