/**
 * THE ADMINISTRATION AREA'S READS (POD-6299; design §2.6).
 *
 * The admin area has five sections: People, Access, Machines, Instance and
 * Audit. People reuses `/auth/members/*` and Machines the fleet commands; this
 * module adds what had no route:
 *
 * - `GET /auth/admin/viewer`: which sections the caller may open. Any
 *   signed-in member asks; a member who is not an admin gets none, and the
 *   client draws no admin area from that answer. It also says whether the
 *   caller is the one who sets this server up (POD-6882), whether setup is
 *   finished, and the caller's other {@link ViewerCapabilities}, such as
 *   adding a machine of their own (POD-6883).
 * - `POST /auth/admin/setup/finish`: the installer records wizard completion,
 *   including a setup that finishes before any session is created.
 * - `GET /auth/admin/access`: admission facts from the shared memberships.
 *   The device sign-in routes live in sign-in-routes.ts.
 * - `GET /auth/admin/audit`: the security events, newest first, as actor,
 *   delegated human, target, result and time. A stored row's detail is never
 *   sent as it is: only the ids and the few fields named in
 *   {@link projectSecurityEvent} are read out of it, so a preference value, a
 *   secret or any task or transcript text cannot reach the page.
 *
 * Access, Audit and the revoke refuse anyone but an enabled admin with 403.
 */

import type { WorkspaceIdentity } from '@podium/identity'
import type { UserId, UserRole } from '@podium/model'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { isAllowedHttpOrigin } from './http-cors'
import type { ServerMode } from './server-mode'
import type { SessionsRepository } from './store/sessions'
import type { SettingsRepository } from './store/settings'
import {
  SECURITY_EVENT_KINDS,
  type SecurityEventRow,
  type SettingsAuditRepository,
  SUPPORT_ACCESS_COMMAND,
} from './store/settings-audit'
import type { UsersRepository } from './store/users'
import { workspaceSuspendedAnswer } from './workspace-suspended-answer'

/** The admin area's sections, in the order the client shows them. */
export const ADMIN_SECTIONS = ['people', 'access', 'machines', 'instance', 'audit'] as const
export type AdminSection = (typeof ADMIN_SECTIONS)[number]

/**
 * What the signed-in viewer may do beyond the admin sections, so the client
 * offers a control by capability rather than by role or mode. A rendering hint
 * with no authority: each command refuses on its own.
 *
 * - `addMachine`: mint an enrollment code for a new machine of their own
 *   (`machines.pairingCode`). Every enabled member may, admin or not (POD-6883).
 * - `setUpServer`: run first-run setup; only the workspace's earliest enabled
 *   admin, who installed it (POD-6882).
 */
export interface ViewerCapabilities {
  addMachine: boolean
  setUpServer: boolean
  hasImportGrant?: boolean
  hasMemoryFacts?: boolean
}

/** How many sign-ins and events one answer carries at most. */
export const ADMIN_PAGE_LIMIT = 200

/** One named party in an event: a member, an agent session, the system, the hosted platform. */
export interface AuditParty {
  kind: 'member' | 'agent' | 'machine' | 'system' | 'platform'
  id: string | null
  name: string
}

/** What an event acted on. */
export interface AuditTarget {
  kind: 'member' | 'machine' | 'invite' | 'secret' | 'task' | 'instance' | 'credential'
  id: string | null
  name: string
}

export interface SecurityEvent {
  id: number
  at: string
  command: string
  result: 'applied' | 'refused'
  actor: AuditParty
  /** The human the actor acted for; for a member acting directly, the member. */
  onBehalfOf: AuditParty | null
  target: AuditTarget | null
  /** Short, safe facts: a role change's roles, a custody change's members. */
  facts: Record<string, string>
}

interface Names {
  members: ReadonlyMap<string, string>
  machines: ReadonlyMap<string, string>
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

function memberParty(id: string | null, names: Names): AuditParty | null {
  if (!id) return null
  return { kind: 'member', id, name: names.members.get(id) ?? 'Removed member' }
}

/**
 * One stored row as the admin area shows it. Exported so the projection is
 * testable without a database: whatever a row's detail holds, only the keys
 * read below can come out, and only as ids, names, roles or a secret's KEY.
 */
export function projectSecurityEvent(row: SecurityEventRow, names: Names): SecurityEvent {
  const detail =
    row.detail && typeof row.detail === 'object' ? (row.detail as Record<string, unknown>) : {}
  const input =
    detail.input && typeof detail.input === 'object'
      ? (detail.input as Record<string, unknown>)
      : {}
  const actor: AuditParty =
    row.actorKind === 'user'
      ? (memberParty(row.actorId, names) ?? { kind: 'member', id: null, name: 'A member' })
      : row.actorKind === 'agent'
        ? { kind: 'agent', id: row.actorId, name: 'An agent' }
        : row.actorKind === 'machine'
          ? { kind: 'machine', id: row.actorId, name: 'A machine' }
          : row.actorKind === 'platform'
            ? { kind: 'platform', id: row.actorId, name: platformName(row.actorId) }
            : { kind: 'system', id: null, name: detail.by === 'host' ? 'This host' : 'Podium' }
  const facts: Record<string, string> = {}
  const role = (key: string) => {
    const value = text(detail[key])
    if (value === 'admin' || value === 'member') facts[key] = value
  }
  role('from')
  role('to')
  role('role')
  for (const key of ['previousOwnerUserId', 'newOwnerUserId'] as const) {
    const id = text(detail[key])
    const fact = key === 'previousOwnerUserId' ? 'previousOwner' : 'newOwner'
    if (id) facts[fact] = names.members.get(id) ?? 'Removed member'
    else if (key in detail) facts[fact] = 'Nobody'
  }
  let target: AuditTarget | null = null
  const machineId = text(detail.machineId)
  const memberId = text(detail.memberId)
  const inviteId = text(detail.inviteId)
  if (row.command === 'machines.share' || row.command === 'machines.unshare') {
    const grantee = text(detail.grantee)
    if (grantee) facts.grantee = names.members.get(grantee) ?? 'Removed member'
    if (detail.verb === 'see' || detail.verb === 'use' || detail.verb === 'manage')
      facts.verb = detail.verb
  }
  if (row.command.startsWith('credentials.')) {
    // A credential event names the credential, and where and for which session it was used.
    const sessionId = text(detail.sessionId)
    if (sessionId) facts.session = sessionId
    if (machineId) facts.machine = names.machines.get(machineId) ?? machineId
  }
  if (row.command === SUPPORT_ACCESS_COMMAND) {
    if (detail.action === 'opened' || detail.action === 'closed' || detail.action === 'request')
      facts.action = detail.action
    const until = text(detail.expiresAt)
    if (until) facts.until = until
    // The grant the access was made under, and what was asked (POD-8549).
    const grant = text(detail.grantId)
    if (grant) facts.grant = grant
    const route = text(detail.route)
    if (route) facts.route = route
    // Never a break-glass reason: it is the operator's words, shown on the People screen only.
  }
  // Removal can record both the person and a machine whose custody was released.
  if (row.command === 'members.remove' && machineId && memberId)
    facts.member = names.members.get(memberId) ?? 'Removed member'
  if (row.command === 'settings.setSecret' || row.command === 'settings.clearSecret') {
    // The secret's KEY names which one; its value was never stored here.
    target = { kind: 'secret', id: null, name: text(input.key) ?? 'A secret' }
  } else if (row.command.startsWith('credentials.') && text(detail.credentialId)) {
    target = { kind: 'credential', id: text(detail.credentialId) ?? null, name: 'A credential' }
  } else if (row.command === 'issues.editComment' || row.command === 'issues.deleteComment') {
    target = { kind: 'task', id: text(detail.issueId) ?? null, name: 'A comment' }
  } else if (
    inviteId &&
    (row.command === 'members.invite' || row.command === 'members.inviteRevoked')
  ) {
    target = { kind: 'invite', id: inviteId, name: 'An invitation' }
  } else if (machineId) {
    target = { kind: 'machine', id: machineId, name: names.machines.get(machineId) ?? machineId }
  } else if (memberId) {
    target = memberParty(memberId, names) as AuditTarget
  } else if (inviteId) {
    target = { kind: 'invite', id: inviteId, name: 'An invitation' }
  }
  return {
    id: row.id,
    at: row.createdAt,
    command: row.command,
    result: row.outcome,
    actor,
    // A system row has no human by construction (ADR 9 D8 S5); nor has a platform row.
    onBehalfOf:
      row.actorKind === 'system' || row.actorKind === 'platform'
        ? null
        : memberParty(row.onBehalfOf, names),
    target,
    facts,
  }
}

/** The hosted platform's actor as an admin reads it (POD-8457). */
function platformName(actorId: string | null): string {
  if (actorId === 'organisation') return 'The organisation (Podium Cloud)'
  if (actorId === 'account-deleted') return 'Account deletion (Podium Cloud)'
  if (actorId?.startsWith('operator:')) return 'Podium support'
  // A staff account under a support grant (POD-8549).
  if (actorId?.startsWith('support:')) return 'Podium support'
  return 'Podium Cloud'
}

export function registerAdminRoutes(
  app: Hono,
  deps: (request: Request) => {
    users: UsersRepository
    settings: SettingsRepository
    sessions: SessionsRepository
    identity: WorkspaceIdentity
    audit: SettingsAuditRepository
    /** Names of the machines an event names, in one read. */
    machineNames: (ids: readonly string[]) => Promise<ReadonlyMap<string, string>>
    resolveUserId: (request: Request) => Promise<UserId | undefined>
    loginRequired: () => Promise<boolean>
    allowedOrigins?: ReadonlySet<string>
    hasImportGrant?: () => boolean
    hasMemoryFacts?: (owner: UserId) => Promise<boolean>
    mode?: ServerMode
    now?: () => number
  },
) {
  const routes = new Hono()
  routes.onError((error, c) => {
    const suspended = workspaceSuspendedAnswer(error)
    if (suspended !== undefined) return c.json(suspended.body, suspended.status)
    return c.json(
      { error: error instanceof z.ZodError ? 'Invalid request' : 'Unable to read this section' },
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
  /** The enabled member asking, with their role; undefined when nobody is signed in. */
  const caller = async (c: Context): Promise<{ id: UserId; role: UserRole } | undefined> => {
    const options = deps(c.req.raw)
    const { users } = options
    const id = await options.resolveUserId(c.req.raw)
    const member = id ? await users.get(id) : undefined
    return id && member && !member.disabledAt ? { id, role: member.role } : undefined
  }
  const adminRequired = (c: Context) => c.json({ error: 'Administrator required' }, 403)

  routes.get('/viewer', async (c) => {
    const options = deps(c.req.raw)
    const { users } = options
    const who = await caller(c)
    if (!who) return c.json({ error: 'Sign in required' }, 401)
    // WHO SETS UP THIS SERVER (POD-6882). First-run setup (where the server
    // runs, its first machine and project) belongs to the workspace's earliest
    // enabled admin: the person who installed it. Everyone else joined a
    // workspace that already exists, admins invited later included, and is
    // never captured by that wizard, whatever their own repo list shows.
    const firstAdmin = who.role === 'admin' ? await users.earliestAdmin() : undefined
    return c.json({
      sections: who.role === 'admin' ? [...ADMIN_SECTIONS] : [],
      capabilities: {
        // Every enabled member may bring a machine of their own (POD-6883).
        addMachine: true,
        setUpServer: firstAdmin?.id === who.id,
        ...((await options.hasMemoryFacts?.(who.id)) ? { hasMemoryFacts: true } : {}),
        ...(who.role === 'admin' && options.mode === 'self-hosted' && options.hasImportGrant?.()
          ? { hasImportGrant: true }
          : {}),
      } satisfies ViewerCapabilities,
      setupFinished:
        (await options.settings.setupFinished()) || (await options.sessions.hasAnySession()),
    })
  })

  routes.post('/setup/finish', async (c) => {
    const options = deps(c.req.raw)
    const { users } = options
    const who = await caller(c)
    if (!who) return c.json({ error: 'Sign in required' }, 401)
    const firstAdmin = who.role === 'admin' ? await users.earliestAdmin() : undefined
    if (firstAdmin?.id !== who.id) return adminRequired(c)
    await options.settings.finishSetup()
    return c.json({ setupFinished: true })
  })

  routes.get('/access', async (c) => {
    const options = deps(c.req.raw)
    const who = await caller(c)
    if (who?.role !== 'admin') return adminRequired(c)
    const at = options.now?.() ?? Date.now()
    const [members, signInRequired] = await Promise.all([
      options.identity.memberships.list(),
      options.loginRequired(),
    ])
    const invites = members.flatMap((member) =>
      member.pendingInvitation ? [member.pendingInvitation] : [],
    )
    const open = invites.filter((invite) => invite.expiresAt.getTime() > at)
    return c.json({
      admission: {
        // Invitation only (design §2.1, D8); self-registration is not offered.
        mode: 'invitation' as const,
        signInRequired,
        openInvites: open.length,
        expiredInvites: invites.length - open.length,
        invitedMembers: members.filter((m) => m.status === 'invited').length,
        activeMembers: members.filter((m) => m.status === 'active').length,
        disabledMembers: members.filter((m) => m.status === 'disabled').length,
      },
    })
  })

  routes.get('/audit', async (c) => {
    const options = deps(c.req.raw)
    const { users } = options
    const who = await caller(c)
    if (who?.role !== 'admin') return adminRequired(c)
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(ADMIN_PAGE_LIMIT).default(100),
        before: z.coerce.number().int().min(1).optional(),
        actor: z.string().min(1).max(4096).optional(),
        kind: z.enum(SECURITY_EVENT_KINDS).optional(),
        refusedOnly: z
          .enum(['true', 'false'])
          .transform((value) => value === 'true')
          .optional(),
      })
      .parse({
        limit: c.req.query('limit'),
        before: c.req.query('before'),
        actor: c.req.query('actor'),
        kind: c.req.query('kind'),
        refusedOnly: c.req.query('refusedOnly'),
      })
    const rows = await options.audit.securityEvents(query.limit, query.before, query)
    const machineIds = [
      ...new Set(
        rows.flatMap((row) => {
          const id = (row.detail as { machineId?: unknown } | null)?.machineId
          return typeof id === 'string' ? [id] : []
        }),
      ),
    ]
    const [members, machines] = await Promise.all([
      users.listIncludingDisabled(),
      machineIds.length > 0 ? options.machineNames(machineIds) : new Map<string, string>(),
    ])
    const names: Names = {
      members: new Map(members.map((m) => [m.id as string, m.displayName])),
      machines,
    }
    const events = rows.map((row) => projectSecurityEvent(row, names))
    return c.json({
      events,
      nextBefore: rows.length === query.limit ? rows[rows.length - 1]!.id : null,
    })
  })

  app.route('/auth/admin', routes)
}
