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
import { FeedIdentityRegistry } from '@podium/sync'
import { FeedPosition } from './gateway/feed-position'
import { type MemberCredentials, memberCredentials } from './identity/member-credentials'
import { createMemberOfRequest, type MemberOfRequest } from './identity/member-of-request'
import { openServerIdentity, type ServerIdentity } from './identity/server-identity'
import { composeWorkspaceLedger, type LedgerComposition } from './ledger-composition'
import type { EffectExecutorRegistry } from './modules/effects/registry'
import { issueCreator } from './modules/issues/service/creation'
import type { ServerProcess } from './server-process-context'
import type { SessionStore } from './store'
import type { SyncDeltaPorts } from './sync/route-support'

const log = createLogger('server:workspace-composition')

export interface DataComposition {
  readonly id: WorkspaceId
  readonly store: SessionStore
  /** How this process writes records of the workspace: composed once, before the identity. */
  readonly ledger: LedgerComposition
  /** The workspace's effect kinds in this process; empty where no live composition registers any. */
  readonly effectExecutors: EffectExecutorRegistry
  /** The workspace's user files (POD-6963 design 2.1), on the state directory or a bucket. */
  readonly issueCreator: ReturnType<typeof issueCreator>
  readonly files: BlobStore
  readonly identity: ServerIdentity
  /** Who a request is, in this workspace: one function for every transport (POD-6746). */
  readonly memberOfRequest: MemberOfRequest
  /** A member's password and address, through their account (POD-6746). */
  readonly credentials: MemberCredentials
  /**
   * WHERE THE WORKSPACE'S FEED STANDS, FOR `/sync` (POD-8102): the ledger composition's
   * authority (never a second one) and the one feed position over it. A live composition's
   * registry serves its frames from the same position.
   */
  readonly syncServing: SyncDeltaPorts & { readonly serving: FeedPosition }
  /**
   * Raise the ledger's access-move mark (bounded), once nothing else commits, then release the
   * workspace's store (`StoreDatabase.releaseWorkspace`): nothing of it fires afterwards.
   */
  /**
   * A DEVICE SIGN-IN ENDED (POD-6910, POD-7288): its sockets close in every workspace this
   * process serves, and every process re-checks the sockets of the members of its account.
   * `accountId` null: a host-local end, whose members are this process's alone.
   */
  signInEnded(deviceSignInId: string, accountId: string | null): void
  close(): Promise<void>
}

/** What the data composition takes from its process: rows, files and the request facts. */
export type DataProcess = Pick<
  ServerProcess,
  | 'database'
  | 'files'
  | 'sockets'
  | 'capabilities'
  | 'options'
  | 'recoveryOnly'
  | 'trustedProxyHops'
  | 'hostMachine'
  | 'claimedPublicUrl'
  | 'runs'
  | 'rehearsal'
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
  const store = await process.database.workspace(id)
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
  // THE IDENTITY OF THIS WORKSPACE (POD-6746): one workspace-bound core, built on this store
  // or handed in through the seam. Everything that signs someone in or asks who a request is
  // goes through it.
  const hosted = process.capabilities.mode === 'hosted'
  const identity = await openServerIdentity(store, {
    ...(hosted ? { workspaceId: id } : {}),
    // A hosted workspace's seam is asked per workspace; a server that is not hosted has one.
    seam: hosted ? process.options.workspaces?.identity(id) : process.options.identity,
    readOnly: process.recoveryOnly,
    newMemberId: process.options.newMemberIdForTests,
  })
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
  })
  // WHERE THE FEED STANDS, WITHOUT A SOCKET (POD-7766, design 9): the HTTP catch-up, the write
  // receipt and the live feed answer identity, floor and access moves from one unit.
  const serving = new FeedPosition({
    authority: ledger.ledger.authority,
    identity: new FeedIdentityRegistry(
      {
        readIdentity: async () => await store.sync.readFeedIdentity(),
        writeIdentity: async (feedIdentity) =>
          await store.sync.writeFeedIdentity(feedIdentity, Date.now()),
      },
      // Opaque, never a counter: D1 forbids a counter outright (restoring one
      // backup twice re-mints the same value and hands a different timeline an
      // epoch clients have already accepted) and `assertOpaqueEpoch` refuses a
      // decimal integer at this boundary.
      () => randomUUID(),
    ),
    retention: { minAvailableSeq: async () => await store.sync.minAvailableSeq() },
    accessMoves: store.sync,
  })
  // THE FEED IDENTITY, MINTED BY A WRITING PROCESS BEFORE ANY SYNC PROCESS READS IT (POD-7769).
  // A Sync process only reads it, and no socket of this process admits saved data any more, so
  // a first `/feed` on a fresh database would otherwise wait for a first HTTP read to mint it.
  if (process.runs.api && !process.recoveryOnly && !process.rehearsal) await serving.identity()
  const endedAccounts = new Set<string>()
  return {
    id,
    store,
    ledger,
    effectExecutors,
    files,
    issueCreator: issueCreator(store),
    identity,
    memberOfRequest,
    credentials,
    syncServing: { authority: ledger.ledger.authority, serving },
    signInEnded: (deviceSignInId, accountId) => {
      process.sockets.revokeClientCredential(deviceSignInId)
      if (accountId === null) return
      if (endedAccounts.size === 0) {
        queueMicrotask(() => {
          const accounts = [...endedAccounts]
          endedAccounts.clear()
          for (const account of accounts) {
            void identity.workspace.core.membersOfAccount(account).then(
              (members) => {
                for (const member of members) {
                  store.database.wakeUps.publishMemberAccess(
                    asWorkspaceId(member.workspaceId),
                    asUserId(member.memberId),
                  )
                }
              },
              (err: unknown) =>
                log.warn('could not tell other processes a sign-in ended; their heartbeat will', {
                  err,
                }),
            )
          }
        })
      }
      endedAccounts.add(accountId)
    },
    // The identity holds nothing to close: its core lives on the store's database.
    close: async () => {
      try {
        await ledger.flush()
      } finally {
        await process.database.releaseWorkspace(id)
      }
    },
  }
}
