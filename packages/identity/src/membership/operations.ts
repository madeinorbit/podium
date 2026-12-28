/**
 * The membership operations of one workspace (people and sign-in
 * specification, section 2.6): who is in it, with which role, and how they
 * are invited.
 *
 * Every operation runs in one transaction and does, in this order: check the
 * actor, check the rule, change the membership. The engine's `write` then
 * steps the workspace revision and applies the membership to the member row.
 * A refusal throws inside the transaction, so nothing of a refused operation
 * stays.
 */
import { toAccount } from '../accounts'
import { saveCode, saveInvitation } from '../expiry'
import { pgIdentityTables } from '../schema/pg'
import { sqliteIdentityTables } from '../schema/sqlite'
import {
  inGeneratedDomain,
  isGeneratedIdentifier,
  newPublicId,
  newSecret,
  normaliseEmail,
  sha256Hex,
} from '../secrets'
import { accountByEmail, accountById, deleteSignInsOfAccount, registerHandle } from '../statements'
import {
  type Account,
  type AccountOperations,
  type AccountRef,
  type Actor,
  type IdentityDatabase,
  IdentityRefused,
  type MembershipOperations,
  MembershipRefused,
  type MembershipView,
  SUPPORT_BREAK_GLASS_MAX_HOURS,
  SUPPORT_CONSENT_MAX_HOURS,
  type SupportGrantView,
} from '../types'
import type { BoundWorkspace, MembershipEngine } from './engine'
import { type LegacyLinkImporter, legacyLinkImport } from './legacy-link'
import {
  activeMemberIdsOfWorkspace,
  activeSupportGrants,
  anyMembership,
  consumeInvitation,
  deleteAccount,
  deleteCodesOfAccount,
  deleteInvitationsOfMember,
  deleteLoginMethodsOfAccount,
  endSupportGrantRow,
  firstTwoActiveMembers,
  type InvitationRow,
  invitationByHash,
  invitationById,
  liveMembershipOfAccount,
  liveMembershipsOfAccount,
  type MembershipRow,
  type MembershipStatus,
  membershipOf,
  membershipsOfAccount,
  membershipsOfWorkspace,
  otherActiveAdmin,
  passwordMembersOfWorkspace,
  pendingInvitationsOfWorkspace,
  redactMembershipEvents,
  revokeInvitationById,
  revokeInvitationsOfMember,
  type SupportGrantRow,
  seatsOfWorkspace,
  setSupportGrant,
  supportGrantOf,
} from './statements'

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
/** The longest reason a break-glass grant keeps. */
const MAX_SUPPORT_REASON = 1000
const DEFAULT_INVITATION_DAYS = 7
const MAX_INVITATION_DAYS = 30

/** Workers on the local identity database need no sign-in core to read the roster. */
export function localMembershipReader(
  database: IdentityDatabase,
  workspaceId: string,
): Pick<
  MembershipOperations,
  'firstTwoActiveMembers' | 'accountOfActiveMember' | 'activeMemberOfAccount'
> {
  const tables = database.dialect === 'pg' ? pgIdentityTables : sqliteIdentityTables
  registerHandle(database.db, tables, database.dialect)
  return {
    firstTwoActiveMembers: () => firstTwoActiveMembers(database.db).run({ workspaceId }),
    accountOfActiveMember: async (memberId) =>
      activeAccountOf((await membershipOf(database.db).run({ workspaceId, memberId }))[0]),
    activeMemberOfAccount: async (accountId) =>
      activeMemberOf(
        (await liveMembershipOfAccount(database.db).run({ workspaceId, accountId }))[0],
      ),
  }
}

const refuse = (code: MembershipRefused['code']): never => {
  throw new MembershipRefused(code)
}

const activeAccountOf = (row: MembershipRow | undefined): string | undefined =>
  row?.status === 'active' ? (row.accountId ?? undefined) : undefined

const activeMemberOf = (row: MembershipRow | undefined): string | undefined =>
  row?.status === 'active' ? row.memberId : undefined

/** An unclaimed invitation or move may bind an account; a used identity keeps its history. */
const unclaimed = (row: MembershipRow): boolean =>
  row.accountId === null && row.authorizationVersion === 0

/** What the plan allows, as read before an operation's transaction. */
type SeatLimit = { readonly allowed: number | null } | { readonly unavailable: true }

/** The words of a `plan-limit` refusal: the limit, in plain words. */
const seatLimitMessage = (allowed: number): string =>
  `This workspace's plan allows ${allowed} ${allowed === 1 ? 'member' : 'members'}.`

/** An account reference whose password, if any, is already hashed. */
type PreparedAccount =
  | { kind: 'existing'; accountId: string }
  | { kind: 'new'; name: string; email?: string; passwordHash?: string }

export function membershipOperations(
  engine: MembershipEngine,
  workspace: BoundWorkspace,
  accounts: AccountOperations,
): MembershipOperations & LegacyLinkImporter {
  const { runtime } = engine
  const { workspaceId } = workspace
  const localAccounts = runtime.config.accounts === 'local'
  const db = () => runtime.db()

  const change = <T>(fn: () => Promise<T>) => engine.change(workspaceId, fn)

  async function memberExists(memberId: string): Promise<boolean> {
    if (runtime.config.memberExists) return await runtime.config.memberExists(workspaceId, memberId)
    return (await workspace.binding?.rows.exists?.(memberId)) ?? false
  }

  /**
   * The plan's member limit, read BEFORE the transaction: on hosted it is a query to another
   * database, and the workspace's revision row must not be held across it. A lookup that
   * throws is kept as `unavailable`: only an operation that takes a seat refuses on it.
   */
  async function seatLimit(): Promise<SeatLimit> {
    const lookup = runtime.config.memberLimit
    if (!lookup) return { allowed: null }
    try {
      return { allowed: await lookup(workspaceId) }
    } catch {
      return { unavailable: true }
    }
  }

  /**
   * Refuses one more seat when the plan's are all taken. Inside the transaction, after
   * `change` took the workspace's revision row (Postgres) or the one writer (SQLite), so two
   * operations of one workspace never both count the same last free seat.
   */
  async function requireSeat(limit: SeatLimit): Promise<void> {
    if ('unavailable' in limit) return refuse('limits-unavailable')
    if (limit.allowed === null) return
    const [row] = await seatsOfWorkspace(db()).run({ workspaceId })
    const current = row?.seats ?? 0
    if (current >= limit.allowed) {
      throw new MembershipRefused('plan-limit', seatLimitMessage(limit.allowed), {
        allowed: limit.allowed,
        current,
      })
    }
  }

  async function membership(memberId: string): Promise<MembershipRow | undefined> {
    return (await membershipOf(db()).run({ workspaceId, memberId }))[0]
  }

  /** A member actor must be an active admin, read inside the transaction. */
  async function requireActor(actor: Actor): Promise<void> {
    if ('system' in actor) return
    const row = await membership(actor.memberId)
    if (!row || row.status !== 'active' || row.role !== 'admin') return refuse('admin-required')
    if (!localAccounts && (!row.accountId || !(await accounts.isEmailVerified(row.accountId)))) {
      refuse('email-unverified')
    }
  }

  /** Whether `row` is the only active admin of the workspace. */
  async function isLastAdmin(row: MembershipRow): Promise<boolean> {
    if (row.status !== 'active' || row.role !== 'admin') return false
    const others = await otherActiveAdmin(db()).run({ workspaceId, memberId: row.memberId })
    return others.length === 0
  }

  /** A password is hashed before the transaction opens: a hash takes long on purpose. */
  async function prepare(ref: AccountRef): Promise<PreparedAccount> {
    if (ref.kind === 'existing') return ref
    const passwordHash =
      ref.passwordHash ??
      (ref.password === undefined ? undefined : await runtime.hashPassword(ref.password))
    return {
      kind: 'new',
      name: ref.name,
      ...(ref.email === undefined ? {} : { email: ref.email }),
      ...(passwordHash === undefined ? {} : { passwordHash }),
    }
  }

  /** The account a reference names, created when it is new. Inside the transaction. */
  async function take(ref: PreparedAccount): Promise<Account> {
    if (ref.kind === 'new') return await accounts.create(ref)
    const [row] = await accountById(db()).run({ id: ref.accountId })
    if (!row) throw new IdentityRefused('unknown-account')
    return toAccount(row)
  }

  /** An account is at most one live member of a workspace. */
  async function refuseLiveMember(accountId: string): Promise<void> {
    const live = await liveMembershipOfAccount(db()).run({ workspaceId, accountId })
    if (live.length > 0) refuse('already-a-member')
  }

  /** A real address an admin typed for an invitation, normalised. */
  function invitedAddress(value: string | undefined): string | null {
    if (value === undefined) return null
    const email = normaliseEmail(value)
    if (email === '' || inGeneratedDomain(email)) throw new IdentityRefused('email-invalid')
    return email
  }

  function usable(invitation: InvitationRow | undefined, now: Date): invitation is InvitationRow {
    return (
      invitation !== undefined &&
      invitation.workspaceId === workspaceId &&
      invitation.consumedAt === null &&
      invitation.revokedAt === null &&
      invitation.expiresAt.getTime() > now.getTime()
    )
  }

  async function list(): Promise<MembershipView[]> {
    const memberships = await membershipsOfWorkspace(db()).run({ workspaceId })
    const withPassword = new Set(
      (await passwordMembersOfWorkspace(db()).run({ workspaceId })).map((row) => row.memberId),
    )
    const pending = new Map<string, { id: string; expiresAt: Date }>()
    // Newest first: the first one seen for a member is its current invitation.
    for (const row of await pendingInvitationsOfWorkspace(db()).run({
      workspaceId,
      now: runtime.now(),
    })) {
      if (!pending.has(row.memberId)) {
        pending.set(row.memberId, { id: row.id, expiresAt: row.expiresAt })
      }
    }
    // Support grants are not members of the roster: they are listed as grants (POD-8549).
    return memberships.flatMap((row) => {
      if (row.role === 'support') return []
      return [
        {
          memberId: row.memberId,
          role: row.role as 'admin' | 'member',
          status: row.status as MembershipStatus,
          version: row.version,
          account:
            row.accountId === null || row.accountName === null || row.accountEmail === null
              ? null
              : {
                  id: row.accountId,
                  name: row.accountName,
                  email: isGeneratedIdentifier(row.accountEmail) ? null : row.accountEmail,
                  image: row.accountImage,
                },
          invitedEmail: row.invitedEmail,
          hasPassword: withPassword.has(row.memberId),
          pendingInvitation: row.status === 'invited' ? (pending.get(row.memberId) ?? null) : null,
        },
      ]
    })
  }

  const supportGrantView = (row: SupportGrantRow): SupportGrantView => ({
    memberId: row.memberId,
    accountId: row.accountId,
    account:
      row.accountId === null || row.accountName === null
        ? null
        : {
            name: row.accountName,
            email:
              row.accountEmail === null || isGeneratedIdentifier(row.accountEmail)
                ? null
                : row.accountEmail,
          },
    createdAt: row.createdAt,
    // A support row always has an expiry; a row without one never admitted anybody.
    expiresAt: row.expiresAt ?? row.createdAt,
    endedAt: row.endedAt,
    grantedBy: row.grantedBy ?? 'unknown',
    reason: row.reason,
  })

  async function supportGrant(memberId: string): Promise<SupportGrantRow | undefined> {
    return (await supportGrantOf(db()).run({ workspaceId, memberId }))[0]
  }

  /** A support row is changed only by the grant operations (POD-8549). */
  function refuseSupportRow(row: MembershipRow | undefined): void {
    if (row?.role === 'support') refuse('not-allowed')
  }

  async function viewOf(memberId: string): Promise<MembershipView> {
    const view = (await list()).find((entry) => entry.memberId === memberId)
    if (!view) throw new Error(`identity: membership ${memberId} is missing after its own write`)
    return view
  }

  /** Ends a local account with its membership: sign-ins, login methods, codes, the account. */
  async function deleteLocalAccount(accountId: string): Promise<void> {
    await deleteSignInsOfAccount(db()).run({ accountId })
    await deleteLoginMethodsOfAccount(db()).run({ accountId })
    await deleteCodesOfAccount(db()).run({ accountId })
    await deleteAccount(db()).run({ accountId })
  }

  return {
    list,
    async activeMemberIds() {
      return new Set(
        (await activeMemberIdsOfWorkspace(db()).run({ workspaceId })).map((row) => row.memberId),
      )
    },
    firstTwoActiveMembers: () => firstTwoActiveMembers(db()).run({ workspaceId }),

    async adopt(input) {
      const account = input.account === null ? null : await prepare(input.account)
      const memberId = await change(async () => {
        const actor: Actor = { system: input.by }
        let id = input.memberId
        if (input.by === 'upgrade') {
          // A member row that exists and has no membership (section 8.2).
          if (id === undefined || (await membership(id))) return refuse('not-allowed')
          if (!(await memberExists(id))) return refuse('not-allowed')
        } else {
          // Setup bootstraps an empty workspace. The shared platform can also
          // admit an existing account after checking organisation ownership.
          if (input.role !== 'admin' || input.status !== 'active') return refuse('not-allowed')
          if (
            input.by === 'organisation' &&
            !localAccounts &&
            account?.kind === 'existing' &&
            id === undefined
          ) {
            // Keep the member id (and attribution) when promoting a member or
            // restoring a disabled membership. Removed rows stay historical.
            const [live] = await liveMembershipOfAccount(db()).run({
              workspaceId,
              accountId: account.accountId,
            })
            if (live) {
              if (live.role !== 'admin' || live.status !== 'active') {
                await engine.write({ ...live, role: 'admin', status: 'active' }, 'update', actor)
              }
              return live.memberId
            }
          } else if ((await anyMembership(db()).run({ workspaceId })).length > 0) {
            return refuse('not-allowed')
          }
          id ??= runtime.config.newMemberId()
        }
        // An active member is a person who can enter; an invited one is nobody yet.
        if (input.status === 'active' && account === null) return refuse('not-allowed')
        if (input.status === 'invited' && account !== null) return refuse('not-allowed')
        let accountId: string | null = null
        if (account !== null) {
          accountId = (await take(account)).id
          await refuseLiveMember(accountId)
        }
        await engine.write(
          {
            workspaceId,
            memberId: id,
            accountId,
            role: input.role,
            status: input.status,
            invitedEmail: null,
            createdBy: input.by,
          },
          'insert',
          actor,
        )
        return id
      })
      return await viewOf(memberId)
    },

    async [legacyLinkImport](link) {
      if (!/^[0-9a-f]{64}$/.test(link.tokenHash)) return false
      return await change(async () => {
        if (!(link.expiresAt.getTime() > runtime.now().getTime())) return false
        if (link.kind === 'password-reset') {
          await saveCode(runtime, {
            id: link.id,
            purpose: 'password-reset',
            accountId: link.accountId,
            codeHash: link.tokenHash,
            receiverChallenge: null,
            device: null,
            createdBy: link.createdBy,
            now: link.createdAt,
            expiresAt: link.expiresAt,
          })
          return true
        }

        const actor = { system: 'upgrade' } as const
        const email = invitedAddress(link.email ?? undefined)
        const memberId = link.memberId ?? runtime.config.newMemberId()
        const existing = link.memberId === null ? undefined : await membership(memberId)
        if (existing && existing.status !== 'invited') return refuse('not-allowed')
        if (!existing) {
          if (link.memberId !== null && !(await memberExists(memberId)))
            return refuse('not-allowed')
          await engine.write(
            {
              workspaceId,
              memberId,
              accountId: null,
              role: link.role,
              status: 'invited',
              invitedEmail: email,
              createdBy: link.createdBy,
            },
            'insert',
            actor,
          )
        } else if (existing.invitedEmail === null && email !== null) {
          await engine.write({ ...existing, invitedEmail: email }, 'update', actor, false)
        }
        await saveInvitation(runtime, {
          id: link.id,
          workspaceId,
          memberId,
          tokenHash: link.tokenHash,
          email,
          expiresAt: link.expiresAt,
          createdBy: link.createdBy,
          now: link.createdAt,
        })
        return true
      })
    },

    async invite(input) {
      const email = invitedAddress(input.email)
      const days = input.expiresInDays ?? DEFAULT_INVITATION_DAYS
      if (!Number.isInteger(days) || days < 1 || days > MAX_INVITATION_DAYS) refuse('not-allowed')
      const token = newSecret()
      const limit = await seatLimit()
      const issued = await change(async () => {
        await requireActor(input.actor)
        const now = runtime.now()
        const createdBy = 'system' in input.actor ? input.actor.system : input.actor.memberId
        const facts = {
          workspaceId,
          accountId: null,
          role: input.role,
          status: 'invited',
          invitedEmail: email,
          createdBy,
        }
        let memberId: string
        if (input.memberId === undefined) {
          // A new person: the member id is minted now; no member row exists
          // until the invitation is accepted.
          await requireSeat(limit)
          memberId = runtime.config.newMemberId()
          await engine.write({ ...facts, memberId }, 'insert', input.actor)
        } else {
          memberId = input.memberId
          const existing = await membership(memberId)
          refuseSupportRow(existing)
          if (!existing) {
            // A member row without a membership (a move): the invitation binds to it.
            if (!(await memberExists(memberId))) return refuse('not-allowed')
            await requireSeat(limit)
            await engine.write({ ...facts, memberId }, 'insert', input.actor)
          } else if (
            unclaimed(existing) &&
            (existing.status === 'removed' ||
              existing.status === 'invited' ||
              existing.status === 'disabled')
          ) {
            // Only a never-bound identity can be addressed again, including a revoked move
            // invitation. Returning members get a fresh id so their old history stays put.
            if (existing.status !== 'invited') await requireSeat(limit)
            await engine.write({ ...facts, memberId }, 'update', input.actor, false)
          } else {
            return refuse('not-allowed')
          }
        }
        // A new invitation for a membership revokes the earlier ones.
        await revokeInvitationsOfMember(db()).run({ workspaceId, memberId, now })
        const invitation = {
          id: newPublicId(),
          token,
          expiresAt: new Date(now.getTime() + days * DAY_MS),
        }
        await saveInvitation(runtime, {
          id: invitation.id,
          workspaceId,
          memberId,
          tokenHash: sha256Hex(token),
          email,
          expiresAt: invitation.expiresAt,
          createdBy,
          now,
        })
        return { memberId, invitation }
      })

      // Mailed after the commit, and only by an edition that says where the
      // link leads. A mail that fails leaves the invitation for the admin to copy.
      let mailed = false
      const { mail, invitationUrl } = runtime.config
      if (email !== null && mail && invitationUrl) {
        try {
          await mail.send({
            to: email,
            subject: 'You are invited to Podium',
            text: `Accept your invitation: ${invitationUrl(token, workspaceId)}`,
          })
          mailed = true
        } catch {
          mailed = false
        }
      }
      return { membership: await viewOf(issued.memberId), invitation: issued.invitation, mailed }
    },

    async revokeInvitation(input) {
      await change(async () => {
        await requireActor(input.actor)
        const now = runtime.now()
        const [invitation] = await invitationById(db()).run({ id: input.invitationId })
        if (!invitation || invitation.workspaceId !== workspaceId) {
          return refuse('invitation-invalid')
        }
        const revoked = await revokeInvitationById(db()).run({ id: invitation.id, now })
        if (revoked.length === 0) return refuse('invitation-invalid')
        const row = await membership(invitation.memberId)
        // A membership that waited for this invitation has no way in any more.
        if (row?.status === 'invited') {
          await engine.write(
            { ...row, status: 'removed' },
            'update',
            input.actor,
            row.authorizationVersion !== 0,
          )
        }
      })
    },

    async inspectInvitation(token) {
      const now = runtime.now()
      const [invitation] = await invitationByHash(db()).run({ tokenHash: sha256Hex(token) })
      if (!usable(invitation, now)) return refuse('invitation-invalid')
      const row = await membership(invitation.memberId)
      if (row?.status !== 'invited' || !unclaimed(row)) return refuse('invitation-invalid')
      // A local account is made by accepting; a shared one may exist already.
      const needsAccount =
        localAccounts ||
        invitation.email === null ||
        (await accountByEmail(db()).run({ email: invitation.email })).length === 0
      return { email: invitation.email, expiresAt: invitation.expiresAt, needsAccount }
    },

    async accept(input) {
      const account = await prepare(input.account)
      return await change(async () => {
        const now = runtime.now()
        const [invitation] = await invitationByHash(db()).run({
          tokenHash: sha256Hex(input.token),
        })
        if (!invitation || invitation.workspaceId !== workspaceId) {
          return refuse('invitation-invalid')
        }
        // The one statement that consumes. Of two accepts at the same moment
        // one changes the row; the other changes none and stops here.
        const consumed = await consumeInvitation(db()).run({ id: invitation.id, now })
        if (consumed.length === 0) return refuse('invitation-invalid')
        const row = await membership(invitation.memberId)
        // Also refuse rebind links issued before identities became non-transferable.
        if (row?.status !== 'invited' || !unclaimed(row)) return refuse('invitation-invalid')

        // An invitation issued for an address is accepted only by that address.
        if (account.kind === 'new' && invitation.email !== null) {
          const typed = account.email === undefined ? '' : normaliseEmail(account.email)
          if (typed !== invitation.email) return refuse('email-mismatch')
        }
        const taken = await take(account)
        if (!localAccounts) {
          if (!(await accounts.isEmailVerified(taken.id))) return refuse('email-unverified')
          if (invitation.email === null || taken.email !== invitation.email)
            return refuse('email-mismatch')
        }
        if (account.kind === 'existing') {
          if (invitation.email !== null && taken.email !== invitation.email) {
            return refuse('email-mismatch')
          }
          await refuseLiveMember(taken.id)
        }
        await engine.write(
          { ...row, status: 'active', accountId: taken.id },
          'update',
          // The person who accepted is the member they became.
          { memberId: row.memberId },
          // First acceptance binds an account; it does not revoke existing member rights.
          row.authorizationVersion !== 0,
        )
        return { memberId: row.memberId, accountId: taken.id }
      })
    },

    async setRole(input) {
      await change(async () => {
        await requireActor(input.actor)
        const row = await membership(input.memberId)
        refuseSupportRow(row)
        if (row?.status !== 'active') return refuse('unavailable')
        if (row.role === input.role) return
        if (input.role === 'member' && (await isLastAdmin(row))) return refuse('last-admin')
        await engine.write({ ...row, role: input.role }, 'update', input.actor)
      })
    },

    async disable(input) {
      await change(async () => {
        await requireActor(input.actor)
        const row = await membership(input.memberId)
        refuseSupportRow(row)
        if (!row || (row.status !== 'active' && row.status !== 'disabled')) {
          return refuse('unavailable')
        }
        if (row.status === 'disabled') return
        if (await isLastAdmin(row)) return refuse('last-admin')
        if ('memberId' in input.actor && input.actor.memberId === row.memberId) {
          return refuse('self')
        }
        await engine.write({ ...row, status: 'disabled' }, 'update', input.actor)
        // A local account exists for this membership alone: its devices sign out.
        if (localAccounts && row.accountId !== null) {
          await deleteSignInsOfAccount(db()).run({ accountId: row.accountId })
        }
      })
    },

    async enable(input) {
      const limit = await seatLimit()
      await change(async () => {
        await requireActor(input.actor)
        const row = await membership(input.memberId)
        refuseSupportRow(row)
        if (!row || (row.status !== 'active' && row.status !== 'disabled')) {
          return refuse('unavailable')
        }
        if (row.status === 'active') return
        // Without an account nobody could enter; such a member is invited again.
        if (row.accountId === null) return refuse('unavailable')
        // A disabled member holds no seat: enabling takes one, or disable, invite and enable
        // again would pass the plan's limit.
        await requireSeat(limit)
        await engine.write({ ...row, status: 'active' }, 'update', input.actor)
      })
    },

    async remove(input) {
      await change(async () => {
        await requireActor(input.actor)
        const row = await membership(input.memberId)
        refuseSupportRow(row)
        if (!row || (row.status !== 'active' && row.status !== 'disabled')) {
          return refuse('unavailable')
        }
        if (await isLastAdmin(row)) return refuse('last-admin')
        if ('memberId' in input.actor && input.actor.memberId === row.memberId) {
          return refuse('self')
        }
        const now = runtime.now()
        await revokeInvitationsOfMember(db()).run({ workspaceId, memberId: row.memberId, now })
        // A local account ends with its membership; a shared one is the person's own.
        const endsAccount = localAccounts && row.accountId !== null
        await engine.write(
          { ...row, status: 'removed', accountId: endsAccount ? null : row.accountId },
          'update',
          input.actor,
        )
        if (endsAccount) await deleteLocalAccount(row.accountId as string)
      })
    },

    async endForAccount(input) {
      const deleting = input.by === 'account-deleted'
      const find = deleting ? membershipsOfAccount : liveMembershipsOfAccount
      const rows = await find(db()).run({ accountId: input.accountId })
      // Take workspace revision locks in stable order. Recheck each binding
      // under the lock: a removed seat can have been assigned to someone else.
      for (const { workspaceId: id, memberId } of rows.sort((a, b) =>
        a.workspaceId.localeCompare(b.workspaceId),
      )) {
        if (input.workspaceIds !== 'all' && !input.workspaceIds.includes(id)) continue
        await engine.change(id, async () => {
          const [row] = await membershipOf(db()).run({ workspaceId: id, memberId })
          if (!row || row.accountId !== input.accountId || (!deleting && row.status === 'removed'))
            return
          const key = { workspaceId: id, memberId }
          if (deleting) {
            await deleteInvitationsOfMember(db()).run(key)
            await redactMembershipEvents(db()).run(key)
          } else {
            await revokeInvitationsOfMember(db()).run({ ...key, now: runtime.now() })
          }
          // The account FK clears on deletion. The event keeps the historical
          // id for attribution, but no address, even one used before an e-mail change.
          await engine.write(
            { ...row, status: 'removed', invitedEmail: deleting ? null : row.invitedEmail },
            'update',
            { system: input.by },
          )
        })
      }
    },

    async grantSupport(input) {
      const max =
        input.kind === 'consent' ? SUPPORT_CONSENT_MAX_HOURS : SUPPORT_BREAK_GLASS_MAX_HOURS
      if (!Number.isInteger(input.hours) || input.hours < 1 || input.hours > max) {
        return refuse('support-invalid')
      }
      const reason = input.reason?.trim() ? input.reason.trim().slice(0, MAX_SUPPORT_REASON) : null
      let grantedBy: string
      if (input.kind === 'consent') {
        // Consent is an admin's own act, never the platform's.
        if (!('memberId' in input.actor)) return refuse('admin-required')
        grantedBy = `member:${input.actor.memberId}`
      } else {
        // Break-glass is the operator's, with a reason, and nobody else's.
        const operator = input.operatorId?.trim()
        if (!('system' in input.actor) || input.actor.system !== 'operator' || !operator) {
          return refuse('not-allowed')
        }
        if (reason === null) return refuse('support-invalid')
        grantedBy = `operator:${operator}`
      }
      const memberId = await change(async () => {
        await requireActor(input.actor)
        const [account] = await accountById(db()).run({ id: input.accountId })
        if (!account) throw new IdentityRefused('unknown-account')
        const now = runtime.now()
        const [live] = await liveMembershipOfAccount(db()).run({
          workspaceId,
          accountId: input.accountId,
        })
        if (live) {
          // A member of the workspace is let in as a member, never by a grant.
          if (live.role !== 'support') return refuse('already-a-member')
          const earlier = await supportGrant(live.memberId)
          if (earlier?.expiresAt && earlier.expiresAt.getTime() > now.getTime()) {
            return refuse('support-active')
          }
          // A lapsed grant still holds the account's one live membership: it ends now.
          await endSupportGrantRow(db()).run({ workspaceId, memberId: live.memberId, now })
          await engine.write({ ...live, status: 'removed' }, 'update', input.actor)
        }
        const memberId = runtime.config.newMemberId()
        await engine.write(
          {
            workspaceId,
            memberId,
            accountId: input.accountId,
            role: 'support',
            status: 'active',
            invitedEmail: null,
            createdBy: grantedBy,
          },
          'insert',
          input.actor,
        )
        await setSupportGrant(db()).run({
          workspaceId,
          memberId,
          expiresAt: new Date(now.getTime() + input.hours * HOUR_MS),
          grantedBy,
          reason,
        })
        return memberId
      })
      const row = await supportGrant(memberId)
      if (!row) throw new Error(`identity: support grant ${memberId} is missing after its write`)
      return supportGrantView(row)
    },

    async endSupport(input) {
      const ended = await change(async () => {
        await requireActor(input.actor)
        const row = await membership(input.memberId)
        if (row?.role !== 'support') return refuse('unavailable')
        if (row.status !== 'active') return false
        const now = runtime.now()
        await endSupportGrantRow(db()).run({ workspaceId, memberId: row.memberId, now })
        // Removed: the member row follows, and the access change closes the staff account's
        // sockets in every process.
        await engine.write({ ...row, status: 'removed' }, 'update', input.actor)
        return true
      })
      if (!ended) return undefined
      const row = await supportGrant(input.memberId)
      return row ? supportGrantView(row) : undefined
    },

    async supportGrants() {
      const rows = await activeSupportGrants(db()).run({ workspaceId, now: runtime.now() })
      return rows.map(supportGrantView)
    },

    async accountOfActiveMember(memberId) {
      return activeAccountOf(await membership(memberId))
    },

    async activeMemberOfAccount(accountId) {
      return activeMemberOf(
        (await liveMembershipOfAccount(db()).run({ workspaceId, accountId }))[0],
      )
    },
  }
}
