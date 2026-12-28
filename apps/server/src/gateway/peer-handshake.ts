import { randomBytes } from 'node:crypto'
import { asMachineId, PRE_AUTH_VALUE_BUDGET, withinValueBudget } from '@podium/model'
import {
  CAP_CONTEXT_OBSERVATION_V1,
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import { verifyWithMachineKey } from '@podium/runtime/machine-credential'
/**
 * THE GATEWAY'S HANDSHAKE COMPOSITION ROOT — where `wsServer` meets the shared
 * framing of ADR 5 D3 and the strategy modules of D5.
 *
 * `wsServer` keeps the socket, the heartbeat and the backpressure; this file owns
 * "who is this peer", and it owns it for every role through ONE acceptor. The
 * legacy `pair`/`hello` frames are translated in at the door
 * (`helloFromLegacyDaemonFrame`) and translated back out on the way home, so a
 * shipped daemon reaches the same strategies and the same principal as an
 * envelope peer without a second auth path (POD-308).
 */

import type { MachineId, UserId } from '@podium/model'
import {
  type AcceptorStep,
  CAP_CHECKOUT_CHANGED_V1,
  CAP_CREDENTIAL_IDENTITY_GUARD,
  CAP_DAEMON_GEOMETRY_APPLIED,
  CAP_MACHINE_PROCESSES_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_REPO_ROOT_CHECK,
  CAP_SESSION_ACCESS,
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CAP_TERMINAL_PICTURE_V1,
  CAP_TOPICS_V1,
  type CapabilityRef,
  createDefaultAuthRegistry,
  createHandshakeAcceptor,
  type DaemonHandshake,
  type DaemonHandshakeReply,
  type DeviceId,
  type HandshakeAcceptor,
  helloFromLegacyDaemonFrame,
  isLegacyDaemonFrame,
  legacyReplyFor,
  type MachineChallenge,
  type MachinePrincipal,
  machineHelloTranscript,
  machineRotationTranscript,
  negotiateVersion,
  type PeerBuild,
  PeerHello,
  type PeerHelloReply,
} from '@podium/protocol'
import {
  CAP_CHAT_HISTORY_PROBLEM_V1,
  CAP_DELIVERY_ACCEPTED,
  CAP_DELIVERY_NOT_IN_CONVERSATION,
  CAP_GIT_CREDENTIAL_V1,
} from '@podium/protocol/daemon'
import type { ServerMode } from '../server-mode'
import { daemonWireSupportForMode } from './client-upgrade'
import {
  createResolvedMachineDirectory,
  type MachineAuthenticationInput,
  type MachineAuthenticator,
  type ResolvedMachineAuthenticator,
  resolvedMachineAuthenticator,
} from './machine-directory'

/**
 * Capability minting. Today's capabilities are minted per call by the existing
 * policy layer (`capabilityForSession`, `OPERATOR`); what the handshake needs is a
 * stable REFERENCE it can hand the command layer, so the reference names the
 * subject and the command layer resolves rights live (ADR 3 D8 / D16).
 *
 * A reference — not a scope. There is deliberately no path here through which a
 * scope could be embedded and then go stale.
 */
export const gatewayCapabilityMinter = {
  forUser: (user: UserId, device: DeviceId): CapabilityRef =>
    `cap:user:${user}:${device}` as CapabilityRef,
  forMachine: (machine: MachineId): CapabilityRef => `cap:machine:${machine}` as CapabilityRef,
  forDelegation: (delegation: string): CapabilityRef =>
    `cap:delegation:${delegation}` as CapabilityRef,
}

export interface DaemonAcceptorDeps {
  readonly mode?: ServerMode
  readonly machines: MachineAuthenticator
  readonly connectionId: string
  /** Recovery-only authenticates durable rows without refreshing them. */
  readonly verifyOnly?: boolean
  /** Which plane this connection is: the supervisor plane records its own presence. */
  readonly source?: 'supervisor' | 'legacy-daemon'
}

interface ResolvedDaemonAcceptorDeps {
  readonly mode?: ServerMode
  readonly machines: ResolvedMachineAuthenticator
  readonly connectionId: string
  readonly verifyOnly?: boolean
  readonly source?: 'supervisor' | 'legacy-daemon'
}

export interface PreparedDaemonAcceptor {
  readonly kind: 'preparedDaemonAcceptor'
  readonly deps: DaemonAcceptorDeps
  challenge?: MachineChallenge
  challenged?: boolean
}

/**
 * The `/daemon` acceptor. `preAuthNonHandshake: 'ignore'` never delivers a frame before
 * authentication; the socket transport treats that outcome as a terminal refusal.
 *
 * Console admission uses the shared identity boundary on `/client`. This
 * registry serves machine handshakes and refuses person credentials.
 */
const createResolvedDaemonAcceptor = (deps: ResolvedDaemonAcceptorDeps): HandshakeAcceptor =>
  createHandshakeAcceptor({
    support: daemonWireSupportForMode(deps.mode ?? 'self-hosted'),
    registry: createDefaultAuthRegistry({
      machines: createResolvedMachineDirectory(deps.machines, {
        ...(deps.verifyOnly ? { verifyOnly: true } : {}),
        ...(deps.source ? { source: deps.source } : {}),
      }),
      mint: gatewayCapabilityMinter,
    }),
    supportedCaps: [
      CAP_CONTEXT_OBSERVATION_V1,
      CAP_TERMINAL_OUTPUT_BINARY_V1,
      CAP_TERMINAL_PICTURE_V1,
      CAP_TERMINAL_INPUT_BINARY_V1,
      // POD-3239: a daemon that reports the grid it APPLIED. Supported here from
      // the moment the frame exists so the negotiation is in place; the session
      // module reads the accepted set to choose its geometry writer path.
      CAP_DAEMON_GEOMETRY_APPLIED,
      CAP_CREDENTIAL_IDENTITY_GUARD,
      // Credential management §8: this server sends a session's credential in
      // `access`, only to a daemon that accepted this.
      CAP_SESSION_ACCESS,
      // POD-4886: this server reads the delivery outcome `accepted`; a daemon
      // sends it only once this is accepted.
      CAP_DELIVERY_ACCEPTED,
      // POD-4887: this server reads a proven "not delivered" cause
      // (`dropped-by-agent`, `not-recorded`, `agent-exited`) on `failed`.
      CAP_DELIVERY_NOT_IN_CONVERSATION,
      // ADR 7 Amendment 2 (POD-5800): this server sends topicWatch demand and
      // reads topicPublish; a daemon that accepts it samples only on demand.
      CAP_TOPICS_V1,
      CAP_CHECKOUT_CHANGED_V1,
      CAP_MACHINE_PROCESSES_V1,
      // POD-7689: this server sends settings to, and reads the held list of, a daemon that
      // accepted this.
      MACHINE_SETTINGS_CAPABILITY,
      // POD-7503: root-addressed file and repo-op requests are checked against
      // their repository on disk; the server sends them only when accepted.
      CAP_REPO_ROOT_CHECK,
      // POD-7688: this server hands machine commands to a daemon that accepted this, and
      // reads its marks and command reports.
      CAP_MACHINE_COMMANDS_V1,
      // POD-7682: this server stores the agent state a daemon reports as a whole value.
      CAP_SESSION_AGENT_STATE_V1,
      // POD-7684: this server asks a daemon that accepted this for the sessions it holds after
      // every connect, applies the list in one pass and stores the durable end of a session.
      CAP_MACHINE_SESSIONS_HELD_V1,
      // POD-7725: this server answers a daemon's report handshake and saves its report batches;
      // a daemon sends its reports only to a server that accepted this.
      CAP_MACHINE_REPORTS_V1,
      // POD-8022: this server asks a daemon that accepted this machine queries, on the two
      // generic frames, and reads their answers.
      CAP_MACHINE_QUERIES_V1,
      // POD-9195: this server stores why a session's history keeps failing to come up.
      CAP_CHAT_HISTORY_PROBLEM_V1,
      // POD-9341: this server answers a cloud sandbox's git calls, and asks a member's machine for
      // its git login and identity.
      CAP_GIT_CREDENTIAL_V1,
    ],
    transport: {
      endpoint: '/daemon',
      connectionId: deps.connectionId,
    },
    preAuthNonHandshake: 'ignore',
  })

export const createDaemonAcceptor = (deps: DaemonAcceptorDeps): PreparedDaemonAcceptor => ({
  kind: 'preparedDaemonAcceptor',
  deps,
})

/**
 * The authenticated parent-owned machine plane; no legacy frame adapter.
 *
 * PREPARED, not eager. The acceptor this resolves to is synchronous, and the
 * authenticator behind it is not — so the credential is resolved once by
 * {@link prepareDaemonFrame} before the frame enters the acceptor, exactly as the
 * daemon plane does. Handing the async authenticator straight to the acceptor
 * would put a promise in the slot admission is decided on, and a promise is
 * always truthy (POD-3469).
 */
export const createMachineSupervisorAcceptor = (
  deps: DaemonAcceptorDeps,
): PreparedDaemonAcceptor => ({
  kind: 'preparedDaemonAcceptor',
  deps: { ...deps, source: 'supervisor' },
})

export type DaemonFrameOutcome =
  | { readonly kind: 'ignored' }
  | { readonly kind: 'challenge'; readonly reply: MachineChallenge }
  | {
      readonly kind: 'established'
      /**
       * THE TRANSPORT PRINCIPAL. Handed straight to the gateway mux so every
       * routed frame carries it (ADR 3 D7 / ADR 5 D5): the machine is what the
       * DIRECTORY verified, never anything a frame body claims. `machineId` is
       * kept as a convenience projection of `principal.machine` and is the same
       * value by construction.
       */
      readonly principal: MachinePrincipal
      readonly machineId: MachineId
      readonly name: string
      /** The legacy reply to send BEFORE attaching (see `wireDaemonSocket`). */
      readonly reply: DaemonHandshakeReply | PeerHelloReply
      readonly pairingGrant: unknown
      /** Peer-asserted build metadata; recorded only after this step authenticates. */
      readonly build?: PeerBuild
      /** The capability offer from the authenticated hello, before intersection. */
      readonly offeredCaps: string[]
      /** The actual negotiated intersection; only these may select a transport. */
      readonly acceptedCaps: string[]
    }
  | { readonly kind: 'rejected'; readonly reply: DaemonHandshakeReply | PeerHelloReply }
  | { readonly kind: 'deliver'; readonly machineId: MachineId; readonly raw: string }

/**
 * Feed one pre- or post-handshake frame to the acceptor and translate the step
 * into what the socket must do, including the legacy reply shape when the peer
 * spoke legacy frames.
 */
const receiveResolvedDaemonFrame = (
  acceptor: HandshakeAcceptor,
  raw: string,
): DaemonFrameOutcome => {
  const legacy = asLegacyFrame(raw)
  const step: AcceptorStep = acceptor.receive(
    legacy === null ? raw : JSON.stringify(helloFromLegacyDaemonFrame(legacy)),
  )
  const reply = (envelope: PeerHelloReply): DaemonHandshakeReply | PeerHelloReply =>
    legacy === null ? envelope : legacyReplyFor(legacy, envelope)

  switch (step.action) {
    case 'ignore':
      return { kind: 'ignored' }
    case 'reject':
      return { kind: 'rejected', reply: reply(step.reply) }
    case 'establish': {
      const principal = step.peer.principal
      // The `/daemon` endpoint resolves the `machine` role, so a non-machine
      // principal here would mean the registry was mis-wired. Fail closed.
      if (principal.kind !== 'machine')
        return {
          kind: 'rejected',
          reply: reply({ type: 'peerHelloRejected', reason: 'unknown-role' }),
        }
      const hello =
        legacy === null ? PeerHello.parse(JSON.parse(raw)) : helloFromLegacyDaemonFrame(legacy)
      return {
        kind: 'established',
        principal,
        machineId: principal.machine,
        name: step.peer.name ?? principal.machine,
        reply: reply(step.reply),
        pairingGrant: step.peer.directoryContext,
        offeredCaps: [...hello.caps],
        acceptedCaps: [...step.peer.caps.accepted],
        ...(hello.build === undefined ? {} : { build: hello.build }),
      }
    }
    case 'deliver': {
      const principal = step.peer.principal
      if (principal.kind !== 'machine') return { kind: 'ignored' }
      return {
        kind: 'deliver',
        // Every delivered frame is stamped with the authenticated machine — the
        // transport principal, never anything in the frame.
        machineId: principal.machine,
        raw: step.raw,
      }
    }
  }
}

export interface PreparedDaemonFrame {
  readonly acceptor?: HandshakeAcceptor
  readonly outcome: DaemonFrameOutcome
}

/**
 * Run the protocol's ordering/version checks synchronously to discover the one
 * credential request, await that request outside the acceptor, then replay the
 * frame through a one-shot resolved directory. Invalid and non-handshake frames
 * never touch the store.
 */
export async function prepareDaemonFrame(
  prepared: PreparedDaemonAcceptor,
  raw: string,
): Promise<PreparedDaemonFrame> {
  let rotatedPublicKey: string | undefined
  let request: MachineAuthenticationInput | undefined
  // verifyOnly and source travel WITH the deps. They are what makes a
  // recovery-only handshake read-only and what tells the directory which plane
  // this connection is; dropping them here silently reinstated the row-touching
  // write on the recovery path and lost supervisor attribution entirely.
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    decoded = null
  }
  // Nobody is authenticated yet: a frame holding more values than a full hello is
  // never walked by a schema here (POD-8679). The acceptor below refuses it too.
  const inventoryHello = withinValueBudget(decoded, PRE_AUTH_VALUE_BUDGET)
    ? PeerHello.safeParse(decoded)
    : ({ success: false } as const)
  if (inventoryHello.success && inventoryHello.data.credential.kind === 'machineKey') {
    const hello = inventoryHello.data
    const credential = inventoryHello.data.credential
    const refuse = (): PreparedDaemonFrame => ({
      outcome: { kind: 'rejected', reply: { type: 'peerHelloRejected', reason: 'auth-failed' } },
    })
    const support = daemonWireSupportForMode(prepared.deps.mode ?? 'self-hosted')
    if (
      (hello.peerRole !== undefined && hello.peerRole !== 'machine') ||
      !negotiateVersion({ min: hello.vmin ?? hello.v, max: hello.v }, support).ok
    )
      return refuse()
    if (!credential.proof) {
      if (prepared.challenged || !prepared.deps.machines.installationId) return refuse()
      prepared.challenged = true
      const challenge: MachineChallenge = {
        type: 'machineChallenge',
        machineId: credential.machineHint,
        installationId: prepared.deps.machines.installationId,
        connectionId: prepared.deps.connectionId,
        nonce: randomBytes(32).toString('base64url'),
        expiresAtMs: Date.now() + 30_000,
      }
      prepared.challenge = challenge
      return { outcome: { kind: 'challenge', reply: challenge } }
    }
    const challenge = prepared.challenge
    // Consume before any async work, including a failed signature verification.
    delete prepared.challenge
    if (
      !challenge ||
      Date.now() >= challenge.expiresAtMs ||
      challenge.machineId !== credential.machineHint ||
      challenge.installationId !== prepared.deps.machines.installationId ||
      challenge.installationId !== credential.proof.installationId ||
      challenge.connectionId !== prepared.deps.connectionId ||
      challenge.connectionId !== credential.proof.connectionId ||
      challenge.nonce !== credential.proof.nonce
    )
      return refuse()
    if (credential.rotation) {
      if (
        prepared.deps.verifyOnly ||
        !prepared.deps.machines.rotateCredential ||
        !verifyWithMachineKey(
          credential.rotation.newPublicKey,
          machineHelloTranscript(challenge),
          credential.proof.signature,
        ) ||
        !(await prepared.deps.machines.rotateCredential(
          asMachineId(credential.machineHint),
          credential.rotation,
          machineRotationTranscript(
            challenge,
            credential.rotation.newKeyId,
            credential.rotation.newPublicKey,
          ),
        ))
      )
        return refuse()
      rotatedPublicKey = credential.rotation.newPublicKey
    }
  }
  // S7 enrolls new identities with keypairs only. A shipped token-only envelope
  // daemon cannot supply that key: say so before the wire gate, without redeeming
  // its code or inspecting a machine row. Keep all credential/identity failures
  // behind the generic denial.
  if (
    inventoryHello.success &&
    inventoryHello.data.credential.kind === 'pairCode' &&
    inventoryHello.data.credential.publicKey === undefined
  ) {
    const version = inventoryHello.data.build?.appVersion
    return {
      outcome: {
        kind: 'rejected',
        reply: {
          type: 'peerHelloRejected',
          reason: 'auth-failed',
          message: `Daemon ${version ?? 'unknown version'} cannot pair with this server: keypair enrollment is required; install the current daemon and pair again.`,
        },
      },
    }
  }
  const carried = {
    ...(inventoryHello.success && inventoryHello.data.bindingSessionIds !== undefined
      ? { bindingSessionIds: inventoryHello.data.bindingSessionIds }
      : {}),
    ...(prepared.deps.verifyOnly ? { verifyOnly: true as const } : {}),
    ...(prepared.deps.source ? { source: prepared.deps.source } : {}),
  }
  const probe = createResolvedDaemonAcceptor({
    connectionId: prepared.deps.connectionId,
    mode: prepared.deps.mode ?? 'self-hosted',
    ...carried,
    machines: {
      authenticateDaemon(frame) {
        request = frame
        return { ok: false, reason: 'credential resolution pending' }
      },
    },
  })
  const probed = receiveResolvedDaemonFrame(probe, raw)
  const requested = request
  if (requested === undefined) {
    return probed.kind === 'rejected' ? { acceptor: probe, outcome: probed } : { outcome: probed }
  }

  // S7 enrolls new identities with keypairs only. A shipped token-only daemon
  // cannot supply that key: say so without redeeming its code or inspecting a
  // machine row. Keep all credential/identity failures behind the generic denial.
  if (requested.type === 'pair' && requested.publicKey === undefined) {
    const version = inventoryHello.success ? inventoryHello.data.build?.appVersion : undefined
    const reply: PeerHelloReply = {
      type: 'peerHelloRejected',
      reason: 'auth-failed',
      message: `Daemon ${version ?? 'unknown version'} cannot pair with this server: keypair enrollment is required; install the current daemon and pair again.`,
    }
    const legacy = asLegacyFrame(raw)
    return { outcome: { kind: 'rejected', reply: legacy ? legacyReplyFor(legacy, reply) : reply } }
  }

  // PASS THE OPTIONS. verifyOnly is enforced INSIDE the service's
  // authenticateDaemon, not by the directory that wraps it, so calling the
  // authenticator bare performs the row touch this flag exists to prevent -- and
  // a recovery-only handshake, which holds a QUERY-ONLY database, must not write.
  const result = await prepared.deps.machines.authenticateDaemon(requested, carried)
  // A PAIRING REFUSED BY THE WORKSPACE'S PLAN (POD-8439) says so: the code was valid, so the
  // words disclose nothing about any identity, and `podium machine pair` prints them.
  if (requested.type === 'pair' && !result.ok && result.peerMessage !== undefined) {
    const reply: PeerHelloReply = {
      type: 'peerHelloRejected',
      reason: 'auth-failed',
      message: result.peerMessage,
    }
    const legacy = asLegacyFrame(raw)
    return { outcome: { kind: 'rejected', reply: legacy ? legacyReplyFor(legacy, reply) : reply } }
  }
  const acceptor = createResolvedDaemonAcceptor({
    connectionId: prepared.deps.connectionId,
    mode: prepared.deps.mode ?? 'self-hosted',
    ...carried,
    machines: resolvedMachineAuthenticator(requested, result),
  })
  const outcome = receiveResolvedDaemonFrame(acceptor, raw)
  if (rotatedPublicKey && outcome.kind === 'established' && outcome.reply.type === 'peerHelloOk') {
    return {
      acceptor,
      outcome: { ...outcome, reply: { ...outcome.reply, enrolledPublicKey: rotatedPublicKey } },
    }
  }
  return { acceptor, outcome }
}

export function receiveDaemonFrame(acceptor: HandshakeAcceptor, raw: string): DaemonFrameOutcome
export function receiveDaemonFrame(
  acceptor: PreparedDaemonAcceptor,
  raw: string,
): Promise<DaemonFrameOutcome>
export function receiveDaemonFrame(
  acceptor: HandshakeAcceptor | PreparedDaemonAcceptor,
  raw: string,
): DaemonFrameOutcome | Promise<DaemonFrameOutcome> {
  if ('receive' in acceptor) return receiveResolvedDaemonFrame(acceptor, raw)
  return prepareDaemonFrame(acceptor, raw).then((prepared) => prepared.outcome)
}

/** A frame on an established link, its text parsed once (POD-8714). */
export type EstablishedDaemonFrame =
  | { readonly kind: 'deliver'; readonly decoded: unknown; readonly type: string | undefined }
  | { readonly kind: 'rejected'; readonly reply: DaemonHandshakeReply | PeerHelloReply }
  | { readonly kind: 'malformed'; readonly error: unknown }
  | { readonly kind: 'ignored' }

/** The frame types the acceptor must see on a live link: each one is a second handshake. */
const HANDSHAKE_FRAME_TYPES: ReadonlySet<string> = new Set(['peerHello', 'hello', 'pair'])

/**
 * ONE PARSE PER FRAME ON AN ESTABLISHED LINK (POD-8714). Through {@link receiveDaemonFrame}, the
 * legacy adapter and the acceptor's order check each parsed the text to read its `type`, and the
 * message schema parsed it a third time. Here it is parsed once, and the decoded value is what the
 * caller validates. Only a frame typed as a handshake, or any frame once the acceptor has refused,
 * still goes through the acceptor, which refuses it exactly as before.
 */
export function receiveEstablishedDaemonFrame(
  acceptor: HandshakeAcceptor,
  raw: string,
): EstablishedDaemonFrame {
  const slow = (): EstablishedDaemonFrame | undefined => {
    const outcome = receiveResolvedDaemonFrame(acceptor, raw)
    if (outcome.kind === 'rejected') return outcome
    return outcome.kind === 'deliver' ? undefined : { kind: 'ignored' }
  }
  if (acceptor.state !== 'established') return slow() ?? { kind: 'ignored' }
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch (error) {
    return { kind: 'malformed', error }
  }
  const type =
    typeof decoded === 'object' &&
    decoded !== null &&
    typeof (decoded as { type?: unknown }).type === 'string'
      ? (decoded as { type: string }).type
      : undefined
  if (type !== undefined && HANDSHAKE_FRAME_TYPES.has(type)) {
    const refused = slow()
    if (refused) return refused
  }
  return { kind: 'deliver', decoded, type }
}

const asLegacyFrame = (raw: string): DaemonHandshake | null => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  return isLegacyDaemonFrame(parsed) ? (parsed as DaemonHandshake) : null
}

/**
 * A hello with no build report says NOTHING about the build, which is not the
 * same as saying the build is unknown. An older daemon reconnecting must not
 * erase what a newer one already reported, so absence is a no-op.
 */
export async function recordHelloBuild(
  store: {
    setMachineBuild: (id: MachineId, build: PeerBuild, caps: string[], at: string) => Promise<void>
  },
  machineId: MachineId,
  hello: { build: PeerBuild | undefined; caps: string[]; at: string },
): Promise<void> {
  if (!hello.build) return
  // AWAITED, and the port says Promise<void> rather than void. setMachineBuild is
  // async now, and a `=> void` slot accepts a promise without complaint, so this
  // was dropping the build write. Two places downstream state the ordering as a
  // fact -- reconciler.ts and relay.ts both say "recordHelloBuild precedes
  // attach" -- and that was only true of the CALL, not of the write.
  await store.setMachineBuild(machineId, hello.build, hello.caps, hello.at)
}
