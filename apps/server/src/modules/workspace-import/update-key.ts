/**
 * A MOVED WORKSPACE'S MACHINES AND THIS DEPLOYMENT'S UPDATE KEY (POD-9045).
 *
 * A machine pins its server's update public key when it pairs and refuses any other key that no
 * signed rotation chain leads to (`acceptsUpdateKeyRotation`). A workspace moved here from a
 * server with its own key brings machines that pin THAT key. So the source, fenced, signs one
 * rotation from its key to the key this deployment stated in the import status, and the package
 * carries it (`manifest.updateKey`). The private key never leaves the source.
 *
 *   - Before the workspace opens, begin and the import job check the rotation: it is signed by
 *     the key the package names and leads to this deployment's CURRENT key. A missing, foreign or
 *     stale rotation refuses the import while the source can still go back to serving.
 *   - The import stores it for the workspace (`MOVE_ROTATION_KEY`), and every hello of the
 *     workspace's machines serves it with the deployment's own chain, so a machine that was
 *     offline during the move, or through later rotations of this deployment's key, follows.
 *   - A source without an update key (its machines pin nothing of it) or a deployment that
 *     publishes none: no rotation, nothing stored, nothing served.
 *
 * This deployment's own key never signs a rotation to another server's: it is not bound to one
 * workspace. A move out of the hosted service keeps the manual `podium update-key trust`.
 */
import { UpdateKeyRotation } from '@podium/protocol'
import { verifyUpdateKeyRotation } from '@podium/runtime/update-key-trust'
import type { PackageManifest } from '../workspace-package/format'

/** Why a package's update key record cannot open here; null when it can. */
export interface UpdateKeyRefusal {
  readonly code:
    | 'update-key-changed'
    | 'update-key-rotation-missing'
    | 'update-key-rotation-invalid'
  readonly message: string
}

/**
 * Check `manifest.updateKey` against `current`, this deployment's update key now (undefined:
 * it publishes none). Null when the workspace's machines can follow.
 */
export function moveUpdateKeyRefusal(
  manifest: Pick<PackageManifest, 'updateKey'>,
  current: string | undefined,
): UpdateKeyRefusal | null {
  const record = manifest.updateKey
  if (record === undefined) return null
  const { publicKey, rotation } = record
  const needed = current !== undefined && current !== publicKey
  if (!needed) {
    if (rotation === null) return null
    return {
      code: 'update-key-changed',
      message:
        "The hosted service's update key changed after your server checked it. Start the move again; your server keeps serving until then.",
    }
  }
  if (rotation === null) {
    return {
      code: 'update-key-rotation-missing',
      message:
        "The package carries no signed rotation from your server's update key to the hosted service's, so your machines could not take updates after the move. Start the move again from an up-to-date server.",
    }
  }
  if (rotation.from !== publicKey || !verifyUpdateKeyRotation(rotation)) {
    return {
      code: 'update-key-rotation-invalid',
      message:
        "The package's update key rotation is not signed by your server's update key. Start the move again.",
    }
  }
  if (rotation.to !== current) {
    return {
      code: 'update-key-changed',
      message:
        "The hosted service's update key changed after your server signed its rotation. Start the move again; your server keeps serving until then.",
    }
  }
  return null
}

/**
 * The rotations a moved-in workspace's machines are served: the deployment's own chain, then
 * the move's rotation, then the deployment's chain again from the key the move led to. Each
 * walk `acceptsUpdateKeyRotation` takes starts at the first link from its pin: a machine pinned
 * to a deployment key walks the first copy; one pinned to the source's key starts at the move
 * and continues through every later rotation of the deployment's key.
 */
export function rotationsWithMove(
  deployment: readonly UpdateKeyRotation[],
  move: UpdateKeyRotation | undefined,
): readonly UpdateKeyRotation[] {
  if (move === undefined) return deployment
  const after = deployment.findIndex((rotation) => rotation.from === move.to)
  return [...deployment, move, ...(after < 0 ? [] : deployment.slice(after))]
}

/**
 * What a returning machine is served, at its hello and with every update grant: the deployment's
 * chain and, in a workspace moved in from a server with its own key, the stored move rotation
 * (`MOVE_ROTATION_KEY`, a JSON rotation). Without a deployment key nothing is served, whatever the
 * workspace holds. The grant carries it because the process that judges a grant may hold a pin
 * that has not yet followed it at a hello (r1 of POD-9045: the daemon's link took the move's
 * rotation; the parent's executor verified with the source's key 10 s later).
 */
export function servedUpdateKeyRotations(
  updatePubkey: string | undefined,
  deployment: readonly UpdateKeyRotation[] | undefined,
  storedMove: string | undefined,
): readonly UpdateKeyRotation[] | undefined {
  if (updatePubkey === undefined || storedMove === undefined) return deployment
  const move = UpdateKeyRotation.safeParse(JSON.parse(storedMove))
  if (!move.success) return deployment
  return rotationsWithMove(deployment ?? [], move.data)
}
