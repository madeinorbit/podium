/**
 * Launch submission, rows only (POD-8161): `sessions.create`, `sessions.resume` and an agent's
 * spawn create a `session.launch` record and answer AT ONCE with it (POD-8365): the record waits
 * for its machine however long, and the request never waits on it. Who may use the machine is
 * the kind's own check at create (`session-launch-kind.ts`); whether the machine is online is
 * not the request's to ask. Every client app shows the pending start from the record and the
 * machine's online value ("Waiting for <machine>", docs/agents/command-status.md); the command
 * line app follows it with `podium command show <effectId> --wait`.
 */
import { randomUUID } from 'node:crypto'
import type { DraftIssueArtifactInput } from '@podium/commands'
import {
  asMutationId,
  type CredentialId,
  mintDeviceId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import type { ApiServices } from '../../api-services'
import {
  attributionOf,
  type CommandPrincipal,
  connectionOfActor,
  onBehalfOfUser,
} from '../../command-principal'
import type { SessionStore } from '../../store'
import type { RecordServices } from '../effects/record-services'
import type { EffectRun } from '../effects/run-parts'
import type { PendingUploadStore } from '../issues/pending-uploads'
import { refusalAsTrpcError } from '../sync-write/route-adapter'
import type { CreateInput, ResumeInput } from './command-plane'
import type { SessionWriter } from './lifecycle'
import { SESSION_LAUNCH_KIND, type SessionLaunchInput } from './session-launch-kind'

/** An issue's part of a launch, as the record holds it. */
export type IssueSessionLaunch = NonNullable<
  NonNullable<SessionLaunchInput['spawnAgent']>['issueSession']
>

/**
 * What a start answers at once (POD-8365): the session id its `session.launch` record targets,
 * and the record. A start that fails later ends the record with its reason; it is not thrown.
 */
export interface LaunchAccepted {
  readonly sessionId: SessionId
  /** The `session.launch` record: `effects.wait` reads it, `podium command show` follows it. */
  readonly effectId: string
}

/**
 * What a launch is asked for through (POD-8161): the api services, in any process. The record
 * is created on rows; the machine process runs it, and the route reads its end from the row.
 */
export interface LaunchServices extends RecordServices {
  readonly pendingUploads: Pick<PendingUploadStore, 'put' | 'discard'>
}

/** A launch's held draft file, as the record names it. */
export type HeldDraftArtifact = NonNullable<SessionLaunchInput['draftArtifactUploads']>[number]

/**
 * Hold a legacy create's browser bytes (`draftArtifacts`) in the pending-upload
 * store, owned by the caller's human, so the launch record names only their ids.
 */
async function holdDraftArtifacts(
  services: Pick<LaunchServices, 'pendingUploads'>,
  principal: CommandPrincipal,
  artifacts: readonly DraftIssueArtifactInput[],
): Promise<HeldDraftArtifact[]> {
  const ownerUserId = onBehalfOfUser(principal)
  if (ownerUserId === null)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'session creation requires an accountable human owner',
    })
  const held: HeldDraftArtifact[] = []
  try {
    for (const artifact of artifacts) {
      const upload = await services.pendingUploads.put({
        ownerUserId,
        filename: artifact.filename,
        mediaType: artifact.mimeType,
        bytes: new Uint8Array(Buffer.from(artifact.dataBase64, 'base64')),
        memberStarted: principal.kind === 'user',
      })
      held.push({ id: artifact.id, uploadId: upload.id })
    }
  } catch (error) {
    for (const upload of held) {
      await services.pendingUploads.discard(upload.uploadId, ownerUserId).catch(() => {})
    }
    throw error
  }
  return held
}

/**
 * `sessions.create` through the effect path, as its caller: create the record and answer with
 * it at once (POD-8365). It never starts a session itself (POD-6416); a shape or a machine the
 * kind refuses is refused with its reason, and no record is written.
 */
export async function createThroughLaunchEffect(
  services: LaunchServices,
  principal: CommandPrincipal,
  input: CreateInput,
): Promise<LaunchAccepted> {
  if (principal.kind === 'system') throw new Error('a system principal has no session create')
  const { mutationId: _mutationId, sessionId: given, draftArtifacts, ...fields } = input
  // LEGACY(remove-after: 2027-01): see `draftArtifactUploads`.
  const draftArtifactUploads = draftArtifacts?.length
    ? await holdDraftArtifacts(services, principal, draftArtifacts)
    : undefined
  const rest = draftArtifactUploads ? { ...fields, draftArtifactUploads } : fields
  const sessionId = given ?? (randomUUID() as SessionId)
  const id = mintDeviceId('eff_')
  const { reply, cause } = await services.syncWrite.submitDetailed(
    {
      mutationId: asMutationId(`mut_launch_${randomUUID()}`),
      command: 'effects.create',
      version: 1,
      input: {
        id,
        kind: SESSION_LAUNCH_KIND,
        target: { kind: 'session', id: sessionId },
        input: rest,
      },
    },
    principal,
    'trpc',
  )
  if (reply.outcome !== 'applied') {
    const ownerUserId = onBehalfOfUser(principal)
    if (ownerUserId !== null)
      for (const upload of draftArtifactUploads ?? []) {
        await services.pendingUploads.discard(upload.uploadId, ownerUserId).catch(() => {})
      }
    if (cause !== undefined) throw cause
    // A session id the effect will not take (the launch target is a NEW v4 id
    // or one this caller may command), or a caller refused on that target.
    throw refusalAsTrpcError('sessions.create', reply.refusal)
  }
  return { sessionId, effectId: id }
}

/**
 * `sessions.resume` through the effect path, as its caller (POD-6416): a
 * `session.launch` record carrying the resume ref, under a fresh session id.
 * Its run reattaches the row that already holds the conversation (resurrecting
 * a parked one) or spawns a new session under that id. The route answers at once
 * (POD-8365) with the record and its target; the record's result names the row
 * the run settled on. It never spawns itself.
 */
export async function resumeThroughLaunchEffect(
  services: LaunchServices,
  principal: CommandPrincipal,
  input: ResumeInput,
): Promise<LaunchAccepted> {
  if (principal.kind === 'system') throw new Error('a system principal has no session resume')
  const sessionId = randomUUID() as SessionId
  const id = mintDeviceId('eff_')
  const { reply, cause } = await services.syncWrite.submitDetailed(
    {
      mutationId: asMutationId(`mut_resume_${randomUUID()}`),
      command: 'effects.create',
      version: 1,
      input: {
        id,
        kind: SESSION_LAUNCH_KIND,
        target: { kind: 'session', id: sessionId },
        input: {
          agentKind: input.agentKind,
          cwd: input.cwd,
          resume: input.resume,
          conversationId: input.conversationId,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
        },
      },
    },
    principal,
    'trpc',
  )
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    throw refusalAsTrpcError('sessions.resume', reply.refusal)
  }
  return { sessionId, effectId: id }
}

/**
 * AN AGENT'S SPAWN, CREATED IN ITS WRITE (POD-6525): the `session.launch` record
 * of `mail.spawnAgent`, in the write's own unit of work, attributed to the
 * spawner (its human, and the spawning session as actor). Its run checks that
 * writer again before it starts anything.
 */
export async function createSpawnLaunchInUnit(
  /** Where the record is created: the api services' effects. */
  effects: Pick<ApiServices['effects'], 'createInUnit'>,
  /** The spawning write's own writer (ADR 12 D9, POD-6601). */
  writer: SessionWriter,
  principal: CommandPrincipal,
  launch: { sessionId: SessionId; input: Record<string, unknown> },
): Promise<{ effectId: string }> {
  const effectId = mintDeviceId('eff_')
  await effects.createInUnit(writer, {
    id: effectId,
    kind: SESSION_LAUNCH_KIND,
    target: { kind: 'session', id: launch.sessionId },
    input: launch.input,
    createdBy: onBehalfOfUser(principal),
    actor: attributionOf(principal).actor,
  })
  return { effectId }
}

/** What a direct spawn names (`MessageGateDeps.spawnSession`): the child as the spawner set it. */
export interface DirectSpawn {
  /** The session id the record targets, when the caller minted it: a fresh one otherwise. */
  readonly sessionId?: SessionId
  readonly ownerUserId: UserId
  readonly cwd: string
  readonly agentKind?: string
  readonly initialPrompt?: string
  /** Uploads of `ownerUserId` on its issue, carried by the first prompt. */
  readonly attachments?: readonly RuntimeAttachmentRef[]
  readonly model?: string
  readonly effort?: string
  readonly forceUnknownModel?: boolean
  readonly issueId?: string
  readonly spawnedBy?: string
  readonly machineId?: string
  readonly name?: string
  /** The session's title (an automation's name). */
  readonly title?: string
  readonly workflowRunId?: string
  readonly workflowStepId?: string
  readonly agentProfileId?: string
  readonly credentialId?: CredentialId | null
  readonly concertmaster?: boolean
  /**
   * The message that woke it, queued once it starts (POD-8388).
   */
  readonly wakeMessageId?: string
  /** An issue's session (POD-8400): what the issue's start or add-session placed and vetted. */
  readonly issueSession?: IssueSessionLaunch
}

/**
 * A SPAWN OUTSIDE THE ENTRY POINT (POD-8161): `mail.spawnAgent` dispatched directly (inside an
 * open span) is the same `session.launch` record, written in its own unit by the mail's own
 * writer and attributed to the spawner, answered at once (POD-8365). The machine process runs
 * it; no process starts a session in the request. A wake's spawn (POD-8388) is one too, written
 * by the delivery's writer and naming the message that woke it.
 */
export async function spawnThroughLaunchRecord(
  effects: Pick<ApiServices['effects'], 'createInUnit'>,
  writer: SessionWriter,
  spawn: DirectSpawn,
): Promise<LaunchAccepted> {
  const sessionId = spawn.sessionId ?? (randomUUID() as SessionId)
  const effectId = mintDeviceId('eff_')
  await effects.createInUnit(writer, {
    id: effectId,
    kind: SESSION_LAUNCH_KIND,
    target: { kind: 'session', id: sessionId },
    input: {
      ...(spawn.agentKind ? { agentKind: spawn.agentKind } : {}),
      cwd: spawn.cwd,
      ...(spawn.title ? { title: spawn.title } : {}),
      ...(spawn.initialPrompt ? { initialPrompt: spawn.initialPrompt } : {}),
      ...(spawn.attachments?.length ? { attachments: [...spawn.attachments] } : {}),
      ...(spawn.model ? { model: spawn.model } : {}),
      ...(spawn.effort ? { effort: spawn.effort } : {}),
      ...(spawn.forceUnknownModel ? { forceUnknownModel: true } : {}),
      ...(spawn.issueId ? { issueId: spawn.issueId } : {}),
      ...(spawn.machineId ? { machineId: spawn.machineId } : {}),
      spawnAgent: {
        ownerUserId: spawn.ownerUserId,
        spawnedBy: spawn.spawnedBy ?? 'user',
        ...(spawn.name ? { name: spawn.name } : {}),
        ...(spawn.concertmaster ? { concertmaster: true } : {}),
        ...(spawn.workflowRunId ? { workflowRunId: spawn.workflowRunId } : {}),
        ...(spawn.workflowStepId ? { workflowStepId: spawn.workflowStepId } : {}),
        ...(spawn.agentProfileId ? { agentProfileId: spawn.agentProfileId } : {}),
        ...(spawn.credentialId !== undefined ? { credentialId: spawn.credentialId } : {}),
        ...(spawn.wakeMessageId ? { wakeMessageId: spawn.wakeMessageId } : {}),
        ...(spawn.issueSession ? { issueSession: spawn.issueSession } : {}),
      },
    },
    createdBy: spawn.ownerUserId,
    // The spawner (`session:<id>`, or an outside assistant's `connection:<id>`) acts; a spawn
    // with neither acts as its human.
    actor:
      spawn.spawnedBy !== undefined &&
      (spawn.spawnedBy.startsWith('session:') || connectionOfActor(spawn.spawnedBy) !== undefined)
        ? spawn.spawnedBy
        : spawn.ownerUserId,
  })
  return { sessionId, effectId }
}

/**
 * WHETHER A SESSION'S START WAS ASKED FOR (POD-8400), from rows: its row exists, or a
 * `session.launch` record targets it, in any state. An issue's start and add-session write the
 * record in their own transaction, and its run writes the row; a record that ended failed was
 * still asked for (its end put the issue back).
 */
export async function sessionStartAsked(
  store: Pick<SessionStore, 'sessions' | 'effects'>,
  sessionId: string,
): Promise<boolean> {
  if ((await store.sessions.getSession(sessionId as SessionId)) !== undefined) return true
  return (await sessionLaunchOf(store, sessionId)) !== undefined
}

/** The id of the `session.launch` record that targets a session, in any state, if one does. */
export async function sessionLaunchOf(
  store: Pick<SessionStore, 'effects'>,
  sessionId: string,
): Promise<string | undefined> {
  const onTarget = await store.effects.liveOnTargets([{ kind: 'session', id: sessionId }])
  if (onTarget.length === 0) return undefined
  const records = await store.effects.getMany(onTarget.map((record) => record.id))
  return records.find((record) => record.kind === SESSION_LAUNCH_KIND)?.id
}

/**
 * RUN AN ISSUE SESSION'S LAUNCH BEFORE THE START THAT WROTE IT SETTLES (POD-8400). An issue's
 * start, add-session and filing-with-start write their session's launch record in their own
 * run; that run then runs it here (or joins its dispatch already under way) before it returns.
 * The start's record so ends after its session's row exists, and the two records end in that
 * order in every process.
 */
export async function runSessionLaunchNow(
  deps: Pick<EffectRun, 'live'> & { store: Pick<SessionStore, 'effects'> },
  sessionId: string,
): Promise<void> {
  const launch = await sessionLaunchOf(deps.store, sessionId)
  if (launch !== undefined) await deps.live().effects.runner.runNow(launch)
}
