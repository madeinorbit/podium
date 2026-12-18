/**
 * A MACHINE'S CREDENTIAL ON THE LIVE DIRECTORY (POD-9105; contract in
 * `@podium/protocol` live-directory.ts, POD-9106).
 *
 * The directory is a plain GET: there is no socket handshake to prove a key in, so the machine
 * sends one {@link MACHINE_PROOF_HEADER}. A machine on an enrolled key signs a challenge it
 * builds itself; a machine still on a bearer credential sends the token.
 *
 * The key proof is a HELLO SIGNATURE of a challenge with a domain marker in place of the
 * installation id. The daemon never holds its key: its supervisor signs for it, and the
 * supervisor signs only a hello challenge (`signHello`). The supervisor can be older than the
 * daemon after a swap update, so a new signing kind would leave such a daemon unable to resolve
 * at all. A socket hello carries the real installation id and a server-minted nonce and
 * connection id, so neither proof passes as the other.
 */
import {
  LIVE_WHERE_PROOF_DOMAIN,
  MACHINE_PROOF_HEADER,
  type MachineChallenge,
  machineKeyProofHeader,
  machinePairProofHeader,
  machineTokenProofHeader,
} from '@podium/protocol'

/** How long the self-built challenge is good for; the signer refuses an expired one. */
const PROOF_CHALLENGE_LIFE_MS = 60_000

/**
 * The challenge a machine key signs for one directory request: its hello transcript is
 * `liveWhereTranscript` of the protocol, which the server checks.
 */
export function liveWhereChallenge(input: {
  readonly machineId: string
  /** The exact `?workspace=` value the request sends; empty when it sends none. */
  readonly selector: string
  readonly issuedAtMs: number
}): MachineChallenge {
  return {
    type: 'machineChallenge',
    machineId: input.machineId,
    installationId: LIVE_WHERE_PROOF_DOMAIN,
    connectionId: input.selector || '-',
    nonce: String(input.issuedAtMs),
    expiresAtMs: input.issuedAtMs + PROOF_CHALLENGE_LIFE_MS,
  }
}

/** What the machine proves itself with. */
export type MachineLiveCredential =
  | { readonly kind: 'machineKey' }
  | { readonly kind: 'machineToken'; readonly token: string }
  /** A machine pairing with a one-use code; the directory peeks it without spending it. */
  | { readonly kind: 'pairCode'; readonly code: string }

/** The directory request's proof header, for `resolveLive`'s `headers`. */
export async function machineLiveProofHeaders(input: {
  readonly machineId: string
  readonly credential: MachineLiveCredential
  readonly selector: string
  /** Signs a hello challenge with the machine key (the supervisor's `signHello`). */
  readonly sign: (challenge: MachineChallenge) => Promise<string> | string
  readonly now?: () => number
}): Promise<Record<string, string>> {
  if (input.credential.kind === 'machineToken')
    return {
      [MACHINE_PROOF_HEADER]: machineTokenProofHeader(input.machineId, input.credential.token),
    }
  if (input.credential.kind === 'pairCode')
    return {
      [MACHINE_PROOF_HEADER]: machinePairProofHeader(input.machineId, input.credential.code),
    }
  const issuedAtMs = (input.now ?? Date.now)()
  const signature = await input.sign(
    liveWhereChallenge({ machineId: input.machineId, selector: input.selector, issuedAtMs }),
  )
  return {
    [MACHINE_PROOF_HEADER]: machineKeyProofHeader({
      machineId: input.machineId,
      issuedAtMs,
      signature,
    }),
  }
}
