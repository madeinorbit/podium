import type { HostedOrigins } from '@podium/client-core/accounts'
import Constants from 'expo-constants'

// Embedded by app.config.js. No environment or server lookup in the shipped app.
export const hostedBuild = Constants.expoConfig?.extra as {
  hostedOrigins: HostedOrigins
  cloudAvailable: boolean
  staging: boolean
}
