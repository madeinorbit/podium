/**
 * @podium/identity: the shared identity package.
 *
 * One sign-in implementation for the self-hosted server (SQLite) and the cloud
 * (Postgres). Reference: docs/design/people-and-sign-in.md.
 */
export { addressLimitKey } from '@podium/model/net/address'
export { IDENTITY_CHANGE_CHANNEL } from './change-notices'
export { createIdentityCore } from './core'
export type { CountedAttempt, CountedLimits, LimitKey, LimitState } from './counted-limits'
export { createCountedLimits } from './counted-limits'
export { sweepIdentityExpiry } from './expiry'
export { applyMembership } from './membership/apply'
export { decodeChangeActor, encodeChangeActor } from './membership/engine'
export { localMembershipReader } from './membership/operations'
export { generatedIdentifier, isGeneratedIdentifier } from './secrets'
export * from './types'
