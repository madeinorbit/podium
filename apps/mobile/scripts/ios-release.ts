#!/usr/bin/env bun
/**
 * App Store Connect side of the iOS TestFlight workflow (.github/workflows/ios-testflight.yml).
 *
 *   bun scripts/ios-release.ts check                     app record, bundle ID, signing profile, Founders group, next build number
 *   bun scripts/ios-release.ts stamp <build> [version]   write the build number (and version) into app.json
 *   bun scripts/ios-release.ts profile <file>            download the App Store profile into <file>; prints its UUID
 *   bun scripts/ios-release.ts await <build>             wait until Apple has processed <build>, then report its TestFlight groups
 *
 * The API key only reads, except Apple's own processing of an upload. With GITHUB_ENV set, `check`
 * exports PODIUM_IOS_BUILD_NUMBER for the later steps; reports go to the job summary.
 *
 * Credentials: APPLE_API_KEY (key ID), APPLE_API_ISSUER, and APPLE_API_KEY_PATH (the .p8 file).
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const appJsonPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'app.json')
const api = 'https://api.appstoreconnect.apple.com'
/** The App Store provisioning profile CI signs with. It must contain the Apple Distribution certificate in APPLE_CERTIFICATE. */
export const PROFILE_NAME = 'Podium App Store'
/** The internal TestFlight group that receives every build. */
export const TESTFLIGHT_GROUP = 'Founders'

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

/** An ES256 App Store Connect token, valid for ten minutes. */
export async function apiToken(
  key: CryptoKey,
  keyId: string,
  issuer: string,
  now = Math.floor(Date.now() / 1000),
): Promise<string> {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))
  const claims = base64url(
    JSON.stringify({ iss: issuer, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }),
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
  if (!value) throw new Error(`Missing ${name}. Configure the repository's Apple secrets.`)
  return value
}

// biome-ignore lint/suspicious/noExplicitAny: App Store Connect JSON:API documents
type Doc = { data: any; included?: any[] }

async function client() {
  const keyId = required('APPLE_API_KEY')
  const issuer = required('APPLE_API_ISSUER')
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(readFileSync(required('APPLE_API_KEY_PATH'), 'utf8')),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  return async function get(path: string): Promise<Doc> {
    const response = await fetch(`${api}${path}`, {
      headers: { authorization: `Bearer ${await apiToken(key, keyId, issuer)}` },
      signal: AbortSignal.timeout(45_000),
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        errors?: Array<{ code?: string; title?: string; detail?: string }>
      }
      const detail = (body.errors ?? [])
        .map((e) => [e.code, e.detail ?? e.title].filter(Boolean).join(': '))
        .join('; ')
        .slice(0, 600)
      throw new Error(
        `App Store Connect GET ${path.split('?')[0]} returned HTTP ${response.status}. ${detail}`,
      )
    }
    return (await response.json()) as Doc
  }
}

function summary(title: string, lines: string[]): void {
  const text = lines.join('\n')
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${title}\n\n\`\`\`\n${text}\n\`\`\`\n\n`)
  }
}

function appConfig(): AppJson {
  return JSON.parse(readFileSync(appJsonPath, 'utf8')) as AppJson
}

async function findApp(get: Awaited<ReturnType<typeof client>>, bundleId: string) {
  const apps = await get(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`)
  // biome-ignore lint/suspicious/noExplicitAny: JSON:API record
  return (apps.data as any[]).find((record) => record.attributes.bundleId === bundleId)
}

async function findProfile(get: Awaited<ReturnType<typeof client>>) {
  const profiles = await get(
    `/v1/profiles?filter[name]=${encodeURIComponent(PROFILE_NAME)}&filter[profileType]=IOS_APP_STORE&include=bundleId,certificates`,
  )
  // biome-ignore lint/suspicious/noExplicitAny: JSON:API record
  return (profiles.data as any[]).find((record) => record.attributes.name === PROFILE_NAME)
}

async function check(): Promise<void> {
  const config = appConfig()
  const bundleId = config.expo.ios.bundleIdentifier
  const get = await client()
  const app = await findApp(get, bundleId)
  const profile = await findProfile(get)
  let uploaded: string[] = []
  let group = 'MISSING'
  if (app) {
    const builds = await get(
      `/v1/builds?filter[app]=${app.id}&sort=-uploadedDate&fields[builds]=version&limit=200`,
    )
    // biome-ignore lint/suspicious/noExplicitAny: JSON:API record
    uploaded = (builds.data as any[]).map((record) => record.attributes.version)
    const groups = await get(
      `/v1/betaGroups?filter[app]=${app.id}&filter[name]=${encodeURIComponent(TESTFLIGHT_GROUP)}`,
    )
    // biome-ignore lint/suspicious/noExplicitAny: JSON:API record
    const found = (groups.data as any[]).find(
      (record) => record.attributes.name === TESTFLIGHT_GROUP,
    )
    if (found) {
      const testers = await get(`/v1/betaGroups/${found.id}/betaTesters?limit=200`)
      group =
        `internal=${found.attributes.isInternalGroup}, automatic distribution=${found.attributes.hasAccessToAllBuilds}, ` +
        `testers=${testers.data.length}`
    }
  }
  const next = nextBuildNumber(config.expo.ios.buildNumber, uploaded)
  summary('App Store Connect preflight', [
    `Bundle identifier: ${bundleId}`,
    `App Store Connect app record: ${app ? `${app.attributes.name} (${app.id})` : 'MISSING'}`,
    `Signing profile "${PROFILE_NAME}": ${profile ? `${profile.attributes.profileState}, expires ${profile.attributes.expirationDate?.slice(0, 10)}` : 'MISSING'}`,
    `TestFlight group "${TESTFLIGHT_GROUP}": ${group}`,
    `Next build number: ${next}`,
  ])
  if (process.env.GITHUB_ENV)
    appendFileSync(process.env.GITHUB_ENV, `PODIUM_IOS_BUILD_NUMBER=${next}\n`)
  if (!app) throw new Error(`No App Store Connect app record for ${bundleId}.`)
  if (!profile || profile.attributes.profileState !== 'ACTIVE') {
    throw new Error(
      `The App Store profile "${PROFILE_NAME}" is missing or not active; a team admin must (re)create it.`,
    )
  }
}

async function profile(file: string): Promise<void> {
  const get = await client()
  const record = await findProfile(get)
  if (!record || record.attributes.profileState !== 'ACTIVE') {
    throw new Error(`The App Store profile "${PROFILE_NAME}" is missing or not active.`)
  }
  writeFileSync(file, Buffer.from(record.attributes.profileContent, 'base64'))
  console.log(record.attributes.uuid)
}

async function awaitBuild(build: string): Promise<void> {
  const bundleId = appConfig().expo.ios.bundleIdentifier
  const get = await client()
  const app = await findApp(get, bundleId)
  if (!app) throw new Error(`No App Store Connect app record for ${bundleId}.`)
  const deadline = Date.now() + 45 * 60_000
  let validSince: number | undefined
  for (;;) {
    const builds = await get(
      `/v1/builds?filter[app]=${app.id}&filter[version]=${encodeURIComponent(build)}&include=betaGroups`,
    )
    const record = builds.data[0]
    const state = record?.attributes.processingState ?? 'NOT YET VISIBLE'
    console.log(`${new Date().toISOString()} build ${build}: ${state}`)
    if (state === 'VALID') {
      // biome-ignore lint/suspicious/noExplicitAny: JSON:API record
      const groups = (builds.included ?? [])
        .filter((x: any) => x.type === 'betaGroups')
        .map((x: any) => x.attributes.name)
      // Automatic distribution adds the build to the group a minute or two after processing.
      validSince ??= Date.now()
      if (groups.includes(TESTFLIGHT_GROUP) || Date.now() - validSince > 15 * 60_000) {
        summary('TestFlight', [
          `Build ${build} processed by Apple (VALID).`,
          `TestFlight groups: ${groups.length ? groups.join(', ') : 'none'}`,
        ])
        if (!groups.includes(TESTFLIGHT_GROUP)) {
          throw new Error(
            `Build ${build} did not reach the "${TESTFLIGHT_GROUP}" group within 15 minutes; turn on its automatic distribution.`,
          )
        }
        return
      }
    }
    if (state === 'FAILED' || state === 'INVALID')
      throw new Error(`Apple rejected build ${build}: ${state}`)
    if (Date.now() > deadline) throw new Error(`Build ${build} still ${state} after 45 minutes.`)
    await Bun.sleep(30_000)
  }
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2)
  try {
    if (mode === 'check') await check()
    else if (mode === 'stamp' && rest[0]) {
      writeFileSync(
        appJsonPath,
        stampAppJson(readFileSync(appJsonPath, 'utf8'), rest[0], rest[1] || undefined),
      )
      console.log(`app.json stamped: build ${rest[0]}${rest[1] ? `, version ${rest[1]}` : ''}`)
    } else if (mode === 'profile' && rest[0]) await profile(rest[0])
    else if (mode === 'await' && rest[0]) await awaitBuild(rest[0])
    else {
      console.error(
        'Usage: bun scripts/ios-release.ts check | stamp <build> [version] | profile <file> | await <build>',
      )
      process.exit(2)
    }
  } catch (error) {
    // Never print the token or key material, including on failure.
    console.error(`iOS release: ${(error as Error).message}`)
    process.exit(1)
  }
}
