/**
 * A RESIDENT SESSION'S FOLLOWED FIELDS, WRITABLE, for a test that stands in for an install
 * (POD-8153). Session code reads them only; the committed write's install and the
 * `SessionFollower` write them. A test that sets one directly says so through this.
 */

import type { Session } from '../modules/sessions/session'

export type WritableSession = { -readonly [K in keyof Session]: Session[K] }

export function followed(session: Session): WritableSession {
  return session as WritableSession
}
