import { describe, expect, it } from 'vitest'
import { checkActionPins, unpinnedActions } from './check-action-pins'

const sha = '0123456789abcdef0123456789abcdef01234567'

describe('GitHub Action pins', () => {
  it('accepts full SHAs, remote reusable workflows, digests and checked-out local actions', () => {
    for (const action of [
      `actions/checkout@${sha}`,
      `example/repository/.github/workflows/check.yml@${sha}`,
      `docker://alpine@sha256:${sha}${sha.slice(0, 24)}`,
      './.github/actions/example',
    ])
      expect(unpinnedActions(`steps:\n  - uses: ${action} # v1\n`)).toEqual([])
  })

  it('refuses tags, branches, abbreviated SHAs, expressions and local traversal', () => {
    for (const action of [
      'actions/checkout@v4',
      'example/action@main',
      'example/action@0123456',
      'docker://alpine:latest',
      './.github/../outside',
      '${{ inputs.action }}',
    ]) {
      expect(unpinnedActions(`steps:\n  - uses: '${action}'\n`)).toEqual([action])
    }
  })

  it('checks flow mappings, quoted keys, multiline scalars, composite and job uses', () => {
    for (const source of [
      'steps: [{ "uses": "actions/checkout@v4" }]',
      'jobs:\n  build:\n    uses: example/repo/.github/workflows/check.yml@main',
      'runs:\n  using: composite\n  steps:\n    - uses: >-\n        actions/checkout@v4',
    ])
      expect(unpinnedActions(source)).toHaveLength(1)
  })

  it('ignores comments and shell text while refusing malformed YAML', () => {
    expect(
      unpinnedActions(
        '# uses: example/action@main\nsteps:\n  - run: |\n      uses: example/action@main',
      ),
    ).toEqual([])
    expect(() => unpinnedActions('steps: [')).toThrow()
  })

  it('checks every repository workflow and composite action', () => {
    expect(checkActionPins(new URL('..', import.meta.url).pathname)).toEqual([])
  })
})
