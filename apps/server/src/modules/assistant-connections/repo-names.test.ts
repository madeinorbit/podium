import { describe, expect, it } from 'vitest'
import { repoBaseName, repoNameAmong, repoNames, withRepoNames } from './repo-names'

describe('repo names (POD-6348)', () => {
  it('names a repo by its directory, and by its shortest unique tail when two share one', () => {
    const names = repoNames([
      '/home/alice/src/work/tempconv',
      '/home/alice/trial/tempconv/',
      '/home/alice/src/notes',
      '/srv/a/x',
      '/srv/b/a/x',
      'C:\\Users\\alice\\code\\tool',
    ])
    expect(Object.fromEntries(names)).toEqual({
      '/home/alice/src/work/tempconv': 'work/tempconv',
      '/home/alice/trial/tempconv/': 'trial/tempconv',
      '/home/alice/src/notes': 'notes',
      // One path is the other's tail: the longer one names its extra segment.
      '/srv/a/x': 'srv/a/x',
      '/srv/b/a/x': 'b/a/x',
      'C:\\Users\\alice\\code\\tool': 'tool',
    })
    for (const name of names.values()) expect(name.startsWith('/')).toBe(false)
    expect(new Set(names.values()).size).toBe(names.size)
  })

  it('names a path that is not registered by its directory name', () => {
    expect(repoBaseName('/home/alice/src/notes/')).toBe('notes')
    expect(repoNameAmong('/home/alice/gone', ['/home/alice/src/notes'])).toBe('gone')
    expect(repoNameAmong('/a/tempconv', ['/a/tempconv', '/b/tempconv'])).toBe('a/tempconv')
  })

  it('replaces whole registered paths in text, and nothing inside a longer word or URL', () => {
    const paths = ['/home/alice/src/tempconv', '/r']
    expect(
      withRepoNames(
        'cannot create worktree /home/alice/src/tempconv/.worktrees/x in "/home/alice/src/tempconv": /r is busy; see https://host/repos /rx',
        paths,
      ),
    ).toBe(
      'cannot create worktree tempconv/.worktrees/x in "tempconv": r is busy; see https://host/repos /rx',
    )
  })
})
