/**
 * THE DERIVED INSTANCE SURFACES (POD-314) — `setup`, `auth` and `telemetry`,
 * three routers over one `InstanceService`.
 *
 * The service is constructed PER REQUEST from the state bundle rather than held
 * as a module singleton, because its one dependency — the telemetry emitter — is
 * a property of the assembled server and is absent in tests and in the in-process
 * MCP caller. Constructing it here keeps `telemetry.preview` returning `null`
 * in exactly the cases it always did.
 */

import type { ServerReadiness, UpdateChannel, UserId } from '@podium/model'
import { definePlainFamily } from '../plain-command/declare'
import { AUTH_COMMANDS_TRPC, SETUP_COMMANDS_TRPC, TELEMETRY_COMMANDS_TRPC } from './registry'
import { type InstanceAccountStore, InstanceService } from './service'

/**
 * `auth.*` is per-ACCOUNT after POD-1554, so this service takes the users repository
 * and the caller's id from `FamilyState` — the id `callerUserId(ctx)` already resolved.
 * `users` is the ONE member FamilyState gained; the caller was always there.
 */
const instanceService = (state: {
  capabilities?: import('../../server-mode').ServerCapabilities | undefined
  telemetry?: { emitter: { buildUsageReport: () => unknown } } | undefined
  users?: InstanceAccountStore | undefined
  credentials?: import('../../identity/member-credentials').MemberCredentials | undefined
  store?: {
    settings: import('../../store/settings').SettingsRepository
    hostMachine?: import('../../host-machine').HostMachine
    settingsAudit?: Pick<import('../../store/settings-audit').SettingsAuditRepository, 'append'>
  }
  loginRequired?: (() => boolean | Promise<boolean>) | undefined
  loginPolicy?: (() => Promise<import('./service').InstanceLoginPolicy>) | undefined
  hostLocalRequest?: boolean | undefined
  readiness?: (() => ServerReadiness) | undefined
  requestCoordinatorRestart?: (() => void | Promise<void>) | undefined
  handOffActivation?: (() => Promise<'handed-off' | 'unavailable'>) | undefined
  caller: { userId: UserId }
  tunnelHealth?: (() => import('@podium/runtime/tunnel-health').TunnelHealth | null) | undefined
  connect?: { publicUrlChanged(): void; stableLink?(): Promise<string | undefined> } | undefined
  services?:
    | {
        hostSetup: {
          grantHostMachineIfUnowned(ownerUserId: UserId): Promise<boolean>
          completeHostSetup(
            ownerUserId: UserId,
            agentExecution: boolean,
            passwordHash?: string,
          ): Promise<void>
        }
        updateTarget: { refreshTarget(channel: UpdateChannel): Promise<unknown> }
      }
    | undefined
}) =>
  new InstanceService({
    capabilities: state.capabilities,
    emitter: state.telemetry?.emitter as never,
    settings: state.store?.settings,
    audit: state.store?.settingsAudit,
    hostMachine: state.store?.hostMachine,
    users: state.users,
    credentials: state.credentials,
    callerUserId: state.caller.userId,
    loginRequired: state.loginRequired,
    loginPolicy: state.loginPolicy,
    hostLocalRequest: state.hostLocalRequest,
    // POD-2766: `setup.activate` reads readiness live and refuses anything that is
    // not activation-pending, so the restart cannot become a general bounce lever.
    readiness: state.readiness,
    requestCoordinatorRestart: state.requestCoordinatorRestart,
    handOffActivation: state.handOffActivation,
    // The bottom layer of the transcript-mirroring decision (PDM-26), read per
    // call so a Settings write shows up without a restart.
    transcriptMirrorSetting: async () =>
      (await state.store?.settings.getSettings())?.transcripts.mirror,
    // Rows (POD-8187): the request half of the host machine's setup, in any process.
    completeHostSetup: state.services
      ? async (actor, agentExecution, passwordHash) =>
          await state.services!.hostSetup.completeHostSetup(actor, agentExecution, passwordHash)
      : undefined,
    // POD-4640: a URL written from Settings reaches Connect now, not in 5 minutes.
    onPublicUrlChanged: state.connect ? () => state.connect?.publicUrlChanged() : undefined,
    // POD-5921: Settings → Access shows the bookmarkable link beside the address.
    tunnelHealth: state.tunnelHealth,
    stableLink: state.connect?.stableLink
      ? async () => await state.connect?.stableLink?.()
      : undefined,
    // POD-4179: setup.complete records the host machine's grantee.
    grantHostMachine: state.services
      ? async (ownerUserId) =>
          await state.services!.hostSetup.grantHostMachineIfUnowned(ownerUserId)
      : undefined,
    // POD-1882: the fleet default is the channel every unpinned machine follows,
    // so writing it also re-resolves their update target.
    // A port (POD-8131): the update target is the machine process's until it is rollout state.
    onFleetChannelChanged: state.services
      ? async (channel) => {
          await state.services?.updateTarget.refreshTarget(channel)
        }
      : undefined,
  })

/** First-run "make this instance reachable" flow (Tailscale-first). The web setup
 *  screen reaches these instead of importing @podium/runtime/setup directly,
 *  which would pull node:fs (via ./config) into the browser bundle. */
export const SETUP_PLAIN_FAMILY = definePlainFamily({
  family: 'setup',
  service: instanceService,
  commands: SETUP_COMMANDS_TRPC,
})

/** Manage the human-client login password on an already-configured instance.
 *  These run under the same /trpc guard, so once a password is set you must be
 *  logged in to reach them; the CURRENT password is ALSO required for a
 *  change/disable, which defends against a hijacked session. */
export const AUTH_PLAIN_FAMILY = definePlainFamily({
  family: 'auth',
  service: instanceService,
  commands: AUTH_COMMANDS_TRPC,
})

/** Telemetry — Settings → Privacy's backing surface.
 *  Reads/writes config.json (D8), NOT the settings blob, so the web toggles and
 *  `podium telemetry off` are the same switch. */
export const TELEMETRY_PLAIN_FAMILY = definePlainFamily({
  family: 'telemetry',
  service: instanceService,
  commands: TELEMETRY_COMMANDS_TRPC,
})
