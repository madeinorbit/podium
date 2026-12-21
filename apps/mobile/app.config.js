const production = require('../../packages/client-core/src/accounts/hosted-origins.json')

function stagingOrigins() {
  const api = process.env.PODIUM_STAGING_API_ORIGIN
  const app = process.env.PODIUM_STAGING_APP_ORIGIN
  for (const value of [api, app]) {
    if (
      !value ||
      !value.startsWith('https://') ||
      new URL(value).origin !== value ||
      value === production.api ||
      value === production.app
    ) {
      throw new Error('Provide staging API and app HTTPS origins without a trailing slash.')
    }
  }
  return { api, app, signIn: `${app}/account/sign-in` }
}

// EAS supplies profile env both when resolving config locally and on the builder.
// Store builds never read staging endpoints, even in a shared build environment.
module.exports = ({ config }) => {
  const stage = process.env.PODIUM_CLOUD_STAGE ?? 'production'
  const profile = process.env.EAS_BUILD_PROFILE
  const staging = stage === 'staging'
  if ((!staging && stage !== 'production') || (profile && staging !== (profile === 'staging')))
    throw new Error('Cloud stage does not match the EAS build profile.')
  return {
    ...config,
    extra: {
      ...config.extra,
      hostedOrigins: staging ? stagingOrigins() : production,
      cloudAvailable: process.env.PODIUM_CLOUD_AVAILABLE !== '0',
      staging,
    },
  }
}
