import { BUILTIN_HARNESS_KINDS } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { AGENT_MANIFESTS, harnessHasPodiumHome } from '../registry'
import {
  managedInstallRefusal,
  manualInstallFacts,
  requestManagedInstall,
} from './requested-install'

describe('section 4.7 install admission over the registry', () => {
  it('maps unsupported installs to a person-facing next step before writing anything', async () => {
    for (const manifest of Object.values(AGENT_MANIFESTS)) {
      if (manifest.managedInstall.supported) continue
      const error = await requestManagedInstall(manifest.kind, false, {
        harnessesDir: '/not-written',
      }).catch((error: Error) => error)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain(
        `Podium can’t install ${manifest.descriptor.label} for you yet.`,
      )
      expect((error as Error).message).toContain('Install it yourself.')
      expect((error as Error).message).not.toContain(manifest.managedInstall.reason)
    }
  })

  it.each(
    BUILTIN_HARNESS_KINDS,
  )('%s allows an empty machine and requires a Podium home alongside a personal copy', async (kind) => {
    expect(managedInstallRefusal(kind, false)).toBeUndefined()
    if (harnessHasPodiumHome(kind)) {
      expect(managedInstallRefusal(kind, true)).toBeUndefined()
      expect(managedInstallRefusal(kind, null)).toBeUndefined()
    } else {
      expect(managedInstallRefusal(kind, true)).toBe('own-install-present')
      expect(managedInstallRefusal(kind, null)).toBe('own-install-unknown')
      await expect(
        requestManagedInstall(kind, true, { harnessesDir: '/not-written' }),
      ).rejects.toThrow('next to yours yet')
    }
  })

  it('installs OpenCode beside the person’s own copy and still refuses Cursor (POD-7511)', () => {
    expect(managedInstallRefusal('opencode', true)).toBeUndefined()
    expect(managedInstallRefusal('cursor', true)).toBeDefined()
  })
  it('selects the adapter’s shell or PowerShell command, or its Windows download page', () => {
    expect(manualInstallFacts('grok', 'linux')).toEqual({
      manualInstall: 'curl -fsSL https://x.ai/cli/install.sh | bash',
      manualInstallKind: 'command',
    })
    expect(manualInstallFacts('claude-code', 'win32')).toEqual({
      manualInstall: 'irm https://claude.ai/install.ps1 | iex',
      manualInstallKind: 'command',
    })
    expect(manualInstallFacts('codex', 'win32')).toEqual({
      manualInstall: 'https://github.com/openai/codex/releases',
      manualInstallKind: 'url',
    })
    expect(manualInstallFacts('cursor', 'win32')).toEqual({
      manualInstall: 'https://cursor.com/downloads',
      manualInstallKind: 'url',
    })
  })
})
