/** Build the hosted deployment's daemon through the ordinary headless release packager. */
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  HEADLESS_PLATFORMS,
  type HeadlessPlatform,
} from '../packages/protocol/src/update/platforms'
import { DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION } from '../packages/protocol/src/version'
import {
  updateKeyRotationPayload,
  verifyUpdateKeyRotation,
} from '../packages/runtime/src/update-key-trust'
import {
  bundledDaemonMigrations,
  headlessAsset,
  prepareHeadlessCross,
  readDefinedMigrations,
} from './release'

export function hostedDaemonVersion(base: string, commitSeconds: string, sha: string): string {
  // Between an edge release and its stable one the base is the edge's (`0.5.0-edge.4`).
  const core = /^(\d+)\.(\d+)\.(\d+)(?:-edge\.\d+)?$/.exec(base)
  if (!core || !/^\d+$/.test(commitSeconds) || !/^[0-9a-f]{40}$/.test(sha))
    throw new Error(
      'hosted daemon version requires a release base, commit time and full source SHA',
    )
  // The next patch's development train is newer than the public build, stable or edge, and than
  // the stable one an edge leads to.
  return `${core[1]}.${core[2]}.${Number(core[3]) + 1}-dev.${commitSeconds}+${sha.slice(0, 7)}`
}

interface Rotation {
  from: string
  to: string
  signature: string
}

/**
 * THE WHOLE CHAIN, not only the latest step (POD-9045): every rotation since the deployment's
 * first key, then this build's, each signed by its `from` and leading to the next. A machine
 * offline through several rotations, or one moved in from a self-hosted server and offline since,
 * walks it from its pin. `earlier` is the previous build's `rotations.json`; it must end at the
 * key this build rotates from (or at this build's key when it does not rotate).
 */
export function hostedRotationChain(
  earlier: readonly Rotation[],
  step: Rotation | undefined,
  publicKey: string,
): Rotation[] {
  const chain = [...earlier, ...(step ? [step] : [])]
  chain.forEach((rotation, index) => {
    if (!verifyUpdateKeyRotation(rotation))
      throw new Error(`hosted update key rotation ${index} is not signed by its own from key`)
    if (index > 0 && chain[index - 1]?.to !== rotation.from)
      throw new Error(`hosted update key rotation ${index} does not continue the chain`)
  })
  if (chain.length > 0 && chain.at(-1)?.to !== publicKey)
    throw new Error('the hosted update key chain does not end at the signing key of this build')
  return chain
}

function readSigningKey(path: string) {
  if ((statSync(path).mode & 0o077) !== 0)
    throw new Error('hosted signing key file must be readable by its owner only')
  const key = createPrivateKey({
    key: Buffer.from(readFileSync(path, 'utf8').trim(), 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('hosted signing key must be Ed25519')
  return key
}

export async function prepareHostedDaemon(input: {
  directory: string
  signingKeyFile: string
  previousSigningKeyFile?: string
  /** The previous build's `rotations.json` (public); absent: the chain starts at this build. */
  previousRotationsFile?: string
  platforms?: readonly HeadlessPlatform[]
}): Promise<void> {
  const root = resolve(import.meta.dir, '..')
  if (
    execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: root,
      encoding: 'utf8',
    }).trim()
  )
    throw new Error('hosted daemon preparation requires a clean pinned OSS checkout')
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const seconds = execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const base = (
    JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string }
  ).version
  const version = hostedDaemonVersion(base, seconds, sha)
  const privateKey = readSigningKey(input.signingKeyFile)
  const publicKey = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .toString('base64')
  const previous = input.previousSigningKeyFile
    ? readSigningKey(input.previousSigningKeyFile)
    : undefined
  const previousPublic = previous
    ? createPublicKey(previous).export({ format: 'der', type: 'spki' }).toString('base64')
    : undefined
  const directory = resolve(input.directory)
  mkdirSync(directory, { recursive: true })
  const platforms = input.platforms ?? HEADLESS_PLATFORMS
  const priorVersion = process.env.PODIUM_APP_VERSION
  const priorKey = process.env.PODIUM_UPDATE_SIGNING_KEY
  try {
    process.env.PODIUM_APP_VERSION = version
    process.env.PODIUM_UPDATE_SIGNING_KEY = privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .toString('base64')
    await prepareHeadlessCross(
      platforms,
      undefined,
      new Map(platforms.map((platform) => [platform, resolve(directory, headlessAsset(platform))])),
    )
  } finally {
    if (priorVersion === undefined) delete process.env.PODIUM_APP_VERSION
    else process.env.PODIUM_APP_VERSION = priorVersion
    if (priorKey === undefined) delete process.env.PODIUM_UPDATE_SIGNING_KEY
    else process.env.PODIUM_UPDATE_SIGNING_KEY = priorKey
  }
  const rotations = hostedRotationChain(
    input.previousRotationsFile
      ? (JSON.parse(readFileSync(input.previousRotationsFile, 'utf8')) as Rotation[])
      : [],
    previous && previousPublic && previousPublic !== publicKey
      ? {
          from: previousPublic,
          to: publicKey,
          signature: sign(
            null,
            updateKeyRotationPayload(previousPublic, publicKey),
            previous,
          ).toString('base64'),
        }
      : undefined,
    publicKey,
  )
  const publication = {
    version,
    sourceDigest: sha,
    publicKey,
    rotations,
    daemonWire: { min: MIN_DAEMON_WIRE_VERSION, max: DAEMON_WIRE_VERSION },
    schema: {
      migrations: readDefinedMigrations(resolve(root, 'apps/server/src/migrations/drizzle')),
      daemonMigrations: bundledDaemonMigrations(),
    },
    artifacts: platforms.map((platform) => {
      const file = headlessAsset(platform)
      const bytes = readFileSync(resolve(directory, file))
      return {
        platform,
        file,
        size: bytes.length,
        digest: `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
        signature: readFileSync(resolve(directory, `${file}.sig`), 'utf8').trim(),
      }
    }),
  }
  const raw = `${JSON.stringify(publication, null, 2)}\n`
  writeFileSync(resolve(directory, 'daemon-release.json'), raw)
  writeFileSync(
    resolve(directory, 'daemon-release.json.sig'),
    sign(null, Buffer.from(raw), privateKey).toString('base64'),
  )
  writeFileSync(
    resolve(directory, 'public-keys.json'),
    JSON.stringify([
      publicKey,
      ...(previousPublic && previousPublic !== publicKey ? [previousPublic] : []),
    ]),
  )
  // The chain for the next build's PODIUM_HOSTED_DAEMON_PREVIOUS_ROTATIONS_FILE: public.
  writeFileSync(resolve(directory, 'rotations.json'), `${JSON.stringify(rotations, null, 2)}\n`)
  cpSync(resolve(root, 'install.sh'), resolve(directory, 'install.sh'))
  console.log(`[hosted-daemon] prepared ${version} from ${sha} (${platforms.join(', ')})`)
}

if (import.meta.main) {
  const directory = process.argv[2]
  const signingKeyFile = process.env.PODIUM_HOSTED_DAEMON_SIGNING_KEY_FILE
  if (!directory || !signingKeyFile)
    throw new Error(
      'usage: PODIUM_HOSTED_DAEMON_SIGNING_KEY_FILE=<owner-only file> bun scripts/prepare-hosted-daemon.ts <output directory>',
    )
  await prepareHostedDaemon({
    directory,
    signingKeyFile,
    previousSigningKeyFile: process.env.PODIUM_HOSTED_DAEMON_PREVIOUS_SIGNING_KEY_FILE,
    previousRotationsFile: process.env.PODIUM_HOSTED_DAEMON_PREVIOUS_ROTATIONS_FILE,
  })
}
