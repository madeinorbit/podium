/**
 * The job kinds that follow a SEPARATE identity database (POD-7947; people and sign-in, 11.3).
 * Lane `identity`: they reach the identity database through the workspace's identity seam, so
 * only the process that holds the seam runs them (`identity/identity-changes.ts`).
 */
import { NO_PAYLOAD } from '../modules/jobs/kinds'

/** Apply the membership versions above the workspace's cursor. One row per workspace. */
export const IDENTITY_MEMBERSHIP_CATCH_UP = {
  kind: 'identity.membership-catch-up',
  lane: 'identity',
  payload: NO_PAYLOAD,
} as const

/** Delete the workspace's expired invitations in the identity database. */
export const IDENTITY_SEPARATE_INVITATION_EXPIRY = {
  kind: 'identity.separate-invitation-expiry',
  lane: 'identity',
  payload: NO_PAYLOAD,
} as const

/**
 * Delete the expired one-time codes in the identity database. Codes are install-wide: the row is
 * saved under the workspace of the one process that sweeps them (`changeNotices.installScope`).
 */
export const IDENTITY_SEPARATE_CODE_EXPIRY = {
  kind: 'identity.separate-code-expiry',
  lane: 'identity',
  payload: NO_PAYLOAD,
} as const
