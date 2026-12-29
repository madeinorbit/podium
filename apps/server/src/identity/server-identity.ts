/**
 * THE SERVER'S IDENTITY (POD-6746; docs/design/people-and-sign-in.md, sections
 * 2.1 and 3).
 *
 * One `WorkspaceIdentity` per loaded workspace, and the server does not know
 * which database is behind it:
 *
 * - a self-hosted server builds the core on its own store, with the
 *   self-hosted edition configuration, and binds the workspace `local`;
 * - a hosted composition root builds one identity core on Postgres for its
 *   process and hands each load its workspace half through `workspaces.identity`.
 *   Each seam is called once its load's store exists, and the load releases the
 *   binding before dropping that store.
 *
 * Nothing else in the server chooses between the two. What the server gives
 * the hosted function is over the workspace database; none of it is a secret
 * or an address.
 */
import { randomBytes } from 'node:crypto'
import {
  type AppliedCursor,
  createIdentityCore,
  localMembershipReader,
  type MemberRows,
  type WorkspaceIdentity,
} from '@podium/identity'
import { createLogger } from '@podium/logger'
import { newMemberId } from '@podium/model'
import { hashPassword, isPasswordHash, verifyPasswordHash } from '@podium/runtime/auth-store'
import type { SessionStore } from '../store'
import { WorkspaceSuspendedError } from '../store/executor/errors'
import { systemWriteQueries } from '../store/executor/sync-drizzle'
import type { BoundMemberships } from '../store/users'
import { systemWrite } from '../workspace-lifecycle'
import { ensureLocalIdentity } from './ensure-local-identity'

const log = createLogger('server:identity')

/** One member row of the workspace database, as the seam shows it. */
export interface ExistingMember {
  memberId: string
  /** `support`: a Podium support grant's row (POD-8549). */
  role: 'admin' | 'member' | 'support'
  /** A removed member is a disabled row too; only a membership tells the two apart. */
  disabled: boolean
  /** The account id on the row, which only apply-membership writes. */
  accountId: string | null
}

export interface IdentitySeamDeps {
  /** The server's member rows. The package's apply-membership is the only caller of `write`. */
  memberRows: MemberRows
  /**
   * One number in the workspace database's `meta` table (key
   * `identity.appliedMembershipVersion`): every membership change up to it has
   * been applied to the member rows. 0 before the first write.
   */
  appliedCursor: AppliedCursor
  /**
   * Every member row of the workspace database, disabled ones included, IN
   * CREATION ORDER, EARLIEST FIRST (rows created at the same instant are
   * ordered by member id). Read-only. A hosted root calls it at each load,
   * before the server serves, to adopt the rows that carry an account id and
   * to find the earliest enabled admin row without one.
   */
  existingMembers(): Promise<ExistingMember[]>
  /**
   * True on a start whose workspace database cannot be written (the recovery
   * start of a server move). The function must then write nothing through
   * `memberRows` or the cursor: adopt nothing, and try again at the next
   * start. The server does not call `catchUp()` on such a start either.
   */
  recoveryOnly: boolean
}

/** What a hosted composition root hands per workspace: `startServer({ workspaces: { identity } })`. */
export type IdentitySeam = (
  deps: IdentitySeamDeps,
) => WorkspaceIdentity | Promise<WorkspaceIdentity>

export function identitySeamDeps(
  store: SessionStore,
  opts: { recoveryOnly?: boolean } = {},
): IdentitySeamDeps {
  return {
    recoveryOnly: opts.recoveryOnly === true,
    memberRows: {
      // The store's own member rows, read at each call rather than copied here, so whatever
      // stands in for one of them later (a test's failing write) is what the catch-up uses.
      write: (change) => store.users.memberRows.write(change),
      exists: async (memberId) => (await store.users.memberRows.exists?.(memberId)) ?? false,
      unlinked: async () => (await store.users.memberRows.unlinked?.()) ?? [],
      // An invitation the catch-up applies goes on the audit trail (POD-8457), once: it
      // runs in the transaction that steps the cursor, so a version the cursor has passed
      // was noted by an earlier run.
      invited: async (change) => {
        if ((await store.settings.appliedMembershipVersion()) >= change.version) return
        await store.users.noteInvitation(change)
      },
    },
    appliedCursor: {
      // Only the ordered membership apply and cursor step may pass suspension.
      transaction: (run) =>
        systemWriteQueries(
          store.database.queries,
          store.workspaceId,
          systemWrite,
        ).createOrJoinTransaction(async () => {
          // A purge owns this workspace once it starts. Check under its lock
          // so a late apply cannot recreate a row in a table already emptied.
          const state = await store.database.workspaceLifecycle.stateOf(store.workspaceId)
          if (state.level === 'deleting' || state.deletedAt !== null)
            throw new WorkspaceSuspendedError(store.workspaceId, 'deleting')
          return await run()
        }),
      read: () => store.settings.appliedMembershipVersion(),
      write: (version) => store.settings.recordAppliedMembershipVersion(version),
    },
    existingMembers: async () =>
      (await store.users.listIncludingDisabled()).map((row) => ({
        memberId: row.id,
        role: row.role,
        disabled: row.disabledAt !== null,
        accountId: row.accountId ?? null,
      })),
  }
}

export interface ServerIdentity {
  readonly workspace: WorkspaceIdentity
  /** True: the server built the core on its own database. False: the seam handed it one. */
  readonly local: boolean
}

/**
 * A job can need a sole owner, or whether a member is still active (POD-9295), without serving
 * sign-ins. Hold a hosted seam only for the read.
 */
export function workerMemberships(store: SessionStore, seam?: IdentitySeam): BoundMemberships {
  if (!seam) return localMembershipReader(store.identityDatabase(), store.workspaceId)
  const read = async <T>(ask: (memberships: BoundMemberships) => Promise<T>): Promise<T> => {
    const workspace = await seam(identitySeamDeps(store, { recoveryOnly: true }))
    try {
      if (workspace.workspaceId !== store.workspaceId)
        throw new Error('The identity seam bound another workspace')
      return await ask(workspace.memberships)
    } finally {
      workspace.release()
    }
  }
  return {
    firstTwoActiveMembers: () => read((memberships) => memberships.firstTwoActiveMembers()),
    accountOfActiveMember: (memberId) =>
      read((memberships) => memberships.accountOfActiveMember(memberId)),
    activeMemberOfAccount: (accountId) =>
      read((memberships) => memberships.activeMemberOfAccount(accountId)),
  }
}

/**
 * Open the server's identity. It writes member rows (the hosted catch-up, the
 * seam's own membership operations, the self-hosted upgrade), and a member
 * write is a change-log commit (POD-6920). On a store that captures changes,
 * call it only once the registry has wired that commit (POD-6939).
 */
export async function openServerIdentity(
  store: SessionStore,
  opts: {
    /**
     * Hosted: the seam of the store's workspace. Its half must be bound to that workspace: one
     * that hands back another workspace's half fails the load. Absent (self-hosted): the core is
     * built here, on the store's own database.
     */
    seam?: IdentitySeam | undefined
    /** A store that cannot be written (transfer recovery): nothing is created or applied. */
    readOnly?: boolean
    /** Tests only: the ids of the members this server mints. Absent: the model's. */
    newMemberId?: (() => string) | undefined
    /** Tests only: the identity's clock (a support grant's expiry, POD-8549). Absent: the time. */
    now?: (() => Date) | undefined
    /**
     * The seats the workspace's plan allows (POD-8439; `IdentityConfig.memberLimit`), for the
     * core built here. A hosted seam builds its own core and passes its own. Absent: no limit.
     */
    memberLimit?: (() => Promise<number | null>) | undefined
  } = {},
): Promise<ServerIdentity> {
  const workspaceId = store.workspaceId
  if (opts.seam) {
    const workspace = await opts.seam(identitySeamDeps(store, { recoveryOnly: opts.readOnly }))
    try {
      if (workspace.workspaceId !== workspaceId) {
        throw new Error(
          `the identity seam bound workspace ${workspace.workspaceId}, but this server loaded ${workspaceId}`,
        )
      }
      // Hosted: the memberships live elsewhere, so bring the member rows up to date before
      // anything is served. Later changes run as identity jobs in the background worker.
      if (!opts.readOnly) await workspace.catchUp()
      store.users.setMemberships(workspace.memberships)
      return { workspace, local: false }
    } catch (error) {
      workspace.release()
      throw error
    }
  }

  const memberLimit = opts.memberLimit
  const core = await createIdentityCore({
    database: store.identityDatabase(),
    // A store that cannot be written and has no secret yet holds no sign-in
    // either, so a secret that lives only as long as this process loses nothing.
    secret: opts.readOnly
      ? ((await store.secrets.identitySigningSecret({ create: false })) ??
        randomBytes(32).toString('base64url'))
      : await store.secrets.identitySigningSecret(),
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    accounts: 'local',
    hosts: { kind: 'self-hosted' },
    // The operator's own choice about their own machine; a second active
    // member ends the rule whatever this says (section 5.5).
    sameMachine:
      store.hostMachine === null
        ? null
        : { waived: async () => (await store.settings.resolve('authOpenMode')).value },
    passwordHashing: {
      hash: hashPassword,
      verify: ({ password, hash }) => verifyPasswordHash(password, hash),
      isHash: isPasswordHash,
    },
    rateLimit: { storage: 'database' },
    newMemberId: opts.newMemberId ?? newMemberId,
    ...(opts.now ? { now: opts.now } : {}),
    memberExists: async (id, memberId) =>
      id === workspaceId && (await store.database.memberExists(workspaceId, memberId)),
    ...(memberLimit
      ? {
          // This core serves one workspace; a question about another one fails closed.
          memberLimit: async (id: string) => {
            if (id !== workspaceId) throw new Error(`no member limit for workspace ${id}`)
            return await memberLimit()
          },
        }
      : {}),
    // A store that cannot be written is only read: a sign-in's last-seen time is not touched
    // (POD-7766, the Sync process resolves sign-ins on a read-only connection). Nor while a server
    // move fences the store (POD-9044): the screens, the move's progress among them, still answer.
    readOnly: opts.readOnly ? true : () => store.transferFenceActive,
  })
  const workspace = core.workspace(workspaceId, {
    rows: store.users.memberRows,
    sameDatabase: true,
  })
  // Only a server that built its own core: a hosted workspace database must
  // never get local accounts.
  if (!opts.readOnly) {
    const counts = await ensureLocalIdentity(store, workspace)
    if (Object.values(counts).some((count) => count > 0)) {
      log.info('local identity upgrade committed', counts)
    }
    if (counts.skippedSoleMemberInvitations > 0) {
      log.warn(
        'Legacy password setup invitation not carried over. The admin sets a password from Settings.',
        { count: counts.skippedSoleMemberInvitations },
      )
    }
  }
  store.users.setMemberships(workspace.memberships)
  return { workspace, local: true }
}
