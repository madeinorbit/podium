import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

interface Job {
  needs?: string[]
  if?: string
  steps: { uses?: string; run?: string; with?: Record<string, unknown> }[]
}
const { jobs } = Bun.YAML.parse(
  readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'),
) as { jobs: Record<string, Job> }

describe('the rollout check of a release', () => {
  it('is required before anything is published', () => {
    expect(jobs.publish?.needs).toContain('rollout')
    // Whenever `publish` runs, so does this: a skipped need would skip the release silently.
    expect(jobs.rollout?.if).toContain(jobs.publish?.if)
  })

  it('runs against the previous releases, whose tags the checkout has', () => {
    const steps = jobs.rollout?.steps ?? []
    expect(steps.find((step) => step.uses?.startsWith('actions/checkout'))?.with).toEqual({
      'fetch-depth': 0,
    })
    expect(steps.at(-1)?.run).toBe('bun run test:release-rollout')
  })
})
