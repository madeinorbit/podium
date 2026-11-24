import { describe, expect, it } from 'vitest'
import { harnessInstallBlock } from './install-copy'

describe('person-facing install refusals', () => {
  it.each([
    undefined,
    'a-new-reason',
    'toString',
  ])('ignores old adapter text and unknown reason keys (%s)', (reasonCode) => {
    expect(
      harnessInstallBlock('cursor', {
        installable: false,
        reasonCode,
        reason: 'adapter unsupported() implementation details',
        manualInstall: 'curl -fsSL https://cursor.com/install | bash',
      }),
    ).toEqual({
      reason: 'Podium can’t install Cursor for you yet.',
      fix: 'Install it yourself: curl -fsSL https://cursor.com/install | bash, then Check again.',
    })
  })

  it('uses the version floor for an own install that Podium cannot install alongside', () => {
    expect(
      harnessInstallBlock('opencode', {
        installable: false,
        reasonCode: 'own-install-present',
      }),
    ).toEqual({
      reason: 'Podium can’t keep its own OpenCode next to yours yet.',
      fix: 'Update your own install to 1.18.0 or newer, then Check again.',
    })
  })

  it('asks for another check when the own install is unknown, and hides stale refusals when installable', () => {
    expect(
      harnessInstallBlock('cursor', {
        installable: false,
        reasonCode: 'own-install-unknown',
      })?.fix,
    ).toBe('Choose Check again before installing.')
    expect(
      harnessInstallBlock('cursor', {
        installable: true,
        reasonCode: 'own-install-present',
        reason: 'old diagnostic',
      }),
    ).toBeUndefined()
  })
})
