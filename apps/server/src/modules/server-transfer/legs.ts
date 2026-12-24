/**
 * THE TEN LEGS OF A SERVER MOVE, on the move's own transport (POD-8122, transport.ts).
 *
 * Seven go to the target machine (prepare, chunk, validate, promote, acknowledge, abort and the
 * inspect that changes nothing), three to every other machine of the workspace (the endpoint
 * probe, commit and resume, which tell each daemon where the server went). Each leg checks the
 * answer it gets against what it asked and turns it into the driver's port
 * (`ServerTransferRpc`, `ServerEndpointLegs`). A leg whose answer did not come is answered
 * `answer-unknown`, never sent again here: the driver (service.ts) decides from its journal.
 *
 * Built once by the machine process (relay.ts), which routes the two answer frames to
 * {@link ServerMoveLegs.onResult} and its closed links to {@link ServerMoveLegs.linkClosed}.
 * Import and promotion take as long as they need: the target answers how far it is, in seconds.
 */
import type { MachineId } from '@podium/model'
import {
  SERVER_TRANSFER_MAX_CHUNK_BYTES,
  type ServerEndpointResultMessage,
  type ServerTransferResultMessage,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { isRefusedSend } from '../machines/refused-send'
import {
  type ServerMoveAnswer,
  type ServerMoveRequest,
  type ServerMoveResultFrame,
  serverMoveTransport,
} from './transport'
import {
  type ServerEndpointLegs,
  type ServerTransferRpc,
  type ServerTransferRpcResult,
  TRANSFER_FAILURE_CODES,
} from './types'

type TransferReply = Omit<ServerTransferResultMessage, 'type' | 'requestId'>

/** Each leg's time limit: how long the driver waits before its answer is `unknown`. */
export const SERVER_MOVE_LEG_TIMEOUT_MS = {
  prepare: 120_000,
  chunk: 30_000,
  validate: 120_000,
  promote: 30_000,
  abort: 30_000,
  acknowledge: 10_000,
  inspect: 10_000,
  probe: 20_000,
  commit: 20_000,
  resume: 10_000,
} as const

export interface ServerMoveLegsDeps {
  send(machineId: MachineId, frame: ControlMessage): void | Promise<void>
  linked(machineId: MachineId): boolean
  /** The machine this server runs on; undefined when the server has none (no move). */
  sourceMachineId(): MachineId | undefined
  /** Each leg's limit; tests shorten them. */
  timeoutMs?: Partial<Record<keyof typeof SERVER_MOVE_LEG_TIMEOUT_MS, number>>
}

export interface ServerMoveLegs {
  readonly rpc: ServerTransferRpc
  readonly endpoints: ServerEndpointLegs
  onResult(machineId: MachineId, frame: ServerMoveResultFrame): void
  linkClosed(machineId: MachineId): void
}

function failure(
  reply: TransferReply,
  fallbackCode: string,
  fallbackDetail: string,
): ServerTransferRpcResult<never> {
  return {
    ok: false,
    state: reply.state,
    error: { code: reply.errorCode ?? fallbackCode, detail: reply.error ?? fallbackDetail },
  }
}

/** A leg with no answer: nothing went out, or the machine may have acted on it. */
function unanswered(
  answer: Exclude<ServerMoveAnswer<ServerMoveResultFrame>, { kind: 'answered' }>,
  state: string,
): ServerTransferRpcResult<never> {
  return {
    ok: false,
    state,
    error: {
      code:
        answer.kind === 'not-sent'
          ? TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE
          : TRANSFER_FAILURE_CODES.ANSWER_UNKNOWN,
      detail: answer.detail,
    },
  }
}

export function serverMoveLegs(deps: ServerMoveLegsDeps): ServerMoveLegs {
  const transport = serverMoveTransport({ send: deps.send, linked: deps.linked })
  const limit = (leg: keyof typeof SERVER_MOVE_LEG_TIMEOUT_MS): number =>
    deps.timeoutMs?.[leg] ?? SERVER_MOVE_LEG_TIMEOUT_MS[leg]
  const transfer = (
    machineId: MachineId,
    leg: keyof typeof SERVER_MOVE_LEG_TIMEOUT_MS,
    build: (requestId: string) => ServerMoveRequest,
  ) =>
    transport.request<ServerTransferResultMessage>(
      machineId,
      'serverTransferResult',
      limit(leg),
      build,
    )
  const endpoint = async (
    machineId: MachineId,
    leg: 'probe' | 'commit' | 'resume',
    transferId: string,
    build: (requestId: string) => ServerMoveRequest,
  ): Promise<Awaited<ReturnType<ServerEndpointLegs['commitMachine']>>> => {
    const answer = await transport.request<ServerEndpointResultMessage>(
      machineId,
      'serverEndpointResult',
      limit(leg),
      build,
    )
    if (answer.kind !== 'answered')
      return { ok: false, answer: answer.kind, error: `endpoint ${leg}: ${answer.detail}` }
    const { reply } = answer
    const ours = reply.operation === leg && reply.transferId === transferId
    if (reply.ok && ours) return { ok: true }
    // Only a resume names a URL when refused: the daemon already committed to it.
    if (!reply.ok && ours && leg === 'resume' && reply.publicUrl)
      return {
        ok: false,
        answer: 'committed',
        publicUrl: reply.publicUrl,
        error: reply.error ?? `already committed to ${reply.publicUrl}`,
      }
    return { ok: false, answer: 'refused', error: reply.error ?? `endpoint ${leg} was refused` }
  }
  const rpc: ServerTransferRpc = {
    async serverTransferPrepare(input, targetMachineId) {
      const { digest, ...manifest } = input.manifest
      const source = deps.sourceMachineId()
      if (
        source === undefined ||
        input.sourceMachineId !== manifest.sourceMachineId ||
        manifest.transferId !== input.transferId ||
        manifest.sourceMachineId !== source ||
        manifest.targetMachineId !== targetMachineId ||
        manifest.sourceMachineId === manifest.targetMachineId
      ) {
        return {
          ok: false,
          state: 'aborted',
          error: {
            code: 'identity-mismatch',
            detail:
              source === undefined
                ? 'this server has no machine of its own to move from'
                : 'transfer/source/target manifest binding does not match the move',
          },
        }
      }
      const answer = await transfer(targetMachineId, 'prepare', (requestId) => ({
        type: 'serverTransferPrepareRequest',
        requestId,
        transferId: input.transferId,
        manifest,
        manifestDigest: digest,
        publicUrl: input.publicUrl,
        bindHost: input.bindHost,
        port: input.port,
        reachabilityToken: input.reachabilityToken,
      }))
      if (answer.kind !== 'answered') return unanswered(answer, 'aborted')
      const reply = answer.reply
      if (
        !reply.ok ||
        reply.state !== 'staging' ||
        reply.transferId !== input.transferId ||
        reply.manifestDigest !== digest ||
        reply.targetCapability !== 'server-only' ||
        typeof reply.buildVersion !== 'string' ||
        typeof reply.wireSchemaDigest !== 'string' ||
        reply.space === undefined
      ) {
        return failure(reply, 'target-rejected', 'target prepare failed')
      }
      return {
        ok: true,
        state: 'prepared',
        manifestDigest: reply.manifestDigest,
        targetMachineId,
        targetCapability: reply.targetCapability,
        buildVersion: reply.buildVersion,
        wireSchemaDigest: reply.wireSchemaDigest,
        receivedBytes: reply.receivedBytes ?? 0,
        space: reply.space,
      }
    },

    async serverTransferChunk(input, targetMachineId) {
      if (input.data.length === 0 || input.data.length > SERVER_TRANSFER_MAX_CHUNK_BYTES) {
        return {
          ok: false,
          state: 'staging',
          error: { code: 'oversized-chunk', detail: 'a transfer chunk is empty or too large' },
        }
      }
      const answer = await transfer(targetMachineId, 'chunk', (requestId) => ({
        type: 'serverTransferChunkRequest',
        requestId,
        transferId: input.transferId,
        manifestDigest: input.manifestDigest,
        part: input.part,
        offset: input.offset,
        data: input.data.toString('base64'),
        expectedLength: input.data.length,
      }))
      if (answer.kind !== 'answered') return unanswered(answer, 'staging')
      const reply = answer.reply
      if (
        !reply.ok ||
        reply.state !== 'staging' ||
        reply.transferId !== input.transferId ||
        reply.manifestDigest !== input.manifestDigest ||
        reply.part !== input.part ||
        reply.offset !== input.offset ||
        reply.receivedBytes !== input.expectedLength
      ) {
        return failure(reply, 'target-rejected', 'target chunk failed')
      }
      return {
        ok: true,
        state: 'staging',
        manifestDigest: reply.manifestDigest,
        part: reply.part,
        offset: reply.offset,
        receivedBytes: reply.receivedBytes,
      }
    },

    async serverTransferValidate(input, targetMachineId) {
      // SECRET when it holds a key: the frame is built here and sent, never logged or kept.
      const answer = await transfer(targetMachineId, 'validate', (requestId) => ({
        type: 'serverTransferValidateRequest',
        requestId,
        transferId: input.transferId,
        manifestDigest: input.manifestDigest,
        ...(input.vaultDataKey !== undefined ? { vaultDataKey: input.vaultDataKey } : {}),
        ...(input.vaultCheck !== undefined ? { vaultCheck: input.vaultCheck } : {}),
        ...(input.installVaultDataKey !== undefined
          ? { installVaultDataKey: input.installVaultDataKey }
          : {}),
        ...(input.installVaultCheck !== undefined
          ? { installVaultCheck: input.installVaultCheck }
          : {}),
      }))
      if (answer.kind !== 'answered') return unanswered(answer, 'staging')
      const reply = answer.reply
      const ours =
        reply.transferId === input.transferId && reply.manifestDigest === input.manifestDigest
      if (reply.ok && ours && reply.state === 'importing') return { ok: true, state: 'importing' }
      if (!reply.ok || !ours || reply.state !== 'validated' || reply.proof === undefined) {
        return {
          ...failure(reply, 'target-proof-missing', 'target validation returned no proof'),
          ...(reply.vaultCheck ? { vaultCheck: reply.vaultCheck } : {}),
        }
      }
      return {
        ok: true,
        state: 'validated',
        proof: reply.proof,
        ...(reply.vaultCheck ? { vaultCheck: reply.vaultCheck } : {}),
      }
    },

    async serverTransferPromote(input, targetMachineId) {
      const answer = await transfer(targetMachineId, 'promote', (requestId) => ({
        type: 'serverTransferPromoteRequest',
        requestId,
        transferId: input.transferId,
        manifestDigest: input.manifestDigest,
        publicUrl: input.publicUrl,
        bindHost: input.bindHost,
        port: input.port,
        targetMode: 'server',
        idempotencyKey: input.idempotencyKey,
      }))
      if (answer.kind === 'not-sent') {
        // No link here, or the send refused it: the target saw no promote, so the commit never
        // began. Anything else that threw is a bug.
        if (answer.error !== undefined && !isRefusedSend(answer.error)) throw answer.error
        return {
          ok: false,
          state: 'validated',
          notSent: true,
          error: { code: TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE, detail: answer.detail },
        }
      }
      if (answer.kind === 'unknown') {
        return {
          ok: false,
          state: 'uncertain',
          unanswered: true,
          error: {
            code: TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
            detail: `target promotion: ${answer.detail}; inspect the target before promoting again`,
          },
        }
      }
      const reply = answer.reply
      if (
        reply.ok &&
        reply.state === 'promoting' &&
        reply.transferId === input.transferId &&
        reply.manifestDigest === input.manifestDigest
      ) {
        return {
          ok: true,
          state: 'promoting',
          ...(reply.serverStart ? { serverStart: reply.serverStart } : {}),
        }
      }
      if (
        !reply.ok ||
        reply.state !== 'promoted' ||
        reply.transferId !== input.transferId ||
        reply.manifestDigest !== input.manifestDigest
      ) {
        return failure(reply, 'uncertain-commit', 'target promotion failed')
      }
      return {
        ok: true,
        state: 'promoted',
        ...(reply.servingProof ? { proof: reply.servingProof } : {}),
      }
    },

    async serverTransferAcknowledge(input, targetMachineId) {
      const answer = await transfer(targetMachineId, 'acknowledge', (requestId) => ({
        type: 'serverTransferAcknowledgeRequest',
        requestId,
        transferId: input.transferId,
        manifestDigest: input.manifestDigest,
      }))
      if (answer.kind !== 'answered') return unanswered(answer, 'promoted')
      const reply = answer.reply
      if (
        !reply.ok ||
        reply.state !== 'promoted' ||
        reply.transferId !== input.transferId ||
        reply.manifestDigest !== input.manifestDigest ||
        reply.acknowledged !== true
      ) {
        return failure(reply, 'target-rejected', 'target acknowledgement failed')
      }
      return {
        ok: true,
        state: 'promoted',
        transferId: reply.transferId,
        manifestDigest: reply.manifestDigest,
        acknowledged: true,
      }
    },

    async serverTransferAbort(input, targetMachineId) {
      const answer = await transfer(targetMachineId, 'abort', (requestId) => ({
        type: 'serverTransferAbortRequest',
        requestId,
        transferId: input.transferId,
        manifestDigest: input.manifestDigest,
        ...(input.reason ? { reason: input.reason } : {}),
      }))
      if (answer.kind !== 'answered') return unanswered(answer, 'aborted')
      const reply = answer.reply
      if (
        !reply.ok ||
        reply.state !== 'aborted' ||
        reply.transferId !== input.transferId ||
        reply.manifestDigest !== input.manifestDigest ||
        reply.cleaned !== true
      ) {
        return failure(reply, 'target-rejected', 'target abort failed')
      }
      return {
        ok: true,
        state: 'aborted',
        transferId: reply.transferId,
        manifestDigest: reply.manifestDigest,
        cleanup: 'cleaned',
      }
    },

    async inspectServerTransfer(input, targetMachineId) {
      const answer = await transfer(targetMachineId, 'inspect', (requestId) => ({
        type: 'serverTransferInspectRequest',
        requestId,
        ...(input.transferId !== undefined ? { transferId: input.transferId } : {}),
        ...(input.manifestDigest !== undefined ? { manifestDigest: input.manifestDigest } : {}),
        ...(input.requiredBytes !== undefined ? { requiredBytes: input.requiredBytes } : {}),
      }))
      if (answer.kind !== 'answered') return unanswered(answer, 'idle')
      const reply = answer.reply
      // Asked about one move, a stage left halfway through its promotion is an answer.
      const interrupted =
        input.transferId !== undefined &&
        reply.state === 'promoting' &&
        reply.manifestDigest !== undefined
      if (!reply.ok && !interrupted)
        return failure(reply, 'target-rejected', 'target status failed')
      return {
        ok: true,
        state:
          reply.state === 'promoting' ||
          reply.state === 'promoted' ||
          reply.state === 'prepared' ||
          reply.state === 'staging' ||
          reply.state === 'importing' ||
          reply.state === 'validated' ||
          reply.state === 'aborted' ||
          reply.state === 'idle'
            ? reply.state
            : 'uncertain',
        ...(reply.transferId ? { transferId: reply.transferId } : {}),
        ...(reply.manifestDigest ? { manifestDigest: reply.manifestDigest } : {}),
        ...(reply.servingProof ? { proof: reply.servingProof } : {}),
        ...(reply.publicUrl ? { publicUrl: reply.publicUrl } : {}),
        ...(reply.port ? { port: reply.port } : {}),
        ...(reply.vaultCheck ? { vaultCheck: reply.vaultCheck } : {}),
        ...(reply.space ? { space: reply.space } : {}),
        sourceConnected: false,
      }
    },
  }

  const endpoints: ServerEndpointLegs = {
    probeMachine: async (input, machineId) =>
      await endpoint(machineId, 'probe', input.transferId, (requestId) => ({
        type: 'serverEndpointProbeRequest',
        requestId,
        ...input,
      })),
    commitMachine: async (input, machineId) =>
      await endpoint(machineId, 'commit', input.transferId, (requestId) => ({
        type: 'serverEndpointCommitRequest',
        requestId,
        ...input,
      })),
    resumeMachine: async (transferId, machineId) =>
      await endpoint(machineId, 'resume', transferId, (requestId) => ({
        type: 'serverEndpointResumeRequest',
        requestId,
        transferId,
      })),
    linkedHere: (machineId) => deps.linked(machineId),
  }

  return {
    rpc,
    endpoints,
    onResult: (machineId, frame) => transport.onResult(machineId, frame),
    linkClosed: (machineId) => transport.linkClosed(machineId),
  }
}
