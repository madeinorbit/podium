/**
 * THE LIVE SERVICES OF A WORKSPACE (POD-8167; design "API without session objects", POD-8105,
 * section 3).
 *
 * What a process with the `machine` role holds for a workspace it has loaded, besides its data
 * composition: the resident sessions and their terminals, the daemon links and the gateways
 * over them, the machine commands' hand-over, the reports, the nudges, the lifecycle controller,
 * the effect runner with its executors, the session follower, the topics, presence and the bus.
 * `SessionRegistry` (`live/relay.ts`) builds it from the data composition; the request services
 * are the data composition's `ApiServices` (`api-services.ts`), which hold none of this.
 *
 * Declared here and exported from no index outside `live/`: a file a request reaches may not
 * name it (`scripts/api-boundary.ts`, rule `api-live-reach`). The part machine-process code
 * outside `live/` names (the machine-link job lane, a plugin's machine hook) is
 * {@link LivePartServices} (`live-part.ts`); no request reaches any of it.
 *
 * THE BRAND. Every member is a {@link LivePart}; every `ApiServices` member refuses one
 * (`api-services.ts`, `NotLive`), so a live object handed to the api services does not compile
 * (`live-services.type-test.ts`).
 */
import type { WorkspaceId } from '@podium/model'
import type { ApiServices } from '../api-services'
import type { ReactionDefinition } from '../composition/reactions'
import type { DaemonLinks } from '../gateway/daemon-link-kind'
import type { MemberAccessFollower } from '../gateway/member-access-follower'
import type { LivePart, LivePartServices } from '../live-part'
import type { EventBus } from '../modules/bus'
import type { CheckoutsService } from '../modules/checkouts/service'
import type { ConcertmasterService } from '../modules/concertmaster/service'
import type { ChatgptPlanService } from '../modules/credentials/chatgpt-plan/service'
import type { CredentialHealth } from '../modules/credentials/health'
import type { NativeLoginService } from '../modules/credentials/native-login'
import type { EffectExecutorRegistry } from '../modules/effects/registry'
import type { GitReader } from '../modules/git/read'
import type { LiveAnswers } from '../modules/interactions/live-answers'
import type { IssueSessionLifecycle } from '../modules/issue-session-lifecycle'
import type { ModelCall } from '../modules/issues/service/assistant'
import type { SavedReadings } from '../modules/live-readings'
import type { WorkspaceFleetLogs } from '../modules/logs/fleet-store'
import type { MachineQueryService } from '../modules/machine-queries'
import type { MachineSettingsService } from '../modules/machine-settings'
import type { LoginPropagationService } from '../modules/machines/login-propagation'
import type { MachinesService } from '../modules/machines/service'
import type { TranscriptLake } from '../modules/memory/lake'
import type { NotifyService } from '../modules/notify/service'
import type { OperationsModule } from '../modules/operations'
import type { ServerTransferService } from '../modules/server-transfer/service'
import type { SessionLifecycle } from '../modules/sessions/lifecycle'
import type { SessionToolTokens } from '../modules/sessions/session-tool-tokens'
import type { CredentialSwitcher } from '../modules/sessions/switch-credential'
import type { SessionToolMountRegistry } from '../modules/sessions/tool-mounts'
import type { UpdateReconciler } from '../modules/updates/reconciler'
import type { UpdatesService } from '../modules/updates/service'
import type { UpdateEffects } from '../modules/updates/update-effect'
import type { EffectsRunner } from './effects-runner'
import type { ClientMux } from './gateway/client-mux'
import type { DaemonMux } from './gateway/daemon-mux'
import type { HostMetrics } from './host-metrics'
import type { SessionLifecycleController } from './lifecycle-controller'

/**
 * The run half of the one-shot effects (POD-8161): the executors this process registered and the
 * runner that claims records. A record's creation and reads are the api services' (`effects`).
 */
export interface LiveEffects {
  readonly executors: EffectExecutorRegistry
  readonly runner: EffectsRunner
}

/** The members, before the brand. */
export interface LiveServiceMembers extends LivePartServices {
  /** The workspace these services serve: their store's. A principal made from them names it. */
  readonly workspaceId: WorkspaceId
  /** Composed for recovery only (operations, history, health): no session restoration. */
  readonly recoveryOnly: boolean
  /** The in-process event bus: what this process's sessions and links announce. */
  readonly bus: EventBus
  /** The daemon socket mux (POD-389): attach, detach and every daemon frame. */
  readonly gateway: DaemonMux
  /** The client socket mux (POD-390): attach, detach and every client frame. */
  readonly clientGateway: ClientMux
  /** Each connected daemon's link and its kind (credential management §8). */
  readonly daemonLinks: DaemonLinks
  /**
   * THE DETACH WORK OF EVERY DAEMON AND MACHINE LINK STILL OPEN (POD-8102, design 3.6): each link
   * adds its own and removes it when it ran; the live composition's close runs what is left.
   */
  readonly openDaemonLinks: Set<() => void | Promise<void>>
  /** A member's access change, made on any process, reaches their sockets here (POD-7288). */
  readonly memberAccess: MemberAccessFollower
  /** The resident sessions, their terminals and their daemon lifecycle. */
  readonly sessions: SessionLifecycle
  /** The last-known value of each live reading, delivered as live while its machine is linked. */
  readonly savedReadings: SavedReadings
  /** The machines' links half: who is linked here, what each daemon supports, the frames. */
  readonly machines: MachinesService
  /** Each machine's checkouts as its daemon reports them (POD-6644). */
  readonly checkouts: CheckoutsService
  /** The fleet's update state, as the daemons report it. */
  readonly updates: UpdatesService
  /** Durable long-running operations (POD-2097): the engine, its timers and its kinds. */
  readonly operations: OperationsModule
  /** The run half of the one-shot effects. */
  readonly effects: LiveEffects
  /** Convergence of machines that slept through an update (POD-2105): the installation's. */
  readonly updatesReconciler?: UpdateReconciler
  /** Telling a running operation that the fleet moved (POD-2741). */
  readonly updateFleetBridge: { onFleetChanged(): Promise<void> }
  /** Software update as an effect record, and the ports it runs with (POD-6358). */
  readonly updateEffects?: UpdateEffects
  /** Asking a machine over this process's links (POD-8022), relayed when the link is elsewhere. */
  readonly machineQueries: MachineQueryService
  /** Git reads on a machine, through its link. */
  readonly readRepo: GitReader
  /** What a rejected, expiring, renewed or removed credential does to its live sessions. */
  readonly credentialHealth: CredentialHealth
  /** The restart half of `sessions.switchCredential` (§9). */
  readonly credentialSwitch: CredentialSwitcher
  /** Sign in with ChatGPT and the keeper of those sign-ins (§11). */
  readonly chatgptPlan: ChatgptPlanService
  /** The server move (POD-8148): only on a server with its own machine. */
  readonly serverTransfer?: ServerTransferService
  /** A login copied to the machines that hold it, over their links. */
  readonly loginPropagation: LoginPropagationService
  /** The native logins of each machine's agents, as their daemons report them. */
  readonly nativeLogin: NativeLoginService
  /** The transcript lake's mirror (PDM-26): its loops follow this process's daemons. */
  readonly transcriptLake: TranscriptLake
  /** The host samples daemons push over this process's links (POD-8187). */
  readonly hostMetrics: HostMetrics
  /** An issue's sessions started, resumed and stopped through the resident sessions. */
  readonly issueSessionLifecycle: IssueSessionLifecycle
  /** Makes each session's desired state true (ADR 12 D5 E1, POD-6356). */
  readonly sessionLifecycleController: SessionLifecycleController
  /** Settings held by the daemon (POD-7689): sent over the link. */
  readonly machineSettings: MachineSettingsService
  /** Attention and notices raised by what this process's sessions do. */
  readonly notify: NotifyService
  /** Concertmaster sessions as their resident sessions drive them (POD-7211). */
  readonly concertmaster: ConcertmasterService
  /** An answer typed into a resident session (`LiveAnswers`). */
  readonly answers: LiveAnswers
  /**
   * Podium's own model call through the credential keeper and the machine transport (the
   * assistant's digest): handed to `issues.gitWorkflow.onSessionActivity` and to the
   * `issue.assistant` run.
   */
  readonly modelCall: ModelCall
  /** Total operational contract for every semantically asynchronous reaction. */
  readonly reactions: readonly ReactionDefinition[]
  /** Where a raised remote daemon's records land (POD-3156): this workspace's door. */
  readonly fleetLogs: WorkspaceFleetLogs
  /** Tool mount providers (POD-7776), resolved at every start and resume. */
  readonly sessionToolMounts: SessionToolMountRegistry
  /** Each session's tool token (POD-7776). */
  readonly sessionToolTokens: SessionToolTokens
}

/** The live services: every object member branded a {@link LivePart}. */
export type LiveServices = {
  readonly [K in keyof LiveServiceMembers]: NonNullable<LiveServiceMembers[K]> extends object
    ? LiveServiceMembers[K] & LivePart
    : LiveServiceMembers[K]
}

/** Brand the members (the one cast: the brand has no value at runtime). */
export function liveServices(members: LiveServiceMembers): LiveServices {
  return members as LiveServices
}

/**
 * The two halves of a workspace in the machine process: its api services (the data
 * composition's) and its live services. Code that runs only here and reads both takes this.
 */
export interface MachineServices {
  readonly services: ApiServices
  readonly live: LiveServices
}
