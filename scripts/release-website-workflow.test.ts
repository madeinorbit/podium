import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const release = Bun.YAML.parse(
  readFileSync(join(root, '.github/workflows/release.yml'), 'utf8'),
) as {
  jobs: Record<
    string,
    { needs: string; if: string; uses: string; secrets?: Record<string, string> }
  >
}
const website = Bun.YAML.parse(
  readFileSync(join(root, '.github/workflows/release-website.yml'), 'utf8'),
) as {
  on: Record<string, unknown>
  permissions: Record<string, string>
  jobs: { refresh: { steps: Array<{ name: string; run: string; env: Record<string, string> }> } }
}

describe('release website CI hook', () => {
  it('runs after published smoke and allows only stable tag publication', () => {
    const job = release.jobs.website
    expect(job?.needs).toBe('published-smoke')
    const evaluate = new Function('github', 'startsWith', 'contains', `return ${job?.if}`)
    const allowed = (event: string, tag: string) =>
      evaluate(
        { event_name: event, ref: `refs/tags/${tag}`, ref_name: tag },
        (s: string, prefix: string) => s.startsWith(prefix),
        (s: string, part: string) => s.includes(part),
      )
    expect(allowed('push', 'v0.3.1')).toBe(true)
    expect(allowed('push', 'v0.3.1-edge.1')).toBe(false)
    expect(allowed('workflow_dispatch', 'v0.3.1')).toBe(false)
  })
  it('supports an isolated retry for a published release and separates token scopes', () => {
    expect(Object.keys(release.jobs.website?.secrets ?? {})).toEqual([
      'PODIUM_WEBSITE_DISPATCH_TOKEN',
    ])
    expect(website.on.workflow_dispatch).toBeDefined()
    expect(website.on.workflow_call).toBeDefined()
    expect(website.permissions).toMatchObject({ contents: 'read', actions: 'read' })
    const [wait, dispatch] = website.jobs.refresh.steps
    expect(wait?.env.GH_TOKEN).toContain('github.token')
    expect(dispatch?.env.GH_TOKEN).toContain('secrets.PODIUM_WEBSITE_DISPATCH_TOKEN')
    expect(dispatch?.run).toContain('workflows/site.yml/dispatches')
    expect(dispatch?.run).not.toContain('inputs:')
    expect(dispatch?.run).toContain('--exit-status')
  })
  it('waits out a missing run without dispatching twice or hiding a failed deployment', () => {
    const dispatch = website.jobs.refresh.steps[1]
    if (!dispatch) throw new Error('missing website dispatch')
    const result = spawnSync(
      'bash',
      [
        '-c',
        `
        reads=0
        sleep() { :; }
        gh() {
          echo "$*" >&2
          case "$*" in
            "api --method POST "*) echo 123 ;;
            "api --silent "*) reads=$((reads + 1)); ((reads >= 2)) ;;
            "run watch 123 "*) exit 7 ;;
            *) exit 99 ;;
          esac
        }
        ${dispatch.run}`,
      ],
      { encoding: 'utf8', env: { GH_TOKEN: 'stub' } },
    )
    expect(result.stderr.match(/api --method POST/g)).toHaveLength(1)
    expect(result.stderr.match(/api --silent .*runs\/123/g)).toHaveLength(2)
    expect(result.status).toBe(7)
  })
})
