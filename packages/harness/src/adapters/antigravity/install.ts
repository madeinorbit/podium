/**
 * Antigravity's install sections (POD-7512, managed installs §9).
 *
 * The vendor's install.sh reads one manifest per platform from its release
 * server (`/manifests/<platform>.json`: version, archive URL, SHA-512), checks
 * the download, copies the archive's single `antigravity` file to `agy` and
 * then edits four shell profiles. A managed install reads the same manifest
 * and does the first three steps itself, into the release folder.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { extractReleaseFile } from '../../inventory/release-archive.js'
import type {
  HarnessCheckPorts,
  HarnessInstall,
  HarnessInstallScript,
  HarnessRelease,
} from '../../manifest.js'

const INSTALL_SCRIPT_URL = 'https://antigravity.google/cli/install.sh'

export const antigravityInstall: HarnessInstallScript = {
  binary: 'agy',
  url: () => INSTALL_SCRIPT_URL,
  manualInstall: {
    command: `curl -fsSL ${INSTALL_SCRIPT_URL} | bash`,
    downloadUrl: 'https://antigravity.google/download',
  },
  runInstaller: (script, binDir, ports) => {
    ports.runTool('bash', [script, '--dir', binDir], ports.env)
  },
}

/** The release server install.sh and agy's own updater read (measured 2026-11-24). */
const RELEASE_SERVER = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'
/** Where every recorded manifest points its archives. */
const RELEASE_FILES = 'https://storage.googleapis.com/antigravity-public/antigravity-cli'

interface ReleaseManifest {
  version: string
  url: string
  sha512: string
}

/**
 * Published native builds. The vendor updater replaces the running binary in
 * place; the launch environment's `AGY_CLI_DISABLE_AUTO_UPDATE` stops it.
 */
export const antigravityManagedInstall: HarnessInstall = {
  async latest(ports) {
    const manifest = await readManifest(ports)
    return { version: manifest.version }
  },
  async install(release, dir, ports) {
    requireStableVersion(release.version)
    const manifest = await readManifest(ports, release)
    const windows = ports.platform === 'win32'
    const executable = windows ? 'agy.exe' : 'agy'
    const download = join(dir, '.agy-download')
    try {
      await ports.fetch(manifest.url, download)
      const hash = createHash('sha512')
      for await (const chunk of createReadStream(download)) hash.update(chunk)
      if (hash.digest('hex') !== manifest.sha512)
        throw new Error('Antigravity download checksum verification FAILED')
      if (windows) await rename(download, join(dir, executable))
      // The archive holds one file, `antigravity`; install.sh names it `agy`.
      // Only that member is read, and no archive path becomes a file path.
      else await extractReleaseFile(download, 'tar.gz', 'antigravity', dir, executable)
      await chmod(join(dir, executable), 0o755)
      return {
        executable,
        source: manifest.url,
        integrity: { kind: 'sha512', digest: manifest.sha512 },
      }
    } finally {
      await rm(download, { force: true })
    }
  },
}

/**
 * The platform's release manifest. With `release`, it must still name that
 * version: the server keeps only the newest, so a moved pointer fails this
 * install and the next check installs the newer release.
 */
async function readManifest(
  ports: HarnessCheckPorts,
  release?: HarnessRelease,
): Promise<ReleaseManifest> {
  const platform = await releasePlatform(ports)
  const parsed = JSON.parse(
    await ports.fetchText(`${RELEASE_SERVER}/manifests/${platform}.json`),
  ) as Partial<ReleaseManifest> | null
  const version = parsed?.version
  requireStableVersion(version)
  if (release && version !== release.version)
    throw new Error(
      `Antigravity's release server now offers ${version}, not ${release.version}; the next check installs it`,
    )
  const archive = platform.startsWith('windows') ? '.exe' : '.tar.gz'
  const url = parsed?.url
  if (
    typeof url !== 'string' ||
    !new RegExp(
      `^${escapeRegExp(RELEASE_FILES)}/${escapeRegExp(version)}-\\d+/[a-z0-9-]+/[a-z0-9_]+${escapeRegExp(archive)}$`,
    ).test(url)
  )
    throw new Error('Antigravity release manifest has an unexpected download URL')
  const sha512 = parsed?.sha512
  if (typeof sha512 !== 'string' || !/^[0-9a-f]{128}$/.test(sha512))
    throw new Error('Antigravity release manifest has no valid SHA-512 checksum')
  return { version, url, sha512 }
}

function requireStableVersion(version: unknown): asserts version is string {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version))
    throw new Error('Antigravity release must be a stable version in X.Y.Z form')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

/** Manifest names as install.sh builds them. Android (Termux) is not offered. */
async function releasePlatform(ports: HarnessCheckPorts): Promise<string> {
  const os =
    ports.platform === 'linux'
      ? 'linux'
      : ports.platform === 'darwin'
        ? 'darwin'
        : ports.platform === 'win32'
          ? 'windows'
          : undefined
  const arch =
    ports.arch === 'x64' || ports.arch === 'x86_64' || ports.arch === 'amd64'
      ? 'amd64'
      : ports.arch === 'arm64' || ports.arch === 'aarch64'
        ? 'arm64'
        : undefined
  if (!os || !arch)
    throw new Error(`Antigravity has no native release for ${ports.platform}/${ports.arch}`)
  const musl = os === 'linux' && (await ports.isMusl())
  return `${os}_${arch}${musl ? '_musl' : ''}`
}
