import { createPublicKey, verify } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION, UpdateTarget } from '@podium/protocol'
import { acceptsUpdateKeyRotation, type UpdateKeyRotation } from '@podium/runtime/update-key-trust'
import type { Hono } from 'hono'
import { z } from 'zod'
import { openDevBundle, registerDevFeedRoutes } from './artifact-route'

export const PREBUILT_DAEMON_ROUTE = '/updates/daemon'

export interface PrebuiltDaemonReleaseOptions {
  /** Immutable deployment output; contains no private signing material. */
  directory: string
  /** Current key, optionally followed by the predecessor during rotation. */
  publicKeys: readonly string[]
  /**
   * The origin the daemons download from, when this process's own public address is one that not
   * every machine reaches (a private network): a cloud sandbox knows only the public name
   * (POD-9323). Without it: `config.publicUrl`.
   */
  origin?: string | undefined
}

const Publication = z.object({
  version: z.string().regex(/^[0-9A-Za-z.+-]+$/),
  sourceDigest: z.string().regex(/^[0-9a-f]{40}$/),
  publicKey: z.string(),
  rotations: z.array(z.object({ from: z.string(), to: z.string(), signature: z.string() })),
  daemonWire: z.object({ min: z.number().int(), max: z.number().int() }),
  schema: z.object({ migrations: z.array(z.string()), daemonMigrations: z.array(z.string()) }),
  artifacts: z
    .array(
      z.object({
        platform: z.string(),
        file: z.string().regex(/^podium-headless-[a-z0-9-]+\.tar\.gz$/),
        digest: z.string().startsWith('sha256-'),
        signature: z.string().min(1),
        size: z.number().int().positive(),
      }),
    )
    .min(1),
})

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/** Load the deployment's signed publication, never a public channel's latest release. */
export async function openPrebuiltDaemonRelease(
  options: PrebuiltDaemonReleaseOptions,
  server: { sourceDigest: string | undefined; publicUrl: string | undefined },
) {
  if (!server.publicUrl) throw new Error('prebuilt daemon publication requires a public URL')
  if (options.publicKeys.length < 1 || options.publicKeys.length > 2)
    throw new Error('prebuilt daemon publication requires one or two pinned public keys')
  for (const publicKey of options.publicKeys) {
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    })
    if (key.asymmetricKeyType !== 'ed25519')
      throw new Error('daemon publication key must be Ed25519')
  }
  const raw = await readFile(join(options.directory, 'daemon-release.json'))
  const publication = Publication.parse(JSON.parse(raw.toString('utf8')))
  const signature = await readFile(join(options.directory, 'daemon-release.json.sig'), 'utf8')
  if (
    publication.publicKey !== options.publicKeys[0] ||
    !verify(
      null,
      raw,
      { key: Buffer.from(publication.publicKey, 'base64'), format: 'der', type: 'spki' },
      Buffer.from(signature.trim(), 'base64'),
    )
  )
    throw new Error('daemon publication signature does not match the pinned current key')
  if (
    !server.sourceDigest ||
    publication.sourceDigest.slice(0, 7) !== server.sourceDigest.slice(0, 7)
  )
    throw new Error('daemon publication does not match the running server source')
  if (
    publication.daemonWire.min !== MIN_DAEMON_WIRE_VERSION ||
    publication.daemonWire.max !== DAEMON_WIRE_VERSION
  )
    throw new Error('daemon publication does not match the running server wire version')
  if (
    options.publicKeys[1] &&
    !acceptsUpdateKeyRotation(options.publicKeys[1], publication.publicKey, publication.rotations)
  )
    throw new Error('daemon publication is missing its predecessor-signed key rotation')
  const base = `${server.publicUrl.replace(/\/$/, '')}${PREBUILT_DAEMON_ROUTE}`
  const versionPath = encodeURIComponent(publication.version)
  const artifacts = publication.artifacts.map((artifact) => ({
    ...artifact,
    version: publication.version,
    path: join(options.directory, artifact.file),
  }))
  if (new Set(artifacts.map((artifact) => artifact.platform)).size !== artifacts.length)
    throw new Error('daemon publication contains duplicate platforms')
  for (const artifact of artifacts) {
    const info = await stat(artifact.path)
    if (!info.isFile() || info.size !== artifact.size)
      throw new Error(`daemon publication artifact is missing or incomplete: ${artifact.platform}`)
  }
  const target = UpdateTarget.parse({
    version: publication.version,
    trust: 'instance',
    critical: true,
    daemonWire: publication.daemonWire,
    schema: publication.schema,
    artifacts: {
      headless: {
        delivery: 'feed',
        platforms: Object.fromEntries(
          artifacts.map((artifact) => [
            artifact.platform,
            {
              url: `${base}/artifact/${versionPath}/${encodeURIComponent(artifact.platform)}`,
              digest: artifact.digest,
              signature: artifact.signature,
            },
          ]),
        ),
      },
    },
  })
  const installerUrl = `${base}/install.sh`
  // The feed cannot nominate its own trust root. Consumers pin the deployment key
  // through TLS enrollment, exactly as with a self-hosted development feed.
  const { trust: _trust, ...manifest } = target
  const installer = [
    '#!/bin/sh',
    `export PODIUM_INSTALL_BASE=${quote(`${base}/install/${versionPath}`)}`,
    `export PODIUM_INSTALL_PUBKEY=${quote(publication.publicKey)}`,
    `export PODIUM_VERSION=${quote(publication.version)}`,
    await readFile(join(options.directory, 'install.sh'), 'utf8'),
  ].join('\n')
  return {
    target,
    sourceDigest: publication.sourceDigest,
    installerUrl,
    publicKey: publication.publicKey,
    rotations: publication.rotations as UpdateKeyRotation[],
    register(app: Hono): void {
      // These are public, signed OSS bundles. No workspace records or credentials are served.
      registerDevFeedRoutes(app, {
        route: PREBUILT_DAEMON_ROUTE,
        authenticate: () => true,
        publishedArtifact: (version, platform) =>
          version === publication.version
            ? (artifacts.find((artifact) => artifact.platform === platform) ?? null)
            : null,
        manifestPath: () => 'prebuilt',
        readManifest: async () =>
          JSON.stringify({
            ...manifest,
            publisherPubkey: publication.publicKey,
            sourceDigest: publication.sourceDigest,
          }),
      })
      app.get(`${PREBUILT_DAEMON_ROUTE}/install.sh`, (c) =>
        c.text(installer, 200, { 'cache-control': 'no-store' }),
      )
      app.on(['GET', 'HEAD'], `${PREBUILT_DAEMON_ROUTE}/install/:version/:asset`, async (c) => {
        if (c.req.param('version') !== publication.version) return c.text('not found', 404)
        const name = c.req.param('asset')
        const artifact = artifacts.find(
          (candidate) => name === candidate.file || name === `${candidate.file}.sig`,
        )
        if (!artifact) return c.text('not found', 404)
        if (name.endsWith('.sig'))
          return c.text(artifact.signature, 200, { 'cache-control': 'no-store' })
        const opened = await openDevBundle(artifact.path)
        if (!opened) return c.text('not found', 404)
        if (c.req.method === 'HEAD' && opened.body instanceof ReadableStream)
          await opened.body.cancel()
        return new Response(c.req.method === 'HEAD' ? null : opened.body, {
          headers: {
            'content-type': 'application/gzip',
            'content-length': String(opened.size),
            'cache-control': 'no-store',
          },
        })
      })
    },
  }
}

export type PrebuiltDaemonRelease = Awaited<ReturnType<typeof openPrebuiltDaemonRelease>>
