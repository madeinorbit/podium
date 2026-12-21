// Web has no native callback. Native archives read the embedded Expo config.
import { hostedOrigins } from '@podium/client-core/accounts'

export const hostedBuild = { hostedOrigins, cloudAvailable: true, staging: false }
