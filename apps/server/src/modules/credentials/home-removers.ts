/**
 * WHICH HARNESS HOLDS A CREDENTIAL'S LOGIN IN A HOME (credential management §8 "cleanup", §10
 * "Homes").
 *
 * Removing what Podium placed on a machine is a machine command (`login.remove`, `home.remove`,
 * POD-8075, `removal-commands.ts`). The vendor's sign-out before a home goes is off: deleting the
 * home's files ends the login on that machine, and its tokens stay valid at the provider until
 * they expire or the person signs out there (Task 9).
 */

import { harnessAccepts } from '@podium/harness/metadata'
import { HOME_HARNESSES, type HomeHarness } from '@podium/protocol'

/** The harness whose home holds a login of `type`, if any. */
export function homeHarnessFor(type: string): HomeHarness | undefined {
  return HOME_HARNESSES.find((harness) =>
    harnessAccepts(harness).some((line) => line.type === type && line.deliver.kind === 'home'),
  )
}
