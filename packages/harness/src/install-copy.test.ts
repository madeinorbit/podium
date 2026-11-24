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
      reason: 'Podium can’t install Cursor on this machine.',
      fix: 'Install it yourself. Podium notices it within a minute.',
      install: { kind: 'command', value: 'curl -fsSL https://cursor.com/install | bash' },
    })
  })

  it('explains the Cursor alongside-install refusal', () => {
    expect(
      harnessInstallBlock('cursor', {
        installable: false,
        reasonCode: 'own-install-present',
      }),
    ).toEqual({
      reason: 'Podium can’t keep its own Cursor next to yours yet.',
      fix: 'Update your own Cursor install.',
    })
  })

  it('asks for another check when the own install is unknown, and hides stale refusals when installable', () => {
    expect(
      harnessInstallBlock('cursor', {
        installable: false,
        reasonCode: 'own-install-unknown',
      })?.fix,
    ).toBe('Podium checks again within a minute.')
    expect(
      harnessInstallBlock('cursor', {
        installable: true,
        reasonCode: 'own-install-present',
        reason: 'old diagnostic',
      }),
    ).toBeUndefined()
  })

  it('keeps a platform refusal separate from a globally unsupported harness', () => {
    const management = {
      installable: false as const,
      reasonCode: 'platform-unsupported',
      manualInstall: 'curl -fsSL https://x.ai/cli/install.sh | bash',
      manualInstallKind: 'command' as const,
    }
    expect(harnessInstallBlock('grok', management, { os: 'linux', arch: 'arm64' })).toEqual({
      reason: 'Podium can’t install Grok on Linux arm64 yet.',
      fix: 'Install it yourself. Podium notices it within a minute.',
      install: { kind: 'command', value: management.manualInstall },
    })
    expect(
      harnessInstallBlock('grok', { installable: false, reasonCode: 'managed-install-unsupported' })
        ?.reason,
    ).toBe('Podium can’t install Grok for you yet.')
  })
})
