/**
 * WHAT ONE SERVER PROCESS GIVES THE STEPS OF ITS START (POD-8101).
 *
 * `startServer` (server.ts) resolves these once, before any workspace is opened, and hands
 * them to the four steps it is built from: the data composition of a workspace
 * (`composeData`, workspace-composition.ts), its live composition (`composeLive`,
 * live/live-composition.ts), and the self-hosted installation's two halves
 * (`startInstallation`, `startLiveInstallation`, installation.ts). Nothing in those steps
 * reads a variable of `startServer`'s scope: what they need of the process is here.
 *
 * Types only, and two classes: this file must stay importable by the data composition, which
 * loads nothing of the live layer.
 */

import type { BlobStorage } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import type { PodiumConfig, ServerProcessRole } from '@podium/runtime/config'
import type { InstallationIdentity } from '@podium/runtime/installation-identity'
import type { UpdateSigningKey } from '@podium/runtime/update-signing-key'
import type { CloudRuntimeProvider } from './cloud-runtime'
import type { LifecyclePort } from './composition/lifecycle-port'
import type { ServerFileStorage } from './file-storage'
import type { HostMachine } from './host-machine'
import type { MemberOfRequest } from './identity/member-of-request'
import type { BuildInstallationServices } from './installation-services'
import type { ConvertingLake } from './migrations/lake-parts-conversion'
import type { LinkHolderPipe } from './modules/machine-queries/pipe'
import type { PairingCodes } from './modules/machines/service'
import type { PortableStateFenceHandle } from './modules/server-transfer/portable-fence'
import type { ChannelTargets } from './modules/updates/channel-targets'
import type { DevelopmentRuntime } from './modules/updates/development-runtime'
import type { PrepareCoordinatorUpdate } from './modules/updates/installed-restart'
import type { ChannelFeed } from './modules/updates/release-target'
import type { ServerPlacement } from './modules/updates/service'
import type { ProcessLogWriters } from './process-log-writers'
import type { ServerRoleConfig } from './roles'
import type { ServerCapabilities } from './server-mode'
import type { StartServerOptions } from './server-options'
import type { SessionStore, StoreDatabase } from './store'
import type { TransferStoreOwner } from './transfer-store-control'
import type { UpdateBackupStore } from './update-backup-control'

/** The parts this process runs (POD-7332): each listener, timer and loop asks these. */
export interface ProcessRuns {
  readonly api: boolean
  readonly machine: boolean
  readonly worker: boolean
}

/**
 * What the self-hosted installation's start read and built that the later steps take: the
 * registry of a workspace (the update signing key, the installation id for pairing, the dev
 * feed; POD-8148 takes them out of it) and the installation's live half (the coordinator's
 * update and restart). Installed by `startInstallation` before the first `composeLive`.
 */
export interface InstallationFacts {
  /** The installation identity (PDM-51); it follows server authority across transfers. */
  readonly identity: InstallationIdentity
  /** Its public key in wire form (POD-4533). */
  readonly publicKey: string
  readonly updateSigningKey: UpdateSigningKey | undefined
  /** Whether this process runs from a source checkout, and the checkout it may publish from. */
  readonly development: DevelopmentRuntime
  /** The token the dev artifact routes ask of a fleet machine. */
  readonly devArtifactToken: string
  /** The coordinator's own restart, where this server has one to ask for (PDM-26). */
  readonly requestCoordinatorRestart: (() => void | Promise<void>) | undefined
  /** The coordinator's own install step, on an installed server that replaces itself. */
  readonly prepareCoordinatorUpdate: PrepareCoordinatorUpdate | undefined
  /** The database lifecycle owner, reached over IPC by a self-hosted machine child. */
  readonly updateBackup?: UpdateBackupStore
  /** The database owner's part of a server move: this store, or the parent's over IPC. */
  readonly transferOwner?: TransferStoreOwner
  /**
   * This installation's own `dev` feed, read per resolve: none until `startLiveInstallation`
   * has wired its publisher, and none on an installed server that publishes nothing.
   */
  devChannelFeed(): ChannelFeed | undefined
  /** Set once by `startLiveInstallation`: its publisher's feed. */
  useDevChannelFeed(feed: () => ChannelFeed | undefined): void
  /** The workspace that is the installation's: the one a self-hosted server holds (POD-8102). */
  readonly workspaceId: WorkspaceId
  /**
   * The installation's transcript lake while old lakes convert (LEGACY until 2027-06): the
   * registry of the installation's workspace reads and writes through it. Absent on a
   * recovery-only boot.
   */
  readonly lake: ConvertingLake | undefined
  /**
   * The installation's services that run on a workspace's parts (POD-8148): the server move,
   * the update reconciler and their operation kinds. Set only under `capabilities.hostMachine`;
   * `composeLive` hands it to the registry, which builds none of them itself.
   */
  readonly services: BuildInstallationServices | undefined
}

/** A process's pipe to the link holders and its holder id (POD-8030). */
export interface MachineQueryPipe {
  readonly holder: string
  /** `secret`: the local adapter's on Windows, handed to the background worker child. */
  readonly pipe: LinkHolderPipe & { readonly secret?: string | undefined }
}

export interface ServerProcess {
  readonly daemonRelease?: import('./modules/updates/prebuilt-daemon-release').PrebuiltDaemonRelease
  /**
   * THIS PROCESS'S MACHINE QUERY PIPE (POD-8030; design POD-8009 section 5.2) and the random id
   * the process took at its start: a machine query without a link here is passed over it to the
   * link holder, and a `machine` process listens on it and answers through the live composition it has
   * loaded for the call's workspace. The local
   * adapter in the state folder, or the deployment's network one. Absent on a recovery or
   * rehearsal start.
   */
  readonly machineQueryPipe: MachineQueryPipe | undefined
  /**
   * A workspace's pairing codes (POD-8188): the hub's `PairingManager`, which core never
   * imports (`roles.ts`), built by the composition root when this process serves the hub role.
   * Absent: inbound pairing is disabled, and minting a code refuses.
   */
  readonly pairingCodes?: (
    store: Pick<SessionStore, 'machinePairingCodes' | 'workspaceId' | 'database'>,
    installationId: () => Promise<string | undefined>,
  ) => PairingCodes
  readonly options: StartServerOptions
  readonly config: PodiumConfig
  /**
   * The cloud control plane's client (POD-8516), from the environment at start; the disabled
   * provider when none is configured. Absent in a hand-built process: no cloud machines.
   */
  readonly cloud?: CloudRuntimeProvider
  readonly database: StoreDatabase
  /** The database's location (`storeLocation`): the children open their own connections on it. */
  readonly databaseLocation: string
  /** Where user files live (POD-6963 design 2.8). */
  readonly fileStorage: ServerFileStorage
  /** The same storage with this process's file cleanup jobs bound: each workspace takes its handle. */
  readonly files: BlobStorage
  readonly fence: PortableStateFenceHandle
  readonly capabilities: ServerCapabilities
  /** Which optional module groups this process activates (roles.ts). */
  readonly role: ServerRoleConfig
  readonly roles: ReadonlySet<ServerProcessRole>
  readonly runs: ProcessRuns
  /** True when a role list named the roles; a process named by none is a self-hosted parent. */
  readonly rolesNamed: boolean
  /**
   * A self-hosted server's machine child (POD-8168, `machine-child.ts`): the connection facts of
   * a request are its parent's judgement (`gateway/relay-facts.ts`), never its private
   * listener's own peer; and the installation's rows-only half reads its facts but repeats none
   * of the one-time work its parent did at start.
   */
  readonly machineChild: boolean
  /** A server-move recovery start: the store is query-only and nothing writes. */
  readonly recoveryOnly: boolean
  /** An upgrade rehearsal (PODIUM_REHEARSAL): no background dispatch, no traffic. */
  readonly rehearsal: boolean
  readonly instanceId: string
  /** This binary's own version label. */
  readonly appVersion: string
  readonly hostMachine: HostMachine
  readonly serverPlacement: ServerPlacement
  /** `updateScope: 'fleet-only'`: the deployment replaces this server's binary itself. */
  readonly fleetOnly: boolean
  readonly trustedProxyHops: number
  /** The listeners and loops this process started, by name, as they start. */
  readonly started: Set<string>
  /** Wall time the start began: a temp file older than it is a crashed write's. */
  readonly bootEnteredAt: number
  /**
   * The server's public port once bound; the requested one before. A machine child's is its
   * parent's (POD-8168).
   */
  port(): number
  /**
   * The address this server claims: what Connect publishes, what the locate proof signs over and
   * what a member's request is judged against. None while a server move holds the data plane.
   */
  claimedPublicUrl(): string | undefined
  /** Where an agent reaches this deployment's `/mcp` route (POD-7901), asked at each start. */
  mcpUrl(): string | undefined
  /** Whether a server move holds this process's data plane back (set at update adoption). */
  readonly dataPlane: { deferred: boolean }
  /**
   * The origins besides this server's own that may make credentialed calls and open sockets,
   * resolved once at boot (PDM-24): a trust decision, never re-read under an open socket.
   */
  readonly allowedOrigins: ReadonlySet<string>
  /**
   * The request as the HTTP app sees it: `x-podium-peer-address` is the peer the native server
   * reported, never whatever the client sent (POD-4664). One per native request.
   */
  observedRequest(request: Request): Request
  /**
   * Who a request is, in the workspace the edge bound it to (workspace-edge.ts): installed once
   * the edge is built, right after the first data composition.
   */
  readonly memberOfRequest: LifecyclePort<MemberOfRequest>
  /** A parent desktop app supervises this process (PODIUM_DESKTOP_SUPERVISED). */
  readonly desktopSupervised: boolean
  /**
   * This process's log writers (POD-8148): one client log ingestion, one fleet log store, one
   * mobile versions file, whatever number of workspaces it holds. Closed after every registry.
   */
  readonly logWriters: ProcessLogWriters
  /**
   * The version this server build offers on each update channel (POD-8192): one per process,
   * resolved from the release feed (and the installation's own `dev` feed), followed by every
   * workspace's update service.
   */
  readonly channelTargets: ChannelTargets
  /**
   * The installation's facts a registry takes, once `startInstallation` has read them: only in
   * a process that holds a permanent workspace (a self-hosted server). A hosted process has
   * none (POD-8102).
   */
  readonly installation: LifecyclePort<InstallationFacts>
  /**
   * The background worker child of this process (POD-7291), as a workspace's registry takes it:
   * the pause and resume of the work that writes user files (a server move). The children
   * themselves are the installation's (`installation.ts`, `InstallationChildren`).
   */
  readonly children: {
    readonly backgroundFileWork: { pause(): Promise<void>; resume(): void }
  }
  /**
   * THE PROCESS'S SOCKET PLANE (POD-8102): closing a device sign-in's sockets is ONE process
   * function that walks the sockets of every live composition, so signing out closes that
   * sign-in's sockets in every workspace at once. Nothing until the sockets attach, and
   * nothing in a process without the `machine` role.
   */
  readonly sockets: SocketPlanePort
}

/** See {@link ServerProcess.sockets}. */
export class SocketPlanePort {
  private revoke: (credentialId: string) => void = () => {}

  /** Close this process's sockets of a device sign-in, in every workspace, now. */
  revokeClientCredential(credentialId: string): void {
    this.revoke(credentialId)
  }

  /** Set once, by the socket plane. */
  bind(revoke: (credentialId: string) => void): void {
    this.revoke = revoke
  }
}
