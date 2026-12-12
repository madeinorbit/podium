import Constants from 'expo-constants'
import type origins from '../../../hosted-origins.json'

// Embedded by app.config.js. No environment or server lookup in the shipped app.
export const hostedBuild = Constants.expoConfig?.extra as {
  hostedOrigins: typeof origins
  cloudAvailable: boolean
  staging: boolean
}
