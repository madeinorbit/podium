/** Antigravity's release manifests as recorded 2026-11-24 (POD-7512); archive bytes are synthetic. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { VendorFixture } from '../../inventory/managed-install.test-support.js'
import { opencodeTarFixture } from '../opencode/install.test-support.js'

export const ANTIGRAVITY_RELEASE_SERVER =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'
export const ANTIGRAVITY_RELEASE_FILES =
  'https://storage.googleapis.com/antigravity-public/antigravity-cli'

export interface AntigravityReleaseManifest {
  version: string
  url: string
  sha512: string
}

/** The vendor's manifest per install.sh platform name. */
export const ANTIGRAVITY_MANIFESTS: Record<string, AntigravityReleaseManifest> = JSON.parse(
  readFileSync(new URL('./fixtures/release-manifests.json', import.meta.url), 'utf8'),
)

export const ANTIGRAVITY_FIXTURE_BINARY =
  '#!/bin/sh\nif [ "$1" = --help ]; then echo "Usage of agy:"; else echo "1.5.16"; fi\n'

/** The vendor archive's layout: one top-level `antigravity` file. */
export function antigravityTarFixture(body = ANTIGRAVITY_FIXTURE_BINARY): Buffer {
  return opencodeTarFixture('antigravity', body)
}

export function sha512(bytes: Buffer | string): string {
  return createHash('sha512').update(bytes).digest('hex')
}

/** The recorded manifest for `platform`, pointing at `archive`'s checksum. */
export function antigravityManifestFor(
  platform: string,
  archive: Buffer,
): AntigravityReleaseManifest {
  const recorded = ANTIGRAVITY_MANIFESTS[platform]
  if (!recorded) throw new Error(`no recorded Antigravity manifest for ${platform}`)
  return { ...recorded, sha512: sha512(archive) }
}

/** The release server and the archive bucket, behind the mechanism's ports. */
export const antigravityVendorFixture: VendorFixture = {
  async start() {
    const archive = antigravityTarFixture()
    const manifest = antigravityManifestFor('linux_amd64', archive)
    const file = manifest.url.slice(ANTIGRAVITY_RELEASE_FILES.length)
    const server = createServer((request, response) => {
      if (request.url === '/server/manifests/linux_amd64.json')
        return response.end(JSON.stringify(manifest))
      if (request.url === `/files${file}`) return response.end(archive)
      response.writeHead(404)
      response.end('not found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return {
      origins: {
        [ANTIGRAVITY_RELEASE_SERVER]: `${origin}/server`,
        [ANTIGRAVITY_RELEASE_FILES]: `${origin}/files`,
      },
      stop: () =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections()
          server.close((error) => (error ? reject(error) : resolve()))
        }),
    }
  },
}
