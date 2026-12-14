import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION } from '@podium/protocol'
import {
  acceptsUpdateKeyRotation,
  updateKeyRotationPayload,
} from '@podium/runtime/update-key-trust'
import { Hono } from 'hono'
import { afterEach, expect, it } from 'vitest'
import { openPrebuiltDaemonRelease, PREBUILT_DAEMON_ROUTE } from './prebuilt-daemon-release'
import { resolveReleaseTarget } from './release-target'

const execute = promisify(execFile)
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'podium-matching-daemon-'))
  roots.push(directory)
  const key = generateKeyPairSync('ed25519')
  const publicKey = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const version = '0.4.1-dev.123+abcdef0'
  const sourceDigest = 'abcdef0'.padEnd(40, '1')
  await mkdir(join(directory, 'headless'))
  await writeFile(join(directory, 'headless/VERSION'), version)
  await writeFile(
    join(directory, 'headless/podium'),
    `#!/bin/sh\nif [ "$1" = --version ]; then echo '${version}'; else printf '%s\\n' "$*" > "$PODIUM_STUB_LOG"; fi\n`,
    { mode: 0o755 },
  )
  const file = 'podium-headless-linux-x64.tar.gz'
  await execute('tar', ['-czf', join(directory, file), '-C', directory, 'headless'])
  const bytes = await readFile(join(directory, file))
  const artifact = {
    platform: 'linux-x86_64',
    file,
    size: bytes.length,
    digest: `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
    signature: sign(null, bytes, key.privateKey).toString('base64'),
  }
  const publication = {
    version,
    sourceDigest,
    publicKey,
    rotations: [] as { from: string; to: string; signature: string }[],
    daemonWire: { min: MIN_DAEMON_WIRE_VERSION, max: DAEMON_WIRE_VERSION },
    schema: { migrations: ['server-baseline'], daemonMigrations: ['daemon-baseline'] },
    artifacts: [artifact],
  }
  const save = async () => {
    const raw = JSON.stringify(publication)
    await writeFile(join(directory, 'daemon-release.json'), raw)
    await writeFile(
      join(directory, 'daemon-release.json.sig'),
      sign(null, Buffer.from(raw), key.privateKey).toString('base64'),
    )
  }
  await save()
  await writeFile(
    join(directory, 'install.sh'),
    await readFile(new URL('../../../../../install.sh', import.meta.url)),
  )
  const open = (
    publicUrl = 'https://podium.example',
    publicKeys = [publicKey],
    digest = sourceDigest,
  ) => openPrebuiltDaemonRelease({ directory, publicKeys }, { publicUrl, sourceDigest: digest })
  return { directory, key, publicKey, version, sourceDigest, artifact, publication, save, open }
}

it('serves the matching signed feed, artifacts and bootstrap without a workspace credential', async () => {
  const f = await fixture()
  const release = await f.open()
  const app = new Hono()
  release.register(app)
  const manifest = await (await app.request(`${PREBUILT_DAEMON_ROUTE}/podium-update.json`)).json()
  expect(manifest).toMatchObject({
    version: f.version,
    daemonWire: { min: MIN_DAEMON_WIRE_VERSION, max: DAEMON_WIRE_VERSION },
  })
  expect(manifest).not.toHaveProperty('trust')
  expect(manifest).toMatchObject({ publisherPubkey: f.publicKey, sourceDigest: f.sourceDigest })
  expect(
    await resolveReleaseTarget('stable', {
      feed: {
        manifestUrl: `https://podium.example${PREBUILT_DAEMON_ROUTE}/podium-update.json`,
        artifactBase: `https://podium.example${PREBUILT_DAEMON_ROUTE}/`,
        trust: 'instance',
      },
      fetch: async (request, init) => await app.request(String(request), init),
    }),
  ).toMatchObject({ version: f.version, trust: 'instance' })
  const asset = manifest.artifacts.headless.platforms['linux-x86_64']
  const response = await app.request(new URL(asset.url).pathname)
  expect(response.status).toBe(200)
  expect(
    verify(
      null,
      Buffer.from(await response.arrayBuffer()),
      f.key.publicKey,
      Buffer.from(asset.signature, 'base64'),
    ),
  ).toBe(true)
  expect(
    (await app.request(new URL(asset.url).pathname, { method: 'HEAD' })).headers.get(
      'content-length',
    ),
  ).toBe(String(f.artifact.size))
  expect((await app.request(`${PREBUILT_DAEMON_ROUTE}/artifact/old/linux-x86_64`)).status).toBe(404)
  const script = await (await app.request(new URL(release.installerUrl).pathname)).text()
  expect(script).toContain(`export PODIUM_VERSION='${f.version}'`)
  expect(script).toContain(`export PODIUM_INSTALL_PUBKEY='${f.publicKey}'`)
  expect(script).toContain(
    `export PODIUM_INSTALL_BASE='https://podium.example${PREBUILT_DAEMON_ROUTE}/install/`,
  )
})

it('the served bootstrap installs the signed matching bundle and hands off the workspace join', async () => {
  const f = await fixture()
  const app = new Hono()
  const http = createServer(async (req, res) => {
    const answer = await app.request(`http://127.0.0.1${req.url}`, { method: req.method })
    res.writeHead(answer.status, Object.fromEntries(answer.headers))
    res.end(Buffer.from(await answer.arrayBuffer()))
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  try {
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('test listener missing')
    const release = await f.open(`http://127.0.0.1:${address.port}`)
    release.register(app)
    const script = join(f.directory, 'bootstrap.sh')
    await writeFile(
      script,
      await (await app.request(new URL(release.installerUrl).pathname)).text(),
    )
    const home = join(f.directory, 'home')
    const log = join(f.directory, 'handoff')
    await execute('sh', [script, '--join', 'workspace-bound-token'], {
      env: {
        ...process.env,
        HOME: home,
        XDG_DATA_HOME: join(home, '.local/share'),
        PODIUM_NO_MODIFY_PATH: '1',
        PODIUM_STUB_LOG: log,
      },
    })
    expect(await readFile(join(home, '.local/share/podium/VERSION'), 'utf8')).toBe(f.version)
    expect(await readFile(log, 'utf8')).toContain('install-finish --channel stable')
  } finally {
    http.closeAllConnections()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  }
})

it('refuses stale source, wire mismatch, missing bundles and unsigned manifest changes at startup', async () => {
  const f = await fixture()
  await expect(f.open(undefined, undefined, 'different')).rejects.toThrow('running server source')
  f.publication.daemonWire.max--
  await f.save()
  await expect(f.open()).rejects.toThrow('running server wire')
  f.publication.daemonWire.max++
  await f.save()
  await writeFile(
    join(f.directory, 'daemon-release.json'),
    JSON.stringify({ ...f.publication, version: 'forged' }),
  )
  await expect(f.open()).rejects.toThrow('signature')
  await f.save()
  await rm(join(f.directory, f.artifact.file))
  await expect(f.open()).rejects.toThrow()
})

it('requires an old-key-signed transition when rotating between two configured keys', async () => {
  const f = await fixture()
  const previous = generateKeyPairSync('ed25519')
  const previousPublic = previous.publicKey
    .export({ format: 'der', type: 'spki' })
    .toString('base64')
  await expect(f.open(undefined, [f.publicKey, previousPublic])).rejects.toThrow(
    'predecessor-signed',
  )
  f.publication.rotations = [
    {
      from: previousPublic,
      to: f.publicKey,
      signature: sign(
        null,
        updateKeyRotationPayload(previousPublic, f.publicKey),
        previous.privateKey,
      ).toString('base64'),
    },
  ]
  await f.save()
  const release = await f.open(undefined, [f.publicKey, previousPublic])
  expect(acceptsUpdateKeyRotation(previousPublic, release.publicKey, release.rotations)).toBe(true)
  expect(acceptsUpdateKeyRotation(f.publicKey, release.publicKey, release.rotations)).toBe(true)
  await expect(f.open(undefined, [previousPublic])).rejects.toThrow('pinned current key')
})
