#!/usr/bin/env bun
/**
 * App Store Connect side of the iOS TestFlight workflow (.github/workflows/ios-testflight.yml).
 *
 *   bun scripts/ios-release.ts check            read-only: app record, registered bundle ID, next build number
 *   bun scripts/ios-release.ts stamp <build> [version]   write the build number (and version) into app.json
 *
 * `check` only sends GET requests, each with its own two-minute JWT scoped to that one request,
 * so the token cannot write even if it leaked. With GITHUB_ENV set it exports
 * PODIUM_IOS_BUILD_NUMBER for the later steps; the job summary gets the report.
 *
 * Credentials: APPLE_API_KEY (key ID), APPLE_API_ISSUER, and APPLE_API_KEY_PATH (the .p8 file).
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const appJsonPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'app.json')
const api = 'https://api.appstoreconnect.apple.com'

interface AppJson {
  expo: { version: string; ios: { bundleIdentifier: string; buildNumber: string } }
}

/** The build number to upload next: one above both app.json's floor and every build Apple has. */
export function nextBuildNumber(floor: string, uploaded: readonly string[]): number {
  let highest = leadingInteger(floor)
  for (const version of uploaded) highest = Math.max(highest, leadingInteger(version))
  return highest + 1
}

function leadingInteger(version: string): number {
  const match = /^(\d+)/.exec(version.trim())
  return match ? Number(match[1]) : 0
}

/** Sets CFBundleVersion and, when given, CFBundleShortVersionString in app.json text. */
export function stampAppJson(text: string, build: string, version?: string): string {
  if (!/^[1-9]\d{0,8}$/.test(build))
    throw new Error(`Build number must be a positive integer, got "${build}"`)
  if (version !== undefined && !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Marketing version must be X.Y.Z, got "${version}"`)
  }
  const config = JSON.parse(text) as AppJson
  config.expo.ios.buildNumber = build
  if (version) config.expo.version = version
  return `${JSON.stringify(config, null, 2)}\n`
}

function base64url(bytes: Uint8Array | string): string {
  return Buffer.from(bytes).toString('base64url')
}

function pemToPkcs8(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '')
  if (!body) throw new Error('APPLE_API_KEY_PATH does not hold a PEM private key')
  return Buffer.from(body, 'base64')
}

/** An ES256 App Store Connect token valid for two minutes and for exactly one request. */
export async function scopedToken(
  key: CryptoKey,
  keyId: string,
  issuer: string,
  request: string,
  now = Math.floor(Date.now() / 1000),
): Promise<string> {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))
  const claims = base64url(
    JSON.stringify({
      iss: issuer,
      iat: now,
      exp: now + 120,
      aud: 'appstoreconnect-v1',
      scope: [request],
    }),
  )
  const unsigned = `${header}.${claims}`
  // WebCrypto's ECDSA output is already the raw r||s form JWT wants.
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(unsigned),
  )
  return `${unsigned}.${base64url(new Uint8Array(signature))}`
}

function required(name: string): string {
  const value = process.env[name]
  if (!value)
    throw new Error(`Missing ${name}. Configure the testflight environment's Apple secrets.`)
  return value
}

interface Records<T> {
  data: Array<{ id: string; attributes: T }>
}

async function check(): Promise<void> {
  const config = JSON.parse(readFileSync(appJsonPath, 'utf8')) as AppJson
  const bundleId = config.expo.ios.bundleIdentifier
  const keyId = required('APPLE_API_KEY')
  const issuer = required('APPLE_API_ISSUER')
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(readFileSync(required('APPLE_API_KEY_PATH'), 'utf8')),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )

  async function get<T>(pathAndQuery: string): Promise<Records<T>> {
    const token = await scopedToken(key, keyId, issuer, `GET ${pathAndQuery}`)
    const response = await fetch(`${api}${pathAndQuery}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(45_000),
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        errors?: Array<{ code?: string; title?: string; detail?: string }>
      }
      const detail = (body.errors ?? [])
        .map((e) => [e.code, e.title, e.detail].filter(Boolean).join(': '))
        .join('; ')
        .slice(0, 1000)
      throw new Error(
        `App Store Connect GET ${pathAndQuery.split('?')[0]} returned HTTP ${response.status}. ${detail} ` +
          "Check the API key's role and app access. Nothing was signed or uploaded.",
      )
    }
    return (await response.json()) as Records<T>
  }

  const apps = await get<{ bundleId: string; name: string }>(
    `/v1/apps?filter[bundleId]=${bundleId}`,
  )
  const app = apps.data.find((record) => record.attributes.bundleId === bundleId)
  const bundles = await get<{ identifier: string; platform: string }>(
    `/v1/bundleIds?filter[identifier]=${bundleId}`,
  )
  const bundle = bundles.data.find((record) => record.attributes.identifier === bundleId)

  let uploaded: string[] = []
  if (app) {
    const builds = await get<{ version: string }>(
      `/v1/builds?filter[app]=${app.id}&sort=-uploadedDate&fields[builds]=version&limit=200`,
    )
    uploaded = builds.data.map((record) => record.attributes.version)
  }
  const next = nextBuildNumber(config.expo.ios.buildNumber, uploaded)
  const latest = uploaded.length ? Math.max(...uploaded.map(leadingInteger)) : undefined

  const report = [
    `Bundle identifier: ${bundleId}`,
    `Developer portal registration: ${bundle ? `present (${bundle.attributes.platform})` : 'MISSING'}`,
    `App Store Connect app record: ${app ? `present (${app.attributes.name}, ${app.id})` : 'MISSING'}`,
    `Highest uploaded build: ${latest ?? 'none'}; app.json floor: ${config.expo.ios.buildNumber}`,
    `Next build number: ${next}`,
  ].join('\n')
  console.log(report)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### App Store Connect preflight\n\n\`\`\`\n${report}\n\`\`\`\n\n`,
    )
  }
  if (process.env.GITHUB_ENV)
    appendFileSync(process.env.GITHUB_ENV, `PODIUM_IOS_BUILD_NUMBER=${next}\n`)

  if (!bundle) {
    throw new Error(
      `${bundleId} is not registered as a bundle ID for this team. Register it in the developer portal.`,
    )
  }
  if (!app) {
    throw new Error(
      `No App Store Connect app record for ${bundleId}. Create it before archiving or uploading.`,
    )
  }
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2)
  try {
    if (mode === 'check') {
      await check()
    } else if (mode === 'stamp' && rest[0]) {
      writeFileSync(
        appJsonPath,
        stampAppJson(readFileSync(appJsonPath, 'utf8'), rest[0], rest[1] || undefined),
      )
      console.log(`app.json stamped: build ${rest[0]}${rest[1] ? `, version ${rest[1]}` : ''}`)
    } else {
      console.error('Usage: bun scripts/ios-release.ts check | stamp <build> [version]')
      process.exit(2)
    }
  } catch (error) {
    // Never print the token or key material, including on failure.
    console.error(`iOS release: ${(error as Error).message}`)
    process.exit(1)
  }
}
