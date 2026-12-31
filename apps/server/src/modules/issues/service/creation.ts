/** The single stored-row creator, shared by IssueService and background work (POD-8006). */
import { randomUUID } from 'node:crypto'
import { ISSUE_FIELD_DEFAULTS, ISSUE_FRESH_CELLS } from '@podium/commands'
import {
  asIssueId,
  asRepoId,
  asSessionId,
  firstAdminMemberId,
  type IssueId,
  type IssueProjection,
  type MachineId,
  type RepoId,
} from '@podium/model'
import type { IssueRow, SessionStore } from '../../../store'
import { type StoredIssue, toStorage } from '../../../store/issue-storage'
import { normalizeBlankIssueText } from '../blank-text'
import { readIssue } from '../issue-reader'
import { issueRowToProjection } from '../projection'
import { defaultParentBranchFor } from './parent-branch'
import { IssueRefusal } from './refusal'
import { mintIssueSortKey } from './sort-keys'
import { recordIssueTextRevisions } from './text-revisions'
import type { CreateIssueInput, IssueDeps, IssueWriter } from './types'

export interface IssueCreationDeps {
  readonly store: SessionStore
  readonly now?: () => string
  readonly getSettings?: IssueDeps['getSettings']
  readonly readRepo?: IssueDeps['readRepo']
  readonly requireIssueHomeMachine?: IssueDeps['requireIssueHomeMachine']
}

export async function defaultParentBranch(
  deps: IssueCreationDeps,
  repoId: RepoId,
  repoPath: string,
  machineId: MachineId | null | undefined,
): Promise<string> {
  const repoDefault = await deps.store.repos.defaultParentBranchForRepoId(repoId)
  if (repoDefault) return repoDefault
  const settings = await (deps.getSettings?.() ?? deps.store.settings.getSettings())
  const configured = settings.gitWorkflow.defaultParentBranch.trim()
  if (configured) return configured
  const readRepo = deps.readRepo
  if (!readRepo) return 'main'
  // Ask a machine that reported THIS repository at this path: the same path on
  // another machine can be a different repository with a different base. With no
  // such machine there is nobody to ask — routing by path alone could probe that
  // other repository — so the issue takes `main`, and start explains if it lacks it.
  const at = await deps.store.repos.reportingMachineFor(repoId, repoPath, machineId)
  if (!at) return 'main'
  return await defaultParentBranchFor((op, cwd, args) => readRepo(op, cwd, args, at), repoPath)
}

/** The caller handles hierarchy and labels after the fresh row is saved. */
export async function createIssueRow(
  deps: IssueCreationDeps,
  writer: IssueWriter,
  input: CreateIssueInput,
  prepared: { readonly parentId?: IssueId; readonly agentProfileId?: string } = {},
): Promise<{ row: IssueRow; wire: IssueProjection }> {
  const now = deps.now ?? (() => new Date().toISOString())
  // Same gate as `update` below, at the other door an issue can be homed
  // through (`podium issue create --machine`, the new-issue dialog):
  // POD-2700 §2.5 lists issue homing as an enforcement site, and refusing only
  // one of the two entry points is how a guard becomes decorative.
  if (input.machineId != null) await deps.requireIssueHomeMachine?.(input.machineId)
  // Server-minted ids are unique by construction; a client-minted optimistic
  // insert is not. Refuse it before allocating a sequence or touching storage:
  // IssuesRepository upserts by id for ordinary updates, so allowing create to
  // reach that seam would turn an additive command into an overwrite.
  if (input.id && (await readIssue(deps.store.issues, input.id)) !== null) {
    throw new IssueRefusal(`refusing to reuse an existing issue id: ${input.id}`)
  }
  // The #N is allocated off the stable repo_id so all checkouts of one origin share a
  // single sequence (#140): resolve the path to its repo_id here, number it in the write.
  const repoId = await deps.store.repos.resolveIssueRepoId(input.repoPath, input.machineId)
  const ts = now()
  const agentProfileId = prepared.agentProfileId
  // What a new issue holds where the input is silent is DECLARED once
  // (POD-6400, `@podium/commands` `records/issue-fresh.ts`): the creating
  // client app paints the same values before this answers.
  const FIELD = ISSUE_FIELD_DEFAULTS
  const CELL = ISSUE_FRESH_CELLS
  // Built as the IN-MEMORY issue (R1) and encoded ONCE, through the pair that
  // owns the R1 <-> R3 splits (ADR 4 §4.1). Everything absent here is absent by
  // R1's own optionality — the storage nulls are `toStorage`'s to write, and
  // spelling them out again is the restatement this issue deletes.
  const issue: StoredIssue = {
    id: asIssueId(input.id ?? `iss_${randomUUID()}`),
    repoId: asRepoId(repoId),
    seq: 0, // numbered inside the write below
    title: input.title,
    description: { value: input.description ?? FIELD.description },
    ...(input.brief != null ? { brief: input.brief } : {}),
    stage: (input.stage ?? CELL.stage) as StoredIssue['stage'],
    worktreePath: null,
    branch: null,
    parentBranch:
      input.parentBranch ||
      (await defaultParentBranch(deps, repoId, input.repoPath, input.machineId)),
    // The issue stores picks only (POD-6133): an unnamed harness, model or effort
    // stays `auto`, so the profile and then the Settings current at each
    // session start decide it, and a stored harness is always a real pick.
    defaultAgent: input.defaultAgent || CELL.defaultAgent,
    defaultModel: input.defaultModel || CELL.defaultModel,
    defaultEffort: input.defaultEffort || CELL.defaultEffort,
    ...(agentProfileId ? { agentProfileId } : {}),
    ...(input.machineId != null ? { machineId: input.machineId } : {}),
    ...(input.cloudPlace ? { cloudPlace: input.cloudPlace } : {}),
    ...(input.linear?.id != null ? { linearId: input.linear.id } : {}),
    ...(input.linear?.identifier != null ? { linearIdentifier: input.linear.identifier } : {}),
    ...(input.linear?.url != null ? { linearUrl: input.linear.url } : {}),
    blockedByNotes: [...CELL.blockedByNotes],
    priority: input.priority ?? FIELD.priority,
    // NOT AN ID CAST — this site carried an edge-cast marker that POD-362 read and
    // removed: `type`/`stage` are ENUM-ish text, not entity ids, so no brand applies.
    // They stay unvalidated here because the DDL CHECK is the constraint and
    // validating at this seam would turn a create the tracker accepts today into
    // a throw — a decoder/encoder change, and not this issue's.
    type: (input.type || FIELD.type) as StoredIssue['type'],
    // No `assignee`: a new task's assignee is its owner, the creating human
    // (POD-6287). The column is only a legacy display label now.
    // Keyed into the scope it will LAND in: the parent's children when this
    // is a subtask create (parentId is applied after persist via reparent,
    // so the scope is resolved from the input here).
    sortKey: await mintIssueSortKey(
      deps.store,
      writer,
      repoId,
      prepared.parentId ?? null,
      input.ownerUserId ?? (await firstAdminMemberId(deps.store)),
    ),
    needsHuman: CELL.needsHuman,
    createdAt: ts,
    updatedAt: ts,
    archived: FIELD.archived,
    // D-2's renames: the input keeps the wire's names, R1 uses the qualified
    // ones, and the pair maps them back onto the columns.
    intentOrigin: input.origin ?? CELL.intentOrigin,
    audience: input.audience ?? CELL.audience,
    isDraftVessel: input.draft ?? CELL.isDraftVessel,
    // Bare session id (same format as humanQuestionAskedBy / coordinatorSessionId).
    // Absent for operator creates; registry stamps agent creates from actorSessionId.
    ...(input.startedBySession != null
      ? { startedBySession: asSessionId(input.startedBySession) }
      : {}),
  }
  // The one R3-only column is not R1's to hold (see IssueStorageOnly): the repo
  // spelling is the registry's. A fresh issue is unread, untucked and unpinned
  // FOR EVERY USER, which after POD-1076 is expressed by writing no per-user row
  // rather than by three nulls on the shared row.
  // A CREATE IS A DRAFT WITH NO PREDECESSOR [POD-3259]: pinning it to `null`
  // makes `upsertIssue` refuse rather than overwrite if a row with this id
  // somehow already exists by the time the write reaches the database.
  // Only a start plans a worktree (POD-8068); a new issue has no pending timestamp.
  const row: IssueRow = toStorage(issue, {
    repoPath: input.repoPath,
    worktreePendingSince: null,
  })
  // THE OWNER, WHEN THE CALLER DID NOT NAME ONE. It spelled the raw literal
  // `'user:sole'` until A2 — a string this build compiled in, which after the
  // migration names no member, so a row created without an owner would be
  // owned by nobody and visible to nobody. Resolved now, like every other
  // ambient site; a caller that knows whose issue it is still says so.
  row.ownerUserId = input.ownerUserId ?? (await firstAdminMemberId(deps.store))
  row.visibility = input.visibility ?? CELL.visibility
  row.createdByActor = input.createdByActor ?? row.ownerUserId
  row.createdByOnBehalfOf = input.createdByOnBehalfOf ?? row.ownerUserId
  // parentId handled after persist via reparent (edge-maintaining): the row
  // must exist first so wouldCycle/rowOrThrow find it.
  // The first text of each field is its first revision, the creator's (POD-6289).
  normalizeBlankIssueText(row)
  row.updatedAt = now()
  const wire = (
    await writer.commit({
      write: async (scope) => {
        // THE NUMBER IS TAKEN HERE, under the write lock (POD-9620). Read any earlier, a
        // create that commits meanwhile, in this process or another, takes the same one and
        // the unique index refuses this row. A write transaction is the only writer of its
        // workspace (`BEGIN IMMEDIATE` on SQLite, the `sync_feed` row lock on Postgres), so
        // the highest number it reads counts every earlier commit and stays the highest.
        row.seq = await deps.store.issues.nextIssueSeq(repoId)
        await deps.store.issues.upsertIssue(scope, row, { expectedRevision: null })
        await recordIssueTextRevisions(
          deps.store,
          now,
          row,
          { description: '', brief: '' },
          {
            actor: row.createdByActor ?? null,
            onBehalfOf: row.createdByOnBehalfOf ?? null,
            source: 'create',
            restoredFrom: null,
          },
        )
        return issueRowToProjection(row, await deps.store.issues.getIssueLabels(row.id))
      },
    })
  ).result
  try {
    await deps.store.events.appendEvent({
      ts: now(),
      kind: 'issue.created',
      subject: row.id,
      repoPath: (await readIssue(deps.store.issues, row.id))?.repoPath ?? null,
      payload: { seq: row.seq, title: row.title },
    })
  } catch {}
  const creator = row.createdByOnBehalfOf
  if (creator) {
    await writer.commit({
      write: async (scope) => {
        const user = creator
        const current = await deps.store.issues.getIssueUserState(user, row.id)
        if (current?.joinedAt == null)
          await deps.store.issues.setIssueUserState(
            scope,
            user,
            row.id,
            {
              joinedAt: now(),
              joinedVia: row.createdByActor && row.createdByActor !== user ? 'agent' : 'start',
            },
            current ?? null,
          )
        if (row.ownerUserId && row.ownerUserId !== user) {
          const ownerState = await deps.store.issues.getIssueUserState(row.ownerUserId, row.id)
          await deps.store.issues.setIssueUserState(
            scope,
            row.ownerUserId,
            row.id,
            { assignedAt: now(), assignedBy: user },
            ownerState ?? null,
          )
        }
      },
    })
  }
  return { row, wire }
}

/** A system creates an attention item without session, hierarchy or launch work. */
export type SystemIssueInput = Omit<
  CreateIssueInput,
  | 'parentId'
  | 'labels'
  | 'agentProfile'
  | 'startedBySession'
  | 'createdByActor'
  | 'createdByOnBehalfOf'
> & {
  readonly createdByActor: `system:${string}`
  readonly createdByOnBehalfOf: null
}

/** Data-only creation; the same row creator that IssueService's CRUD uses. */
export function issueCreator(store: SessionStore) {
  return {
    create: async (writer: IssueWriter, input: SystemIssueInput): Promise<IssueProjection> => {
      return (await createIssueRow({ store }, writer, input)).wire
    },
  }
}
