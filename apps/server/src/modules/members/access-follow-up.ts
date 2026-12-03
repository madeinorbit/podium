import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'

/** Access changes can have no log row, so the users repository schedules this directly. */
export const MEMBER_ACCESS_FOLLOW_UP: JobKindRef<undefined> = Object.freeze({
  kind: 'members.access-follow-up',
  lane: 'machine-link',
  payload: NO_PAYLOAD,
})
