import type { MachineId, SessionId } from '@podium/model'
import { asMachineId } from '@podium/model'
import type {
  AccessField,
  DesktopAction,
  DesktopActionResult,
  DesktopResultMessage,
  DirListResultMessage,
  ObservationInputOrigin,
  SessionPosture,
} from '@podium/protocol'
import { CAP_DESKTOP_HOME_V1, CAP_DESKTOP_V1, CAP_REPO_ROOT_CHECK } from '@podium/protocol'
import type {
  ControlMessage,
  DaemonMessage,
  RuntimeLifecycleResultMessage,
  RuntimeStageAttachmentResultMessage,
  StagedAttachmentRef,
  TurnDelivery,
  TurnReceipt,
} from '@podium/protocol/daemon'
import type { RpcDaemonFrame, RpcDaemonFrameType } from '../../gateway/daemon-frame-routing'
import { inferRepoFromRoots } from '../../repo-registry'
import {
  DaemonRequestBroker,
  type DaemonRequestKind,
  type DaemonRequestPort,
  daemonRequestKind,
  type OfflineCause,
} from '../daemon-request'
import type { MemoryService } from '../memory/service'
import type { MemoryReader } from '../memory/types'
import { isRefusedSend, REPO_ROOT_UNCHECKED } from './refused-send'

const FILE_RPC_TIMEOUT_MS = 10_000
/** The refusal for a root under no registered repository (the allowlist's words). */
const UNKNOWN_ROOT = 'root is not a known repository path'
/**
 * How long a `runtimeSendRequest` waits for its receipt.
 *
 * DERIVED FROM THE DRIVER'S OWN WINDOW, not chosen: the terminal driver waits
 * `VERIFICATION_WINDOW_MS` (4.8s) before answering `unverified`, so an RPC
 * deadline shorter than that would time out sends the driver was about to
 * report honestly — turning the one outcome that exists to avoid a guess back
 * into a guess. The margin covers the round trip.
 */
const RUNTIME_SEND_TIMEOUT_MS = 12_000
/** The other four verbs are local operations on the machine — a lease check, a
 *  keystroke, a state read — with no verification window to wait out. */
const RUNTIME_VERB_TIMEOUT_MS = 10_000

/** Identity of the server-side reader requesting personal transcript content.
 * Authorization belongs at this boundary; the daemon and @podium/harness/store run
 * as system-side readers and never receive or interpret this value. */
export type TranscriptReader = MemoryReader

interface DaemonRpcDeps {
  broker?: DaemonRequestPort
  memory: Pick<MemoryService, 'transcriptPathHint'>
  toMachine(machineId: MachineId, msg: ControlMessage): void | Promise<void>
  defaultMachine(): MachineId | Promise<MachineId>
  resolveMachine(requested: string | undefined, cwd: string): string | Promise<string>
  daemonSupports?(machineId: MachineId, capability: string): boolean
  linkedHere(machineId: MachineId): boolean
  daemonSupports?(machineId: MachineId, capability: string): boolean
  machineName(id: MachineId): string | Promise<string>
  /** {@link machineName} for many machines in one read; every asked id gets an entry. */
  machineNames(ids: readonly MachineId[]): Promise<ReadonlyMap<string, string>>
  linkedHereIds(): MachineId[]
  /** The registered repository roots on a machine (POD-7501). A root-addressed file
   *  request carries the one its root is under, for the daemon's
   *  realpath check; absent, every root-addressed request is refused. */
  repoPaths?(machineId: MachineId): Promise<string[]>
}

/** A daemon reply's payload: the message minus its wire plumbing. */
type Payload<M extends { type: string; requestId: string }> = Omit<M, 'type' | 'requestId'>

/**
 * THE REQUEST FAMILIES, as one table.
 *
 * Each was a hand-declared `private readonly pendingX = new Map<...>()` field —
 * twenty-three of them, plus twenty-three `on*Result` methods to drain them.
 * What that hand-pairing actually expressed is exactly this: a prefix and a
 * result type. Stated once, it can be handed to a correlator that owns the
 * registration, the settlement and the timeout for all of them (POD-318).
 *
 * The prefixes are UNCHANGED — they appear in daemon logs and in test fixtures
 * that read a requestId back off the wire, and nothing about this refactor is a
 * reason to renumber the world.
 */
const DIR_LIST = daemonRequestKind<Payload<DirListResultMessage>>('dl')
const DESKTOP = daemonRequestKind<Payload<DesktopResultMessage>>('dk')
/** Starting Xvfb waits up to 10 s; typing a long text takes a few. Under the relay's 30 s. */
const DESKTOP_TIMEOUT_MS = 25_000
// AGENT RUNTIME CONTRACT (POD-1761 W3). Correlated verbs against a flagged
// session's driver. They are ordinary RPC families because that is exactly what
// they are — nothing about the contract needed a new transport, which is the
// point of putting it in FRONT of the existing stack rather than beside it.
const RUNTIME_STAGE_ATTACHMENT =
  daemonRequestKind<Payload<RuntimeStageAttachmentResultMessage>>('rt')
const RUNTIME_SEND = daemonRequestKind<TurnReceipt>('rs')
const RUNTIME_LIFECYCLE = daemonRequestKind<Payload<RuntimeLifecycleResultMessage>>('rl')

/** How ONE reply frame settles: pick the family, project the payload, hand both
 *  to the correlator along with the machine that answered. */
type ReplySettler<K extends RpcDaemonFrameType> = (
  broker: DaemonRequestPort,
  machineId: MachineId,
  msg: Extract<DaemonMessage, { type: K }>,
) => void

/** Drop the wire plumbing; what is left is what the caller awaited. */
const payloadOf = <M extends { type: string; requestId: string }>(msg: M): Payload<M> => {
  const { type: _type, requestId: _requestId, ...payload } = msg
  return payload
}

/**
 * THE FAN-IN, TOTAL over the frames the gateway routes to `rpc`.
 *
 * The key set is derived from `DAEMON_FRAME_PORTS`, so routing a new reply frame
 * to this port without saying which request family it answers is a compile
 * error here — the same protection the old one-method-per-frame surface gave,
 * minus the twenty-three methods. Every row is a projection and nothing else:
 * no map, no timer, no delete. Settling belongs to the broker.
 */
const RPC_REPLY_SETTLERS: { [K in RpcDaemonFrameType]: ReplySettler<K> } = {
  dirListResult: (broker, machineId, msg) =>
    void broker.settle(DIR_LIST, msg.requestId, machineId, payloadOf(msg)),
  desktopResult: (broker, machineId, msg) =>
    void broker.settle(DESKTOP, msg.requestId, machineId, payloadOf(msg)),
  runtimeStageAttachmentResult: (broker, machineId, msg) =>
    void broker.settle(RUNTIME_STAGE_ATTACHMENT, msg.requestId, machineId, payloadOf(msg)),
  runtimeSendResult: (broker, machineId, msg) =>
    void broker.settle(RUNTIME_SEND, msg.requestId, machineId, msg.receipt),
  runtimeLifecycleResult: (broker, machineId, msg) =>
    void broker.settle(RUNTIME_LIFECYCLE, msg.requestId, machineId, payloadOf(msg)),
}

/**
 * THE DAEMON RPC SURFACE (modules/machines): every server→daemon round-trip the
 * feature modules can make, as ordinary awaited methods.
 *
 * IT OWNS NO CORRELATION STATE. It used to own twenty-three pending maps and a
 * static `settle` helper; those are now one registry inside
 * `modules/daemon-request.ts`, shared with the conversations and hosts modules.
 * What is left here is what actually belongs to this module: which control
 * message each call builds, which machine it targets, how long it waits, and
 * what a timeout means for that particular caller.
 *
 * The requestId counter lives in the broker and is shared across every family
 * (and exposed via nextRequestId for the headless module), so ids never collide.
 */
export class DaemonRpcService {
  private readonly broker: DaemonRequestPort

  constructor(private readonly deps: DaemonRpcDeps) {
    this.broker =
      deps.broker ??
      new DaemonRequestBroker({
        toMachine: deps.toMachine,
        defaultMachine: deps.defaultMachine,
        linked: (machineId) => deps.linkedHere(machineId),
      })
  }

  /** Globally-unique requestId mint — shared with the headless module so its
   *  turn/bind ids can never collide with an RPC id. */
  nextRequestId(prefix: string): string {
    return this.broker.nextRequestId(prefix)
  }

  /** One round-trip against a named family. A thin alias for the broker's own
   *  `request` — kept so every call below reads as one call, not two. */
  private async request<T>(
    kind: DaemonRequestKind<T>,
    timeoutMs: number,
    onTimeout: () => T,
    build: (requestId: string) => ControlMessage | Promise<ControlMessage>,
    machineId?: MachineId,
    onOffline?: (cause: OfflineCause) => T | Promise<T>,
  ): Promise<T> {
    return await this.broker.request({
      kind,
      timeoutMs,
      onTimeout,
      build,
      machineId,
      ...(onOffline ? { onOffline } : {}),
    })
  }

  /**
   * THE WORDS FOR A PERSON when the machine has no link here (POD-8023): said at
   * once, in place of a timeout. Only for the families a person waits on whose
   * result carries a text; every other family answers its timeout value.
   */
  private async offlineText(machineId: MachineId, cause: OfflineCause): Promise<string> {
    let name: string = machineId
    try {
      name = await this.deps.machineName(machineId)
    } catch {
      // The id says which machine as well as the name would.
    }
    return cause === 'not-sent'
      ? `machine '${name}' is offline`
      : `machine '${name}' went offline before it answered; the request may have run`
  }

  // ---- requests ----

  // ---- the Agent Runtime contract (POD-1761 W3) ----
  //
  // FOUR VERBS, NO POLICY. Everything these methods know is which frame to build
  // and how long to wait; whether a session is behind the contract at all is the
  // DAEMON's answer, and it comes back as a typed refusal rather than as a
  // question this side has to ask first. A caller that guessed would be a second
  // place the flag lived.

  /**
   * Deliver one turn through the contract and answer with its receipt.
   *
   * NOTE WHAT A TIMEOUT PRODUCES: `unverified`, not `refused`. The frame really
   * did go to a machine, so "the keystrokes may well have landed and nobody
   * proved it" is the true statement — which is precisely what that outcome
   * means. Reporting `refused` would tell a caller the session declined the
   * write, and a caller that believed it would send the same text twice.
   */
  async runtimeSend(
    input: {
      sessionId: SessionId
      turnId?: string
      text: string
      origin: ObservationInputOrigin
      delivery: TurnDelivery
      attachments?: readonly StagedAttachmentRef[]
      /** The turn's launch terms in Podium's words (POD-6858). */
      posture?: SessionPosture
      // LEGACY(remove-after: 2027-02): pre-posture daemons read this; removing it drops them
      allowedTools?: string[]
      // LEGACY(remove-after: 2027-02): pre-posture daemons read this; removing it drops them
      permissionMode?: string
      toolPolicy?: 'none'
      mcpConfig?: string
      resumeValue?: string
      sessionUuid?: string
      accountId?: string
      requestDigest?: string
      contextPrompt?: string
      systemPrompt?: string
      timeoutMs?: number
      model?: string
      effort?: string
      /** A headless turn's credential (POD-6733, credential management §8); never logged. */
      access?: AccessField
    },
    machineId: MachineId,
  ): Promise<TurnReceipt> {
    const unanswered = (): TurnReceipt => ({
      outcome: 'unverified',
      deliveredAs: input.delivery,
      verificationWindowMs: RUNTIME_SEND_TIMEOUT_MS,
      at: new Date().toISOString(),
    })
    return await this.request(
      RUNTIME_SEND,
      RUNTIME_SEND_TIMEOUT_MS,
      unanswered,
      (requestId) => ({
        type: 'runtimeSendRequest' as const,
        requestId,
        turnId: input.turnId ?? requestId,
        sessionId: input.sessionId,
        text: input.text,
        origin: input.origin,
        delivery: input.delivery,
        attachments: input.attachments ? [...input.attachments] : undefined,
        // LEGACY(remove-after: 2027-02): pre-posture daemons read these; removing it drops them
        ...(input.allowedTools ? { allowedTools: [...input.allowedTools] } : {}),
        // LEGACY(remove-after: 2027-02): pre-posture daemons read this; removing it drops them
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.toolPolicy ? { toolPolicy: input.toolPolicy } : {}),
        ...(input.mcpConfig ? { mcpConfig: input.mcpConfig } : {}),
        ...(input.resumeValue ? { resumeValue: input.resumeValue } : {}),
        ...(input.sessionUuid ? { sessionUuid: input.sessionUuid } : {}),
        ...(input.accountId ? { accountId: input.accountId } : {}),
        ...(input.requestDigest ? { requestDigest: input.requestDigest } : {}),
        ...(input.contextPrompt ? { contextPrompt: input.contextPrompt } : {}),
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.access ? { access: input.access } : {}),
        // Appended at the END, as the frame declares it (POD-6858).
        ...(input.posture ? { posture: input.posture } : {}),
      }),
      machineId,
      // OFFLINE IS NOT `unverified` (POD-8023): nothing was sent, so nothing can have
      // been typed. `not_running` proves no write.
      (cause) =>
        cause === 'not-sent'
          ? {
              outcome: 'refused' as const,
              refusal: { reason: 'not_running' as const, detail: 'the machine is offline' },
            }
          : unanswered(),
    )
  }

  async runtimeLifecycle(
    input: { sessionId: SessionId; verb: 'stop' | 'hibernate' },
    machineId: MachineId,
  ): Promise<Payload<RuntimeLifecycleResultMessage>> {
    return await this.request(
      RUNTIME_LIFECYCLE,
      RUNTIME_VERB_TIMEOUT_MS,
      () => ({ sessionId: input.sessionId, result: { reason: 'not_running' as const } }),
      (requestId) => ({
        type: 'runtimeLifecycleRequest',
        requestId,
        sessionId: input.sessionId,
        verb: input.verb,
      }),
      machineId,
    )
  }

  /** The recorded segment path for a session's conversation, shaped for message
   *  spreads (`{pathHint}` or undefined). Lookup only — never derives. */
  async transcriptPathHint(
    reader: TranscriptReader,
    session: {
      id: SessionId
      machineId: MachineId
      resume?: { value: string }
    },
  ): Promise<{ pathHint: string } | undefined> {
    const nativeId = session.resume?.value
    if (!nativeId) return undefined
    const path = (await this.deps.memory.transcriptPathHint(reader, session))?.pathHint
    return path ? { pathHint: path } : undefined
  }

  /**
   * One action on a Concertmaster's desktop (POD-7526), on the session's own
   * machine. The caller has decided who may send it and found the live
   * session; this only routes.
   */
  async desktop(
    session: { sessionId: SessionId; machineId: MachineId; cwd?: string; person?: string },
    action: DesktopAction,
  ): Promise<DesktopActionResult> {
    const sessionId = session.sessionId
    const machineId = session.machineId
    if (!this.deps.linkedHere(machineId)) {
      return {
        ok: false,
        error: "The session's machine is offline.",
        desktop: { state: 'unavailable', reason: "The session's machine is offline." },
      }
    }
    if (!this.deps.daemonSupports?.(machineId, CAP_DESKTOP_V1)) {
      const reason = 'Update Podium on this machine to use a desktop.'
      return { ok: false, error: reason, desktop: { state: 'unavailable', reason } }
    }
    return await this.request(
      DESKTOP,
      DESKTOP_TIMEOUT_MS,
      () => ({
        ok: false,
        error: 'The machine did not answer in time.',
        desktop: { state: 'failed', reason: 'The machine did not answer in time.' },
      }),
      (requestId) => ({
        type: 'desktopRequest',
        requestId,
        sessionId,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.person && this.deps.daemonSupports?.(machineId, CAP_DESKTOP_HOME_V1)
          ? { person: session.person }
          : {}),
        action,
      }),
      machineId,
    )
  }

  /**
   * A REQUEST ADDRESSED BY A CALLER'S ROOT (POD-7501, POD-7503): a file read,
   * write or listing whose folder came from a caller. The callers'
   * allowlists match the root as text; the daemon is the one that can see a
   * symlinked root, so the frame names the registered repository the root
   * matched and the daemon checks both realpaths.
   *
   * Refused here, as `refuse(reason)`, before any daemon is asked: a root under
   * no registered repository, and a connected daemon that predates the check
   * (it would drop `repoRoot` unseen and follow the link). The machines service
   * judges the frame again at the send, so a daemon that changed in between, or
   * none at all, refuses it there rather than parking it.
   */
  private async rootRequest<T>(
    spec: {
      kind: DaemonRequestKind<T>
      timeoutMs: number
      onTimeout: () => T
      refuse: (error: string) => T
      root: string
      machineId: MachineId
    },
    build: (requestId: string, repoRoot: string) => ControlMessage,
  ): Promise<T> {
    const { machineId } = spec
    const roots = (await this.deps.repoPaths?.(machineId)) ?? []
    const repoRoot = inferRepoFromRoots(roots, spec.root)
    if (repoRoot === undefined) return spec.refuse(UNKNOWN_ROOT)
    if (
      this.deps.linkedHere(machineId) &&
      this.deps.daemonSupports?.(machineId, CAP_REPO_ROOT_CHECK) !== true
    )
      return spec.refuse(REPO_ROOT_UNCHECKED)
    try {
      return await this.request(
        spec.kind,
        spec.timeoutMs,
        spec.onTimeout,
        (requestId) => build(requestId, repoRoot),
        machineId,
        async (cause) => spec.refuse(await this.offlineText(machineId, cause)),
      )
    } catch (error) {
      if (isRefusedSend(error)) return spec.refuse(error.message)
      throw error
    }
  }

  /** The machine a root-addressed file request goes to, named or the default. */
  private async fileMachine(machineId: MachineId | undefined): Promise<MachineId> {
    return machineId ?? asMachineId(await this.deps.defaultMachine())
  }

  async listDir(input: {
    machineId?: MachineId
    root: string
    path?: string
  }): Promise<Omit<DirListResultMessage, 'type' | 'requestId'>> {
    const path = input.path ?? input.root
    return await this.rootRequest(
      {
        kind: DIR_LIST,
        timeoutMs: FILE_RPC_TIMEOUT_MS,
        onTimeout: () => ({ ok: false, path, entries: [], error: 'timeout' }),
        refuse: (error) => ({ ok: false, path, entries: [], error }),
        root: input.root,
        machineId: await this.fileMachine(input.machineId),
      },
      (requestId, repoRoot) => ({
        type: 'dirListRequest',
        requestId,
        root: input.root,
        path,
        repoRoot,
      }),
    )
  }

  /**
   * THE ONE FAN-IN — every request-correlated daemon reply this module owns.
   *
   * `machineId` is the machine that ANSWERED, from the authenticated transport.
   * It is not used here: it is handed straight to the broker, which refuses a
   * reply from any machine other than the one the request was sent to and leaves
   * that request pending (POD-1175). Putting the check anywhere else would mean
   * writing it twenty-three times, which is how it came to be missing.
   */
  settleDaemonReply(machineId: MachineId, msg: RpcDaemonFrame): void {
    const settle = RPC_REPLY_SETTLERS[msg.type] as ReplySettler<RpcDaemonFrameType>
    settle(this.broker, machineId, msg)
  }
}
