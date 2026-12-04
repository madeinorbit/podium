import { NO_PAYLOAD } from '../modules/jobs/kinds'
export const IDENTITY_INVITATION_EXPIRY = {
  kind: 'identity.invitation-expiry',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const
/** Codes belong to accounts (some have no account yet), never to a workspace. */
export const IDENTITY_CODE_EXPIRY = {
  kind: 'identity.code-expiry',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const
