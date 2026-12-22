import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION } from '../packages/protocol/src/version'
import {
  channelForVersion,
  compareVersions,
  previousReleases,
  promoteUnreleased,
  REBUILD_DESKTOP_TRAILER,
  releaseRolloutRefusal,
  tagMessage,
} from './release-cut'

describe('channelForVersion', () => {
  it('routes the two shapes the release workflow understands', () => {
    expect(channelForVersion('0.2.0')).toBe('stable')
    expect(channelForVersion('1.10.3')).toBe('stable')
    expect(channelForVersion('0.2.0-edge.1')).toBe('edge')
    expect(channelForVersion('0.2.0-edge.12')).toBe('edge')
  })

  it('refuses a prerelease that names no channel, before anything is created', () => {
    // The tag workflow refuses these too — but only once the tag exists and has to be deleted.
    expect(() => channelForVersion('0.2.0-rc1')).toThrow(/neither/)
    expect(() => channelForVersion('0.2.0-beta.1')).toThrow(/neither/)
    expect(() => channelForVersion('v0.2.0')).toThrow(/neither/)
    expect(() => channelForVersion('0.2')).toThrow(/neither/)
  })
})

describe('compareVersions', () => {
  it('orders releases numerically, not lexically', () => {
    // The bug this guards: "0.1.10" < "0.1.9" as strings, which would reject a legitimate bump.
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1)
    expect(compareVersions('0.2.0', '0.10.0')).toBe(-1)
    expect(compareVersions('0.1.4', '0.1.4')).toBe(0)
  })

  it('orders an edge prerelease before its own stable release', () => {
    // Getting this backwards would let release:cut accept a version the updater then ignores.
    expect(compareVersions('0.2.0-edge.1', '0.2.0')).toBe(-1)
    expect(compareVersions('0.2.0', '0.2.0-edge.9')).toBe(1)
    expect(compareVersions('0.2.0-edge.2', '0.2.0-edge.10')).toBe(-1)
    expect(compareVersions('0.2.0-edge.1', '0.1.9')).toBe(1)
  })
})

describe('promoteUnreleased', () => {
  const changelog = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '### Added',
    '',
    '- A new thing.',
    '',
    '## [0.1.3] - 2026-07-01',
    '',
    '- An older thing.',
    '',
  ].join('\n')

  it('moves the Unreleased body under the new version heading', () => {
    const { markdown, notes } = promoteUnreleased(changelog, '0.1.4', '2026-08-13')
    expect(notes).toContain('- A new thing.')
    expect(markdown).toContain('## [0.1.4] - 2026-08-13')
    // The body must land between its own heading and the previous release, subheadings included.
    const start = markdown.indexOf('## [0.1.4]')
    const end = markdown.indexOf('## [0.1.3]')
    const section = markdown.slice(start, end)
    expect(section).toContain('### Added')
    expect(section).toContain('- A new thing.')
  })

  it('leaves a fresh empty Unreleased above the release', () => {
    const { markdown } = promoteUnreleased(changelog, '0.1.4', '2026-08-13')
    const unreleased = markdown.indexOf('## [Unreleased]')
    const released = markdown.indexOf('## [0.1.4]')
    expect(unreleased).toBeGreaterThanOrEqual(0)
    expect(released).toBeGreaterThan(unreleased)
    // Nothing may remain under Unreleased, or the next release would ship these notes again.
    expect(markdown.slice(unreleased + '## [Unreleased]'.length, released).trim()).toBe('')
  })

  it('keeps earlier releases intact', () => {
    const { markdown } = promoteUnreleased(changelog, '0.1.4', '2026-08-13')
    expect(markdown).toContain('## [0.1.3] - 2026-07-01')
    expect(markdown).toContain('- An older thing.')
  })

  it('allows an empty Unreleased and reports it as empty notes', () => {
    // An edge build cut purely to exercise the pipeline has nothing to say; that is not an error,
    // but the caller needs to know so it can warn.
    const empty = '# Changelog\n\n## [Unreleased]\n\n## [0.1.3] - 2026-07-01\n\n- Old.\n'
    const { markdown, notes } = promoteUnreleased(empty, '0.1.4', '2026-08-13')
    expect(notes).toBe('')
    expect(markdown).toContain('## [0.1.4] - 2026-08-13')
  })

  it('refuses a changelog with no Unreleased heading rather than inventing one', () => {
    expect(() =>
      promoteUnreleased('# Changelog\n\n## [0.1.3]\n\n- Old.\n', '0.1.4', '2026-08-13'),
    ).toThrow(/no "## \[Unreleased\]" heading/)
  })
})

describe('tagMessage', () => {
  it('names the release and asks for nothing by default', () => {
    expect(tagMessage('0.2.0', false)).toBe('Release 0.2.0')
    expect(tagMessage('0.2.0', false)).not.toContain(REBUILD_DESKTOP_TRAILER)
  })

  it('carries the rebuild request as its own line the workflow can match exactly', () => {
    // The desktop workflow greps for the whole line, so it must stand alone, not trail the title.
    const lines = tagMessage('0.2.0-edge.7', true).split('\n')
    expect(lines[0]).toBe('Release 0.2.0-edge.7')
    expect(lines).toContain(REBUILD_DESKTOP_TRAILER)
  })
})

describe('the releases a new one has to roll out from', () => {
  const source = (values: Record<string, number>) =>
    Object.entries(values)
      .map(([name, value]) => `export const ${name} = ${value}\n`)
      .join('')
  const tags = ['v0.3.1', 'v0.4.0-edge.4', 'v0.4.0', 'v0.4.1-edge.1', 'v0.4.1-edge.2', 'nightly']

  it('are the last stable and the last edge release before it', () => {
    expect(previousReleases('0.4.1-edge.3', tags)).toEqual(['v0.4.0', 'v0.4.1-edge.2'])
    expect(previousReleases('0.4.1', tags)).toEqual(['v0.4.0', 'v0.4.1-edge.2'])
    expect(previousReleases('0.4.0', tags)).toEqual(['v0.3.1', 'v0.4.0-edge.4'])
    expect(previousReleases('0.1.0', tags)).toEqual([])
    // A version that is out already: what comes after it also updates from it.
    expect(previousReleases('0.4.0', tags, { released: true })).toEqual(['v0.4.0', 'v0.4.0-edge.4'])
  })

  it('refuse a release whose daemon cannot link to their server', () => {
    const v040 = source({ DAEMON_WIRE_VERSION: 3, MIN_DAEMON_WIRE_VERSION: 1 })
    const candidate = (min: number) =>
      source({
        DAEMON_WIRE_VERSION: 6,
        MIN_DAEMON_WIRE_VERSION: min,
        MIN_ADMITTED_DAEMON_WIRE_VERSION: 3,
      })
    expect(releaseRolloutRefusal(candidate(3), 'v0.4.0', v040)).toBeUndefined()
    expect(releaseRolloutRefusal(candidate(6), 'v0.4.0', v040)).toMatch(
      /links only to servers with wire 6 or newer, and release v0\.4\.0 has wire 3/,
    )
  })

  it('are judged by what their server admits, once a release states that apart', () => {
    const old = source({
      DAEMON_WIRE_VERSION: 9,
      MIN_DAEMON_WIRE_VERSION: 9,
      MIN_ADMITTED_DAEMON_WIRE_VERSION: 3,
    })
    const candidate = source({ DAEMON_WIRE_VERSION: 6, MIN_DAEMON_WIRE_VERSION: 3 })
    expect(releaseRolloutRefusal(candidate, 'v0.5.0', old)).toBeUndefined()
  })

  it('and an older running server can read this release from its source, by name and plain number', () => {
    // `readDaemonWireAt` in every server since v0.4.0, applied to a dev candidate's commit.
    const text = readFileSync(
      new URL('../packages/protocol/src/version.ts', import.meta.url),
      'utf8',
    )
    const read = (name: string) =>
      Number(text.match(new RegExp(`export const ${name}\\s*=\\s*(\\d+)`))?.[1])
    expect(read('MIN_DAEMON_WIRE_VERSION')).toBe(MIN_DAEMON_WIRE_VERSION)
    expect(read('DAEMON_WIRE_VERSION')).toBe(DAEMON_WIRE_VERSION)
  })

  it('cannot be judged without the wire numbers, which is an error and never a pass', () => {
    expect(() => releaseRolloutRefusal('', 'v0.4.0', '')).toThrow(/DAEMON_WIRE_VERSION/)
  })
})
