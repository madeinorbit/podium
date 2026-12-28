/**
 * THE `session.launch` KIND'S REQUEST HALF (POD-6398; rows only since POD-8161): its input,
 * who may ask for it and what it admits, decided from rows in any process. The run half is
 * `session-launch-effect.ts`, registered only in the machine process.
 *
 *  - TARGET: a NEW session id, or one this caller may already command (a create that names a
 *    session that exists does nothing). The creator always sees their own record on the feed;
 *    nobody else can learn its id.
 *  - ADMIT: a resume names its agent and its conversation; an agent's spawn is created only by
 *    `mail.spawnAgent`'s own write; an explicit machine requires `use` now, by the stored
 *    machines and grants. Whether the machine is online is not asked: the start waits for it.
 *  - NO DEADLINE (POD-7758): a launch waits for its machine, however long.
 */

import { draftIssueArtifactInput, sessionCommandPlaneInputs } from '@podium/commands'
import {
  CLOUD_PLACE,
  CredentialIdField,
  MachineIdField,
  NewSessionId,
  RepoIdField,
  type SessionId,
} from '@podium/model'
import { IssueWorkFolderPlan, IssueWorktreeWrite } from '@podium/protocol/daemon'
import { z } from 'zod'
import { checkMachineUse, machineAccessMessage } from '../../machine-access'
import { defineEffectKind } from '../effects/kinds'
import { NO_TARGET } from '../sync-write/registry'
import { rowSessionTarget, storedMachineOwnership } from './session-gate-rows'

export const SESSION_LAUNCH_KIND = 'session.launch'

/** The repository row a start's code comes from. */
const LaunchSourceRepo = z
  .object({
    machineId: MachineIdField,
    path: z.string().min(1).max(4096),
    originUrl: z.string().max(4096).nullable(),
    repoId: RepoIdField.nullable(),
    prefix: z.string().max(4096).nullable(),
    checkoutBranch: z.string().min(1).max(4096).optional(),
  })
  .strict()

/**
 * THE ISSUE'S PART OF A LAUNCH (POD-8400): the issue workflow already placed the session and
 * vetted its selection, so the run takes these as they are. `StartTransfer` and the work-folder
 * types are the ones `SessionStart.create` takes.
 */
const IssueSessionLaunch = z
  .object({
    /** The model and effort the issue resolved, a deliberate `auto` included. */
    launchSelection: z
      .object({
        model: z.string().min(1).max(4096),
        effort: z.string().min(1).max(4096),
        forced: z.boolean(),
      })
      .strict(),
    /** The issue's planned worktree: the run's first step makes it (POD-8068). */
    workFolder: IssueWorkFolderPlan.optional(),
    /** What the issue's start wrote, for the run's end (POD-8068). */
    issueWorktree: IssueWorktreeWrite.optional(),
    /** The repository is cloned onto the machine first, from its origin (POD-9344). */
    clone: z
      .object({ sourceRepo: LaunchSourceRepo, cwdSuffix: z.array(z.string().max(4096)).max(256) })
      .strict()
      .optional(),
    /** The issue's branch comes from another machine first (POD-8071). */
    transfer: z
      .object({
        sourceRepo: LaunchSourceRepo,
        commit: z.string().min(1).max(4096),
        candidates: z.array(z.string().max(4096)).max(4096),
        targetRepoPath: z.string().min(1).max(4096).optional(),
        startByMs: z.number().optional(),
        sourceMember: z.string().min(1).max(256).optional(),
      })
      .strict()
      .optional(),
    /** The session works on this branch of its own (POD-9345). */
    ownBranch: z.string().min(1).max(1024).optional(),
  })
  .strict()

/**
 * The launch input: `sessions.create`'s own schema, without the id (the
 * record's target), the route's dedup key, and the legacy browser bytes, which
 * never go into a stored record ({@link SessionLaunchInput}'s
 * `draftArtifactUploads` holds them instead).
 */
export const SessionLaunchInput = sessionCommandPlaneInputs.create
  .omit({
    sessionId: true,
    mutationId: true,
    draftArtifacts: true,
  })
  .extend({
    /**
     * LEGACY(remove-after: 2027-01): a pre-chat-upload web client's browser
     * bytes for its new draft task (`draftArtifacts`, POD-2148). The old route
     * holds each file in the pending-upload store and the record names only
     * the held id beside the browser's own artifact id; the run attaches them to
     * the draft (POD-6601). Removing it drops those clients' new-task files
     * until they reload.
     */
    draftArtifactUploads: z
      .array(
        z
          .object({
            id: draftIssueArtifactInput.shape.id,
            uploadId: z.string().max(36).uuid(),
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .optional(),
    /**
     * A RESUME (POD-6416): the durable conversation to reattach, as
     * `sessions.resume` names it. The run reuses the row that holds it
     * (resurrecting a parked one) or spawns a fresh session under the record's
     * target. With it, `agentKind` and `conversationId` are required
     * ({@link resumeInputOf}).
     */
    resume: sessionCommandPlaneInputs.resume.shape.resume.optional(),
    conversationId: sessionCommandPlaneInputs.resume.shape.conversationId.optional(),
    /**
     * A WAKE WITH A SELECTION (POD-6415): a chat send naming --model/--effort for
     * a parked session. With a resume, the parked row it lands on is woken with
     * these choices; a live row refuses them. The send that asked checked them.
     */
    wake: z
      .object({
        model: z.string().min(1).max(4096).optional(),
        effort: z.string().min(1).max(4096).optional(),
        forceUnknownModel: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /**
     * AN AGENT'S SPAWN (POD-6525): `podium agent spawn`, whose write decided
     * everything a start decides (the issue, its folder, the harness, the
     * machine, the budget) and checked it. The run starts the child as the
     * spawn always did, under the spawning session and the issue's owner.
     */
    spawnAgent: z
      .object({
        /** The session's owner: the issue's, else the spawner's human. */
        ownerUserId: z.string().min(1).max(4096),
        /** The spawner (`session:<id>`, `user`, `agent`): the child's parent. */
        spawnedBy: z.string().min(1).max(4096),
        /** The curated name the spawner gave it (`--title`). */
        name: z.string().min(1).max(4096).optional(),
        workflowRunId: z.string().max(4096).optional(),
        workflowStepId: z.string().max(4096).optional(),
        agentProfileId: z.string().max(4096).optional(),
        /** The credential the spawn named, resolved by its write (`null`: none). */
        credentialId: CredentialIdField.nullable().optional(),
        /** Born a Concertmaster (POD-7720): a Concertmaster's teammate. */
        concertmaster: z.literal(true).optional(),
        /**
         * A WAKE'S SPAWN (POD-8388): the message to a parked agent with no conversation to resume
         * that spawned this one in its place. It is handed to this session when the record is
         * created; the start queues it as the session's first turn in its own commit.
         */
        wakeMessageId: z.string().min(1).max(4096).optional(),
        /**
         * AN ISSUE'S SESSION (POD-8400): what the issue's start or add-session decided and wrote
         * in its own transaction with this record. The run starts the session with it; a launch
         * that ends failed or cancelled puts the issue's worktree columns back.
         */
        issueSession: IssueSessionLaunch.optional(),
      })
      .strict()
      .optional(),
  })
export type SessionLaunchInput = z.infer<typeof SessionLaunchInput>

/** A resume launch's input as `sessions.resume` takes it; undefined when it is not one. */
export function resumeInputOf(input: SessionLaunchInput) {
  if (input.resume === undefined) return undefined
  return sessionCommandPlaneInputs.resume.safeParse({
    agentKind: input.agentKind,
    cwd: input.cwd,
    resume: input.resume,
    conversationId: input.conversationId,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
  })
}

export const sessionLaunchKind = defineEffectKind<SessionLaunchInput>({
  kind: SESSION_LAUNCH_KIND,
  // Its parsed form is the input type; zod's input form differs only by the branded ids it
  // brands while parsing.
  input: SessionLaunchInput as unknown as z.ZodType<SessionLaunchInput>,
  deadlineMs: null,
  // A start waits for the machine it names; one that names none, for any (POD-8365).
  machine: (input) => (input.machineId === CLOUD_PLACE ? undefined : input.machineId),
  // A pending wake never reaches the executor. Its cancellation and the message's end
  // therefore belong to the request's transaction, including on an API-only process.
  cancel: async (sync, record, ctx) => {
    const input = SessionLaunchInput.safeParse(record.input)
    const messageId = input.success ? input.data.spawnAgent?.wakeMessageId : undefined
    if (messageId === undefined) return undefined
    const answer = await sync.ledger.commit({
      write: async (scope) => {
        const cancelled = await ctx.store.effects.requestCancel(scope, record.id, Date.now())
        if (cancelled?.status === 'cancelled') {
          await ctx.services.messages.onWakeSpawnFailed(
            messageId,
            record.target.id as SessionId,
            'its start was cancelled',
            sync.ledger,
          )
        }
        return cancelled
      },
    })
    return answer.result
  },
  target: async (target, principal, ctx) => {
    if (principal.kind === 'system' || target.kind !== 'session') return undefined
    if (!NewSessionId.safeParse(target.id).success) return undefined
    if ((await ctx.store.sessions.getSession(target.id as SessionId)) === undefined) {
      return NO_TARGET
    }
    try {
      return (await rowSessionTarget(ctx.store, principal, target.id as SessionId, 'sessions.stop'))
        ?.sessionId === target.id
        ? NO_TARGET
        : undefined
    } catch {
      return undefined
    }
  },
  admit: async (input, _target, principal, ctx) => {
    if (input.spawnAgent !== undefined) {
      return { kind: 'invalid', message: 'an agent spawn is started with `podium agent spawn`' }
    }
    if (resumeInputOf(input)?.success === false) {
      return { kind: 'invalid', message: 'a resume names its agent and its conversation' }
    }
    // The cloud: the sandbox is the writer's own, found or made by the run (POD-9344).
    if (input.machineId === undefined || input.machineId === CLOUD_PLACE) return undefined
    const ownership = await storedMachineOwnership(ctx.store)
    const failure = checkMachineUse(principal, input.machineId, ownership)
    if (failure === undefined) return undefined
    return {
      kind: failure === 'absent' ? 'target-not-found' : 'unauthorized',
      message: machineAccessMessage(
        failure,
        input.machineId,
        ownership.rowFor(input.machineId)?.name,
      ),
    }
  },
})
