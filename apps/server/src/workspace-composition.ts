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
import type { BlobStore } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { type MemberCredentials, memberCredentials } from './identity/member-credentials'
import { createMemberOfRequest, type MemberOfRequest } from './identity/member-of-request'
import { openServerIdentity, type ServerIdentity } from './identity/server-identity'
import { composeWorkspaceLedger, type LedgerComposition } from './ledger-composition'
import type { EffectExecutorRegistry } from './modules/effects/registry'
import { issueCreator } from './modules/issues/service/creation'
import type { ServerProcess } from './server-process-context'
import type { SessionStore } from './store'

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
  /** Raise the ledger's access-move mark (bounded), once nothing else commits. */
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
>

/**
 * Build `id`'s data composition: the store, its change capture, ONE effect executor registry
 * and the ledger composition on it, the files, the identity (whose opening writes member rows,
 * a change-log commit the ledger composition wires), the member credentials and the member
 * check. Releasing the store is the workspace host's (task 1c), not this close's.
 */
export async function composeData(process: DataProcess, id: WorkspaceId): Promise<DataComposition> {
  const store = await process.database.workspace(id)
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
  const identity = await openServerIdentity(store, {
    ...(process.capabilities.mode === 'hosted' ? { workspaceId: id } : {}),
    seam: process.options.identity,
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
    // The identity holds nothing to close: its core lives on the store's database.
    close: async () => await ledger.flush(),
  }
}
