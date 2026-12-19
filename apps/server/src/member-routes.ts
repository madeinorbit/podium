import {
  type Capabilities,
  MembershipRefused,
  type MembershipView,
  type SupportGrantView,
  type WorkspaceIdentity,
} from '@podium/identity'
import { asUserId, LoginEmail, type UserId } from '@podium/model'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { isAllowedHttpOrigin } from './http-cors'
import type { MemberOfRequest } from './identity/member-of-request'
import { CreateMemberInvite, InvitePassword, memberLinks } from './member-links'
import {
  LimitsUnavailable,
  PlanLimitReached,
  planLimitAnswer,
  type WorkspaceLimitsOf,
} from './plan-limits'
import type { ServerMode } from './server-mode'
import { type SettingsAuditRow, supportAccessRow } from './store/settings-audit'
import type { UsersRepository } from './store/users'
import { SUPPORT_CONSENT_HOURS, type SupportStaffOf } from './support-access'
import { workspaceSuspendedAnswer } from './workspace-suspended-answer'

export const REAUTH_REQUIRED = 'reauth_required'
const MemberTarget = z.object({
  id: z.string().min(1).max(4096),
  current: z.string().max(1024).optional(),
})
export const MEMBER_ACTIONS = [
  'setRole',
  'disable',
  'enable',
  'remove',
  'recovery',
  'invite',
  'signOutEverywhere',
] as const
export type MemberAction = (typeof MEMBER_ACTIONS)[number]

/** A hint only: membership operations recheck every rule inside their transaction. */
export function memberActions(
  members: readonly MembershipView[],
  actor: string,
  capabilities: Capabilities,
): Record<string, MemberAction[]> {
  const activeAdmins = members.filter((m) => m.status === 'active' && m.role === 'admin').length
  return Object.fromEntries(
    members.map((member) => {
      const actions: MemberAction[] = []
      if (member.memberId === actor) {
        // Shared accounts manage their account-wide sign-out on the account page.
        if (!capabilities.accountUrl) actions.push('signOutEverywhere')
      } else if (member.status === 'disabled')
        actions.push(
          ...(member.account ? ['enable' as const, 'remove' as const] : ['invite' as const]),
        )
      else if (member.status === 'removed' || member.status === 'invited') actions.push('invite')
      else {
        if (member.role !== 'admin' || activeAdmins > 1)
          actions.push('setRole', 'disable', 'remove')
        if (member.hasPassword && capabilities.passwordReset === 'admin-link')
          actions.push('recovery')
        if (capabilities.adminSignOutEverywhere) actions.push('signOutEverywhere')
      }
      return [member.memberId, actions]
    }),
  )
}

/**
 * The server's refusal for an identity refusal of a plan's limit: `plan-limit` names the
 * seats, and the plan's upgrade link is asked for only now, on the refusal's path.
 */
async function planLimitOf(
  error: unknown,
  workspaceLimits: WorkspaceLimitsOf | undefined,
): Promise<unknown> {
  if (!(error instanceof MembershipRefused)) return error
  if (error.code === 'limits-unavailable') return new LimitsUnavailable()
  if (error.code !== 'plan-limit' || error.seats === undefined) return error
  const upgradeUrl = (await workspaceLimits?.().catch(() => null))?.upgradeUrl
  return new PlanLimitReached('members', error.seats.allowed, error.seats.current, upgradeUrl)
}

export function registerMemberRoutes(
  app: Hono,
  deps: (request: Request) => {
    users: UsersRepository
    identity: WorkspaceIdentity
    resolveUserId: (request: Request) => Promise<UserId | undefined>
    /** The hosted caller's sign-in for re-confirmation; absent means it cannot be confirmed. */
    memberOfRequest?: MemberOfRequest
    appUrl: () => string | undefined
    allowedOrigins?: ReadonlySet<string>
    mode?: ServerMode
    onDeviceSignInEnded?: (id: string, accountId: string | null) => void | Promise<void>
    /**
     * After sign-out-everywhere committed: tell every process holding the member's sockets,
     * so the ones whose sign-ins ended close now (POD-7288).
     */
    onSignedOutEverywhere?: (memberId: UserId) => void
    /**
     * A device sign-in of its own for a caller admitted only by the same-machine
     * rule: the Set-Cookie headers to add, or undefined when the caller already
     * holds a sign-in. `desktop` labels the row (see `browserSignInDevice`).
     */
    signInOfOwn?: (request: Request, desktop: boolean) => Promise<Headers | undefined>
    /** The workspace's plan limits (POD-8439): a `plan-limit` refusal names its upgrade link. */
    workspaceLimits?: WorkspaceLimitsOf
    /**
     * The Podium staff accounts that may hold a support grant (POD-8549, the plugins'
     * `supportStaff`). Absent on a self-hosted server: the support routes answer 404.
     */
    supportStaff?: SupportStaffOf
    /** Appends one row to the workspace's audit trail (a grant opened or closed). */
    appendAudit?: (row: SettingsAuditRow) => Promise<void>
  },
) {
  const routes = new Hono()
  routes.onError(async (error, c) => {
    const suspended = workspaceSuspendedAnswer(error)
    if (suspended !== undefined) return c.json(suspended.body, suspended.status)
    // A plan's limit (POD-8439): the one refusal every transport answers.
    const limited = await planLimitOf(error, deps(c.req.raw).workspaceLimits)
    const answer = planLimitAnswer(limited)
    if (answer) return c.json(answer.body, answer.status)
    if (error instanceof MembershipRefused) {
      const status =
        error.code === 'admin-required'
          ? 403
          : error.code === 'last-admin' || error.code === 'self'
            ? 409
            : error.code === 'unavailable'
              ? 404
              : error.code === 'support-active'
                ? 409
                : error.code === 'not-allowed'
                  ? 403
                  : 400
      const messages: Partial<Record<MembershipRefused['code'], string>> = {
        'last-admin': 'The last administrator cannot be demoted, disabled or removed',
        'admin-required': 'Administrator required',
        self: 'You cannot disable or remove yourself',
        unavailable: 'Member unavailable',
        'email-mismatch': 'Use the invited email',
        'not-allowed': 'This action is unavailable for this membership',
        'invitation-invalid': 'Link is invalid or no longer available',
        'support-active': 'Podium support already has access; end it first',
        'support-invalid': 'Choose 4, 24 or 72 hours',
      }
      return c.json(
        { error: messages[error.code] ?? 'Membership change refused', code: error.code },
        status,
      )
    }
    return c.json(
      {
        error:
          error instanceof z.ZodError
            ? 'Invalid invite details'
            : 'Unable to change membership or invite',
      },
      400,
    )
  })
  routes.use('*', async (c, next) => {
    const options = deps(c.req.raw)
    c.header('Cache-Control', 'no-store')
    const origin = c.req.header('origin')
    if (
      origin &&
      !isAllowedHttpOrigin(origin, new URL(c.req.url).host, options.allowedOrigins, options.mode)
    )
      return c.json({ error: 'Origin refused' }, 403)
    await next()
  })
  const actorMembership = async (request: Request) => {
    const options = deps(request)
    const { memberships } = options.identity
    const id = await options.resolveUserId(request)
    if (!id) return undefined
    return (await memberships.list()).find((m) => m.memberId === id && m.status === 'active')
  }
  const admin = async (request: Request) => {
    const member = await actorMembership(request)
    return member?.role === 'admin' ? member : undefined
  }
  const confirmed = async (
    request: Request,
    member: MembershipView,
    current: string | undefined,
  ) => {
    const options = deps(request)
    if (!member.hasPassword) {
      // Local setup may rely on the same-machine rule without a sign-in. Hosted
      // accounts must instead prove identity as recently as other account changes.
      if (!options.identity.core.capabilities().accountUrl) return true
      const caller = await options.memberOfRequest?.(request)
      return Boolean(
        member.account &&
          caller?.kind === 'member' &&
          caller.memberId === member.memberId &&
          caller.accountId === member.account.id &&
          caller.deviceSignIn &&
          (await options.identity.core.deviceSignIns.isFresh(
            caller.deviceSignIn.id,
            caller.accountId,
          )),
      )
    }
    return Boolean(
      member.account &&
        current !== undefined &&
        (await options.identity.core.accounts.verifyPassword(member.account.id, current)),
    )
  }
  const reauthRequired = (c: Context, member: MembershipView) =>
    c.json(
      {
        error: member.hasPassword
          ? 'Confirm with your current password'
          : 'Sign in again to confirm this change',
        code: REAUTH_REQUIRED,
      },
      403,
    )
  const confirmedAdmin = async (c: Context) => {
    const actor = await admin(c.req.raw)
    if (!actor) return { refusal: c.json({ error: 'Administrator required' }, 403) }
    const body = MemberTarget.passthrough().parse(await c.req.json())
    if (!(await confirmed(c.req.raw, actor, body.current)))
      return { refusal: reauthRequired(c, actor) }
    return { actor: { memberId: actor.memberId }, body, target: body.id }
  }
  routes.get('/list', async (c) => {
    const {
      users,
      identity: { core, memberships },
    } = deps(c.req.raw)
    const actor = await admin(c.req.raw)
    if (!actor) return c.json({ error: 'Administrator required' }, 403)
    const members = await memberships.list()
    const rows = new Map(
      (await users.listIncludingDisabled()).map((row) => [row.id as string, row]),
    )
    return c.json({
      members: members.map((m) => ({
        ...m,
        id: m.memberId,
        displayName: m.account?.name ?? rows.get(m.memberId)?.displayName ?? 'Member',
        email: m.account?.email ?? m.invitedEmail,
        accountId: m.account?.id ?? null,
        avatar: m.account?.image ?? null,
        disabledAt:
          m.status === 'disabled' || m.status === 'removed'
            ? (rows.get(m.memberId)?.disabledAt ?? null)
            : null,
      })),
      invites: members.flatMap((m) =>
        m.pendingInvitation
          ? [{ ...m.pendingInvitation, memberId: m.memberId, email: m.invitedEmail, role: m.role }]
          : [],
      ),
      currentMemberId: actor.memberId,
      hasOwnCredential: actor.hasPassword,
      actions: memberActions(members, actor.memberId, core.capabilities()),
    })
  })
  routes.get('/directory', async (c) => {
    const options = deps(c.req.raw)
    const { users } = options
    const actor = await options.resolveUserId(c.req.raw)
    const self = actor ? await users.get(actor) : undefined
    if (!actor || !self || self.disabledAt) return c.json({ error: 'Sign in required' }, 401)
    // Only active memberships (POD-9147): a server move brings every member row along, and a
    // person whose invitation is still pending is not a member yet. The admin list says the
    // same, so a client app's member count does not depend on which answer came last.
    const active = await options.identity.memberships.activeMemberIds()
    const members = (await users.list()).flatMap(({ id, displayName, role }) =>
      active.has(id) ? [{ id, displayName, role }] : [],
    )
    return c.json({ members, currentMemberId: actor })
  })
  routes.post('/invite', async (c) => {
    const options = deps(c.req.raw)
    const {
      users,
      identity: { memberships },
    } = options
    const actor = await admin(c.req.raw)
    if (!actor) return c.json({ error: 'Administrator required' }, 403)
    const { current, deviceKind, ...data } = CreateMemberInvite.extend({
      current: z.string().max(1024).optional(),
      deviceKind: z.literal('desktop').optional(),
    }).parse(await c.req.json())
    if (options.identity.core.capabilities().accountUrl && !data.email)
      return c.json({ error: 'Enter the email address of the account you want to invite.' }, 400)
    if (data.role === 'admin' && !(await confirmed(c.req.raw, actor, current)))
      return reauthRequired(c, actor)
    const result = await memberships.invite({ actor: { memberId: actor.memberId }, ...data })
    // A FIRST INVITATION MUST NOT SIGN ITS ADMIN OUT (POD-7838). An admin who
    // never set a password is served by the same-machine rule, which holds no
    // sign-in and ends when a second member becomes active: the moment this
    // invitation is accepted. This client takes a sign-in of its own now, while
    // the rule still says who it is, so it stays signed in after that.
    const own = await options.signInOfOwn?.(c.req.raw, deviceKind === 'desktop')
    for (const cookie of own?.getSetCookie() ?? []) c.header('set-cookie', cookie, { append: true })
    const invite = {
      ...result.invitation,
      memberId: result.membership.memberId,
      email: result.membership.invitedEmail,
      role: result.membership.role,
    }
    // Memberships in a database of their own reach this workspace through the identity
    // catch-up, which records every invitation, this one included (POD-8457).
    if (options.identity.membershipStorage !== 'separate')
      await users.audit('members.invite', asUserId(actor.memberId), {
        inviteId: invite.id,
        memberId: invite.memberId,
        role: invite.role,
      })
    // The edition's acceptance page also owns copied links when mail is unavailable.
    const url =
      options.identity.core.invitationUrl?.(invite.token, options.identity.workspaceId) ??
      linkFor(c, invite.token).href
    return c.json({ invite, url, mailSent: result.mailed })
  })
  routes.post('/revoke', async (c) => {
    const {
      users,
      identity: { memberships },
    } = deps(c.req.raw)
    const actor = await admin(c.req.raw)
    if (!actor) return c.json({ error: 'Administrator required' }, 403)
    const { id } = z.object({ id: z.string().min(1).max(4096) }).parse(await c.req.json())
    await memberships.revokeInvitation({ actor: { memberId: actor.memberId }, invitationId: id })
    await users.audit('members.inviteRevoked', asUserId(actor.memberId), { inviteId: id })
    return c.json({ ok: true })
  })
  for (const action of ['remove', 'disable', 'enable'] as const)
    routes.post(`/${action}`, async (c) => {
      const { memberships } = deps(c.req.raw).identity
      const change = await confirmedAdmin(c)
      if ('refusal' in change) return change.refusal
      await memberships[action]({ actor: change.actor, memberId: change.target })
      return c.json({ ok: true })
    })
  routes.post('/role', async (c) => {
    const { memberships } = deps(c.req.raw).identity
    const change = await confirmedAdmin(c)
    if ('refusal' in change) return change.refusal
    const { role } = z.object({ role: z.enum(['admin', 'member']) }).parse(change.body)
    await memberships.setRole({ actor: change.actor, memberId: change.target, role })
    return c.json({ ok: true })
  })
  routes.post('/recovery', async (c) => {
    const links = memberLinks(deps(c.req.raw))
    const change = await confirmedAdmin(c)
    if ('refusal' in change) return change.refusal
    const invite = await links.createRecovery(asUserId(change.actor.memberId), change.target)
    return c.json({ invite, url: linkFor(c, invite.token).href })
  })
  routes.post('/sign-out-everywhere', async (c) => {
    const options = deps(c.req.raw)
    const {
      users,
      identity: { core, memberships },
    } = options
    const actor = await actorMembership(c.req.raw)
    if (!actor?.account) return c.json({ error: 'Sign in required' }, 401)
    const { id } = z
      .object({ id: z.string().min(1).max(4096).optional() })
      .parse(await c.req.json().catch(() => ({})))
    const target = id ?? actor.memberId
    if (
      target !== actor.memberId &&
      (actor.role !== 'admin' || !core.capabilities().adminSignOutEverywhere)
    )
      return c.json({ error: 'Administrator required' }, 403)
    const ended = await core.transaction(async () => {
      const current = await actorMembership(c.req.raw)
      if (!current || (target !== current.memberId && current.role !== 'admin'))
        throw new MembershipRefused('admin-required')
      const member = (await memberships.list()).find(
        (m) => m.memberId === target && (m.status === 'active' || m.status === 'disabled'),
      )
      if (!member?.account) throw new MembershipRefused('unavailable')
      const accountId = member.account.id
      const ids = await core.deviceSignIns.revokeAllForAccount(accountId)
      // Sign-ins from before shared sign-in end with them (POD-6751, R16).
      // LEGACY(remove-after: 2027-06): end pre-upgrade sign-ins with account-wide sign-out.
      await users.endOldSignIns(asUserId(target))
      await users.audit('members.signOut', asUserId(actor.memberId), { memberId: target })
      return { ids, accountId }
    })
    for (const id of ended.ids) await options.onDeviceSignInEnded?.(id, ended.accountId)
    options.onSignedOutEverywhere?.(asUserId(target))
    return c.json({ ok: true })
  })
  routes.post('/inspect', async (c) => {
    const links = memberLinks(deps(c.req.raw))
    const { token } = z.object({ token: z.string().max(100) }).parse(await c.req.json())
    return c.json(await links.inspect(token))
  })
  routes.post('/complete', async (c) => {
    const links = memberLinks(deps(c.req.raw))
    const body = z
      .object({
        token: z.string().max(100),
        email: LoginEmail.optional(),
        password: InvitePassword,
        displayName: z.string().trim().min(1).max(200).optional(),
      })
      .strict()
      .parse(await c.req.json())
    return c.json(await links.complete(body))
  })
  // -------------------------------------------------------------------------
  // PODIUM SUPPORT ACCESS (POD-8549): an admin lets a Podium staff account in for 4, 24 or 72
  // hours, sees the grants that admit someone now, and ends one at once. Only the staff the
  // plugins name may hold one; with no plugin (self-hosted) these routes do not answer.
  // -------------------------------------------------------------------------
  const supportUnavailable = (c: Context) =>
    c.json({ error: 'Podium support access is not available', code: 'support-unavailable' }, 404)
  /** A grant as the People screen shows it: who, until when, who let them in, and why. */
  const grantJson = async (
    users: UsersRepository,
    staff: readonly { accountId: string; label: string }[],
    grant: SupportGrantView,
  ) => {
    const admin = grant.grantedBy.startsWith('member:')
      ? grant.grantedBy.slice('member:'.length)
      : undefined
    const adminName = admin ? (await users.get(asUserId(admin)))?.displayName : undefined
    return {
      id: grant.memberId,
      accountId: grant.accountId,
      name:
        staff.find((entry) => entry.accountId === grant.accountId)?.label ??
        grant.account?.name ??
        'Podium support',
      createdAt: grant.createdAt.toISOString(),
      expiresAt: grant.expiresAt.toISOString(),
      grantedBy: admin
        ? { kind: 'member' as const, id: admin, name: adminName ?? 'Removed member' }
        : { kind: 'operator' as const, id: null, name: 'Podium (break-glass)' },
      reason: grant.reason,
    }
  }
  routes.get('/support', async (c) => {
    const options = deps(c.req.raw)
    const actor = await admin(c.req.raw)
    if (!actor) return c.json({ error: 'Administrator required' }, 403)
    if (!options.supportStaff) return supportUnavailable(c)
    const [staff, grants] = await Promise.all([
      options.supportStaff(),
      options.identity.memberships.supportGrants(),
    ])
    return c.json({
      staff,
      hours: SUPPORT_CONSENT_HOURS,
      grants: await Promise.all(grants.map((grant) => grantJson(options.users, staff, grant))),
    })
  })
  routes.post('/support/grant', async (c) => {
    const options = deps(c.req.raw)
    const actor = await admin(c.req.raw)
    if (!actor) return c.json({ error: 'Administrator required' }, 403)
    if (!options.supportStaff) return supportUnavailable(c)
    const body = z
      .object({
        accountId: z.string().min(1).max(4096).optional(),
        hours: z.number().int(),
        current: z.string().max(1024).optional(),
      })
      .parse(await c.req.json())
    if (!(SUPPORT_CONSENT_HOURS as readonly number[]).includes(body.hours))
      throw new MembershipRefused('support-invalid')
    // Letting someone into the workspace is confirmed like the other admin changes.
    if (!(await confirmed(c.req.raw, actor, body.current))) return reauthRequired(c, actor)
    const staff = await options.supportStaff()
    // With one staff account there is nothing to choose: it is that one.
    const accountId = body.accountId ?? (staff.length === 1 ? staff[0]?.accountId : undefined)
    if (!accountId || !staff.some((entry) => entry.accountId === accountId)) {
      return c.json({ error: 'Choose a Podium support account', code: 'support-staff' }, 400)
    }
    const grant = await options.identity.memberships.grantSupport({
      actor: { memberId: actor.memberId },
      accountId,
      hours: body.hours,
      kind: 'consent',
    })
    await options.appendAudit?.(
      supportAccessRow({
        action: 'opened',
        grantId: grant.memberId,
        by: grant.grantedBy,
        expiresAt: grant.expiresAt.toISOString(),
        now: new Date().toISOString(),
      }),
    )
    return c.json({ grant: await grantJson(options.users, staff, grant) })
  })
  routes.post('/support/end', async (c) => {
    const options = deps(c.req.raw)
    const actor = await admin(c.req.raw)
    if (!actor) return c.json({ error: 'Administrator required' }, 403)
    if (!options.supportStaff) return supportUnavailable(c)
    const { id } = z.object({ id: z.string().min(1).max(4096) }).parse(await c.req.json())
    // Ending access is never confirmed: it must be one click.
    const ended = await options.identity.memberships.endSupport({
      actor: { memberId: actor.memberId },
      memberId: id,
    })
    if (ended) {
      await options.appendAudit?.(
        supportAccessRow({
          action: 'closed',
          grantId: ended.memberId,
          by: `member:${actor.memberId}`,
          now: new Date().toISOString(),
        }),
      )
    }
    return c.json({ ok: true, ended: ended !== undefined })
  })
  function linkFor(c: Context, token: string): URL {
    const options = deps(c.req.raw)
    const origin = c.req.header('origin')
    const browserOrigin = origin && /^https?:\/\//.test(origin) ? origin : undefined
    const url = new URL(options.appUrl() || browserOrigin || new URL(c.req.url).origin)
    url.hash = `invite=${token}`
    return url
  }
  app.route('/auth/members', routes)
}
