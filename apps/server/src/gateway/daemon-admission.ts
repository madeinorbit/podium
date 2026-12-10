/**
 * A DAEMON LINK IS ADMITTED BEFORE ITS WORKSPACE GOES LIVE (POD-8102; design "Many workspaces
 * per machine process", POD-8084, section 3.2).
 *
 * The upgrade of `/daemon` and `/machine` holds only the workspace's data composition. The
 * socket's first frame is checked READ-ONLY on that composition's store: a pairing code that
 * exists, is unused and has not expired (nothing redeemed), a machine that exists and is not
 * revoked, a machine token that matches. Only a frame that passes loads the live composition;
 * the full handshake then runs on its registry with the same frame again, and it redeems the
 * code, issues the key challenge and checks its proof. A code used between the two steps fails
 * in the second, as a used code does today.
 *
 * A refused caller costs one store open: no registry, no write, no idle time.
 */
import {
  type DaemonHandshake,
  type DaemonHandshakeReply,
  isLegacyDaemonFrame,
  legacyReplyFor,
  localVersionSupport,
  type PeerHelloRejected,
} from '@podium/protocol'
import type { SessionStore } from '../store'

/** What the check reads: rows only. */
export type DaemonAdmissionStore = {
  readonly machines: Pick<SessionStore['machines'], 'getMachine' | 'getMachineByToken'>
  readonly machinePairingCodes: Pick<SessionStore['machinePairingCodes'], 'peek'>
}

export type DaemonAdmission =
  | { readonly admitted: true }
  | {
      readonly admitted: false
      /** The refusal in the peer's own dialect: a legacy `pair`/`hello` peer gets its reply. */
      readonly reply: PeerHelloRejected | DaemonHandshakeReply
    }

const refused = (reason: PeerHelloRejected['reason'], message?: string): DaemonAdmission => ({
  admitted: false,
  reply: { type: 'peerHelloRejected', reason, ...(message === undefined ? {} : { message }) },
})

/**
 * The handshake's own answers, word for word: a pairing code's refusal is the one message a
 * peer may read (packages/protocol machine-pair-code.ts); every other credential failure is the
 * generic denial, so a dial learns nothing about which machines exist.
 */
const PAIR_CODE_REFUSED = 'invalid or expired code'
const deniedCredential = (): DaemonAdmission => refused('auth-failed')

/** How long a socket may take to send its first frame before it is closed. */
export const DAEMON_ADMISSION_TIMEOUT_MS = 10_000

/**
 * Check a daemon socket's first frame on the store, writing nothing. A credential kind this
 * check does not read (an operator channel, a delegation) is admitted: the full handshake
 * decides it.
 */
export async function admitDaemonFrame(
  store: DaemonAdmissionStore,
  raw: string | Buffer | ArrayBuffer | Uint8Array,
  now: number = Date.now(),
): Promise<DaemonAdmission> {
  if (typeof raw !== 'string') return refused('unexpected-frame', 'a handshake is text')
  let frame: unknown
  try {
    frame = JSON.parse(raw)
  } catch {
    return refused('malformed-hello', 'the first frame is not a handshake')
  }
  // A pre-envelope `pair`/`hello` comes only from a daemon older than every supported one: it
  // gets the update answer, in its own dialect so it can show it (no legacy path, operator
  // 2026-12-10). Today's daemon dials with the envelope (`packages/protocol` dialer.ts).
  if (isLegacyDaemonFrame(frame)) {
    const update: PeerHelloRejected = {
      type: 'peerHelloRejected',
      reason: 'unsupported-version',
      message: 'peer wire version too old',
      support: localVersionSupport(),
    }
    return { admitted: false, reply: legacyReplyFor(frame as DaemonHandshake, update) }
  }
  return await admitEnvelope(store, frame, now)
}

async function admitEnvelope(
  store: DaemonAdmissionStore,
  frame: unknown,
  now: number,
): Promise<DaemonAdmission> {
  const credential = (frame as { credential?: unknown } | null)?.credential as
    | { kind?: unknown; code?: unknown; machineHint?: unknown; token?: unknown }
    | undefined
  if (typeof credential !== 'object' || credential === null || typeof credential.kind !== 'string')
    return refused('malformed-hello', 'the first frame carries no credential')
  switch (credential.kind) {
    case 'pairCode': {
      if (typeof credential.code !== 'string') return refused('malformed-hello', 'no code')
      const grant = await store.machinePairingCodes.peek(credential.code, now)
      return grant === undefined ? refused('auth-failed', PAIR_CODE_REFUSED) : { admitted: true }
    }
    case 'machineKey': {
      if (typeof credential.machineHint !== 'string')
        return refused('malformed-hello', 'no machine named')
      const machine = await store.machines.getMachine(credential.machineHint)
      return machine === undefined || machine.revokedAt ? deniedCredential() : { admitted: true }
    }
    case 'machineToken': {
      if (typeof credential.token !== 'string') return refused('malformed-hello', 'no token')
      if (typeof credential.machineHint !== 'string') return { admitted: true }
      return (await store.machines.getMachineByToken(credential.machineHint, credential.token))
        ? { admitted: true }
        : deniedCredential()
    }
    default:
      return { admitted: true }
  }
}
