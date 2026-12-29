/**
 * Every public type of the shared identity package.
 *
 * The reference is docs/design/people-and-sign-in.md, section 2. Words: an
 * ACCOUNT is a person who can sign in, a LOGIN METHOD is a password or a
 * provider, a DEVICE SIGN-IN is one signed-in browser, app, phone or host
 * session, and a MEMBER is one person inside one workspace. The sign-in library
 * calls an account a "user" and a login method an "account"; those words appear
 * only in table and column names.
 */
import type { BetterAuthPlugin } from 'better-auth'
import type { PgAsyncDatabase } from 'drizzle-orm/pg-core'
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import type { CountedLimits } from './counted-limits'

// ---------------------------------------------------------------------------
// Edition configuration (section 2.1)
// ---------------------------------------------------------------------------

export interface IdentityConfig {
  database: IdentityDatabase
  /** Signs cookie and bearer values (section 1.7). */
  secret: string
  loginMethods: {
    password: true
    google?: { clientId: string; clientSecret: string }
    github?: { clientId: string; clientSecret: string }
  }
  /** Sends invitation, verification and reset mail. null: nothing is ever mailed. */
  mail: IdentityMailer | null
  /** May a person create an account without an invitation? */
  selfSignUp: boolean
  /**
   * 'local': accounts exist only for this database's memberships. They are made by
   * setup or by accepting an invitation, and end with the membership.
   * 'shared': accounts outlive memberships (the cloud).
   */
  accounts: 'local' | 'shared'
  hosts: HostPolicy
  /** null: the same-machine rule does not exist in this edition. */
  sameMachine: { waived: () => boolean | Promise<boolean> } | null
  /** Absent: the library's own password hashing. */
  passwordHashing?: {
    hash(password: string): Promise<string>
    verify(input: { password: string; hash: string }): Promise<boolean>
    /**
     * Is this string a hash `hash` could have made? `accounts.setPasswordHash`
     * accepts nothing else. Absent: an edition with its own hashing accepts no
     * ready-made hash at all.
     */
    isHash?(value: string): boolean
  }
  rateLimit: { storage: 'memory' | 'database' }
  /**
   * POD-7766 — a process that only reads the database (the Sync process): resolving a sign-in
   * records no last-seen time. Absent or false: it does, at most once per period. A function is
   * asked at each resolution: a self-hosted server is read-only while a server move fences its
   * store (POD-9044), and its screens, the move's progress among them, still answer.
   */
  readOnly?: boolean | (() => boolean)
  /** Mounts the library's own HTTP routes at this path. Absent: they are not reachable. */
  libraryRoutes?: {
    basePath: string
    extensions?: LibraryExtension[]
    /**
     * The tables of the extensions, by the library's model name. An extension
     * with models of its own (the cloud's organisation extension: `organization`,
     * `member`, `invitation`) reads and writes them through the same adapter as
     * the library, so the edition that owns those tables hands them over here.
     */
    tables?: Record<string, object>
    /**
     * Routes of the extensions, below `basePath` and spelled as the extension declares
     * them, that run outside the one transaction around every other library route. For a
     * route that waits on another host: that transaction would hold a pooled connection
     * for as long as the other host takes. Such a route commits each write by itself,
     * except where the library opens a transaction of its own, which still goes through
     * the database port. A route of the library itself is refused: its writes and account
     * locks depend on the one transaction.
     */
    ownTransactions?: readonly string[]
  }
  /** Absent: the library's ids. */
  generateId?: (model: string) => string
  /**
   * Mints the id of a new member, which is the id of its member row (`users.id`).
   * The member row belongs to the server, so the server says how its ids look.
   */
  newMemberId: () => string
  /**
   * Read whether this workspace has the named application member row, in any state.
   * Detached workspace handles use this database lookup without holding a member-row
   * binding. Absent: use the workspace's bound member rows, if any.
   */
  memberExists?: (workspaceId: string, memberId: string) => Promise<boolean>
  /**
   * How many seats the workspace's plan allows: memberships that are `active`
   * or `invited`. Asked before the transaction of an operation that may take a
   * seat (an invitation, enabling a disabled member), and compared inside it.
   * `null`: no limit. A lookup that throws refuses the operation with
   * `limits-unavailable`. Absent (a self-hosted server): no limit.
   */
  memberLimit?: (workspaceId: string) => Promise<number | null>
  /**
   * The link an invitee opens, used for both mail and the admin's copyable link.
   * Absent: no invitation is mailed and the route builds a local-account link.
   */
  invitationUrl?: (token: string, workspaceId: string) => string
  /**
   * Optional hand-over format for installed clients. Must supply at least 128
   * random bits. Used only by codes.authorise; absent: 32 random bytes.
   */
  handOverCode?: () => string
  now?: () => Date
  /**
   * A separate identity database (the cloud's): announce every change a workspace database
   * must follow, inside the transaction that makes it (section 11.3). Postgres only. Absent:
   * nothing is announced, and a binding with `sameDatabase: false` follows only the changes
   * made through it and those it finds when it opens.
   */
  changeNotices?: IdentityChangeNotices
}

/** How a separate identity database announces its changes (section 11.3). */
export interface IdentityChangeNotices {
  /**
   * Listen on `channel` over a connection of its own, never a pooler's in transaction mode.
   * `onListening` runs every time the listen (re)succeeds; postgres.js `sql.listen` is this
   * function. Resolves once it listens for the first time.
   */
  listen(
    channel: string,
    onNotice: (payload: string) => void,
    onListening: () => void,
  ): Promise<{ unlisten(): Promise<void> }>
  /**
   * This process cleans the install-wide one-time codes. At most one process of a deployment
   * should: every one that does sweeps when any code expires.
   */
  installScope?: boolean
}

/** A change a workspace database follows (section 11.3). */
export type IdentityChange =
  /** A membership of the workspace changed: catch up. */
  | { kind: 'membership' }
  /** An invitation of the workspace was created: sweep it once it expires. */
  | { kind: 'invitation'; expiresAt: Date }
  /** A one-time code was created: sweep it once it expires (install scope only). */
  | { kind: 'code'; expiresAt: Date }

/** Receives the changes of one workspace, as `WorkspaceIdentity.followChanges` hands them on. */
export interface IdentityChangeFollower {
  changed(change: IdentityChange): void
  /** Listening (again). A notice sent while nobody listened is gone: catch up on everything. */
  listening(): void
}

export type HostPolicy =
  /** Any host over HTTPS, and plain HTTP only on a same-machine connection. Cookies are host-only. */
  | { kind: 'self-hosted' }
  /** One sign-in origin. Cookies are host-only on its API host; the app uses credentialed requests. */
  | {
      kind: 'fixed'
      authUrl: string
      appOrigin: string
      /** Only expires an earlier parent-domain session cookie; never scopes new cookies. */
      retiredCookieDomain?: string
    }

export interface IdentityMailer {
  send(message: { to: string; subject: string; text: string }): Promise<void>
}

/** An extension of the sign-in library, such as its organisation extension. */
export type LibraryExtension = BetterAuthPlugin

// ---------------------------------------------------------------------------
// The database port (section 2.2)
// ---------------------------------------------------------------------------

/**
 * The server's store handle. `transaction` is left out on purpose: the store's
 * executor does not know a span opened by drizzle, so every transaction goes
 * through the port.
 */
// biome-ignore lint/suspicious/noExplicitAny: the run result and relations differ per driver and are never read
export type SqliteDb = Omit<SQLiteAsyncDatabase<'async', any, any>, 'transaction'>
// biome-ignore lint/suspicious/noExplicitAny: the query result kind and relations differ per driver and are never read
export type PgDb = Omit<PgAsyncDatabase<any, any>, 'transaction'>

export type IdentityDatabase = (
  | { dialect: 'sqlite'; db: SqliteDb; transaction: TransactionPort<SqliteDb> }
  | { dialect: 'pg'; db: PgDb; transaction: TransactionPort<PgDb> }
) & {
  /** The server supplies its install/global port, outside the workspace write lock. */
  countedLimits?: CountedLimits
  /** Save a background cleanup deadline in the SAME transaction as its reason. */
  expiryCreated?(expiry: { workspaceId?: string; expiresAt: Date }): Promise<void>
  /**
   * Save this workspace's membership catch-up job in the SAME transaction as the change,
   * even when no member-row binding or change listener is loaded. The hosted root supplies
   * this when identity and jobs share a database; use the transaction port's active handle
   * and wake the worker only after commit. A failure must reject the membership write.
   * Explicitly do nothing when member rows already change in that transaction (self-hosted).
   */
  membershipChanged(change: { workspaceId: string }): Promise<void>
}

/** Runs fn in one transaction and hands it the handle its statements must use. */
export type TransactionPort<Db> = <T>(fn: (db: Db) => Promise<T>) => Promise<T>

// ---------------------------------------------------------------------------
// The core (section 2.3)
// ---------------------------------------------------------------------------

export interface IdentityCore {
  readonly countedLimits: CountedLimits
  capabilities(): Capabilities
  /** The edition's invitation destination, including its workspace selector. */
  invitationUrl?(token: string, workspaceId: string): string
  accounts: AccountOperations
  signIn: SignInOperations
  deviceSignIns: DeviceSignInOperations
  codes: OneTimeCodeOperations
  /**
   * The half of `resolve` that needs no membership: from a request to the
   * device sign-in and account its credential names. The workspace-bound
   * `resolve` joins the membership onto the same statement.
   */
  credentials: CredentialOperations
  /**
   * With member rows: hold their current load's binding until release. Without them: a
   * platform handle that keeps no binding, so it cannot capture a concurrent or later load.
   */
  workspace(id: string, members?: MemberRowsBinding): WorkspaceIdentity
  /**
   * The account's member in every workspace it has a live (active or disabled) membership of,
   * in one statement: the workspaces a sign-in of this account could have open sockets in
   * (POD-7766, ending a sign-in tells every one of them).
   */
  membersOfAccount(accountId: string): Promise<{ workspaceId: string; memberId: string }[]>
  /** Present when `libraryRoutes` is configured: the library's own HTTP handler. */
  libraryHandler?: (request: Request, facts: ConnectionFacts) => Promise<Response>
  /** Deletes expired invitations and one-time codes. Manual whole-database maintenance; production cleanup uses saved deadlines. */
  sweep(): Promise<void>
  /**
   * Runs fn in one transaction of the database port. Every operation of this
   * core called inside joins it, and so do the edition's own statements when
   * they use the handle its port was given. For a rule of the edition that must
   * commit together with a membership: the cloud creates a workspace and its
   * creator's membership this way. A membership changed inside is applied to
   * member rows in another database by the next catch-up, not before fn returns.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>
}

export interface WorkspaceIdentity {
  /** A verified account address for an active member of this workspace only. */
  noticeAddress(memberId: string): Promise<string | undefined>
  /**
   * End this hold once its work has settled, before its member-row store closes. Idempotent.
   * The last release lets the next load bind anew.
   */
  release(): void
  /** Whether memberships and application member rows commit in the same database. */
  readonly membershipStorage?: 'shared' | 'separate'
  /**
   * Present when the core announces its changes (`changeNotices`) and the member rows are in
   * another database: hands the follower every change of this workspace (and every code, when
   * `sweepsCodes`) committed by any process, and says when it listens (again).
   */
  followChanges?(follower: IdentityChangeFollower): Promise<{ stop(): Promise<void> }>
  /** This process cleans the install-wide one-time codes (`changeNotices.installScope`). */
  readonly sweepsCodes?: boolean
  readonly workspaceId: string
  readonly core: IdentityCore
  resolve(request: Request, facts: ConnectionFacts): Promise<Resolution>
  revalidate(held: HeldSignIn): Promise<boolean>
  renew(request: Request, facts: ConnectionFacts): Promise<Headers>
  signInRequired(): Promise<boolean>
  memberships: MembershipOperations
  /** Local accounts only; shared accounts expose no device rows or count to workspace admins. */
  listDeviceSignIns(page: {
    limit: number
  }): Promise<{ signIns: WorkspaceDeviceSignIn[]; total: number }>
  /** The member and account that own this unexpired sign-in in this workspace. */
  deviceSignInOwner(id: string): Promise<{ memberId: string; accountId: string } | undefined>
  /** Ends a kind of sign-in within this workspace. For a host control socket. */
  revokeDeviceSignInsByKind(kind: DeviceKind): Promise<string[]>
  /** Hosted only: apply every membership change this workspace has not applied yet (section 11). */
  catchUp(): Promise<{ applied: number }>
  /**
   * Deletes up to `limit` expired invitations of this workspace, or expired one-time codes, in
   * the identity database. `next`: when the earliest one left expires (epoch ms).
   */
  sweepExpired(
    what: 'invitations' | 'codes',
    options: { now: Date; limit: number },
  ): Promise<{ removed: number; next?: number }>
}

/**
 * Three facts about a request, worked out by the server at its existing trust
 * boundary. The package never reads `Host`, `Forwarded` or any `X-Forwarded-*`
 * header.
 */
export interface ConnectionFacts {
  /** 'https': the server ended TLS itself, or the trusted proxy hop reported https. */
  scheme: 'https' | 'http'
  /** The peer is this machine: loopback peer address, loopback host, no proxy hop. */
  sameMachine: boolean
  /**
   * The client's address for throttling: the peer, or the trusted hop's value.
   * null: unknown, e.g. behind a proxy no hop is trusted for, where the peer is
   * shared by every client. Fixed hosts budget all unknown as one source, others not.
   */
  clientAddress: string | null
}

// ---------------------------------------------------------------------------
// Accounts and sign-in (section 2.4)
// ---------------------------------------------------------------------------

export interface AccountOperations {
  /** Whether the account has proved ownership of its current address. */
  isEmailVerified(accountId: string): Promise<boolean>
  /** Server-side creation; self sign-up plays no part. Email absent: a generated identifier (section 7). */
  create(input: {
    name: string
    email?: string
    password?: string
    passwordHash?: string
  }): Promise<Account>
  get(accountId: string): Promise<Account | undefined>
  byEmail(email: string): Promise<Account | undefined>
  hasPassword(accountId: string): Promise<boolean>
  verifyPassword(accountId: string, password: string): Promise<boolean>
  /** Replaces or creates the password login method. Does not end device sign-ins. */
  setPassword(accountId: string, password: string): Promise<void>
  /**
   * The same, from a hash the edition's own password functions made: a password
   * staged before the server ran, or one hashed before the caller's transaction.
   * Refused with `password-hash-invalid` for a string that is not in the
   * edition's own hash format, so a password in clear can never be stored by
   * mistake. FOR SERVER CODE ONLY: the hash must never come from a request body.
   */
  setPasswordHash(accountId: string, passwordHash: string): Promise<void>
  /** Changes the identifier. Refused when another account holds it. */
  setEmail(accountId: string, email: string): Promise<void>
  updateProfile(accountId: string, profile: { name?: string; image?: string | null }): Promise<void>
}

export interface Account {
  id: string
  name: string
  /** null when the identifier is generated. */
  email: string | null
  image: string | null
}

export interface SignInOperations {
  /** How the sign-in screen must ask (section 7). */
  prompt(): Promise<'password' | 'email-password'>
  password(
    input: {
      email?: string
      password: string
      device: DeviceDescription
      delivery: 'cookie' | 'bearer'
    },
    facts: ConnectionFacts,
  ): Promise<IssuedSignIn | SignInRefusal>
  signOut(
    request: Request,
    facts: ConnectionFacts,
  ): Promise<{ deviceSignInId: string | null; accountId: string | null; headers: Headers }>
}

export type SignInRefusal =
  /** Wrong identifier, wrong password, no active membership. */
  | { refused: 'invalid' }
  | { refused: 'throttled'; retryAfterSeconds: number }
  | { refused: 'https_required' }

export interface IssuedSignIn {
  deviceSignInId: string
  accountId: string
  expiresAt: Date
  /** delivery 'cookie': the Set-Cookie headers to add to the response. */
  headers: Headers
  /** delivery 'bearer': the signed token, shown once. */
  bearer: string | null
}

/** `cli`: the `podium` command on a machine, signed in through pairing (POD-9037). */
export type DeviceKind = 'browser' | 'desktop' | 'phone' | 'cli' | 'host'

export interface DeviceDescription {
  kind: DeviceKind
  name?: string
  deviceId?: string
  platform?: string
}

// ---------------------------------------------------------------------------
// From a request to a member (section 2.5)
// ---------------------------------------------------------------------------

/** What a request's credential names, before any membership is consulted. */
export type CredentialResolution =
  | {
      kind: 'device-sign-in'
      accountId: string
      deviceSignIn: { id: string; kind: DeviceKind; expiresAt: Date }
      /** The sign-in is due for its daily renewal. */
      renewDue: boolean
    }
  | { kind: 'unauthenticated' }
  | { kind: 'https_required' }

export interface CredentialOperations {
  /** One statement of the package; never calls the library. */
  resolve(request: Request, facts: ConnectionFacts): Promise<CredentialResolution>
  /**
   * Extends a sign-in that is due and returns the cookie to set. A sign-in with
   * a fixed expiry is never handed to the library.
   */
  renew(request: Request, facts: ConnectionFacts): Promise<Headers>
}

/**
 * A member's role. `support` (POD-8549) is a Podium staff account let in by a time-limited
 * support grant: it never comes from an invitation, and only the grant operations make or
 * end it.
 */
export type MemberRole = 'admin' | 'member' | 'support'

export type Resolution =
  | {
      kind: 'member'
      memberId: string
      role: MemberRole
      accountId: string
      /** null: admitted by the same-machine rule; no device signed in. */
      deviceSignIn: { id: string; kind: DeviceKind; expiresAt: Date } | null
      /** The sign-in is due for its daily renewal; call renew() where a response can carry a cookie. */
      renewDue: boolean
    }
  | {
      kind: 'not-a-member'
      accountId: string
      membership: 'none' | 'invited' | 'disabled' | 'removed'
    }
  | { kind: 'unauthenticated' }
  | { kind: 'https_required' }

export type HeldSignIn =
  | { deviceSignInId: string; memberId: string; role: MemberRole }
  | { sameMachine: true; memberId: string; role: MemberRole }

// ---------------------------------------------------------------------------
// Memberships (section 2.6). Built in src/membership.
// ---------------------------------------------------------------------------

export interface MembershipOperations {
  list(): Promise<MembershipView[]>
  /** The member ids whose membership is active (admins and members), in one read. */
  activeMemberIds(): Promise<ReadonlySet<string>>
  /** Enough of the directory to tell zero, one and several members apart in one read. */
  firstTwoActiveMembers(): Promise<{ id: string; role: 'admin' | 'member' }[]>
  adopt(input: {
    by: 'setup' | 'organisation' | 'upgrade'
    memberId?: string
    role: 'admin' | 'member'
    status: 'invited' | 'active' | 'disabled'
    account: AccountRef | null
  }): Promise<MembershipView>
  invite(input: {
    actor: Actor
    role: 'admin' | 'member'
    email?: string
    memberId?: string
    expiresInDays?: number
  }): Promise<{ membership: MembershipView; invitation: IssuedInvitation; mailed: boolean }>
  revokeInvitation(input: { actor: Actor; invitationId: string }): Promise<void>
  inspectInvitation(
    token: string,
  ): Promise<{ email: string | null; expiresAt: Date; needsAccount: boolean }>
  accept(input: {
    token: string
    account: AccountRef
  }): Promise<{ memberId: string; accountId: string }>
  setRole(input: { actor: Actor; memberId: string; role: 'admin' | 'member' }): Promise<void>
  disable(input: { actor: Actor; memberId: string }): Promise<void>
  enable(input: { actor: Actor; memberId: string }): Promise<void>
  remove(input: { actor: Actor; memberId: string }): Promise<void>
  endForAccount(input: {
    accountId: string
    workspaceIds: string[] | 'all'
    by: 'organisation' | 'account-deleted'
  }): Promise<void>
  /**
   * The account of a member whose membership here is active. One statement by
   * primary key. For the sign-in carry-over (POD-6751) and assistants (POD-9295).
   */
  accountOfActiveMember(memberId: string): Promise<string | undefined>
  /**
   * The member an account is here, while its membership is active: one statement. A member row
   * can miss its account (a workspace moved from another server), so a member is never looked
   * for there. A support grant is an active membership too; the caller decides about it.
   */
  activeMemberOfAccount(accountId: string): Promise<string | undefined>
  /**
   * SUPPORT GRANTS (POD-8549): a membership with role `support` for a Podium staff account,
   * active until `expiresAt` or until it is ended. A grant is made by a workspace admin
   * (consent, at most {@link SUPPORT_CONSENT_MAX_HOURS}) or by the platform's operator
   * (break-glass, at most {@link SUPPORT_BREAK_GLASS_MAX_HOURS}, with a reason). Whether an
   * account may hold one at all is the server's question (its staff list); this package
   * only keeps the row. A grant past its expiry admits nobody: resolution and revalidation
   * compare the time, so nothing has to run when it passes.
   */
  grantSupport(input: {
    /** An admin of the workspace (consent), or `{ system: 'operator' }` (break-glass). */
    actor: Actor
    /** `operator:<operator account id>` for a break-glass grant; derived from an admin actor. */
    operatorId?: string
    accountId: string
    hours: number
    kind: 'consent' | 'break-glass'
    reason?: string
  }): Promise<SupportGrantView>
  /** Ends a grant now. A grant already ended or expired is left as it is. */
  endSupport(input: { actor: Actor; memberId: string }): Promise<SupportGrantView | undefined>
  /** The grants that admit someone now (active and unexpired), earliest expiry first. */
  supportGrants(): Promise<SupportGrantView[]>
}

/** The longest consent grant an admin can give, in hours (POD-8549). */
export const SUPPORT_CONSENT_MAX_HOURS = 72
/** The longest break-glass grant the operator can open, in hours (POD-8549). */
export const SUPPORT_BREAK_GLASS_MAX_HOURS = 4

/** One support grant, as the People screen and the operator read it. */
export interface SupportGrantView {
  /** The grant's membership; its member id is the grant's id. */
  memberId: string
  accountId: string | null
  account: { name: string; email: string | null } | null
  createdAt: Date
  expiresAt: Date
  endedAt: Date | null
  /** `member:<id>` of the admin who consented, or `operator:<id>` for a break-glass grant. */
  grantedBy: string
  reason: string | null
}

export type Actor =
  | { memberId: string }
  /** `operator`: the platform's operator opening a break-glass support grant (POD-8549). */
  | { system: 'host' | 'setup' | 'organisation' | 'account-deleted' | 'upgrade' | 'operator' }

/**
 * The system actors that only the hosted platform has: an organisation's rule (an account
 * left or was removed from the organisation that owns the workspace) and an account's
 * deletion. A workspace records their changes as made by the platform (POD-8457).
 */
export const PLATFORM_SYSTEM_ACTORS: ReadonlySet<string> = new Set([
  'operator',
  'organisation',
  'account-deleted',
])

export type AccountRef =
  | { kind: 'existing'; accountId: string }
  | { kind: 'new'; name: string; email?: string; password?: string; passwordHash?: string }

export interface IssuedInvitation {
  id: string
  token: string
  expiresAt: Date
}

export interface MembershipView {
  memberId: string
  role: 'admin' | 'member'
  status: 'invited' | 'active' | 'disabled' | 'removed'
  version: number
  account: Account | null
  invitedEmail: string | null
  hasPassword: boolean
  pendingInvitation: { id: string; expiresAt: Date } | null
}

export interface MembershipSnapshot {
  memberId: string
  version: number
  authorizationVersion?: number
  status: 'invited' | 'active' | 'disabled' | 'removed'
  role: MemberRole
  accountId: string | null
  profile: { name: string; image: string | null; email: string | null } | null
  actor: Actor
}

/** Implemented by the server over its users repository. Nothing else may call write(). */
export interface MemberRows {
  write(change: MemberWrite): Promise<void>
  /**
   * A membership became invited in another process, which the catch-up applies here
   * (section 11.2). No member row changes; the workspace may record the invitation, at most
   * once per version. Absent: invitations from elsewhere are not noted.
   */
  invited?(change: MemberWrite): Promise<void>
  /**
   * Whether a member row with this id exists, in any state. An invitation may
   * name a member that has no membership yet only when its row exists (a
   * move). Absent without an edition's `memberExists` lookup: such an
   * invitation is refused.
   */
  exists?(memberId: string): Promise<boolean>
  /**
   * The active member rows that name no account. The catch-up links those whose membership is
   * active (`MemberWrite.relink`): a workspace moved from another server could keep the source's
   * version on the row, which hid the platform's own first change (POD-9311). Absent: nothing
   * is linked.
   */
  unlinked?(): Promise<string[]>
}

export interface MemberWrite {
  memberId: string
  version: number
  /**
   * This is the membership as it is now, for a row that names no account. It is written whatever
   * version the row carries, and only while the row is active and still names none.
   */
  relink?: true
  /** A newer authority revision fences work even when intervening changes collapsed. */
  authorizationVersion?: number
  state: 'invited' | 'active' | 'disabled' | 'removed'
  role: MemberRole
  accountId: string | null
  profile: { name: string; image: string | null; email: string | null } | null
  actor: Actor
}

export type MemberRowsBinding =
  /** Member rows are in the membership database: apply inside the membership transaction. */
  | { rows: MemberRows; sameDatabase: true }
  /** Member rows are elsewhere: apply after the commit, through catchUp (section 11). */
  | { rows: MemberRows; sameDatabase: false; cursor: AppliedCursor }

export interface AppliedCursor {
  /** Commit one member apply and its cursor together, when the workspace provides it. */
  transaction?<T>(run: () => Promise<T>): Promise<T>
  read(): Promise<number>
  write(version: number): Promise<void>
}

// ---------------------------------------------------------------------------
// Device sign-ins (section 2.7)
// ---------------------------------------------------------------------------

export interface DeviceSignInOperations {
  listForAccount(accountId: string, current?: string): Promise<DeviceSignIn[]>
  /**
   * This live sign-in belongs to the account and its person proved who they are
   * in the last ten minutes. Unknown authentication times are never fresh;
   * renewal and hand-over do not provide a new proof.
   */
  isFresh(id: string, accountId: string): Promise<boolean>
  /**
   * Ends one sign-in. byAccount: only when it belongs to that account.
   * Without the guard it is an admin's act; a route may call it so only when
   * the capability adminEndDeviceSignIn is true.
   */
  revoke(
    id: string,
    guard?: { byAccount: string },
  ): Promise<{ revoked: boolean; accountId: string | null }>
  /** Ends every sign-in of the account but `except`, and answers the ids ended. */
  revokeAllForAccount(accountId: string, except?: string): Promise<string[]>
  /**
   * Used by code redemption and by tests. Never reachable from a request without
   * a code or a password, but for one: a request the same-machine rule admitted
   * as the sole member takes a sign-in of its own before that rule ends, when it
   * invites a second person (apps/server/src/member-routes.ts, POD-7838).
   *
   * Without `origin` the new sign-in counts as authenticated now. `origin` says
   * otherwise: the time the person last proved who they are (null: unknown,
   * never fresh) and, for a hand-over, the sign-in it came from, which it ends with.
   */
  create(
    accountId: string,
    device: DeviceDescription,
    delivery: 'cookie' | 'bearer',
    facts: ConnectionFacts,
    life?: { expiresAt: Date; fixed: boolean },
    origin?: SignInOrigin,
  ): Promise<IssuedSignIn>
}

/** Where a device sign-in that is not itself a proof of identity came from. */
export interface SignInOrigin {
  authenticatedAt: Date | null
  sourceSignInId?: string
}

export interface DeviceSignIn {
  id: string
  accountId: string
  kind: DeviceKind
  deviceName: string
  platform: string
  createdAt: Date
  lastSeenAt: Date | null
  expiresAt: Date
  current: boolean
}

export interface WorkspaceDeviceSignIn extends DeviceSignIn {
  memberId: string
  memberName: string
}

// ---------------------------------------------------------------------------
// One-time codes (section 2.8)
// ---------------------------------------------------------------------------

export type CodePurpose =
  | 'pair-device'
  | 'hand-over'
  | 'password-reset'
  | 'host-sign-in'
  | 'transfer-claim'

export interface OneTimeCodeOperations {
  /** Phone pairing belongs to one workspace, including when its account belongs to several. */
  forWorkspace(workspaceId: string): OneTimeCodeOperations
  /**
   * A code for an account, made by that account's signed-in device, by an admin, or by the host.
   * Password-reset codes are available only for local accounts; shared accounts use mail.
   */
  issue(input: {
    purpose: 'pair-device' | 'password-reset' | 'host-sign-in' | 'transfer-claim'
    accountId: string
    createdBy: string
    ttlMs?: number
    signInLife?: { ttlMs: number; fixed: boolean }
  }): Promise<{ id: string; code: string; expiresAt: Date }>

  /**
   * pair-device: the receiving device presents the code and binds its own verifier.
   * `phrase` names the claim in three words; the caller passes the function its
   * clients share, and without one the package derives its own.
   */
  claim(input: {
    code: string
    challenge: string
    device: DeviceDescription
    delivery: 'cookie' | 'bearer'
    phrase?: (claimId: string, challenge: string) => [string, string, string]
  }): Promise<{ claimId: string; phrase: [string, string, string]; expiresAt: Date } | undefined>
  status(id: string, accountId: string): Promise<CodeStatus>
  /**
   * The signed-in device's answer to a claimed pairing. An approval records the
   * approving sign-in: the phone's sign-in is no fresher than it and ends with it.
   */
  decide(
    id: string,
    approver: { accountId: string; signInId: string },
    decision: 'approved' | 'denied',
  ): Promise<boolean>
  /** Invalidate an unredeemed claim when a move is cancelled. */
  discardTransferClaim(id: string): Promise<void>

  /** hand-over: the receiving device starts the attempt; a signed-in account authorises it. */
  begin(input: {
    purpose: 'hand-over'
    challenge: string
  }): Promise<{ id: string; expiresAt: Date }>
  authorise(input: {
    challenge: string
    accountId: string
    sourceSignInId: string
  }): Promise<{ code: string; expiresAt: Date } | 'ended' | undefined>

  /** Turns a code into a device sign-in. Atomic; a code works once. */
  redeem(
    input:
      | {
          code: string
          verifier?: string
          purpose?: 'hand-over' | 'host-sign-in' | 'transfer-claim'
          /** Workspace-specific check, inside the redemption transaction. */
          accountAllowed?: (accountId: string) => Promise<boolean>
        }
      | {
          claimId: string
          verifier: string | Uint8Array
          onWrongVerifier?: () => void | Promise<void>
        },
    device: DeviceDescription,
    delivery: 'cookie' | 'bearer',
    facts: ConnectionFacts,
  ): Promise<IssuedSignIn | 'pending' | undefined>

  /**
   * What a live password-reset code is for. `accountId` is for server code that
   * must act for that account before the code is redeemed; it is not for the
   * person who holds the link.
   */
  inspectPasswordReset(
    code: string,
  ): Promise<{ accountId: string; email: string | null; expiresAt: Date } | undefined>
  redeemPasswordReset(input: {
    code: string
    password: string
  }): Promise<{ accountId: string; endedSignInIds: string[] } | undefined>
}

/** Where a pairing attempt stands, for the signed-in device that polls it. */
export type CodeStatus =
  /** Issued; no device has claimed it. */
  | { state: 'pending'; expiresAt: Date }
  /** A device claimed it and waits for the decision. */
  | {
      state: 'claimed'
      expiresAt: Date
      device: DeviceDescription
      delivery: 'cookie' | 'bearer'
      phrase: [string, string, string]
    }
  | {
      state: 'approved'
      expiresAt: Date
      device: DeviceDescription
      delivery: 'cookie' | 'bearer'
      phrase: [string, string, string]
    }
  | { state: 'denied' }
  /** Redeemed: the device is signed in. */
  | { state: 'completed' }
  /** Expired, unknown, or another account's. */
  | { state: 'expired' }

// ---------------------------------------------------------------------------
// The capability list (section 2.9)
// ---------------------------------------------------------------------------

export interface Capabilities {
  version: 1
  /** A password form is offered. */
  passwordSignIn: boolean
  /** The provider buttons to show. */
  providers: Array<'google' | 'github'>
  /** A person may create an account without an invitation. */
  selfSignUp: boolean
  /** 'link': the admin copies a link. 'mail': the server mails the invitee. */
  invitationDelivery: 'link' | 'mail'
  /** 'admin-link': local accounts only. 'mail': the person asks for a mail. 'none': unavailable. */
  passwordReset: 'admin-link' | 'mail' | 'none'
  emailVerification: boolean
  organisations: boolean
  /** A one-person server may waive sign-in on its own machine. */
  sameMachineSignIn: boolean
  /** An admin may end every device sign-in of another member. */
  adminSignOutEverywhere: boolean
  /** An admin may end one device sign-in of another member. */
  adminEndDeviceSignIn: boolean
  /** Where a person signs in and manages their account when that is not this server. */
  accountUrl: string | null
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/** An operation the package refuses; `code` says why. */
export class IdentityRefused extends Error {
  constructor(
    readonly code:
      | 'https_required'
      | 'email-taken'
      | 'email-invalid'
      | 'unknown-account'
      | 'password-hash-invalid'
      | 'not-allowed'
      | 'not-built',
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'IdentityRefused'
  }
}

export class MembershipRefused extends Error {
  constructor(
    readonly code:
      | 'admin-required'
      | 'last-admin'
      | 'self'
      | 'unavailable'
      | 'invitation-invalid'
      | 'already-a-member'
      | 'email-mismatch'
      | 'email-unverified'
      | 'not-allowed'
      /** An account that already holds an unexpired support grant here (POD-8549). */
      | 'support-active'
      /** A support grant's length or reason is out of its bounds (POD-8549). */
      | 'support-invalid'
      /** The workspace's plan allows no more seats; {@link MembershipRefused.seats} says how many. */
      | 'plan-limit'
      /** The plan's limit could not be read, so a seat is not given. */
      | 'limits-unavailable',
    message?: string,
    /** For `plan-limit`: the seats the plan allows and the seats taken. */
    readonly seats?: { readonly allowed: number; readonly current: number },
  ) {
    super(message ?? code)
    this.name = 'MembershipRefused'
  }
}
