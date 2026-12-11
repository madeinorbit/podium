/**
 * THE RUNTIME CONTROL FRAMES (POD-1761 W3).
 *
 * What is left are three frames that answer nothing: the server's acknowledgement that a durable
 * queue-abandonment correction landed (it retires that named daemon outbox record), its ack of a
 * runtime event, and a viewer's watch level. A turn arrives as the machine command
 * `session.deliver` (POD-8062, `deliver-command.ts`), which calls {@link sendRuntimeTurn}; the
 * server's direct send, staging and lifecycle requests are gone (POD-8079).
 *
 * Read-only snapshots use the server-only `session.snapshot` machine query.
 */

import type { AgentSessionHandle, LegacyTurnTerms, TurnInput } from '@podium/harness/driver/host'
import { isDriverRefusal } from '@podium/harness/driver/host'
import type { AgentKind, SessionId } from '@podium/model'
import { MACHINE_QUERY_KINDS, type SessionPosture } from '@podium/protocol'
import type { RuntimeTurnRequest, SessionSnapshot, TurnReceipt } from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import { assertDeliveryPrerequisites, deliveryOverlay } from '../control/access'
import type { ControlHandlers, DaemonContext } from '../control/context'
import { registerQueryKind } from '../machine-queries/kinds'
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
    RuntimeTurnRequest,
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

/** One turn for the session's driver: what `session.deliver` carries. */
export type { RuntimeTurnRequest }

/**
 * DELIVER ONE TURN THROUGH THE CONTRACT and answer with its receipt (POD-1761 W3; POD-8062: the
 * `session.deliver` machine command calls it, with the queued row's id as the turn id).
 *
 * Every path answers one of the four outcomes; nothing rejects. A refusal is proven before any
 * write: no handle (`not_running`), an attachment not staged for this session
 * (`staging_failed`), a credential the turn cannot run on (`not_running`). A throw after that is
 * `unverified`: the write may have happened and nobody proved it.
 */
export async function sendRuntimeTurn(
  ctx: DaemonContext,
  msg: RuntimeTurnRequest,
): Promise<TurnReceipt> {
  const handle = handleFor(ctx, msg.sessionId)
  if (!handle) {
    return {
      outcome: 'refused',
      refusal: { reason: 'not_running', detail: 'session is not behind the runtime contract' },
    }
  }
  const invalidAttachment = msg.attachments?.find(
    (attachment) => !runtimeAttachmentBelongsToSession(stateDir(), msg.sessionId, attachment),
  )
  if (invalidAttachment) {
    return {
      outcome: 'refused',
      refusal: {
        reason: 'staging_failed',
        detail: 'file attachment reference was not staged for this session',
      },
    }
  }
  // THE TURN'S CREDENTIAL (credential management §8). A headless turn carries it; any other
  // turn applies what the session holds. A daemon that restarted and has not had the server's
  // refresh yet waits for it, then refuses the turn readably: it never runs on the machine's
  // login. The binding's harness is a closed AgentKind written as a plain string.
  const harness = handle.binding.harness as AgentKind
  if (msg.access) ctx.access.remember(msg.sessionId, msg.access, harness)
  let env: Record<string, string>
  try {
    const access = await ctx.access.awaitAccess(msg.sessionId)
    // A secret that goes in on a pipe (POD-7378) is in no variable here: the engine layer
    // hands the turn's process a pipe of its own. An empty one, or a hide switch the harness
    // cannot run here (POD-7375), refuses the turn before a process starts.
    const overlay = deliveryOverlay(harness, access)
    assertDeliveryPrerequisites(harness, access, { ...process.env, ...overlay.env })
    env = overlay.env
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { outcome: 'refused', refusal: { reason: 'not_running', detail } }
  }
  driverTiming.promptRequested(handle.binding, msg.turnId)
  // Per-turn model/effort ride the wire as plain strings; the driver reads them as a
  // supported() override (session sticky is the fallback there).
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
  let receipt: TurnReceipt
  try {
    receipt = await handle.send(
      {
        id: msg.turnId,
        rowId: msg.rowId,
        deliveryRecovery: msg.deliveryRecovery,
        // The program holds it durably (POD-4886): watch again, type nothing.
        ...(msg.deliveryRecovery && msg.held === 'durable' ? { held: 'durable' as const } : {}),
        // The journal the row was first handed to (POD-7957).
        ...(msg.deliveryRecovery && msg.deliveryJournal
          ? { deliveryJournal: msg.deliveryJournal }
          : {}),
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
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(msg.contextPrompt ? { contextPrompt: msg.contextPrompt } : {}),
        ...(msg.systemPrompt ? { systemPrompt: msg.systemPrompt } : {}),
        ...(msg.timeoutMs ? { timeoutMs: msg.timeoutMs } : {}),
        ...modelEffort,
      },
      { origin: msg.origin, delivery: msg.delivery },
    )
  } catch {
    // A THROW IS NOT AN OUTCOME. The four outcomes are the contract's whole honesty
    // commitment, so an unexpected failure is reported as the one that is true — we could not
    // prove the send did anything — rather than as a silence the caller has to time out on.
    // The throw may follow admission or a write (POD-4884): only the pre-write guards above can
    // prove a refusal.
    receipt = {
      outcome: 'unverified',
      deliveredAs: msg.delivery,
      verificationWindowMs: 0,
      at: new Date().toISOString(),
    }
  }
  driverTiming.promptReceipt(handle.binding, msg.turnId, receipt)
  return receipt
}

export const runtimeHandlers: Pick<
  ControlHandlers,
  | 'runtimeQueueDrainAbandonedAck'
  | 'runtimeEventAck'
  | 'runtimeWatch'
> = {
  /**
   * A VERB THAT ANSWERS NOTHING, AND SHOULD NOT (POD-2293).
   *
   * This one carries a DESIRED STATE — "this session's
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
}

/** The handle's current bootstrap, without saving a query or changing the driver. */
registerQueryKind(MACHINE_QUERY_KINDS.sessionSnapshot, async ({ sessionId }, ctx) => {
  const handle = ctx.agentRuntime?.handleFor(sessionId)
  if (!handle) return { sessionId, result: { reason: 'not_running' as const } }
  try {
    // The wire represents the model-owned agent state as an open record.
    const snapshot = (await handle.snapshot()) as SessionSnapshot
    return { sessionId, result: { snapshot } }
  } catch {
    return { sessionId, result: { reason: 'not_running' as const } }
  }
})
