// @vitest-environment node
import { createRequire } from 'node:module'
import { hostedOrigins as production } from '@podium/client-core/accounts'
import { afterEach, expect, it, vi } from 'vitest'
import eas from '../../eas.json'

const configure = createRequire(import.meta.url)('../../app.config.js')
const api = 'https://api.staging.example.test'
const app = 'https://app.staging.example.test'

function build(profile: 'staging' | 'production') {
  vi.stubEnv('EAS_BUILD_PROFILE', profile)
  vi.stubEnv('PODIUM_CLOUD_STAGE', eas.build[profile].env.PODIUM_CLOUD_STAGE)
  vi.stubEnv('PODIUM_STAGING_API_ORIGIN', api)
  vi.stubEnv('PODIUM_STAGING_APP_ORIGIN', app)
  return configure({ config: {} })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.doUnmock('expo-constants')
  vi.doUnmock('./hosted-build')
})

it('passes the staging EAS profile through the native manifest into the handoff', async () => {
  const expoConfig = build('staging')
  vi.doMock('expo-constants', () => ({ default: { expoConfig } }))
  vi.doMock('./hosted-build', () => import('./hosted-build.native'))
  const { hostedBuild } = await import('./hosted-build')
  expect(hostedBuild).toMatchObject({ cloudAvailable: true, staging: true })
  const { createHostedSignIn } = await import('./hosted-sign-in')
  const challenge = 'a'.repeat(64)
  const open = vi.fn()
  const fetch = vi.fn(async () =>
    Response.json(
      { challenge, signIn: 'https://unrelated.example/account/sign-in' },
      { headers: { 'set-cookie': `__Host-podium-handoff=${'b'.repeat(64)}; Secure` } },
    ),
  )
  const client = createHostedSignIn({
    fetch,
    open,
    now: Date.now,
    read: async () => null,
    remove: async () => {},
    digest: async () => challenge,
    write: async () => {},
  })
  await client.begin()
  expect(fetch).toHaveBeenCalledWith(
    `${api}/platform/auth/handoff/begin`,
    expect.objectContaining({
      headers: expect.objectContaining({ Origin: app }),
    }),
  )
  expect(open).toHaveBeenCalledWith(
    `${app}/account/sign-in?handoff=desktop&challenge=${challenge}&switchAccount=1`,
  )
  await client.begin(api, 'https://unrelated.example/account/sign-in')
  expect(open.mock.calls[1]).toEqual(open.mock.calls[0])
})

it('keeps store builds on production and accepts an explicit availability setting', () => {
  vi.stubEnv('PODIUM_CLOUD_AVAILABLE', '0')
  expect(build('production').extra).toMatchObject({
    hostedOrigins: production,
    staging: false,
    cloudAvailable: false,
  })
  vi.stubEnv('PODIUM_CLOUD_STAGE', 'staging')
  expect(() => configure({ config: {} })).toThrow(/profile/)
})

it.each([
  '',
  production.api,
  'http://example.test',
  'https://example.test/path',
])('refuses a staging archive with an invalid API origin %s', (value) => {
  build('staging')
  vi.stubEnv('PODIUM_STAGING_API_ORIGIN', value)
  expect(() => configure({ config: {} })).toThrow(/origins/)
})
