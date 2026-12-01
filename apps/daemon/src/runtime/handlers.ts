/**
 * THE RUNTIME CONTROL FRAMES (POD-1761 W3; `snapshot` added by W5).
 *
 * FIVE verbs share one shape: find this session's driver handle, call the
 * contract method, answer with the correlated result frame. The sixth frame is
 * the server's acknowledgement that a durable queue-abandonment correction
 * landed; it retires that named daemon outbox record and sends no reply.
 *
 * `attach` is still implemented on the driver with no frame, for W1's original
 * reason: nothing remote negotiates one, and a schema with no caller is a
 * promise this build cannot keep. `snapshot` HAS a caller as of W5 — see
 * `runtimeSnapshotRequest` at the bottom of this file and the argument in
 * `packages/protocol/src/messages/runtime.ts`.
 *
 * WHY EVERY VERB MUST ANSWER, ALWAYS. These are correlated request/reply frames
 * over the one RPC correlator. A handler that returned early without sending its
 * `*Result` would leave the server's request pending until its timeout, which is
 * the exact failure mode `readTranscript`'s "must-answer posture" comment already
 * warns about two directories away. So every path below ends in a send.
 */

import type { AgentSessionHandle, LegacyTurnTerms, TurnInput } from '@podium/harness/driver/host'
import { isDriverRefusal } from '@podium/harness/driver/host'
import { type AgentKind, hasTurnEnded, type SessionId } from '@podium/model'
import type { SessionPosture } from '@podium/protocol'
import type {
  Refusal,
  RuntimeConfigureResultMessage,
  RuntimeHistoryResultMessage,
  RuntimeSendRequestMessage,
  RuntimeSnapshotResultMessage,
  TurnReceipt,
} from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import { assertDeliveryPrerequisites, deliveryOverlay } from '../control/access'
import type { ControlHandlers, DaemonContext } from '../control/context'
import { stopSessionProcess } from '../control/session'
import { runtimeAttachmentBelongsToSession } from './attachment-staging'
import { driverTiming } from './driver-timing'

/**
 * ONE LOOKUP ACROSS EVERY RUNTIME THIS DAEMON HOLDS (POD-2023).
 *
 * W3 had exactly one — the terminal driver — so its handlers read
 * `ctx.runtime?.handleFor` directly. W5 adds a second, and the moment there are
 * two registries the question "who owns this session" needs one answer in one
 * place: five call sites each asking two registries in their own order is how
 * one verb starts reaching a different driver than the next.
 *
 * A session appears in exactly one of them by construction: every driver's
 * handle lives in the session's ONE DaemonSession `driver` slot (POD-4512,
 * POD-4610), and each registry answers only for a handle it bound there — so
 * the walk below is a read of that slot, not a precedence.
 */
export function handleFor(
  ctx: DaemonContext,
  sessionId: SessionId,
): AgentSessionHandle | undefined {
  return ctx.agentRuntime?.handleFor(sessionId)
}

/** The driver that actually owns this live session, from its runtime binding. */
export function runtimeDriverIdFor(
  ctx: DaemonContext,
  sessionId: SessionId,
): AgentSessionHandle['binding']['driver'] | undefined {
  return handleFor(ctx, sessionId)?.binding.driver
}

/**
 * THE TURN'S LAUNCH TERMS FROM ITS FRAME (POD-6858 Task 9).
 *
 * A server that knows posture sends `posture`; the turn runs on it. An older
 * server sends only the vendor-worded fields: a `permissionMode` is the
 * person's native pick, and `structuredPermissions` alone (asks reach chat)
 * is supervised. A frame with neither states no posture, so the session's
 * applies. The old fields ride on as `legacyTerms`, the facts the server
 * minted the headless digest over; nothing launches from them.
 */
export function turnTermsFromFrame(
  msg: Pick<
    RuntimeSendRequestMessage,
    'posture' | 'permissionMode' | 'allowedTools' | 'structuredPermissions'
  >,
): Pick<TurnInput, 'posture' | 'legacyTerms'> {
  const posture: SessionPosture | undefined =
    msg.posture ??
    // LEGACY(remove-after: 2027-02): pre-posture servers state the mode only in these; removing it drops their picks
    (msg.permissionMode
      ? { mode: { native: msg.permissionMode } }
      : msg.structuredPermissions
        ? { mode: 'supervised' }
        : undefined)
  // LEGACY(remove-after: 2027-02): the digest pre-posture servers mint covers these; removing it refuses their turns
  const legacyTerms: LegacyTurnTerms = {
    ...(msg.allowedTools ? { allowedTools: [...msg.allowedTools] } : {}),
    ...(msg.permissionMode ? { permissionMode: msg.permissionMode } : {}),
    ...(msg.structuredPermissions ? { structuredPermissions: msg.structuredPermissions } : {}),
  }
  return {
    ...(posture ? { posture } : {}),
    ...(Object.keys(legacyTerms).length > 0 ? { legacyTerms } : {}),
  }
}

/**
 * IS THIS SESSION BEHIND THE CONTRACT AT ALL? (POD-2023)
 *
 * The fact the daemon REPORTS on `bind`, which the server records on the row and
 * W4's migrated senders branch on. It must ask every registry for the same
 * reason {@link handleFor} does: W3 had one, and a predicate that only knew
 * about the terminal one would report `false` for a server-family session —
 * sending W4's callers down the legacy PTY path for a session that HAS no PTY,
 * where the write would go nowhere and report success.
 */
export function sessionIsBehindContract(ctx: DaemonContext, sessionId: SessionId): boolean {
  return ctx.agentRuntime?.has(sessionId) === true
}

export const runtimeHandlers: Pick<
  ControlHandlers,
  | 'runtimeStageAttachmentRequest'
  | 'runtimeSendRequest'
  | 'runtimeDurableSendRequest'
  | 'runtimeInterruptRequest'
  | 'runtimeCompactRequest'
  | 'runtimeAnswerRequest'
  | 'runtimeLifecycleRequest'
  | 'runtimeConfigureRequest'
  | 'runtimeSnapshotRequest'
  | 'runtimeHistoryRequest'
  | 'runtimeQueueDrainAbandonedAck'
  | 'runtimeEventAck'
  | 'runtimeWatch'
> = {
  /**
   * THE ONE VERB THAT ANSWERS NOTHING, AND SHOULD NOT (POD-2293).
   *
   * Every frame above ends in a send because it is a correlated request whose
   * caller is waiting. This one carries a DESIRED STATE — "this session's
   * viewers want fragments" — and there is no answer worth correlating: a
   * driver's fine watch is best-effort by contract (codex must reconnect for one
   * and declines mid-turn), so a reply could only say "asked", which the sender
   * already knows. What the server observes instead is preview frames arriving,
   * or not.
   *
   * A session with no runtime is not an error either. The frame follows a
   * viewer's subscription, and a viewer can be looking at a session this daemon
   * does not drive.
   */
  runtimeWatch: (ctx, msg) => {
    ctx.agentRuntime?.setWatchLevel(msg.sessionId, msg.level)
  },
  runtimeQueueDrainAbandonedAck: (ctx, msg) => {
    ctx.acknowledgeQueueDrainReport(msg.reportId)
  },
  runtimeEventAck: (ctx, msg) => {
    ctx.acknowledgeRuntimeEvent(msg.deliveryId)
  },

  runtimeStageAttachmentRequest: (ctx, msg) => {
    const handle = handleFor(ctx, msg.sessionId)
    if (!handle) {
      ctx.send({
        type: 'runtimeStageAttachmentResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        result: { reason: 'not_running', detail: 'session is not behind the runtime contract' },
      })
      return
    }
    void handle
      .stageAttachment({
        bytes: new Uint8Array(Buffer.from(msg.source.dataBase64, 'base64')),
        filename: msg.source.filename,
        mediaType: msg.source.mediaType,
        ...(msg.source.id ? { id: msg.source.id } : {}),
      })
      .then((result) => {
        ctx.send({
          type: 'runtimeStageAttachmentResult',
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          result,
        })
      })
      .catch((err: unknown) => {
        ctx.send({
          type: 'runtimeStageAttachmentResult',
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          result: { reason: 'staging_failed', detail: String(err) },
        })
      })
  },

  runtimeDurableSendRequest: (ctx, msg) => {
    runtimeHandlers.runtimeSendRequest(ctx, { ...msg, type: 'runtimeSendRequest' })
  },

  runtimeSendRequest: (ctx, msg) => {
    const handle = handleFor(ctx, msg.sessionId)
    if (!handle) {
      ctx.send({
        type: 'runtimeSendResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        receipt: {
          outcome: 'refused',
          refusal: { reason: 'not_running', detail: 'session is not behind the runtime contract' },
        },
      })
      return
    }
    const invalidAttachment = msg.attachments?.find(
      (attachment) => !runtimeAttachmentBelongsToSession(stateDir(), msg.sessionId, attachment),
    )
    if (invalidAttachment) {
      ctx.send({
        type: 'runtimeSendResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        receipt: {
          outcome: 'refused',
          refusal: {
            reason: 'staging_failed',
            detail: 'file attachment reference was not staged for this session',
          },
        },
      })
      return
    }
    // THE TURN'S CREDENTIAL (credential management §8). A headless turn
    // carries it; any other turn applies what the session holds. A daemon
    // that restarted and has not had the server's refresh yet waits for it,
    // then refuses the turn readably: it never runs on the machine's login.
    // The binding's harness is a closed AgentKind written as a plain string.
    const harness = handle.binding.harness as AgentKind
    if (msg.access) ctx.access.remember(msg.sessionId, msg.access, harness)
    const sendTurn = (credentialEnv: Record<string, string>): void => {
      driverTiming.promptRequested(handle.binding, msg.turnId)
      // Per-turn model/effort ride the wire as plain strings; the driver reads
      // them as a supported() override (session sticky is the fallback there).
      const modelEffort =
        msg.model !== undefined || msg.effort !== undefined
          ? {
              overrides: {
                supported: true as const,
                value: {
                  ...(msg.model !== undefined ? { model: msg.model } : {}),
                  ...(msg.effort !== undefined ? { effort: msg.effort } : {}),
                },
              },
            }
          : {}
      void handle
        .send(
          {
            id: msg.turnId,
            rowId: msg.rowId,
            deliveryRecovery: msg.deliveryRecovery,
            // The program holds it durably (POD-4886): watch again, type nothing.
            ...(msg.deliveryRecovery && msg.held === 'durable' ? { held: 'durable' as const } : {}),
            initialPrompt: msg.initialPrompt,
            text: msg.text,
            attachments: msg.attachments,
            ...turnTermsFromFrame(msg),
            ...(msg.toolPolicy ? { toolPolicy: msg.toolPolicy } : {}),
            ...(msg.mcpConfig ? { mcpConfig: msg.mcpConfig } : {}),
            ...(msg.resumeValue ? { resumeValue: msg.resumeValue } : {}),
            ...(msg.sessionUuid ? { sessionUuid: msg.sessionUuid } : {}),
            ...(msg.accountId ? { accountId: msg.accountId } : {}),
            ...(msg.requestDigest ? { requestDigest: msg.requestDigest } : {}),
            ...(Object.keys(credentialEnv).length > 0 ? { env: credentialEnv } : {}),
            ...(msg.contextPrompt ? { contextPrompt: msg.contextPrompt } : {}),
            ...(msg.systemPrompt ? { systemPrompt: msg.systemPrompt } : {}),
            ...(msg.timeoutMs ? { timeoutMs: msg.timeoutMs } : {}),
            ...modelEffort,
          },
          { origin: msg.origin, delivery: msg.delivery },
        )
        .then((receipt) => {
          driverTiming.promptReceipt(handle.binding, msg.turnId, receipt)
          ctx.send({
            type: 'runtimeSendResult',
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            receipt,
          })
        })
        .catch(() => {
          // A THROW IS NOT AN OUTCOME. The four outcomes are the contract's whole
          // honesty commitment, so an unexpected failure is reported as the one
          // that is true — we could not prove the send did anything — rather than
          // as a silence the caller has to time out on.
          //
          // The throw may follow admission or a write, even for a direct send
          // without a durable row (POD-4884). Only the pre-write guards above
          // can prove a refusal; "could not prove" is `unverified`.
          const receipt: TurnReceipt = {
            outcome: 'unverified',
            deliveredAs: msg.delivery,
            verificationWindowMs: 0,
            at: new Date().toISOString(),
          }
          driverTiming.promptReceipt(handle.binding, msg.turnId, receipt)
          ctx.send({
            type: 'runtimeSendResult',
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            receipt,
          })
        })
    }
    const refuse = (error: unknown): void => {
      const detail = error instanceof Error ? error.message : String(error)
      const receipt: TurnReceipt = {
        outcome: 'refused',
        refusal: { reason: 'not_running', detail },
      }
      ctx.send({
        type: 'runtimeSendResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        receipt,
      })
    }
    void ctx.access.awaitAccess(msg.sessionId).then((access) => {
      // A secret that goes in on a pipe (POD-7378) is in no variable here: the
      // engine layer hands the turn's process a pipe of its own. An empty one,
      // or a hide switch the harness cannot run here (POD-7375), refuses the
      // turn before a process starts.
      let env: Record<string, string>
      try {
        const overlay = deliveryOverlay(harness, access)
        assertDeliveryPrerequisites(harness, access, { ...process.env, ...overlay.env })
        env = overlay.env
      } catch (error) {
        refuse(error)
        return
      }
      sendTurn(env)
    }, refuse)
  },

  /**
   * Compact the session's context now (POD-7657). The answer is the lifecycle
   * result: accepted, or a typed refusal. The compaction is observed on the
   * causal stream like any other.
   */
  runtimeCompactRequest: (ctx, msg) => {
    const answer = (result: { ok: true } | Refusal): void => {
      ctx.send({
        type: 'runtimeLifecycleResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        result,
      })
    }
    const handle = handleFor(ctx, msg.sessionId)
    if (!handle) {
      answer({ reason: 'not_running' })
      return
    }
    if (!handle.compact) {
      answer({ reason: 'unsupported', detail: 'this driver cannot compact on request' })
      return
    }
    void handle
      .compact()
      .then(answer)
      .catch((err: unknown) =>
        answer({ reason: 'not_running', detail: err instanceof Error ? err.message : String(err) }),
      )
  },

  runtimeInterruptRequest: (ctx, msg) => {
    const handle = handleFor(ctx, msg.sessionId)
    // `interrupt()` REQUESTS a fence and returns nothing to await, so its reply
    // is the lifecycle result shape: the request was accepted, or it was refused.
    // The fence itself arrives — or does not — on the causal stream.
    const answer = (result: { ok: true } | { reason: 'not_running' | 'turn_ended' }): void => {
      ctx.send({
        type: 'runtimeLifecycleResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        result,
      })
    }
    if (!handle) {
      answer({ reason: 'not_running' })
      return
    }
    if (msg.cancelRowId) {
      if (!handle.cancelDelivery) {
        answer({ reason: 'not_running' })
        return
      }
      void handle
        .cancelDelivery(msg.cancelRowId)
        .then((result) => {
          ctx.send({
            type: 'runtimeLifecycleResult',
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            result,
          })
        })
        .catch(() => answer({ reason: 'not_running' }))
      return
    }
    // TURN-SCOPED (POD-6397): this daemon owns the turn marker, so it alone
    // says whether the named turn is over. Over means nothing is sent: a late
    // or replayed stop never reaches the turn that runs now. A session whose
    // state was never seen here cannot say, and gets the stop.
    const turnState = ctx.sessions.get(msg.sessionId)?.turnState
    if (msg.turn !== undefined && turnState !== undefined && hasTurnEnded(turnState, msg.turn)) {
      answer({ reason: 'turn_ended' })
      return
    }
    void handle
      .interrupt()
      .then(() => answer({ ok: true }))
      .catch(() => answer({ reason: 'not_running' }))
  },

  runtimeAnswerRequest: (ctx, msg) => {
    const handle = handleFor(ctx, msg.sessionId)
    if (!handle) {
      ctx.send({
        type: 'runtimeAnswerResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        outcome: { ok: false, reason: 'unknown-interaction' },
      })
      return
    }
    void handle
      .answer(msg.interactionId, msg.answer, { principal: msg.principal })
      .then((outcome) => {
        ctx.send({
          type: 'runtimeAnswerResult',
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          outcome,
        })
      })
      .catch(() => {
        ctx.send({
          type: 'runtimeAnswerResult',
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          outcome: { ok: false, reason: 'unknown-interaction' },
        })
      })
  },

  runtimeLifecycleRequest: (ctx, msg) => {
    const handle = handleFor(ctx, msg.sessionId)
    const answer = (
      result:
        | { ok: true; retirement: 'confirmed' }
        | { reason: 'not_running' | 'no_resume_ref'; detail?: string },
    ): void => {
      ctx.send({
        type: 'runtimeLifecycleResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        result,
      })
    }
    // Refusal is checked before touching any process. Registry loss is not
    // proof of death: stop/kill must still reach the host's orphan reapers.
    if (msg.verb === 'hibernate' && !handle?.binding.resume) {
      answer({ reason: handle ? 'no_resume_ref' : 'not_running' })
      return
    }
    void (async () => {
      const retired =
        handle?.binding.family === 'terminal'
          ? await (msg.verb === 'hibernate'
              ? handle.hibernate()
              : msg.verb === 'kill'
                ? handle.kill()
                : handle.stop()
            ).then((result) => !result || 'ok' in result)
          : await stopSessionProcess(
              ctx,
              { sessionId: msg.sessionId },
              { retire: msg.verb === 'kill' },
            )
      answer(
        retired
          ? { ok: true, retirement: 'confirmed' }
          : { reason: 'not_running', detail: 'process retirement was not confirmed' },
      )
    })().catch((error) => answer({ reason: 'not_running', detail: String(error) }))
  },

  /**
   * CHANGE A RUNNING SESSION'S STICKY SETTINGS (POD-3081).
   *
   * NOTHING IS DECIDED HERE, and that is the whole design of this handler. The
   * daemon does not filter fields it thinks a driver cannot take, does not
   * pre-empt a refusal, and does not translate one into a friendlier reason. It
   * forwards the patch and returns what the handle said. Each of those
   * temptations would put a second, staler copy of a driver's capability
   * declaration on the machine side of the wire — and this axis spent the epic
   * being exactly that: a declaration nobody checked against the behaviour.
   *
   * The one capability READ is `effective`, and it is a report rather than a
   * decision: the server has to tell a person whether the model they picked is
   * live now or from their next message, and only the driver knows which. It is
   * read AFTER the driver granted the change, off the live binding, so it
   * describes the driver that actually holds the session.
   */
  runtimeConfigureRequest: (ctx, msg) => {
    const handle = handleFor(ctx, msg.sessionId)
    const answer = (result: RuntimeConfigureResultMessage['result']): void => {
      ctx.send({
        type: 'runtimeConfigureResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        result,
      })
    }
    if (!handle) {
      answer({ reason: 'not_running', detail: 'session is not behind the runtime contract' })
      return
    }
    const declared = ctx.agentRuntime?.capabilitiesFor(msg.sessionId)?.configure
    void handle
      .configure({
        ...(msg.model !== undefined ? { model: msg.model } : {}),
        ...(msg.effort !== undefined ? { effort: msg.effort } : {}),
        ...(msg.permissionMode !== undefined ? { permissionMode: msg.permissionMode } : {}),
      })
      .then((result) => {
        if (!('ok' in result)) {
          answer(result)
          return
        }
        answer({
          ok: true,
          // A driver that granted the change has a supported declaration by
          // construction; `next-turn` is the conservative reading if one somehow
          // did not, because it promises the caller less.
          effective: declared?.supported ? declared.value.effective : 'next-turn',
        })
      })
      // A THROW IS `not_running`, NOT A CRASH REPORT. The handle's transport
      // dying mid-call is the same fact from the caller's side as the session
      // being gone, and it is the one this reason exists for.
      .catch((err: unknown) => answer({ reason: 'not_running', detail: String(err) }))
  },

  runtimeHistoryRequest: (ctx, msg) => {
    const answer = (result: RuntimeHistoryResultMessage['result']): void => {
      ctx.send({
        type: 'runtimeHistoryResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        result,
      })
    }
    const handle = handleFor(ctx, msg.sessionId)
    if (!handle) {
      answer({ reason: 'not_running' })
      return
    }
    void Promise.resolve()
      .then(() => handle.transcript.history(msg.range))
      .then((page) => answer({ page }))
      .catch((err: unknown) =>
        answer(isDriverRefusal(err) ? err.refusal : { reason: 'not_running' }),
      )
  },

  /**
   * THE OBSERVATION BOOTSTRAP (POD-2023) — the frame that makes the runtime event stream's
   * recovery contract stand on its own.
   *
   * A server that missed events re-reads from `snapshot()` and its cursor. That
   * was the recovery story from W1 onward, and until this handler existed it
   * named a call no remote caller could make. There is no interpretation here:
   * the snapshot is what the handle returned, and a session that is not behind
   * the contract answers `not_running`, which is the true statement rather than
   * an empty snapshot a consumer would mistake for "nothing has happened".
   */
  runtimeSnapshotRequest: (ctx, msg) => {
    const answer = (result: RuntimeSnapshotResultMessage['result']): void => {
      ctx.send({
        type: 'runtimeSnapshotResult',
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        result,
      })
    }
    const handle = handleFor(ctx, msg.sessionId)
    if (!handle) {
      answer({ reason: 'not_running' })
      return
    }
    void handle
      .snapshot()
      // CAST AT THE ONE PLACE THE TWO HALVES MEET. `SessionSnapshot`'s wire
      // schema carries `state` as an open record — `AgentRuntimeState` is
      // `@podium/model`'s and is re-narrowed above protocol, the same
      // directional constraint the runtime family's header explains — so the
      // contract value is WIDER than the schema's inferred type in exactly that
      // one field and identical everywhere else.
      .then((snapshot) =>
        answer({
          snapshot: snapshot as RuntimeSnapshotResultMessage['result'] extends { snapshot: infer S }
            ? S
            : never,
        }),
      )
      .catch(() => answer({ reason: 'not_running' }))
  },
}
