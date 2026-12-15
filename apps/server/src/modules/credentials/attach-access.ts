/**
 * THE STEP THAT SENDS A SECRET TO A DAEMON (credential management §8, "What
 * crosses the wire"; epic plan Task 5).
 *
 * The resolver's plan never holds a secret. This turns it into the `access`
 * field of the frame that starts a process, for the daemon that is connected
 * for the machine NOW, or refuses. For a vault credential the order is fixed
 * and every check runs before the vault is read:
 *
 *  - no daemon connected: `machine-offline` (a secret is never queued for a
 *    socket that does not exist yet);
 *  - the daemon did not offer `CAP_SESSION_ACCESS`: `daemon-too-old` (an
 *    older daemon would drop the field and start the harness on the
 *    machine's own login);
 *  - the server judged the connection `plain`: `connection-not-encrypted`.
 *
 * A home other than `default` needs the capability and reads no secret. No
 * credential returns no field, so a launch on the harness's own login is
 * unchanged on any daemon and any connection. Each refusal records a `refuse`
 * event and each delivery a `deliver` event; neither ever holds the secret.
 *
 * A TYPE PODIUM RENEWS (the ChatGPT plan, §11) is not handed over as stored:
 * the vault holds a token set, and what a harness needs is one access token
 * with enough time left. `issueToken` (the keeper, bound by the composition
 * root) issues it, and it is the only secret such a delivery carries.
 */

import {
  CREDENTIAL_TYPES,
  type CredentialId,
  type CredentialTypeId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { type AccessField, CAP_SESSION_ACCESS } from '@podium/protocol'
import type { DaemonLinkKind } from '../../gateway/daemon-link-kind'
import type { SessionStore } from '../../store'
import {
  ACCESS_REFUSAL_MESSAGES,
  type AccessRefusal,
  type AccessRefused,
  refuse,
  type SessionAccess,
} from './access'
import { recordCredentialEvent } from './events'
import { SecretUnavailableError, withSecret } from './vault'

export interface AttachAccessDeps {
  store: Pick<SessionStore, 'credentials' | 'vault' | 'settingsAudit'>
  /** Did the daemon connected for this machine negotiate `cap`? */
  daemonSupports(machineId: MachineId, cap: string): boolean
  /**
   * The server's own judgement of that daemon's connection, with the
   * workspace's trusted networks read now; undefined: none.
   */
  daemonLinkKind(machineId: MachineId): Promise<DaemonLinkKind | undefined>
  /**
   * An access token for a credential whose type Podium renews, and when it
   * expires. Throws a refusal-carrying error (`CredentialRefusal`) when the
   * credential cannot be used. Absent: such a credential is refused.
   */
  issueToken?(
    credentialId: CredentialId,
    to: AttachTarget,
  ): Promise<{ secret: string; expiresAt: number }>
}

export interface AttachTarget {
  machineId: MachineId
  /** Named on the trail when the session already has an id. */
  sessionId?: SessionId
  /** The person the session runs for. */
  actingUserId: UserId
  /**
   * The access is sent to a process that is already running (a reconnect's
   * `sessionAccessRefresh`), not with a process start.
   */
  refresh?: true
}

export type AttachedAccess = { ok: true; access?: AccessField } | AccessRefused

/** Why the vault could not hand over a secret, as the refusal a person reads. */
const SECRET_REFUSAL: Record<SecretUnavailableError['reason'], AccessRefusal> = {
  'not-found': 'not-found',
  revoked: 'revoked',
  'no-secret': 'needs-attention',
  'needs-attention': 'needs-attention',
}

/** The harness's own directory: no credential needs to be sent for it. */
const DEFAULT_HOME = 'default'

/**
 * Use the attached access only inside `use`, awaiting its frame send. An env
 * secret stays in a borrowed buffer: its getter decodes only when the frame
 * encoder reads it. After `use` settles the getter refuses and the buffer is
 * wiped. JSON's resulting strings and issued OAuth tokens cannot be wiped.
 */
export async function attachAccess<T>(
  deps: AttachAccessDeps,
  plan: SessionAccess,
  to: AttachTarget,
  use: (attached: AttachedAccess) => Promise<T>,
): Promise<T> {
  if (!plan.ok) return await use(plan)
  const credentialId = plan.credentialId
  if (credentialId === null) return await use({ ok: true })
  const { delivery } = plan
  const capable = deps.daemonSupports(to.machineId, CAP_SESSION_ACCESS)
  const context = {
    credentialId,
    actingUserId: to.actingUserId,
    machineId: to.machineId,
    ...(to.sessionId ? { sessionId: to.sessionId } : {}),
  }
  if (delivery.kind === 'home') {
    if (delivery.homeId === DEFAULT_HOME && !capable) return await use({ ok: true })
    if (!capable)
      return await use(await refuse(deps.store, await refusalForMissingCap(deps, to), context))
    await delivered(deps, credentialId, to, 'home')
    return await use({ ok: true, access: { credentialId, delivery } })
  }
  if (!capable)
    return await use(await refuse(deps.store, await refusalForMissingCap(deps, to), context))
  if ((await deps.daemonLinkKind(to.machineId)) === 'plain') {
    return await use(await refuse(deps.store, 'connection-not-encrypted', context))
  }
  const useSecret = async (secret: Buffer): Promise<T> => {
    await delivered(deps, credentialId, to, 'env')
    let active = true
    try {
      return await use({
        ok: true,
        access: {
          credentialId,
          delivery: {
            kind: 'env',
            variable: delivery.variable,
            get secret() {
              if (!active) throw new Error('The credential delivery scope has ended.')
              return secret.toString('utf8')
            },
          },
        },
      })
    } finally {
      active = false
    }
  }
  const type = (await deps.store.credentials.get(credentialId))?.type
  if (type !== undefined && CREDENTIAL_TYPES[type as CredentialTypeId]?.renewal === 'podium') {
    if (!deps.issueToken) return await use(await refuse(deps.store, 'needs-attention', context))
    let issued: string
    try {
      issued = (await deps.issueToken(credentialId, to)).secret
    } catch (error) {
      const refusal = refusalOf(error)
      if (!refusal) throw error
      return await use(await refuse(deps.store, refusal, context))
    }
    const secret = Buffer.from(issued, 'utf8')
    try {
      return await useSecret(secret)
    } finally {
      secret.fill(0)
    }
  } else {
    let opened = false
    try {
      return await withSecret(deps.store, credentialId, async (secret) => {
        opened = true
        return await useSecret(secret)
      })
    } catch (error) {
      if (opened || !(error instanceof SecretUnavailableError)) throw error
      return await use(await refuse(deps.store, SECRET_REFUSAL[error.reason], context))
    }
  }
}

/**
 * THE CHECKS OF {@link attachAccess}, WITHOUT OPENING THE SECRET (POD-7758): a new session's
 * start is decided when its row is written, and its secret is read only when the daemon starts
 * the process (the start material, which runs `attachAccess` again). A daemon connected now that
 * is too old or on a plain link refuses the start at once, as `attachAccess` would; a machine
 * with no daemon connected is no refusal here (the start waits for it). A stored secret the
 * vault could not open, or none at all, refuses as the read would. Nothing is recorded for a
 * start that passes: `deliver` is the delivery's own event.
 */
export async function checkDelivery(
  deps: Pick<AttachAccessDeps, 'store' | 'daemonSupports' | 'daemonLinkKind'>,
  plan: SessionAccess,
  to: AttachTarget,
): Promise<{ ok: true } | AccessRefused> {
  if (!plan.ok) return plan
  const credentialId = plan.credentialId
  if (credentialId === null) return { ok: true }
  const { delivery } = plan
  const context = {
    credentialId,
    actingUserId: to.actingUserId,
    machineId: to.machineId,
    ...(to.sessionId ? { sessionId: to.sessionId } : {}),
  }
  const link = await deps.daemonLinkKind(to.machineId)
  const needsCap = delivery.kind === 'env' || delivery.homeId !== DEFAULT_HOME
  if (link !== undefined && needsCap && !deps.daemonSupports(to.machineId, CAP_SESSION_ACCESS)) {
    return await refuse(deps.store, 'daemon-too-old', context)
  }
  if (delivery.kind === 'home') return { ok: true }
  if (link === 'plain') return await refuse(deps.store, 'connection-not-encrypted', context)
  const type = (await deps.store.credentials.get(credentialId))?.type
  if (type !== undefined && CREDENTIAL_TYPES[type as CredentialTypeId]?.renewal === 'podium') {
    return { ok: true }
  }
  const latest = await deps.store.credentials.latestSecret(credentialId)
  if (!latest) return await refuse(deps.store, SECRET_REFUSAL['no-secret'], context)
  if (!latest.openable) return await refuse(deps.store, SECRET_REFUSAL['needs-attention'], context)
  return { ok: true }
}

/** The refusal an issuer's error carries (`CredentialRefusal`), if it is one. */
function refusalOf(error: unknown): AccessRefusal | undefined {
  if (!(error instanceof Error) || !('refusal' in error)) return undefined
  const refusal = (error as { refusal: unknown }).refusal
  return typeof refusal === 'string' && refusal in ACCESS_REFUSAL_MESSAGES
    ? (refusal as AccessRefusal)
    : undefined
}

/** No capability: either no daemon is there at all, or it is an older one. */
async function refusalForMissingCap(
  deps: AttachAccessDeps,
  to: AttachTarget,
): Promise<AccessRefusal> {
  return (await deps.daemonLinkKind(to.machineId)) === undefined
    ? 'machine-offline'
    : 'daemon-too-old'
}

async function delivered(
  deps: AttachAccessDeps,
  credentialId: CredentialId,
  to: AttachTarget,
  how: 'env' | 'home',
): Promise<void> {
  await recordCredentialEvent(deps.store, {
    kind: 'deliver',
    credentialId,
    actorUserId: to.actingUserId,
    machineId: to.machineId,
    ...(to.sessionId ? { sessionId: to.sessionId } : {}),
    detail: how,
  })
}
