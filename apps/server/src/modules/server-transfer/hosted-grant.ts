/**
 * HOLDING A PASTED IMPORT GRANT (POD-9041). The settings route that starts a move to Podium
 * Cloud calls this before it writes any record: the grant is sealed under the install vault into
 * the move's state (`hosted-credentials.ts`), and the route continues with its SHA-256 only. The
 * move runs in the same self-hosted server process, over the same state directory.
 */

import { join } from 'node:path'
import { stateDir } from '@podium/runtime/local-machine'
import type { SessionStore } from '../../store'
import { HostedMoveCredentials } from './hosted-credentials'

/** The move's sealed credentials, over the install vault of `store`'s database. */
export function hostedMoveCredentials(store: SessionStore, root: string = stateDir()) {
  const vault = () => store.database.installSecrets.installVault
  return new HostedMoveCredentials(join(root, '.server-transfer'), {
    state: () => vault().state(),
    seal: (binding, plaintext) => vault().seal(binding, plaintext),
    open: (binding, sealed) => vault().open(binding, sealed),
  })
}

/** Seal `grant` for the move that will name it; answers its SHA-256. */
export async function holdHostedGrant(store: SessionStore, grant: string): Promise<string> {
  return await hostedMoveCredentials(store).holdGrant(grant)
}
