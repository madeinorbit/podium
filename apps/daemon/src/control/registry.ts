import { handleCredentialExport, handleCredentialInstall } from '@podium/harness/inventory'
import { createLogger } from '@podium/logger'
import {
  type DesktopHomeResultMessage,
  type DesktopResultMessage,
  HomeHarness,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { resolveManagementAccount, resolveManagementCredentialHome } from '../harness-management.js'
import { heldSessionHandlers } from '../held-sessions/control'
import { conversationHandlers } from '../homes/conversation'
import { installHandlers } from '../installs/control'
import { machineCommandHandlers } from '../machine-commands/control'
import { machineQueryHandlers } from '../machine-queries/control'
import { machineReportHandlers } from '../machine-reports/control'
import { contextReadHandlers } from '../runtime/context-reads'
import { runtimeHandlers } from '../runtime/handlers'
import { serverTransferHandlers } from '../server-transfer'
import { approvalHandlers } from './approvals'
import { codexHandlers } from './codex'
import type { ControlHandlers, DaemonContext } from './context'
import { discoveryHandlers } from './discovery'
import { execHandlers } from './exec'
import { fileHandlers } from './files'
import { gitWatchHandlers } from './git-watch'
import { handoffHandlers } from './handoff'
import { homeHandlers } from './homes'
import { inventoryHandlers, reportInventory } from './inventory'
import { machineSettingsHandlers } from './machine-settings'
import { cancelOauthLoopback, startOauthLoopback } from './oauth-loopback'
import { serverEndpointHandlers } from './server-endpoint'
import { sessionHandlers } from './session'
import { shippingHandlers } from './shipping'
import { topicHandlers } from './topics'
import { transcriptHandlers } from './transcripts'
import { uninstallHandlers } from './uninstall'
import { updateHandlers } from './update'
import { workspaceHandlers } from './workspace'

const log = createLogger('daemon:control')

/**
 * Credential export/install frames are served by the harness Inventory
 * mechanism (`@podium/harness/inventory`), which reads adapter credential
 * sections — the daemon only injects its ports (home, runtime snapshot for
 * the read environment, inventory re-probe after an install) and sends the
 * resulting frame. No harness is named here; kinds flow as values.
 */
function credentialPorts(ctx: DaemonContext) {
  // The ACCOUNT's credential home (POD-6534, F09), the one management rule,
  // not the instance home: model probes, the Codex call and credentials name
  // the same account. The handlers compose the account env per kind from the
  // snapshot below and refuse an account operation without one.
  const homeDir = resolveManagementCredentialHome(ctx)
  return {
    ...(homeDir !== undefined ? { homeDir } : {}),
    onRefusal: (err: Error) => log.warn('credential operation refused', { err: err.message }),
    snapshotRuntime: async () => {
      const snapshot = await ctx.harnessRuntime?.current().catch(() => undefined)
      if (!snapshot) return undefined
      return {
        env: snapshot.commandEnvironment.env,
        versions: new Map(
          [...snapshot.executables].map(
            ([kind, executable]) => [kind, executable.version] as const,
          ),
        ),
      }
    },
    reportInventory: () => reportInventory(ctx, { rebuild: true }),
    // A login shared from another machine lands where this machine's own
    // login lives: the Podium home when only Podium's install runs the
    // harness, which is where its sessions read it (POD-7815).
    ownLoginDir: async (harness: string) => {
      const parsed = HomeHarness.safeParse(harness)
      if (!parsed.success) return undefined
      return (await resolveManagementAccount(ctx))?.ownLoginHomes?.[parsed.data]
    },
  }
}

/**
 * THE LEGACY HEADLESS FRAMES (POD-4614). Headless turns run through the
 * driver-contract relay (`RuntimeDriver 'headless'`, under podium-host); the
 * legacy port that served `headlessTurnRequest`/`headlessInterrupt`/
 * `headlessBind` is deleted. A server old enough to still send them gets a
 * loud refusal on the frame it waits for, never silence. `headlessTurnAck`
 * is live: the relay has no ack verb yet, so the server still releases a
 * turn's host through it.
 */
const LEGACY_HEADLESS_REFUSAL =
  'the legacy headless port is retired (POD-4614): dispatch headless turns through the runtime relay'

const legacyHeadlessHandlers: Pick<
  ControlHandlers,
  'headlessTurnRequest' | 'headlessInterrupt' | 'headlessTurnAck' | 'headlessBind'
> = {
  headlessTurnRequest: (ctx, msg) => {
    ctx.send({
      type: 'headlessTurnResult',
      requestId: msg.requestId,
      ok: false,
      error: LEGACY_HEADLESS_REFUSAL,
      accountId: msg.accountId,
      requestDigest: msg.requestDigest,
    })
  },
  headlessInterrupt: (_ctx, msg) => {
    log.warn('legacy headlessInterrupt refused', { sessionId: msg.sessionId })
  },
  headlessTurnAck: (ctx, msg) => {
    const runtime = ctx.agentRuntime
    if (!runtime) return
    void runtime
      .acknowledgeHeadlessTurn({
        sessionId: msg.sessionId,
        turnId: msg.turnId,
        accountId: msg.accountId,
        requestDigest: msg.requestDigest,
      })
      .catch((err: unknown) =>
        log.warn('headless turn acknowledgement refused', { err, turnId: msg.turnId }),
      )
  },
  headlessBind: (ctx, msg) => {
    ctx.send({
      type: 'headlessBindResult',
      requestId: msg.requestId,
      ok: false,
      error: LEGACY_HEADLESS_REFUSAL,
    })
  },
}

const credentialHandlers: Pick<
  ControlHandlers,
  'credentialExportRequest' | 'credentialInstallRequest'
> = {
  credentialExportRequest: (ctx, msg) => {
    void handleCredentialExport(credentialPorts(ctx), msg).then((result) => ctx.send(result))
  },
  credentialInstallRequest: (ctx, msg) => {
    void handleCredentialInstall(credentialPorts(ctx), msg).then((result) => ctx.send(result))
  },
}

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
  ...contextReadHandlers,
  ...codexHandlers,
  ...discoveryHandlers,
  ...transcriptHandlers,
  ...fileHandlers,
  ...execHandlers,
  ...legacyHeadlessHandlers,
  ...handoffHandlers,
  ...workspaceHandlers,
  ...approvalHandlers,
  ...credentialHandlers,
  ...homeHandlers,
  ...installHandlers,
  ...conversationHandlers,
  ...inventoryHandlers,
  ...topicHandlers,
  ...machineSettingsHandlers,
  ...updateHandlers,
  ...serverTransferHandlers,
  ...serverEndpointHandlers,
  ...shippingHandlers,
  ...uninstallHandlers,
  ...machineCommandHandlers,
  ...machineQueryHandlers,
  ...machineReportHandlers,
  ...heldSessionHandlers,
  ...gitWatchHandlers,
  agentRelayResult: (ctx, msg) => ctx.agentRelayHub.onResult(msg),
  // A Concertmaster's desktop (POD-7526): always answered, so the server never
  // waits for its timeout.
  desktopRequest: (ctx, msg) => {
    const reply = (result: Omit<DesktopResultMessage, 'type' | 'requestId'>) =>
      ctx.send({ type: 'desktopResult', requestId: msg.requestId, ...result })
    if (!ctx.desktops) {
      reply({
        ok: false,
        error: 'This daemon runs no desktops.',
        desktop: { state: 'unavailable', reason: 'This daemon runs no desktops.' },
      })
      return
    }
    void ctx.desktops.handle(msg.sessionId, msg.action, msg.cwd, msg.person).then(reply)
  },
  // A person's browser sign-ins on this machine (POD-7732): always answered.
  desktopHomeRequest: (ctx, msg) => {
    const reply = (result: Omit<DesktopHomeResultMessage, 'type' | 'requestId'>) =>
      ctx.send({ type: 'desktopHomeResult', requestId: msg.requestId, ...result })
    if (!ctx.desktops) {
      reply({ ok: true, state: 'not-installed' })
      return
    }
    void ctx.desktops.browser(msg.person, msg.op).then(
      (summary) => reply({ ok: true, ...summary }),
      (error: unknown) =>
        reply({
          ok: false,
          state: 'ready',
          error: error instanceof Error ? error.message.slice(0, 2_000) : String(error),
        }),
    )
  },
  // A live session's credential again after a reconnect (credential
  // management §8): memory only. A start that waited for it goes on now.
  sessionAccessRefresh: (ctx, msg) => ctx.access.remember(msg.sessionId, msg.access),
  // A run's start material (POD-7680): the secret and the instructions, to the run that asked.
  sessionStartMaterial: (ctx, msg) => ctx.sessionStartMaterial?.answer(msg),
  // Sign in with ChatGPT (credential management §11): listen on this
  // computer's loopback address and relay the callback's fields, never a token.
  oauthLoopbackRequest: (ctx, msg) => {
    void startOauthLoopback(msg, (frame) => ctx.send(frame))
  },
  oauthLoopbackCancel: (_ctx, msg) => cancelOauthLoopback(msg.requestId),
  updateGrant: (ctx, msg) => {
    void ctx.applyUpdateGrant(msg)
  },
}

/** Dispatch one parsed control frame to its family handler. */
export function dispatchControlMessage(ctx: DaemonContext, msg: ControlMessage): void {
  const handler = CONTROL_HANDLERS[msg.type] as (ctx: DaemonContext, msg: ControlMessage) => void
  handler(ctx, msg)
}
