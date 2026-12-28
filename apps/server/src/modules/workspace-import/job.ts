/**
 * THE IMPORT JOB (POD-9040; docs/design/hosted-workspace-import.md): `workspace-import.run`, on
 * the background worker, one row per imported workspace (an INSTALL-level row keyed by the
 * workspace's id: the workspace has no rows here until the importer begins it, and none again
 * after an abort). The finish and abort routes schedule it; the platform schedules it for a
 * revoke or an expired grant. Each run reads the grant and does what its state asks, so a repeat
 * or a crash anywhere resumes from the data:
 *
 *   importing  the importer reads the spool (`spool.ts`) into this database and the workspace's
 *              object storage, resumable at any part (its progress row). Once every part is in,
 *              before the workspace opens: the mover must be an active member of the package,
 *              the active members and live machines must fit the plan, and the platform must
 *              `open` the grant (from then on nothing aborts it). Then the importer verifies and
 *              lifts `importing`, the platform maps the members (`finished`), and the spool goes.
 *              A refusal the owner can act on marks the grant `failed` with its reason.
 *   aborting   everything the import wrote goes (`abortImport`: rows, files, feed, then every
 *              object left under the workspace's prefix, the spool included), then the platform
 *              removes its rows (`aborted`).
 *   finished   only the spool is removed, if a crash left it.
 *   no grant   the platform already removed it: whatever the pools still hold goes.
 *
 * The rows are written with the hosted defaults (`HOSTED_RESETS`): a member keeps no login id and
 * no membership version of the source (the platform binds hosted accounts, and its membership
 * changes write them onto the rows), a machine no link of the source and no server
 * role. Every machine keeps its id and credential, so its daemon connects with only its address and workspace
 * changed; the hosted hello answers it under the hosted update rules from the first frame.
 *
 * A secret never reaches the row: the payload is the workspace and grant ids. The vault key is
 * opened from the spool's seal in this run and handed to the importer, never written in the clear.
 */
import type { BlobStorage } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { z } from 'zod'
import { resolvePlanLimits } from '../../plan-limits'
import type { PodiumPlugin, WorkspaceLimits } from '../../plugins'
import type { StoreDatabase } from '../../store'
import { isPgInterruption } from '../../store/executor/pg-driver'
import { WorkspaceImportStatements } from '../../store/workspace-import'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import type { Carried } from '../workspace-package/format'
import { WorkspacePackageRefusal } from '../workspace-package/format'
import {
  abortImport,
  type ColumnResets,
  importPackage,
  readManifest,
} from '../workspace-package/importer'
import { removeFiles } from '../workspace-package/remove-files'
import {
  type ImportedMember,
  type ImportFailure,
  importGrantsOf,
  type WorkspaceImportGrants,
} from './grants'
import { WORKSPACE_IMPORT } from './refs'
import { ImportRefusal, openSealedVaultKey, VaultKeyBody } from './service'
import { ImportSpool } from './spool'
import { TranscriptStage } from './transcripts'
import { moveUpdateKeyRefusal } from './update-key'

const log = createLogger('server:workspace-import')

export { WORKSPACE_IMPORT }

/** Columns the hosted import writes in place of the source's (see the module comment). */
export const HOSTED_RESETS: ColumnResets = {
  // The version is the source's count of membership changes. Kept, it hid the platform's own
  // changes up to that number, the one that binds the mover's account first (POD-9311).
  users: { account_id: null, membership_version: 0 },
  machines: {
    presence_source: null,
    service_assignment_json: withoutServer,
    availability_json: unlinked,
  },
}

/**
 * No machine of a hosted workspace runs its server. The source's own machine did, and an
 * assignment that still said so would have it start its retired server again (POD-9207).
 */
function withoutServer(assignment: Carried): Carried {
  return typeof assignment === 'string' ? withFields(assignment, { server: false }) : assignment
}

/**
 * Which links the source held. A machine connects here itself; one that does not follow would
 * read as online for good, since only the end of a link of this server clears it.
 */
function unlinked(availability: Carried): Carried {
  return typeof availability === 'string'
    ? withFields(availability, { server: false, daemon: false, supervisor: false })
    : availability
}

const withFields = (json: string, fields: Readonly<Record<string, boolean>>): string =>
  JSON.stringify({ ...(JSON.parse(json) as object), ...fields })

/** What an import run reaches outside the database. */
export interface WorkspaceImportParts {
  readonly grants: WorkspaceImportGrants
  readonly files: BlobStorage
  readonly limits: (workspaceId: WorkspaceId) => Promise<WorkspaceLimits | null>
}

/** Live process parts only, by database, as the purge holds its plugins. */
const parts = new WeakMap<StoreDatabase, WorkspaceImportParts>()

/** Give the import job its parts in a process that runs lane `worker`. */
export function bindWorkspaceImport(database: StoreDatabase, given: WorkspaceImportParts): void {
  parts.set(database, given)
}

/**
 * Bind the import job in a process that runs lane `worker`, when a plugin answers for grants
 * (the hosted edition); a process without one never schedules the kind.
 */
export function bindWorkspaceImportOf(
  database: StoreDatabase,
  plugins: readonly PodiumPlugin[] | undefined,
  files: BlobStorage,
): void {
  const grants = importGrantsOf(plugins)
  if (grants === undefined) return
  bindWorkspaceImport(database, {
    grants,
    files,
    limits: async (id) => await resolvePlanLimits(plugins, id),
  })
}

function importParts(database: StoreDatabase): WorkspaceImportParts {
  const found = parts.get(database)
  if (!found) throw new Error('workspace-import.run requires its grants (bindWorkspaceImport)')
  return found
}

/** A stop before the workspace opens, with the reason the grant shows. */
class StopBeforeOpen extends Error {
  constructor(readonly outcome: { failed: ImportFailure } | { aborting: true }) {
    super('the import stopped before the workspace opened')
  }
}

const roleOf = (role: string): 'admin' | 'member' => (role === 'admin' ? 'admin' : 'member')

export function importedMembers(
  rows: Awaited<ReturnType<WorkspaceImportStatements['members']>>,
): ImportedMember[] {
  return rows.map((row) => ({
    memberId: row.id,
    displayName: row.displayName,
    email: row.email,
    role: roleOf(row.role),
    state: row.removedAt !== null ? 'removed' : row.disabledAt !== null ? 'disabled' : 'active',
  }))
}

/** Everything the import wrote, files and spool included. Each step is safe to repeat. */
async function removeImport(database: StoreDatabase, workspaceId: WorkspaceId, files: BlobStorage) {
  const store = files.forWorkspace(workspaceId)
  await abortImport({ database, workspaceId, files: store, by: 'workspace-import' })
  // An import the pools never began has only its spool; abortImport lists nothing of it then.
  await removeFiles(store)
  await store.abortUnfinishedUploads?.()
}

/** Drizzle may wrap the driver's integrity constraint violation. Never expose row values. */
function constraintViolation(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (!('code' in cause) || typeof cause.code !== 'string') continue
    if (/^23[A-Z0-9]{3}$/.test(cause.code) || /^SQLITE_CONSTRAINT(?:_|$)/.test(cause.code))
      return true
  }
  return false
}

export async function runWorkspaceImport(
  ctx: JobRunContext<z.infer<typeof WORKSPACE_IMPORT.payload>>,
): Promise<JobOutcome | undefined> {
  if (ctx.workspaceId !== undefined) throw new Error('workspace-import.run is an install job')
  if (ctx.payload.workspaceId !== ctx.key) {
    throw new Error('workspace-import.run is keyed by the workspace it imports')
  }
  const { grants, files, limits } = importParts(ctx.database)
  const workspaceId = ctx.payload.workspaceId as WorkspaceId
  const grantId = ctx.payload.grantId
  const store = files.forWorkspace(workspaceId)
  const spool = new ImportSpool(store)
  const grant = await grants.byId(grantId)

  if (grant === undefined) {
    // The platform removed the grant: nothing of the import stays.
    const state = await ctx.database.workspaceLifecycle.stateOf(workspaceId)
    if (!state.exists || state.suspensions.some((s) => s.kind === 'importing')) {
      await removeImport(ctx.database, workspaceId, files)
    }
    return 'done'
  }
  if (grant.workspaceId !== workspaceId) throw new Error('the grant names another workspace')
  if (grant.state === 'aborting') {
    await removeImport(ctx.database, workspaceId, files)
    await grants.aborted(grantId)
    log.info('workspace import aborted', { workspaceId, grantId })
    return 'done'
  }
  if (grant.state === 'finished') {
    await spool.remove()
    return 'done'
  }
  if (grant.state !== 'importing' || grant.moverMemberId === null) return 'done'
  const mover = grant.moverMemberId

  const lifecycle = ctx.database.workspaceLifecycle
  const before = await lifecycle.stateOf(workspaceId)
  const opened = before.exists && !before.suspensions.some((s) => s.kind === 'importing')
  if (!opened) {
    let vaultKey: Buffer | null = null
    let applyingParts = true
    try {
      const manifestBytes = await spool.readManifest()
      if (manifestBytes === undefined) throw new Error('the import spool has no manifest')
      const memory = { readManifest: async () => manifestBytes, readPart: async () => undefined }
      const { manifest, digest } = await readManifest(memory)
      if (digest !== grant.packageDigest) {
        throw new WorkspacePackageRefusal(
          'another-package',
          'The manifest does not match the package bound to this grant.',
        )
      }
      // The rotation's signature once more, where the workspace is about to be written: the
      // current key was checked by begin and finish, a later rotation of it is served after it.
      const rotation = manifest.updateKey?.rotation
      if (rotation) {
        const refusal = moveUpdateKeyRefusal(manifest, rotation.to)
        if (refusal !== null) throw new ImportRefusal(409, refusal.code, refusal.message)
      }
      if (manifest.vaultCheck !== null) {
        const sealed = await spool.readSealedVaultKey()
        if (sealed === undefined) throw new Error('the import spool has no vault key')
        vaultKey = await openSealedVaultKey(
          ctx.database,
          grant,
          spool,
          digest,
          VaultKeyBody.parse(JSON.parse(new TextDecoder().decode(sealed))),
        )
      }
      ctx.signal.throwIfAborted()
      // Check presence from one paginated listing for this run, instead of a serial
      // HEAD per part. The importer still reads and verifies each part as it applies it.
      if (manifest.transcripts) await new TranscriptStage(store).bind(manifest.transcripts)
      const held = await spool.heldParts(manifest.parts.length)
      ctx.signal.throwIfAborted()
      await importPackage({
        database: ctx.database,
        reader: {
          readManifest: async () => manifestBytes,
          hasPart: async (index) => held.has(index),
          readPart: (index) => spool.readPart(index),
        },
        files: store,
        vaultKey,
        workspaceId,
        accounts: () => null,
        resetColumns: HOSTED_RESETS,
        check: 'sizes',
        ...(manifest.transcripts ? { verifiedTranscripts: manifest.transcripts.sha256 } : {}),
        by: 'workspace-import',
        progress: (progress) => {
          if (progress.phase !== 'parts') return
          void grants
            .progress(grantId, { part: progress.part, parts: progress.parts, rows: progress.rows })
            .catch(() => undefined)
          if (ctx.signal.aborted) throw ctx.signal.reason
        },
        beforeFinish: async () => {
          // A constraint in the platform or finalization may follow an irrevocable open.
          applyingParts = false
          await checkBeforeOpen(ctx.database, workspaceId, grantId, mover)
        },
      })
    } catch (error) {
      if (error instanceof StopBeforeOpen) {
        if ('aborting' in error.outcome) {
          await removeImport(ctx.database, workspaceId, files)
          await grants.aborted(grantId)
          return 'done'
        }
        await grants.failed(grantId, error.outcome.failed)
        log.warn('workspace import failed', {
          workspaceId,
          grantId,
          code: error.outcome.failed.code,
        })
        return 'done'
      }
      let failure: ImportFailure
      if (error instanceof WorkspacePackageRefusal || error instanceof ImportRefusal) {
        failure = { code: error.code, message: error.message }
      } else if (applyingParts && constraintViolation(error)) {
        failure = {
          code: 'constraint-violation',
          message: 'A row in the workspace package violates a database constraint.',
        }
      } else {
        throw error
      }
      await grants.failed(grantId, failure)
      log.warn('workspace import refused', { workspaceId, grantId, code: failure.code })
      return 'done'
    } finally {
      vaultKey?.fill(0)
    }
  }

  // THE WORKSPACE IS OPEN on the pools: the platform maps its members and opens it there.
  const members = await ctx.database.readWorkspaceConsistently(
    workspaceId,
    async (queries) => await new WorkspaceImportStatements(queries.db).members(),
  )
  await grants.finished(grantId, { moverMemberId: mover, members: importedMembers(members) })
  await spool.remove()
  log.info('workspace import finished', { workspaceId, grantId, members: members.length })
  return 'done'

  /** Before the workspace opens: the mover, the plan, and the platform's last word. */
  async function checkBeforeOpen(
    database: StoreDatabase,
    id: WorkspaceId,
    grant: string,
    moverId: string,
  ): Promise<void> {
    const { rows, machines } = await database.readWorkspaceConsistently(id, async (queries) => {
      const statements = new WorkspaceImportStatements(queries.db)
      return { rows: await statements.members(), machines: await statements.liveMachines() }
    })
    const all = importedMembers(rows)
    const moverRow = all.find((member) => member.memberId === moverId)
    if (moverRow === undefined || moverRow.state !== 'active') {
      throw new StopBeforeOpen({
        failed: {
          code: 'mover-unknown',
          message: `The member who moves (${moverId}) is not an active member of the workspace. Finish again naming an active member.`,
        },
      })
    }
    const active = all.filter((member) => member.state === 'active').length
    const plan = await limits(id)
    for (const [noun, has, allows] of [
      ['members', active, plan?.members],
      ['machines', machines, plan?.machines],
    ] as const) {
      if (allows === undefined || has <= allows) continue
      throw new StopBeforeOpen({
        failed: {
          code: 'plan-limit',
          message: `The workspace has ${has} ${noun}; the plan allows ${allows}. Upgrade the plan, then finish again.`,
        },
      })
    }
    if ((await grants.open(grant)) === 'aborting') throw new StopBeforeOpen({ aborting: true })
  }
}

export function defineWorkspaceImportJobs(registry: JobKinds): void {
  registry.define({
    ...WORKSPACE_IMPORT,
    // One run does the whole import, resumable at any part; the hold is renewed while it runs.
    maxItems: 1,
    held: true,
    // If Postgres stays down through rescheduling, another worker can reclaim within a minute.
    holdMs: 30_000,
    runsWhileSuspended: true,
    retry: { limit: 30, baseMs: 30_000, maxMs: 30 * 60_000 },
    async run(ctx) {
      try {
        return await runWorkspaceImport(ctx)
      } catch (error) {
        if (!isPgInterruption(error)) throw error
        // The source is frozen. Resume from committed progress without spending an attempt.
        log.warn('workspace import interrupted, retrying', { workspaceId: ctx.key })
        return { again: { delayMs: 5_000 } }
      }
    },
  })
}

defineWorkspaceImportJobs(jobKinds)
