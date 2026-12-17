/**
 * THE IMPORT GRANT, AS THE SERVER SEES IT (POD-9040). The hosted edition issues a one-time import
 * grant on its account page and keeps it (hashed) with the import's state in its own database;
 * the server asks it through this port ({@link PodiumPlugin.workspaceImports}) on every import
 * route and from the import job. The server keeps no grant and no import state of its own beyond
 * the spool (`spool.ts`) and the workspace's own rows.
 *
 * Every transition is the edition's, decided in its own database: a grant moves
 * `waiting` → `receiving` (a package bound at begin) → `importing` (finish asked) → `finished`;
 * `importing` → `failed` (finish may be asked again); anything but `finished` → `aborting`
 * (the source's abort, the owner's revoke, an expiry), and `aborted` removes the grant and the
 * workspace's platform rows. The edition never sees the grant's text after issuing it: the
 * server hands it the SHA-256.
 */

/** Where an import stands. */
export type ImportGrantState =
  | 'waiting'
  | 'receiving'
  | 'importing'
  | 'finished'
  | 'failed'
  | 'aborting'

export interface ImportGrant {
  readonly grantId: string
  /** The hosted workspace the grant creates (`ws_…`). */
  readonly workspaceId: string
  readonly slug: string
  /** The account that asked for the grant: the workspace's owner once it opens. */
  readonly accountId: string
  /** Epoch ms after which a grant not yet importing is refused and aborted. */
  readonly expiresAt: number
  readonly state: ImportGrantState
  /** The bound package's manifest digest, from begin on. */
  readonly packageDigest: string | null
  /** The source member who moves, from finish on. */
  readonly moverMemberId: string | null
}

/** A member row of the imported workspace, as the platform maps it. */
export interface ImportedMember {
  readonly memberId: string
  readonly displayName: string
  readonly email: string | null
  readonly role: 'admin' | 'member'
  readonly state: 'active' | 'disabled' | 'removed'
}

/** The package, as begin binds it to the grant. */
export interface BoundPackage {
  readonly digest: string
  readonly bytes: number
  readonly parts: number
  readonly figures: { readonly members: number; readonly machines: number }
}

/** A refusal the account page shows in words. */
export interface ImportFailure {
  readonly code: string
  readonly message: string
}

export interface ImportProgressReport {
  readonly part: number
  readonly parts: number
  readonly rows: number
}

/** The edition's side of an import (the hosted platform; a memory one in tests). */
export interface WorkspaceImportGrants {
  /** The grant whose text hashes to `tokenHash` (SHA-256, hex), whatever its state. */
  byToken(tokenHash: string): Promise<ImportGrant | undefined>
  byId(grantId: string): Promise<ImportGrant | undefined>
  /**
   * Bind the package at begin: `waiting` → `receiving`, or the same package again. `other` when
   * another package is bound; `closed` when the grant may take no package (finished, aborting).
   */
  bindPackage(grantId: string, pkg: BoundPackage): Promise<'bound' | 'other' | 'closed'>
  /** A begin refused for a reason the owner can act on (a plan limit, a schema level). */
  refused(grantId: string, failure: ImportFailure): Promise<void>
  /** `receiving` or `failed` → `importing` with the mover; `closed` from any other state. */
  requestFinish(grantId: string, moverMemberId: string): Promise<'importing' | 'closed'>
  /** Anything but `finished` → `aborting`. */
  requestAbort(grantId: string): Promise<'aborting' | 'finished'>
  /** The import job's progress, for the account page and the operator. Best effort. */
  progress(grantId: string, report: ImportProgressReport): Promise<void>
  /**
   * The rows are in and checked; the workspace is about to open: from here no abort, revoke or
   * expiry applies, and `requestAbort` answers `finished`. `aborting` when one came first: the
   * caller removes the import instead. Idempotent.
   */
  open(grantId: string): Promise<'open' | 'aborting'>
  /** `importing` → `failed`, with the reason. */
  failed(grantId: string, failure: ImportFailure): Promise<void>
  /**
   * The rows are in and the workspace is open on the pools: bind the owner to the mover, invite
   * the other members by e-mail bound to their member ids, open the workspace in the platform.
   * Called only after {@link open}. Idempotent: a repeat skips what is done.
   */
  finished(
    grantId: string,
    outcome: { readonly moverMemberId: string; readonly members: readonly ImportedMember[] },
  ): Promise<void>
  /** The pools hold nothing of the import any more: remove the grant and the platform's rows. */
  aborted(grantId: string): Promise<void>
}

/** The plugin that answers for import grants, if any (the hosted edition's). */
export function importGrantsOf(
  plugins: readonly { readonly workspaceImports?: WorkspaceImportGrants }[] | undefined,
): WorkspaceImportGrants | undefined {
  return plugins?.find((plugin) => plugin.workspaceImports !== undefined)?.workspaceImports
}

/** A grant the routes refuse, and with what. */
export type GrantRefusal = 'grant-invalid' | 'grant-expired' | 'grant-revoked' | 'grant-used'

/**
 * Whether `grant` may still be used for a route that sends or changes something. A status read
 * of an import that is `importing` or `failed` is answered after the expiry too: the source
 * waits for the job it started.
 */
export function grantRefusal(
  grant: ImportGrant | undefined,
  now: number,
  route: 'change' | 'status',
): GrantRefusal | undefined {
  if (grant === undefined) return 'grant-invalid'
  if (grant.state === 'finished') return 'grant-used'
  if (grant.state === 'aborting') return 'grant-revoked'
  if (route === 'status' && (grant.state === 'importing' || grant.state === 'failed')) return
  if (grant.state === 'importing') return
  if (now >= grant.expiresAt) return 'grant-expired'
  return undefined
}

/** A grant's state in memory, for tests and the server's own test harnesses. */
export class MemoryImportGrants implements WorkspaceImportGrants {
  readonly grants = new Map<
    string,
    {
      -readonly [K in keyof ImportGrant]: ImportGrant[K]
    } & {
      tokenHash: string
      failure?: ImportFailure
      progress?: ImportProgressReport
      members?: readonly ImportedMember[]
      pkg?: BoundPackage
      opened?: boolean
    }
  >()
  readonly calls: string[] = []

  add(grant: ImportGrant & { tokenHash: string }): void {
    this.grants.set(grant.grantId, { ...grant })
  }

  private view(id: string): ImportGrant | undefined {
    const row = this.grants.get(id)
    if (row === undefined) return undefined
    const {
      tokenHash: _,
      failure: __,
      progress: ___,
      members: ____,
      pkg: _____,
      opened: ______,
      ...grant
    } = row
    return { ...grant }
  }

  async byToken(tokenHash: string) {
    for (const [id, row] of this.grants) if (row.tokenHash === tokenHash) return this.view(id)
    return undefined
  }

  async byId(grantId: string) {
    return this.view(grantId)
  }

  async bindPackage(grantId: string, pkg: BoundPackage) {
    this.calls.push(`bind ${grantId}`)
    const row = this.grants.get(grantId)
    if (row === undefined || row.state === 'finished' || row.state === 'aborting') return 'closed'
    if (row.packageDigest !== null && row.packageDigest !== pkg.digest) return 'other'
    row.packageDigest = pkg.digest
    row.pkg = pkg
    if (row.state === 'waiting') row.state = 'receiving'
    delete row.failure
    return 'bound'
  }

  async refused(grantId: string, failure: ImportFailure) {
    const row = this.grants.get(grantId)
    if (row !== undefined) row.failure = failure
  }

  async requestFinish(grantId: string, moverMemberId: string) {
    const row = this.grants.get(grantId)
    if (row === undefined) return 'closed'
    if (row.state === 'importing' && row.moverMemberId === moverMemberId) return 'importing'
    if (row.state !== 'receiving' && row.state !== 'failed') return 'closed'
    row.state = 'importing'
    row.moverMemberId = moverMemberId
    delete row.failure
    return 'importing'
  }

  async requestAbort(grantId: string) {
    const row = this.grants.get(grantId)
    if (row === undefined) return 'aborting'
    if (row.state === 'finished' || row.opened) return 'finished'
    row.state = 'aborting'
    return 'aborting'
  }

  async open(grantId: string) {
    this.calls.push(`open ${grantId}`)
    const row = this.grants.get(grantId)
    if (row === undefined || row.state === 'aborting') return 'aborting'
    row.opened = true
    return 'open'
  }

  async progress(grantId: string, report: ImportProgressReport) {
    const row = this.grants.get(grantId)
    if (row !== undefined) row.progress = report
  }

  async failed(grantId: string, failure: ImportFailure) {
    const row = this.grants.get(grantId)
    if (row === undefined || row.state !== 'importing') return
    row.state = 'failed'
    row.failure = failure
  }

  async finished(
    grantId: string,
    outcome: { moverMemberId: string; members: readonly ImportedMember[] },
  ) {
    this.calls.push(`finished ${grantId}`)
    const row = this.grants.get(grantId)
    if (row === undefined || !row.opened) throw new Error('finished before open')
    row.state = 'finished'
    row.members = outcome.members
  }

  async aborted(grantId: string) {
    this.calls.push(`aborted ${grantId}`)
    this.grants.delete(grantId)
  }
}
