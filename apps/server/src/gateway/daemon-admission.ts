/**
 * A DAEMON LINK IS ADMITTED BEFORE ITS WORKSPACE GOES LIVE (POD-8102; design "Many workspaces
 * per machine process", POD-8084, section 3.2).
 *
 * The upgrade of `/daemon` and `/machine` holds only the workspace's data composition. The
 * socket's first frame is checked on that composition's store: a pairing code that
 * exists, is unused and has not expired (nothing redeemed), a machine that exists and is not
 * revoked and proves its key, a machine token that matches. A key challenge holds only data;
 * its proof must pass before any live hold. The full handshake repeats the admitted frame on
 * its registry, with the same challenge, so it rechecks the credential without another round
 * trip. A code used between the two steps fails in the second, as a used code does today.
 *
 * Pairing-code checks count in the workspace's shared redemption budget before reading the
 * code. Credentials are unchanged; a refused caller costs no registry or idle time.
 */
import {
  type DaemonHandshake,
  type DaemonHandshakeReply,
  isLegacyDaemonFrame,
  legacyReplyFor,
  localVersionSupport,
  type MachineChallenge,
  type PeerHelloRejected,
} from '@podium/protocol'
import { verifyWithMachineKey } from '@podium/runtime/machine-credential'
import { countPairingAttempt, type PairingCodeStore } from '../hub/pairing'
import type { ServerMode } from '../server-mode'
import type { SessionStore } from '../store'
import {
  createDaemonAcceptor,
  type PreparedDaemonAcceptor,
  prepareDaemonFrame,
} from './peer-handshake'

/** What the check reads: rows only. */
export type DaemonAdmissionStore = Pick<PairingCodeStore, 'workspaceId' | 'database'> & {
  readonly machines: Pick<
    SessionStore['machines'],
    'getMachine' | 'getMachineByToken' | 'verifyMachineSignature'
  >
  readonly machinePairingCodes: Pick<SessionStore['machinePairingCodes'], 'peek'>
}

export type DaemonAdmission =
  | { readonly admitted: true; readonly challenge?: MachineChallenge }
  | {
      readonly admitted: false
      /** The refusal in the peer's own dialect: a legacy `pair`/`hello` peer gets its reply. */
      readonly reply: PeerHelloRejected | DaemonHandshakeReply | MachineChallenge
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

/**
 * The ordinary nonce handshake over read-only credential methods. Rotation is proven here,
 * including both signatures (or the old token), but only the live handshake replaces the key.
 * This state belongs to one socket; none of its provisional principal or name is attached.
 */
export function createDaemonAdmissionProof(
  store: DaemonAdmissionStore,
  options: {
    readonly installationId: string | undefined
    readonly connectionId: string
    readonly mode?: ServerMode
  },
): PreparedDaemonAcceptor {
  let rotatedPublicKey: string | undefined
  return createDaemonAcceptor({
    connectionId: options.connectionId,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    machines: {
      installationId: options.installationId,
      async rotateCredential(id, rotation, transcript) {
        const machine = await store.machines.getMachine(id)
        if (
          !machine ||
          machine.revokedAt ||
          machine.supersededBy ||
          rotation.newKeyId !== rotation.newPublicKey ||
          !verifyWithMachineKey(rotation.newPublicKey, transcript, rotation.newSignature)
        )
          return false
        // A lost acknowledgement can present a key the live handshake already installed.
        const current = await store.machines.verifyMachineSignature(
          id,
          transcript,
          rotation.newSignature,
        )
        const previous = rotation.previous
        const proven =
          current ||
          (previous.kind === 'ed25519'
            ? (await store.machines.verifyMachineSignature(id, transcript, previous.signature)) &&
              verifyWithMachineKey(previous.publicKey, transcript, previous.signature)
            : await store.machines.getMachineByToken(id, previous.token))
        if (proven) rotatedPublicKey = rotation.newPublicKey
        return proven
      },
      async authenticateDaemon(frame) {
        const denied = { ok: false as const, reason: 'denied' }
        if (frame.type !== 'hello' || !frame.keyProof) return denied
        const machine = await store.machines.getMachine(frame.machineId)
        if (!machine || machine.revokedAt || machine.supersededBy) return denied
        const { transcript, signature } = frame.keyProof
        const proven = rotatedPublicKey
          ? verifyWithMachineKey(rotatedPublicKey, transcript, signature)
          : await store.machines.verifyMachineSignature(frame.machineId, transcript, signature)
        return proven
          ? { ok: true, machineId: frame.machineId, name: machine.name ?? frame.hostname }
          : denied
      },
    },
  })
}

/**
 * Check a daemon socket's hello and, for a machine key, its proof, without changing credentials.
 * Pairing attempts count before lookup. A challenge never admits to the live composition.
 */
export async function admitDaemonFrame(
  store: DaemonAdmissionStore,
  raw: string | Buffer | ArrayBuffer | Uint8Array,
  now: number = Date.now(),
  proof?: PreparedDaemonAcceptor,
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
  if (
    proof?.challenged &&
    (frame as { credential?: { kind?: unknown } } | null)?.credential?.kind !== 'machineKey'
  )
    return deniedCredential()
  return await admitEnvelope(store, frame, now, raw, proof)
}

async function admitEnvelope(
  store: DaemonAdmissionStore,
  frame: unknown,
  now: number,
  raw: string,
  proof: PreparedDaemonAcceptor | undefined,
): Promise<DaemonAdmission> {
  const credential = (frame as { credential?: unknown } | null)?.credential as
    | { kind?: unknown; code?: unknown; machineHint?: unknown; token?: unknown }
    | undefined
  if (typeof credential !== 'object' || credential === null || typeof credential.kind !== 'string')
    return refused('malformed-hello', 'the first frame carries no credential')
  switch (credential.kind) {
    case 'pairCode': {
      if (typeof credential.code !== 'string') return refused('malformed-hello', 'no code')
      if (!(await countPairingAttempt(store, now))) return refused('auth-failed', PAIR_CODE_REFUSED)
      const grant = await store.machinePairingCodes.peek(credential.code, now)
      return grant === undefined ? refused('auth-failed', PAIR_CODE_REFUSED) : { admitted: true }
    }
    case 'machineKey': {
      if (!proof) return deniedCredential()
      const challenge = proof.challenge
      const { outcome } = await prepareDaemonFrame(proof, raw)
      if (outcome.kind === 'challenge') return { admitted: false, reply: outcome.reply }
      return outcome.kind === 'established' && challenge !== undefined
        ? { admitted: true, challenge }
        : deniedCredential()
    }
    case 'machineToken': {
      if (typeof credential.token !== 'string') return refused('malformed-hello', 'no token')
      if (typeof credential.machineHint !== 'string') return deniedCredential()
      return (await store.machines.getMachineByToken(credential.machineHint, credential.token))
        ? { admitted: true }
        : deniedCredential()
    }
    default:
      return deniedCredential()
  }
}
