/**
 * A WORKSPACE'S DATA COMPOSITION (POD-8101; design "Many workspaces per machine process",
 * POD-8084, section 1).
 *
 * What a process needs to read and write one workspace's records and to know who a request
 * is: its store, the ledger composition it writes records through, its files, its identity
 * and the member check. Any role builds it, an `api` process included: it holds no registry,
 * no session object, no socket and starts no timer. The live composition of a `machine`
 * process (`live/live-composition.ts`) holds one and builds the registry on it.
 *
 * THIS FILE LOADS NOTHING OF THE LIVE LAYER: not `relay.ts`, nothing under `live/`, and
 * nothing that imports them (`workspace-composition.imports.test.ts` walks it). That is what
 * lets a process with no registry build it.
 */

import { randomUUID } from 'node:crypto'
import type { BlobStore } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import { asUserId, asWorkspaceId, type WorkspaceId } from '@podium/model'
import { resolveTranscriptLakeSetting } from '@podium/runtime/config'
import { type AuthorityPort, FeedIdentityRegistry } from '@podium/sync'
import { type ApiServices, composeApiServices } from './api-services'
import { DataEvents } from './data-events'
import { FeedPosition } from './gateway/feed-position'
import { readRelayFacts } from './gateway/relay-facts'
import { type MemberCredentials, memberCredentials } from './identity/member-credentials'
import { createMemberOfRequest, type MemberOfRequest } from './identity/member-of-request'
import { openServerIdentity, type ServerIdentity } from './identity/server-identity'
import { composeWorkspaceLedger, type LedgerComposition } from './ledger-composition'
import { assistantSignInsOf } from './modules/assistant-connections/sign-ins'
import type { EffectExecutorRegistry } from './modules/effects/registry'
import { issueCreator } from './modules/issues/service/creation'
import type { TranscriptLakeStorage } from './modules/memory/lake'
import {
  type WorkspaceLimitsOf,
  type WorkspacePlanUsage,
  workspaceLimitsOf,
  workspacePlanUsage,
} from './plan-limits'
import { openPluginHooks } from './plugin-workspace-hooks'
import type { ServerCapabilities } from './server-mode'
import type { ServerProcess } from './server-process-context'
import type { SessionStore } from './store'
import { recordSupportAccess, type SupportAccess } from './support-access'
import type { SyncDeltaPorts } from './sync/route-support'
import { runInWorkspaceLog } from './workspace-log-context'

const log = createLogger('server:workspace-composition')

export interface DataComposition {
  readonly id: WorkspaceId
  readonly store: SessionStore
  /** How this process writes records of the workspace: composed once, before the identity. */
  readonly ledger: LedgerComposition
  /** The workspace's effect kinds in this process; empty where no live composition registers any. */
  readonly effectExecutors: EffectExecutorRegistry
  /**
   * WHAT A REQUEST MAY REACH (POD-8186; design POD-8105, 3.1): database services only, built on
   * `ledger`. A live composition passes the same set to its registry.
   */
  readonly services: ApiServices
  /** The installation's capabilities (hosted or self-hosted), as this process serves them. */
  readonly capabilities: ServerCapabilities
  /** The workspace's user files (POD-6963 design 2.1), on the state directory or a bucket. */
  readonly issueCreator: ReturnType<typeof issueCreator>
  readonly files: BlobStore
  /**
   * Where the transcript lake keeps its parts (PDM-26; transcript-mirror spec §2.1): this
   * workspace's files. Absent under `transcriptLake: 'off'`. Its reads serve a transcript in
   * any process (POD-8163); its mirror runs in the machine process.
   */
  readonly transcriptLake?: TranscriptLakeStorage
  readonly identity: ServerIdentity
  /**
   * What the workspace's plan allows (POD-8439), asked of the plugins at each call; never
   * stored. A server without a limiting plugin answers `null`: no limit.
   */
  readonly limits: WorkspaceLimitsOf
  /** Plan usage is a read on open, never a cached copy of the workspace's counts. */
  readonly planUsage?: () => Promise<WorkspacePlanUsage | null>
  /** Who a request is, in this workspace: one function for every transport (POD-6746). */
  readonly memberOfRequest: MemberOfRequest
  /** Writes one request of a support member to the audit trail (POD-8549, the edge's caller). */
  readonly recordSupportAccess: (access: SupportAccess) => Promise<void>
  /** A member's password and address, through their account (POD-6746). */
  readonly credentials: MemberCredentials
  /** Data-level notifications, also in an api process that holds no live composition. */
  readonly events: DataEvents
  /**
   * WHERE THE WORKSPACE'S FEED STANDS, FOR `/sync` (POD-8102): the ledger composition's
   * authority (never a second one) and the one feed position over it. A live composition's
   * registry serves its frames from the same position.
   */
  readonly syncServing: SyncDeltaPorts & { readonly serving: FeedPosition }
  /**
   * A device sign-in ended: notify every workspace of its account. Each machine process's
   * member-access follower rechecks its own sockets, including the publishing process's.
   * `accountId` null: no account-wide notification (the host's local control socket).
   */
  signInEnded(deviceSignInId: string, accountId: string | null): Promise<void>
  /** Flush the ledger, drop event listeners and release the workspace's store. */
  close(): Promise<void>
}

/** What the data composition takes from its process: rows, files and the request facts. */
export type DataProcess = Pick<
  ServerProcess,
  | 'database'
  | 'files'
  | 'capabilities'
  | 'options'
  | 'recoveryOnly'
  | 'trustedProxyHops'
  | 'hostMachine'
  | 'claimedPublicUrl'
  | 'machineChild'
  | 'runs'
  | 'rehearsal'
  | 'logWriters'
  | 'machineQueryPipe'
  | 'pairingCodes'
  | 'installation'
  | 'role'
  | 'config'
  | 'channelTargets'
  | 'cloud'
>

/**
 * Build `id`'s data composition: the store, its change capture, ONE effect executor registry
 * and the ledger composition on it, the files, the identity (whose opening writes member rows,
 * a change-log commit the ledger composition wires), the member credentials and the member
 * check. Its close releases the store: the workspace host closes it when the last hold ended.
 *
 * A HOSTED LOAD REFUSES A VAULT THAT CANNOT OPEN THIS WORKSPACE'S KEY (POD-8102): the process
 * is misconfigured for it, and another one may serve it. A self-hosted server keeps the
 * warning the store logs: it has no other process to go to.
 */
export async function composeData(process: DataProcess, id: WorkspaceId): Promise<DataComposition> {
  // Its records, and those of every timer and promise it starts, name the workspace (POD-8104).
  return await runInWorkspaceLog(id, async () => await composeDataIn(process, id))
}

async function composeDataIn(process: DataProcess, id: WorkspaceId): Promise<DataComposition> {
  const store = await process.database.workspace(id)
  let identityToRelease: ServerIdentity | undefined
  try {
    if (process.capabilities.mode === 'hosted' && store.vaultProblem !== undefined) {
      log.error("this process cannot open the workspace's vault key; it does not serve it", {
        workspaceId: id,
        problem: store.vaultProblem,
      })
      await process.database.releaseWorkspace(id)
      throw new Error(`the vault of workspace ${id} cannot use its key`)
    }
    // The Ledger drains the store's change capture (POD-6920); once per database.
    await store.attachChangeLog()
    // HOW THIS PROCESS WRITES THE WORKSPACE'S RECORDS (POD-7755), composed before the identity
    // opens: opening it writes member rows (the hosted boot catch-up, the seam's membership
    // operations, the self-hosted upgrade), and a member write is a change-log commit the store
    // refuses until this composition exists (POD-6939). The registry takes it rather than
    // composing a second one on the same store.
    const { ledger, effectExecutors } = composeWorkspaceLedger(store, { now: Date.now })
    const files = process.files.forWorkspace(id)
    const transcriptLake = await transcriptLakeStorage(process, store, files, id)
    // THE IDENTITY OF THIS WORKSPACE (POD-6746): one workspace-bound core, built on this store
    // or handed in through the seam. Everything that signs someone in or asks who a request is
    // goes through it.
    const hosted = process.capabilities.mode === 'hosted'
    // THE PLAN'S LIMITS (POD-8439): asked of the plugins at each check, never copied.
    const limits = workspaceLimitsOf(process.options.plugins, id)
    // The sign-ins of connected assistants (POD-9279), asked of the platform when they are shown.
    const assistantSignIns = assistantSignInsOf(process.options.plugins, id)
    const identity = await openServerIdentity(store, {
      // A hosted workspace's seam, asked per workspace; a self-hosted server builds its own core.
      ...(hosted ? { seam: process.options.workspaces?.identity(id) } : {}),
      readOnly: process.recoveryOnly,
      newMemberId: process.options.newMemberIdForTests,
      memberLimit: async () => (await limits())?.members ?? null,
    })
    identityToRelease = identity
    const credentials = memberCredentials(store.users, () => identity.workspace.core.accounts)
    /**
     * WHO A REQUEST IS: ONE FUNCTION FOR EVERY TRANSPORT (POD-6746).
     *
     * HTTP, tRPC, the file routes, sync, the socket upgrade and the auth routes all call
     * `memberOfRequest`: device sign-in, account, active membership, member. A request without
     * a sign-in is the sole active member only under the same-machine rule, which lives in the
     * identity package (section 5.5) and ends when a second membership is active.
     *
     * The request must be the one the HTTP app sees: its `x-podium-peer-address` is the peer
     * the native server reported.
     */
    const memberOfRequest = createMemberOfRequest({
      workspaceId: store.workspaceId,
      identity: identity.workspace,
      users: store.users,
      trustedProxyHops: process.trustedProxyHops,
      hostMachine: process.hostMachine,
      publicUrl: process.claimedPublicUrl,
      // A machine child judges nothing about a connection itself: its parent did (POD-8168).
      ...(process.machineChild ? { factsOf: readRelayFacts } : {}),
    })
    // WHERE THE FEED STANDS, WITHOUT A SOCKET (POD-7766, design 9): the HTTP catch-up, the write
    // receipt and the live feed answer identity, floor and access moves from one unit.
    const serving = workspaceFeedPosition(store, ledger.ledger.authority, Date.now)
    // THE FEED IDENTITY, MINTED BY A WRITING PROCESS BEFORE ANY SYNC PROCESS READS IT (POD-7769).
    // A Sync process only reads it, and no socket of this process admits saved data any more, so
    // a first `/feed` on a fresh database would otherwise wait for a first HTTP read to mint it.
    if (process.runs.api && !process.recoveryOnly && !process.rehearsal) await serving.identity()
    const events = new DataEvents()
    // WHAT A REQUEST MAY REACH (POD-8186), on this composition's ledger: a live composition takes
    // the same set and registers the families it still serves on it.
    const services = await composeApiServices({
      store,
      ledger,
      serving,
      now: Date.now,
      events,
      files,
      ...(transcriptLake ? { transcriptLake } : {}),
      capabilities: process.capabilities,
      logIngest: process.logWriters.logs,
      ...(process.machineQueryPipe ? { machineQueryPipe: process.machineQueryPipe } : {}),
      ...(process.pairingCodes ? { pairingCodes: process.pairingCodes } : {}),
      workspaceLimits: limits,
      githubApp: process.options.plugins?.some((plugin) => !!plugin.githubInstallation) ?? false,
      ...(assistantSignIns ? { assistantSignIns } : {}),
      ...(process.cloud ? { cloud: process.cloud } : {}),
      hostMachine: store.hostMachine,
      servesHub: process.role.hub,
      // The installation's id where this workspace is the installation's, as the live
      // composition reads it; the database's otherwise.
      installationId: async () => {
        const facts = process.installation.peek()
        return facts?.workspaceId === id
          ? facts.identity.installationId
          : (await store.secrets.installationIdentity()).installationId
      },
      memberCredentials: credentials,
      // The process's update targets: refreshed where the rollout runs (self-hosted).
      channelTargets: process.channelTargets,
    })
    // A PLUGIN'S HOOKS (POD-8184): ended first at the close, before the events stop.
    let endPlugins: () => void = () => undefined
    const composition: DataComposition = {
      id,
      store,
      ledger,
      effectExecutors,
      services,
      capabilities: process.capabilities,
      files,
      ...(transcriptLake ? { transcriptLake } : {}),
      issueCreator: issueCreator(store),
      identity,
      limits,
      planUsage: () =>
        workspacePlanUsage({
          limits,
          memberships: identity.workspace.memberships,
          usage: () => process.database.workspaceLifecycle.usageOf(id),
        }),
      memberOfRequest,
      recordSupportAccess: (access) => recordSupportAccess(store.settingsAudit, access),
      credentials,
      events,
      syncServing: { authority: ledger.ledger.authority, serving },
      signInEnded: async (_deviceSignInId, accountId) => {
        if (accountId === null) return
        try {
          const members = await identity.workspace.core.membersOfAccount(accountId)
          for (const member of members) {
            // LEGACY(remove-after: 2027-03): target old one-workspace seams; removing this drops their cross-process sign-out wake-up.
            // Their identity workspace can differ from the store serving its sockets.
            const workspaceId =
              member.workspaceId === identity.workspace.workspaceId
                ? id
                : asWorkspaceId(member.workspaceId)
            store.database.wakeUps.publishMemberAccess(workspaceId, asUserId(member.memberId))
          }
        } catch (err) {
          log.warn('could not announce a sign-in ended; the socket heartbeat will recheck', { err })
        }
      },
      close: async () => {
        endPlugins()
        try {
          await ledger.flush()
        } finally {
          events.close()
          identity.workspace.release()
          await process.database.releaseWorkspace(id)
        }
      },
    }
    // EVERY PLUGIN, PER WORKSPACE (POD-8184): its services and data events, in every process that
    // builds this composition. A hook that throws fails the load: the composition closes.
    try {
      endPlugins = openPluginHooks(process.options.plugins, id, (plugin) =>
        plugin.onWorkspace?.({ id, services, events }),
      )
    } catch (error) {
      await composition.close()
      throw error
    }
    return composition
  } catch (error) {
    identityToRelease?.workspace.release()
    await process.database.releaseWorkspace(id)
    throw error
  }
}

/** What a feed position reads of the workspace's authority. */
type FeedPositionAuthority = Pick<AuthorityPort, 'cursor' | 'whenAccessMovesRecordedThrough'>

/**
 * WHERE A WORKSPACE'S FEED STANDS (POD-7766): the one position over `authority`, its feed
 * identity minted opaque, never a counter. D1 forbids a counter outright (restoring one backup
 * twice re-mints the same value and hands a different timeline an epoch clients have already
 * accepted) and `assertOpaqueEpoch` refuses a decimal integer at this boundary. The data
 * composition builds one; a registry built alone builds its own.
 */
export function workspaceFeedPosition(
  store: SessionStore,
  authority: FeedPositionAuthority,
  now: () => number,
): FeedPosition {
  return new FeedPosition({
    authority,
    identity: new FeedIdentityRegistry(
      {
        readIdentity: async () => await store.sync.readFeedIdentity(),
        writeIdentity: async (feedIdentity) =>
          await store.sync.writeFeedIdentity(feedIdentity, now()),
      },
      () => randomUUID(),
    ),
    retention: { minAvailableSeq: async () => await store.sync.minAvailableSeq() },
    accessMoves: store.sync,
  })
}

/**
 * The transcript lake's storage for a workspace, or none when the environment, config.json or the
 * composition root turned the lake off. The Settings toggle is the bottom layer, and on a
 * self-hosted server it does not decide here: the mirror reads it at each sweep, so a change
 * counts at once (POD-9520). A hosted server reads it when the workspace loads.
 * A self-hosted installation's own workspace reads through its converting lake.
 */
async function transcriptLakeStorage(
  process: Pick<DataProcess, 'options' | 'config' | 'installation' | 'capabilities'>,
  store: SessionStore,
  files: BlobStore,
  id: WorkspaceId,
): Promise<TranscriptLakeStorage | undefined> {
  const resolved = resolveTranscriptLakeSetting(
    (await store.settings.getSettings()).transcripts.mirror,
    process.config,
    globalThis.process.env,
  )
  const switchable = process.capabilities.mode !== 'hosted' && resolved.source === 'settings'
  const mode = process.options.transcriptLake ?? (switchable ? 'on' : resolved.value)
  if (mode !== 'on') return undefined
  const facts = process.installation.peek()
  const lake = facts?.workspaceId === id ? facts.lake : undefined
  return { blobs: files, workspaceId: id, ...(lake ? { lake } : {}) }
}
