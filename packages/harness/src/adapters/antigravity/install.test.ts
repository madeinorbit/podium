import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InstallLedger } from '../../inventory/install-ledger.js'
import { readInstallReceipt } from '../../inventory/install-receipt.js'
import { installRelease } from '../../inventory/managed-install.js'
import {
  extractReleaseBundle,
  extractReleaseDirectory,
  extractReleaseFile,
} from '../../inventory/release-archive.js'
import { managedInstallRefusal } from '../../inventory/requested-install.js'
import { declaredValue, type HarnessInstallPorts } from '../../manifest.js'
import { harnessHomeVariable } from '../../registry.js'
import { opencodeTarFixture } from '../opencode/install.test-support.js'
import { antigravityManifest } from './index.js'
import { antigravityManagedInstall } from './install.js'
import {
  ANTIGRAVITY_FIXTURE_BINARY,
  ANTIGRAVITY_MANIFESTS,
  ANTIGRAVITY_RELEASE_SERVER,
  antigravityManifestFor,
  antigravityTarFixture,
  antigravityVendorFixture,
  sha512,
} from './install.test-support.js'
import { antigravityAccountCommand, antigravityRoots } from './paths.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'podium-antigravity-install-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function ports(
  overrides: Partial<HarnessInstallPorts> = {},
  archive: Buffer = antigravityTarFixture(),
  platformName = 'linux_amd64',
): HarnessInstallPorts {
  return {
    platform: 'linux',
    arch: 'x64',
    env: { HOME: '/decoy/home' },
    home: join(dir, 'home'),
    installerEnv: { HOME: join(dir, 'home') },
    fetchText: vi.fn(async () => JSON.stringify(antigravityManifestFor(platformName, archive))),
    fetch: vi.fn(async (_url, out) => {
      writeFileSync(out, archive)
    }),
    vendorUrl: (url) => url,
    run: vi.fn(async () => {
      throw new Error('must not run a program')
    }),
    runTool: vi.fn(async () => {
      throw new Error('must not run install.sh, tar or a shell')
    }),
    isMusl: async () => false,
    extractReleaseFile,
    extractReleaseDirectory,
    extractReleaseBundle,
    ...overrides,
  }
}

describe('Antigravity managed install', () => {
  it('reads the platform release manifest in one request', async () => {
    const host = ports()
    await expect(antigravityManagedInstall.latest(host)).resolves.toEqual({ version: '1.5.16' })
    expect(host.fetchText).toHaveBeenCalledExactlyOnceWith(
      `${ANTIGRAVITY_RELEASE_SERVER}/manifests/linux_amd64.json`,
    )
    expect(host.fetch).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])
    expect(declaredValue(antigravityManifest.managedInstall)).toBe(antigravityManagedInstall)
  })

  it.each([
    ['linux', 'x64', false, 'linux_amd64'],
    ['linux', 'arm64', false, 'linux_arm64'],
    ['linux', 'x64', true, 'linux_amd64_musl'],
    ['linux', 'arm64', true, 'linux_arm64_musl'],
    ['darwin', 'x64', false, 'darwin_amd64'],
    ['darwin', 'arm64', false, 'darwin_arm64'],
  ] as const)('installs the published %s/%s (musl=%s) archive as agy', async (platform, arch, musl, name) => {
    const archive = antigravityTarFixture()
    const host = ports({ platform, arch, isMusl: async () => musl }, archive, name)
    const installed = await antigravityManagedInstall.install({ version: '1.5.16' }, dir, host)
    const source = ANTIGRAVITY_MANIFESTS[name]?.url
    expect(host.fetchText).toHaveBeenCalledExactlyOnceWith(
      `${ANTIGRAVITY_RELEASE_SERVER}/manifests/${name}.json`,
    )
    expect(host.fetch).toHaveBeenCalledExactlyOnceWith(source, join(dir, '.agy-download'))
    expect(installed).toEqual({
      executable: 'agy',
      source,
      integrity: { kind: 'sha512', digest: sha512(archive) },
    })
    expect(readFileSync(join(dir, 'agy'), 'utf8')).toBe(ANTIGRAVITY_FIXTURE_BINARY)
    expect(statSync(join(dir, 'agy')).mode & 0o777).toBe(0o755)
    expect(readdirSync(dir)).toEqual(['agy'])
    expect(host.run).not.toHaveBeenCalled()
    expect(host.runTool).not.toHaveBeenCalled()
  })

  it.each([
    ['x64', 'windows_amd64'],
    ['arm64', 'windows_arm64'],
  ] as const)('installs the published Windows %s executable as agy.exe', async (arch, name) => {
    const exe = Buffer.from('MZ fake windows agy')
    const host = ports({ platform: 'win32', arch }, exe, name)
    const installed = await antigravityManagedInstall.install({ version: '1.5.16' }, dir, host)
    expect(installed).toEqual({
      executable: 'agy.exe',
      source: ANTIGRAVITY_MANIFESTS[name]?.url,
      integrity: { kind: 'sha512', digest: sha512(exe) },
    })
    expect(readFileSync(join(dir, 'agy.exe'))).toEqual(exe)
    expect(readdirSync(dir)).toEqual(['agy.exe'])
  })

  it.each([
    ['freebsd', 'x64'],
    ['linux', 'ia32'],
    ['android', 'arm64'],
  ] as const)('refuses unsupported %s/%s before fetching', async (platform, arch) => {
    const host = ports({ platform, arch })
    await expect(antigravityManagedInstall.latest(host)).rejects.toThrow('no native release')
    await expect(
      antigravityManagedInstall.install({ version: '1.5.16' }, dir, host),
    ).rejects.toThrow('no native release')
    expect(host.fetchText).not.toHaveBeenCalled()
    expect(host.fetch).not.toHaveBeenCalled()
  })

  it.each([
    { version: '1.6.0-rc.1' },
    { version: 'v1.5.16' },
    { version: null },
    { version: '1.5.16/../../escape' },
    { url: 'https://example.com/cli_linux_x64.tar.gz' },
    {
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.15-5250855658717184/linux-x64/cli_linux_x64.tar.gz',
    },
    {
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-5250855658717184/linux-x64/cli_linux_x64.zip',
    },
    { sha512: undefined },
    { sha512: 'a'.repeat(64) },
    { sha512: 'Z'.repeat(128) },
  ])('refuses an invalid release manifest before downloading: %j', async (changed) => {
    const manifest = {
      ...antigravityManifestFor('linux_amd64', antigravityTarFixture()),
      ...changed,
    }
    const host = ports({ fetchText: vi.fn(async () => JSON.stringify(manifest)) })
    await expect(antigravityManagedInstall.latest(host)).rejects.toThrow()
    await expect(
      antigravityManagedInstall.install({ version: '1.5.16' }, dir, host),
    ).rejects.toThrow()
    expect(host.fetch).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])
  })

  it.each([
    '',
    '1.5.17-rc.1',
    'v1.5.16',
    '1.5.16/../../escape',
  ])('refuses an unsafe requested version: %j', async (version) => {
    const host = ports()
    await expect(antigravityManagedInstall.install({ version }, dir, host)).rejects.toThrow(
      'stable version',
    )
    expect(host.fetchText).not.toHaveBeenCalled()
  })

  it('fails when the release server moved past the requested version', async () => {
    const host = ports()
    await expect(
      antigravityManagedInstall.install({ version: '1.5.15' }, dir, host),
    ).rejects.toThrow('now offers 1.5.16, not 1.5.15')
    expect(host.fetch).not.toHaveBeenCalled()
  })

  it('refuses a mismatched checksum before unpacking and removes the download', async () => {
    // The recorded vendor checksum against synthetic bytes must fail.
    const host = ports({
      fetchText: vi.fn(async () => JSON.stringify(ANTIGRAVITY_MANIFESTS.linux_amd64)),
    })
    await expect(
      antigravityManagedInstall.install({ version: '1.5.16' }, dir, host),
    ).rejects.toThrow('checksum verification FAILED')
    expect(readdirSync(dir)).toEqual([])
  })

  it('refuses an archive without the single antigravity member', async () => {
    const host = ports({}, opencodeTarFixture('agy', 'x'))
    await expect(
      antigravityManagedInstall.install({ version: '1.5.16' }, dir, host),
    ).rejects.toThrow()
    expect(readdirSync(dir)).toEqual([])
  })

  it('propagates a download failure and removes a partial download', async () => {
    const host = ports({
      fetch: vi.fn(async (_url, out) => {
        writeFileSync(out, 'partial')
        throw new Error('HTTP 503')
      }),
    })
    await expect(
      antigravityManagedInstall.install({ version: '1.5.16' }, dir, host),
    ).rejects.toThrow('HTTP 503')
    expect(readdirSync(dir)).toEqual([])
  })

  it('publishes a release with its SHA-512 receipt through the mechanism', async () => {
    const vendor = await antigravityVendorFixture.start()
    const ledger = InstallLedger.open({ harnessesDir: join(dir, 'harnesses') })
    try {
      const result = await installRelease('antigravity', {
        ledger,
        commandEnv: { HOME: join(dir, 'personal-home'), PATH: '/usr/bin:/bin' },
        vendorOrigins: vendor.origins,
        platform: 'linux',
        arch: 'x64',
      })
      expect(result).toMatchObject({ outcome: 'installed', version: '1.5.16' })
      if (result.outcome !== 'installed') throw new Error(JSON.stringify(result))
      expect(readInstallReceipt(result.dir)).toMatchObject({
        ok: true,
        receipt: {
          harness: 'antigravity',
          executable: 'agy',
          integrity: { kind: 'sha512', digest: sha512(antigravityTarFixture()) },
        },
      })
    } finally {
      ledger.close()
      await vendor.stop()
    }
  })

  it('stops the vendor updater for every command of a managed install (POD-7512)', () => {
    const scope = (provenance: 'managed' | 'external') => ({
      home: '/home/person',
      env: { PODIUM_ANTIGRAVITY_HOME: '/podium/homes/podium/antigravity' },
      roots: antigravityRoots('/home/person', {
        PODIUM_ANTIGRAVITY_HOME: '/podium/homes/podium/antigravity',
      }),
      installation: {
        kind: 'antigravity' as const,
        executable: '/podium/harnesses/antigravity/1-1.5.16/agy',
        version: '1.5.16',
        generation: 1,
        provenance,
      },
    })
    expect(antigravityAccountCommand(scope('managed')).env).toMatchObject({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    })
    expect(antigravityAccountCommand(scope('external')).env).not.toHaveProperty(
      'AGY_CLI_DISABLE_AUTO_UPDATE',
    )
    expect(antigravityManifest.environment.set).toMatchObject({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    })
  })

  it('installs beside the person’s own agy: the Podium home keeps the copies apart', () => {
    expect(harnessHomeVariable('antigravity')).toBe('PODIUM_ANTIGRAVITY_HOME')
    expect(managedInstallRefusal('antigravity', true)).toBeUndefined()
    expect(managedInstallRefusal('antigravity', null)).toBeUndefined()
  })
})
