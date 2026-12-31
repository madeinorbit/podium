/**
 * STARTING A SESSION IS AN EFFECT RECORD (POD-6398, ADR 12 D5 E2; coordinator
 * decision on POD-6241).
 *
 * A new session cannot be written before it is placed: its `cwd` on the target
 * machine (which may need a clone), the machine an implicit placement picks,
 * and the draft task it joins are decided by a placement that talks to the
 * daemon. So a start is a one-off action on a machine: an effect record of kind
 * `session.launch`, created through `effects.create` with an id minted on the
 * device, whose TARGET is the session id the device also minted. Every device
 * sees it pending ("Starting…", also while the machine is offline), running,
 * and how it ended; the session row is born under that id when it succeeds.
 *
 *  - READY when its machine has a daemon attached to this (the machine) process,
 *    or any machine does when it names none: the start's placement asks the
 *    daemon. Not ready leaves it pending; the machine's attach pokes it and the
 *    sweep retries. It has NO deadline (POD-7758). The request never asks
 *    whether a machine is online (POD-8161): it writes the record, which waits.
 *  - RUN: once per id. A session row already under the target id means an
 *    earlier run got as far as the start (the row is written together with its
 *    run command, POD-7758), so it succeeds without starting anything. Otherwise
 *    the writer is checked again, NOW: an active account, its current role, and
 *    machine `use` on an explicit placement (narrowed by the writing agent's
 *    delegation). Then `sessions.create`'s own code runs under that principal
 *    and that id. Credentials are resolved there, never stored.
 *  - RECOVER: a row under the id is `succeeded`; none means nothing was
 *    spawned, so it is safely `failed` ("interrupted").
 *  - PUBLISH: the feed carries where it starts (agent, folder, machine, issue,
 *    model, its draft task's place), never the first prompt or the attachments.
 *  - THE OLD ROUTE: `sessions.create` creates the record through `sync.submit`
 *    as its caller and answers at once with it (`launch-submit.ts`, POD-8365):
 *    any process may serve it, and none waits on the machine.
 *
 * The request half (input, target, admit) is `session-launch-kind.ts`; this
 * executor is registered only by the machine process (`live/effect-executors.ts`).
 */

import { createHash } from 'node:crypto'
import { type DraftIssueArtifactInput, sessionCommandPlaneInputs } from '@podium/commands'
import {
  asMachineId,
  asUserId,
  CLOUD_PLACE,
  credentialRefusalCode,
  type IssueId,
  isMachinePathWithinRoot,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { ApiServices } from '../../api-services'
import { isClientRefusal } from '../../client-error-diagnostics'
import { connectionOfActor, userCommandPrincipal } from '../../command-principal'
import type { LiveServices, MachineServices } from '../../live/live-services'
import { sessionCommandCtx } from '../../live/session-command-ctx'
import { checkMachineUse, ownershipSnapshotFromMachines } from '../../machine-access'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { UsersRepository } from '../../store/users'
import { codeSourceOf, type OwnCheckout, planOwnCheckout } from '../cloud/own-checkout'
import type { PreparedSandbox } from '../cloud/placement'
import { sandboxFailureSentence } from '../cloud/sandbox-starts'
import { credentialRefusalIn } from '../credentials/refusal-error'
import type { EffectExecutor, EffectOutcome } from '../effects/registry'
import { settleChatUploads } from '../files/upload-move'
import { applyIssueWorktreeEnd } from '../issues/issue-worktree-end'
import { type CreateInput, createSessionNow, resumeSessionNow } from './command-plane'
import { LAUNCH_FAULT, LAUNCH_REFUSED } from './launch-error'
import type { HeldDraftArtifact } from './launch-submit'
import { NO_LONGER_ALLOWED } from './lifecycle-wish'
import { resumeInputOf, SESSION_LAUNCH_KIND, type SessionLaunchInput } from './session-launch-kind'
import type { SessionSpawnResult } from './session-start'

export interface SessionLaunchEffectDeps {
  readonly services: ApiServices
  /** The machine process's live services, read per call (registered before they are complete). */
  live(): LiveServices
  /** The writer's account as it is now. */
  users: Pick<UsersRepository, 'get'>
  /** Where an issue's session that did not start puts its issue back (POD-8400). */
  store: SessionStore
}

export function registerSessionLaunchEffect(deps: SessionLaunchEffectDeps): void {
  const effects = deps.live().effects
  const parts = (): MachineServices => ({ services: deps.services, live: deps.live() })

  const sessionExists = async (id: string) =>
    await deps.live().sessions.sessionRowExists(id as SessionId)

  /** The launch's machine has a daemon attached here (any machine, when it names none). */
  const reachable = (machineId: MachineId | undefined) => {
    const machines = deps.live().machines
    return machineId === undefined
      ? machines.linkedHereIds().length > 0
      : machines.linkedHere(machineId)
  }

  /** The writer as they are NOW: their row, their current role. */
  const writerOf = async (record: EffectRow) => {
    if (record.createdBy === null) return undefined
    const user = await deps.users.get(record.createdBy)
    if (!user || user.disabledAt) return undefined
    // Started by an outside assistant (POD-9275): it must still be connected.
    const connection = connectionOfActor(record.actor)
    if (
      connection !== undefined &&
      !(await deps.services.assistantConnections.resolvePrincipal(connection)).ok
    )
      return undefined
    return user
  }

  /** The writing agent, when an agent wrote it (`session:<id>`). */
  const agentOf = (record: EffectRow): SessionId | undefined =>
    record.actor?.startsWith('session:')
      ? (record.actor.slice('session:'.length) as SessionId)
      : undefined

  const mayUse = async (
    record: EffectRow,
    machineId: MachineId,
    role: Parameters<typeof userCommandPrincipal>[2],
  ) => {
    const ownership = await ownershipSnapshotFromMachines(deps.live().machines)
    if (record.createdBy === null) return false
    if (
      checkMachineUse(
        userCommandPrincipal(deps.live().workspaceId, record.createdBy, role),
        machineId,
        ownership,
      )
    )
      return false
    const agent = agentOf(record)
    const delegated = agent ? ownership.delegatedMachines?.(agent) : undefined
    return delegated === undefined || delegated.has(machineId)
  }

  /**
   * THE CLOUD IS A PLACE LIKE A MACHINE (POD-9344): the sandbox is found or made here, and the
   * start is then an ordinary one pinned to it. A sandbox made here has an id made from the
   * record's, so a start that fails, or that a stopped server never finished, takes it away.
   */
  const runPlaced = async (
    record: EffectRow,
    input: SessionLaunchInput,
  ): Promise<EffectOutcome> => {
    if (input.machineId !== CLOUD_PLACE) {
      const failed = await deps.services.sandboxes.failureOf(input.machineId)
      return failed === undefined
        ? await run(record, { ...input, machineId: input.machineId })
        : refused(sandboxFailureSentence(failed))
    }
    const sessionId = record.target.id as SessionId
    if (await sessionExists(sessionId)) {
      return { status: 'succeeded', result: { sessionId, output: 'already started' } }
    }
    const { store, services } = deps
    const writer = await writerOf(record)
    if (!writer) return refused(NO_LONGER_ALLOWED)
    const issue =
      input.issueId === undefined ? undefined : await services.issues.reports.getMeta(input.issueId)
    const repo = issue
      ? await codeSourceOf(store, issue)
      : (await store.repos.listRepos())
          .filter((candidate) => isMachinePathWithinRoot(candidate.path, input.cwd))
          .sort((a, b) => b.path.length - a.path.length)[0]
    const { cloud, ...rest } = input
    const owner = asUserId(input.spawnAgent?.ownerUserId ?? writer.id)
    let sandbox: PreparedSandbox
    let own: OwnCheckout | undefined
    try {
      sandbox = await services.sandboxes.place({
        by: 'agent',
        owner,
        place: cloud ?? {},
        ...(input.agentKind === undefined ? {} : { agent: input.agentKind }),
        repo: repo ?? { originUrl: null, repoId: null },
        newId: sandboxIdOf(record),
        ...(issue
          ? {
              task: {
                id: issue.id as IssueId,
                ref: await services.issues.reports.niceRef(issue),
                machineId: issue.machineId ?? null,
                place: issue.cloudPlace ?? null,
                started: issue.worktreePath !== null || issue.branch !== null,
              },
            }
          : {}),
      })
      if (sandbox.own && issue) {
        own = await planOwnCheckout(store, {
          issue,
          sandboxId: sandbox.machineId,
          owner,
          sessionId,
          agent: input.spawnAgent?.name ?? input.agentKind ?? 'agent',
          connected: new Set(await store.machineLinks.machineIds()),
        })
      }
    } catch (error) {
      return launchFailed(error)
    }
    let outcome: EffectOutcome
    try {
      if (sandbox.isNew) await store.transact(async () => await sandbox.create())
      outcome = await run(record, { ...rest, machineId: sandbox.machineId }, own)
    } catch (error) {
      outcome = launchFailed(error)
    }
    if (outcome.status !== 'succeeded') {
      if (sandbox.isNew) await services.sandboxes.discard(sandbox.machineId)
      return outcome
    }
    if (sandbox.warning !== undefined) {
      const { warning } = sandbox
      if (issue) {
        await asSystemWrite(
          async () =>
            await services.issues.gitWorkflow.noteCrowded(issue.id, {
              machineId: sandbox.machineId,
              warning,
            }),
        )
      }
      outcome = {
        ...outcome,
        result: { ...(outcome.result as object), warning: sandbox.warning },
      }
    }
    // An agent beside its task never moves the task.
    if (own !== undefined) return outcome
    // The task is in this sandbox from now on: the next agent on it finds it there.
    const row = await store.sessions.getSession(sessionId)
    const task = row?.issueId ? await store.issues.getIssue(row.issueId) : undefined
    if (task && !task.worktreePath && task.machineId !== sandbox.machineId) {
      await asSystemWrite(
        async () =>
          await services.issues.crud.update(deps.live().sessions.serverWriter, task.id, {
            machineId: sandbox.machineId,
            cloudPlace: cloud ?? {},
          }),
      )
    }
    return outcome
  }

  const run = async (
    record: EffectRow,
    input: SessionLaunchInput & { machineId?: MachineId | undefined },
    own?: OwnCheckout,
  ): Promise<EffectOutcome> => {
    const sessionId = record.target.id as SessionId
    if (await sessionExists(sessionId)) {
      return { status: 'succeeded', result: { sessionId, output: 'already started' } }
    }
    const wakeMessageId = input.spawnAgent?.wakeMessageId
    if (wakeMessageId !== undefined) {
      const message = await deps.services.messages.message(wakeMessageId)
      if (
        message?.deliveryStatus !== 'dispatched' ||
        message.deliveredTo !== sessionId ||
        message.retractRequestedAt
      ) {
        return { status: 'cancelled' }
      }
    }
    const writer = await writerOf(record)
    if (!writer) return refused(NO_LONGER_ALLOWED)
    if (input.machineId !== undefined && !(await mayUse(record, input.machineId, writer.role))) {
      return refused(NO_LONGER_ALLOWED)
    }
    if (input.spawnAgent !== undefined) {
      try {
        // The task's files are at rest in it before the prompt that carries them is queued.
        if (input.attachments?.length && input.issueId !== undefined) {
          const ownerUserId = asUserId(input.spawnAgent.ownerUserId)
          await settleChatUploads(
            deps.store,
            input.issueId,
            input.attachments.map(({ id }) => ({ uploadId: id, ownerUserId })),
          )
        }
        return {
          status: 'succeeded',
          result: await spawnAgentNow(parts(), sessionId, input, input.spawnAgent, own),
        }
      } catch (error) {
        return launchFailed(error)
      }
    }
    const capability = userCommandPrincipal(
      deps.live().workspaceId,
      asUserId(writer.id),
      writer.role,
    ).capability
    // The start is the server acting for the record's writer, after its
    // commit: its issue writes (the draft, its files) are `sessions.lifecycle`.
    const ctx = await sessionCommandCtx(
      parts(),
      capability,
      false,
      'trpc',
      deps.live().sessions.serverWriter,
    )
    const resumed = resumeInputOf(input)
    try {
      if (resumed !== undefined) {
        if (!resumed.success) return refused('a resume names its agent and its conversation')
        // The row that holds the conversation, or a fresh one under this id.
        return {
          status: 'succeeded',
          result: await resumeSessionNow(ctx, resumed.data, sessionId, input.wake),
        }
      }
      const { draftArtifactUploads, ...create } = input
      const draftArtifacts =
        draftArtifactUploads === undefined
          ? undefined
          : await heldDraftArtifacts(deps.services, asUserId(writer.id), draftArtifactUploads)
      if (draftArtifacts === null) return refused('a file for the new task is no longer held')
      const parsed: CreateInput = sessionCommandPlaneInputs.create.parse({
        ...create,
        sessionId,
        ...(draftArtifacts !== undefined ? { draftArtifacts } : {}),
      })
      const result: SessionSpawnResult = await createSessionNow(
        ctx,
        { ...parsed, machineId: input.machineId },
        own,
      )
      // Attached to the draft now: the held copies have done their job.
      for (const held of draftArtifactUploads ?? []) {
        await deps.services.pendingUploads.discard(held.uploadId, asUserId(writer.id))
      }
      return { status: 'succeeded', result }
    } catch (error) {
      return launchFailed(error)
    }
  }

  /**
   * A SPAWN THAT DID NOT START (POD-8388, POD-8400). The message handed to this session when the
   * record was created (a wake's) fails with the launch's reason;
   * a start queues it in its own commit (`spawnAgentNow`). An issue's session puts back what the
   * issue's start wrote, as a start whose work folder was never reached.
   */
  const settleSpawn = async (
    record: EffectRow,
    input: SessionLaunchInput,
    outcome: EffectOutcome,
  ): Promise<EffectOutcome> => {
    const reason =
      outcome.status === 'failed'
        ? outcome.error.message
        : outcome.status === 'cancelled'
          ? 'its start was cancelled'
          : undefined
    if (reason === undefined) return outcome
    const messageId = input.spawnAgent?.wakeMessageId
    if (messageId !== undefined) {
      await deps.services.messages.onWakeSpawnFailed(
        messageId,
        record.target.id as SessionId,
        reason,
      )
    }
    // An issue's session always names its machine: the issue's start placed it.
    const issueWorktree = input.spawnAgent?.issueSession?.issueWorktree
    const machineId = input.machineId === CLOUD_PLACE ? undefined : input.machineId
    if (
      issueWorktree !== undefined &&
      machineId !== undefined &&
      !(await sessionExists(record.target.id))
    ) {
      const writer = deps.live().sessions.serverWriter
      await asSystemWrite(
        async () =>
          await writer.commit({
            write: async () =>
              await applyIssueWorktreeEnd(deps.store, {
                command: { id: record.id, machineId },
                write: issueWorktree,
                end: { kind: 'not-reached' },
                otherOpenSessions: false,
                now: new Date().toISOString(),
              }),
          }),
      )
    }
    return outcome
  }

  const executor: EffectExecutor<SessionLaunchInput> = {
    kind: SESSION_LAUNCH_KIND,
    // An issue's session was placed by the issue's start (POD-8068, POD-8400): its run is a
    // `session.run` that waits for the machine itself, so it starts the row at once.
    // So is a start in a sandbox (POD-9344): the sandbox is found or made by the run, and
    // everything for it waits in rows until its daemon connects.
    ready: async (_record, input) =>
      input.spawnAgent?.issueSession !== undefined ||
      input.machineId === CLOUD_PLACE ||
      reachable(input.machineId) ||
      (await deps.services.sandboxes.isSandbox(input.machineId)),
    run: async (ctx) =>
      await settleSpawn(ctx.record, ctx.input, await runPlaced(ctx.record, ctx.input)),
    recover: async (ctx) => {
      const outcome = await recoverLaunch(ctx.record, ctx.input)
      if (outcome.status === 'failed' && ctx.input.machineId === CLOUD_PLACE)
        await deps.services.sandboxes.discard(sandboxIdOf(ctx.record))
      return await settleSpawn(ctx.record, ctx.input, outcome)
    },
  }
  effects.executors.register(executor)

  async function recoverLaunch(
    record: EffectRow,
    input: SessionLaunchInput,
  ): Promise<EffectOutcome> {
    return (await sessionExists(record.target.id))
      ? { status: 'succeeded', result: { sessionId: record.target.id } }
      : input.resume !== undefined
        ? {
            // A resume may have landed on the row that already held the
            // conversation; asking again finds it and does nothing twice.
            status: 'failed',
            error: {
              code: 'interrupted',
              message: 'The server stopped while resuming; resume again to reattach.',
            },
          }
        : {
            status: 'failed',
            error: {
              code: 'interrupted',
              message: 'The server stopped before the session started; nothing was started.',
            },
          }
  }

  // A machine attached: its waiting launches (and those that name no machine)
  // can start now rather than at the next sweep.
  deps
    .live()
    .bus.on('machine.connected', () =>
      effects.runner.poke(SESSION_LAUNCH_KIND).catch(() => undefined),
    )
}

/**
 * An agent's spawn, run (POD-6525): wait for the machine's first inventory of
 * this connection (a daemon that just attached is online before its probe
 * ends), then the one spawn path, under the record's session id. The write
 * already placed and checked it; the writer was checked again just now. A
 * wake's spawn queues the message that woke it in the start (POD-8388).
 */
async function spawnAgentNow(
  { services, live }: MachineServices,
  sessionId: SessionId,
  input: SessionLaunchInput & { machineId?: MachineId | undefined },
  spawn: NonNullable<SessionLaunchInput['spawnAgent']>,
  /** The agent's own checkout beside its task's worktree (POD-9345). */
  own?: OwnCheckout,
): Promise<SessionSpawnResult> {
  const issue = spawn.issueSession
  return await live.sessions.createSession({
    requestTerminalDriver: true,
    sessionId,
    ownerUserId: asUserId(spawn.ownerUserId),
    cwd: input.cwd,
    ...(input.agentKind !== undefined ? { agentKind: input.agentKind } : {}),
    ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
    ...(input.attachments?.length ? { initialAttachments: input.attachments } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.forceUnknownModel ? { forceUnknownModel: true } : {}),
    ...(input.issueId !== undefined ? { issueId: input.issueId } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    spawnedBy: spawn.spawnedBy,
    ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
    // An agent spawned into a sandbox that may not have the repository yet (POD-9344).
    ...(issue === undefined &&
    own === undefined &&
    (await services.sandboxes.isSandbox(input.machineId))
      ? { planTarget: true as const }
      : {}),
    ...(spawn.name !== undefined ? { name: spawn.name } : {}),
    ...(spawn.workflowRunId !== undefined ? { workflowRunId: spawn.workflowRunId } : {}),
    ...(spawn.workflowStepId !== undefined ? { workflowStepId: spawn.workflowStepId } : {}),
    ...(spawn.agentProfileId !== undefined ? { agentProfileId: spawn.agentProfileId } : {}),
    ...(spawn.credentialId !== undefined ? { credentialId: spawn.credentialId } : {}),
    ...(spawn.concertmaster ? { concertmaster: true } : {}),
    // AN ISSUE'S SESSION (POD-8400): placed and vetted by the issue's start or add-session.
    ...(issue !== undefined
      ? {
          launchSelection: issue.launchSelection,
          ...(issue.workFolder !== undefined ? { workFolder: issue.workFolder } : {}),
          ...(issue.issueWorktree !== undefined ? { issueWorktree: issue.issueWorktree } : {}),
          ...(issue.clone !== undefined ? { clone: issue.clone } : {}),
          ...(issue.ownBranch !== undefined ? { ownBranch: issue.ownBranch } : {}),
          ...(issue.transfer !== undefined
            ? {
                transfer: {
                  ...issue.transfer,
                  sourceRepo: {
                    ...issue.transfer.sourceRepo,
                    machineId: asMachineId(issue.transfer.sourceRepo.machineId),
                  },
                },
              }
            : {}),
        }
      : {}),
    ...own,
    // A WAKE'S SPAWN (POD-8388): the message that woke it is the session's first turn, queued in
    // the start's own commit with the row and its run, as a spawn's task is. One it cannot take
    // fails the start, and with it the message.
    ...(spawn.wakeMessageId !== undefined
      ? {
          withStart: async () => {
            const refused = await services.messages.handOnToSpawned(spawn.wakeMessageId!, sessionId)
            if (refused !== undefined) throw new Error(refused)
          },
        }
      : {}),
  })
}

/** The machine id of the sandbox a launch makes: the same for the same record. */
function sandboxIdOf(record: Pick<EffectRow, 'id'>): MachineId {
  const hex = createHash('sha256').update(`sandbox:${record.id}`).digest('hex')
  return asMachineId(
    [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20, 32),
    ].join('-'),
  )
}

const refused = (message: string): EffectOutcome => ({
  status: 'failed',
  error: { code: LAUNCH_REFUSED, message },
})

/**
 * A launch that failed: refused for its credential, the record's error code
 * names the refusal (`credential:<refusal>`), so a client says why and offers
 * the way out by the code, never by the sentence (credential management §9).
 */
function launchFailed(error: unknown): EffectOutcome {
  const message = error instanceof Error ? error.message : String(error)
  const refusal = credentialRefusalIn(error)?.refusal
  if (refusal) return { status: 'failed', error: { code: credentialRefusalCode(refusal), message } }
  // Any other refusal is `refused`, in its own words; a fault is `failed`, so a reader that has
  // only the record does not hand its text on as a refusal (POD-7617).
  return isClientRefusal(error)
    ? refused(message)
    : { status: 'failed', error: { code: LAUNCH_FAULT, message } }
}

/**
 * The browser files a launch's record names, read back from the pending-upload
 * store for the draft task. Only the writer's own, unclaimed uploads; null when
 * any is gone (the day-old sweep took it) or is not theirs.
 */
async function heldDraftArtifacts(
  modules: Pick<ApiServices, 'pendingUploads'>,
  ownerUserId: UserId,
  held: readonly HeldDraftArtifact[],
): Promise<DraftIssueArtifactInput[] | null> {
  const store = modules.pendingUploads
  const out: DraftIssueArtifactInput[] = []
  for (const { id, uploadId } of held) {
    const meta = await store.meta(uploadId)
    if (!meta || meta.ownerUserId !== ownerUserId || meta.claimed) return null
    const bytes = await store.bytes(meta)
    if (bytes === undefined) return null
    out.push({
      id,
      filename: meta.filename,
      mimeType: meta.mediaType,
      dataBase64: Buffer.from(bytes).toString('base64'),
    })
  }
  return out
}
