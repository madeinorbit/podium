export * from './account-switch'
export * from './auth'
export * from './credential-ownership'
export * from './erasure'
export * from './hosted-move'
export * from './hosted-origins'
export * from './hosted-sign-in-record'
export * from './lifecycle'
export * from './pairing'
export * from './replica-erasure'
export * from './server-profiles'
// Without `browserMetadataStorage`: raw browser storage stays inside this layer.
export {
  type AccountCredentials,
  browserProfileMetadataStorage,
  cookieCredentials,
  type ProfileMetadataStorage,
  readBrowserSignInWithEmail,
  rememberBrowserSignInWithEmail,
} from './storage'
export * from './workspace-erasure'
