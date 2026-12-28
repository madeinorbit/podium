import './codex'
import './credentials'
import './desktop'
import './desktop-sign-ins'
import './git-queries'
// The harness reads, as machine queries (POD-8026); the actions are machine commands (POD-8074).
import '../installs/control'
import type { ControlMessage } from '@podium/protocol/daemon'
import { heldSessionHandlers } from '../held-sessions/control'
import { machineCommandHandlers } from '../machine-commands/control'
import { machineQueryHandlers } from '../machine-queries/control'
import { machineReportHandlers } from '../machine-reports/control'
import '../runtime/context-reads'
import { runtimeHandlers } from '../runtime/handlers'
import { serverTransferHandlers } from '../server-transfer'
import type { ControlHandlers, DaemonContext } from './context'
import './exec'
import './files'
import { machineSettingsHandlers } from './machine-settings'
import { serverEndpointHandlers } from './server-endpoint'
import { sessionHandlers } from './session'
// A member's own git login and identity, for their cloud sandboxes (POD-9341).
import '../sandbox-git/donor'
import { topicHandlers } from './topics'

/**
 * THE control-frame registry (#195): one handler per frame type, grouped into
 * family modules, each receiving the explicit DaemonContext instead of closing
 * over startDaemon's scope. Mirrors the harness adapter registry contract
 * (packages/harness/src/harness/registry.ts): the mapped type over
 * `ControlMessage['type']` makes a new control frame a compile error here until
 * it declares a handler.
 */
export const CONTROL_HANDLERS: ControlHandlers = {
  ...sessionHandlers,
  ...runtimeHandlers,
  ...topicHandlers,
  ...machineSettingsHandlers,
  ...serverTransferHandlers,
  ...serverEndpointHandlers,
  ...machineCommandHandlers,
  ...machineQueryHandlers,
  ...machineReportHandlers,
  ...heldSessionHandlers,
  agentRelayResult: (ctx, msg) => ctx.agentRelayHub.onResult(msg),
  // A live session's credential again after a reconnect (credential
  // management §8): memory only. A start that waited for it goes on now.
  sessionAccessRefresh: (ctx, msg) => ctx.access.remember(msg.sessionId, msg.access),
  // A run's start material (POD-7680): the secret and the instructions, to the run that asked.
  sessionStartMaterial: (ctx, msg) => ctx.sessionStartMaterial?.answer(msg),
  // Sign in with ChatGPT (POD-8189): the server applied a `chatgpt.listen` command's relayed
  // return; the command ends.
  oauthLoopbackCallbackAck: (ctx, msg) => ctx.chatgptCallbacks?.answer(msg),
  // The history backfill's answers (POD-9060), to the call that asked.
  machineUploadToken: (ctx, msg) => ctx.chatHistoryCalls?.answer(msg),
  chatHistoryList: (ctx, msg) => ctx.chatHistoryCalls?.answer(msg),
  chatHistoryResultSaved: (ctx, msg) => ctx.chatHistoryCalls?.answer(msg),
  // Git in a cloud sandbox (POD-9341): a login goes to the one git that asked.
  gitCredential: (ctx, msg) => ctx.sandboxGitCalls?.answer(msg),
  gitIdentity: (ctx, msg) => ctx.sandboxGitCalls?.answer(msg),
  updateGrant: (ctx, msg) => {
    void ctx.applyUpdateGrant(msg)
  },
}

/** Dispatch one parsed control frame to its family handler. */
export function dispatchControlMessage(ctx: DaemonContext, msg: ControlMessage): void {
  const handler = CONTROL_HANDLERS[msg.type] as (ctx: DaemonContext, msg: ControlMessage) => void
  handler(ctx, msg)
}
