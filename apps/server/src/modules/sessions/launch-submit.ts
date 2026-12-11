/**
 * Launch submission, rows only (POD-8161): `sessions.create` and `sessions.resume` create a
 * `session.launch` record and read its end from the row. Who may use the machine is the kind's
 * own check at create (`session-launch-kind.ts`); whether the machine is online is not the
 * request's to ask (a start for an offline machine waits for it).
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
import { TRPCError } from '@trpc/server'
import type { ApiServices } from '../../api-services'
import { attributionOf, type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { RecordServices } from '../effects/record-services'
import type { PendingUploadStore } from '../issues/pending-uploads'
import { refusalAsTrpcError } from '../sync-write/route-adapter'
import type { CreateInput, ResumeInput } from './command-plane'
import { launchErrorOfRecord } from './launch-error'
import type { SessionWriter } from './lifecycle'
import { SESSION_LAUNCH_KIND, type SessionLaunchInput } from './session-launch-kind'
import type { SessionSpawnResult } from './session-start'

/** How long the old route waits for its launch to settle. */
export const SESSION_LAUNCH_WAIT_MS = 5 * 60 * 1000

/**
 * What a launch is asked for through (POD-8161): the api services, in any process. The record
 * is created on rows; the machine process runs it, and the route reads its end from the row.
 */
export interface LaunchServices extends RecordServices {
  readonly pendingUploads: Pick<PendingUploadStore, 'put'>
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
  for (const artifact of artifacts) {
    const upload = await services.pendingUploads.put({
      ownerUserId,
      filename: artifact.filename,
      mediaType: artifact.mimeType,
      bytes: new Uint8Array(Buffer.from(artifact.dataBase64, 'base64')),
    })
    held.push({ id: artifact.id, uploadId: upload.id })
  }
  return held
}

/**
 * `sessions.create` through the effect path, as its caller: create the record,
 * wait for it to settle, answer the old shape (or throw the launch's own
 * refusal, read from the record). It never starts a session itself (POD-6416); a shape or a
 * machine the kind refuses is refused with its reason, and no record is written.
 */
export async function createThroughLaunchEffect(
  services: LaunchServices,
  principal: CommandPrincipal,
  input: CreateInput,
): Promise<SessionSpawnResult> {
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
    if (cause !== undefined) throw cause
    // A session id the effect will not take (the launch target is a NEW v4 id
    // or one this caller may command), or a caller refused on that target.
    throw refusalAsTrpcError('sessions.create', reply.refusal)
  }
  const settled = await services.effects.awaitSettled(id, SESSION_LAUNCH_WAIT_MS)
  if (settled?.status === 'succeeded') {
    const result = settled.result as SessionSpawnResult | { sessionId: string } | undefined
    if (result && 'agentId' in result) return result
    // Started by an earlier run (the row already existed): the old route never
    // answered this; answer with the id, as a create of that id did.
    return { sessionId } as unknown as SessionSpawnResult
  }
  if (settled?.status === 'failed') {
    throw launchErrorOfRecord(settled, 'the session could not start')
  }
  throw new TRPCError({
    code: 'TIMEOUT',
    message: `session ${sessionId} is ${settled?.status ?? 'unknown'}; it shows on the session list`,
  })
}

/**
 * `sessions.resume` through the effect path, as its caller (POD-6416): a
 * `session.launch` record carrying the resume ref, under a fresh session id.
 * Its run reattaches the row that already holds the conversation (resurrecting
 * a parked one) or spawns a new session under that id; the route answers with
 * the id the run settled on. It never spawns itself.
 */
export async function resumeThroughLaunchEffect(
  services: LaunchServices,
  principal: CommandPrincipal,
  input: ResumeInput,
): Promise<{ sessionId: SessionId }> {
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
  const settled = await services.effects.awaitSettled(id, SESSION_LAUNCH_WAIT_MS)
  if (settled?.status === 'succeeded') {
    const result = settled.result as { sessionId?: unknown } | null | undefined
    return {
      sessionId: (typeof result?.sessionId === 'string'
        ? result.sessionId
        : sessionId) as SessionId,
    }
  }
  if (settled?.status === 'failed') {
    throw launchErrorOfRecord(settled, 'the session could not resume')
  }
  throw new TRPCError({
    code: 'TIMEOUT',
    message: `the resume is ${settled?.status ?? 'unknown'}; its session shows on the session list`,
  })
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

/**
 * Wait for an agent's spawn record to settle (POD-6525), for the adapter that
 * answers `podium agent spawn` as before: the start's result, or the start's
 * own refusal thrown, read from the record in any process (POD-8161). A record
 * that started its child on an earlier run answers with the child's id.
 */
export async function settledSpawnLaunch(
  effects: Pick<ApiServices['effects'], 'awaitSettled'>,
  effectId: string,
): Promise<SessionSpawnResult | { sessionId: string }> {
  const settled = await effects.awaitSettled(effectId, SESSION_LAUNCH_WAIT_MS)
  if (settled?.status === 'succeeded') {
    const result = settled.result as SessionSpawnResult | { sessionId: string } | undefined
    if (result !== undefined && typeof result.sessionId === 'string') return result
    return { sessionId: settled.target.id }
  }
  if (settled?.status === 'failed') throw launchErrorOfRecord(settled, 'the agent could not start')
  throw new TRPCError({
    code: 'TIMEOUT',
    message: `the agent's start is ${settled?.status ?? 'unknown'}; its session shows on the session list`,
  })
}

/** What a direct spawn names (`MessageGateDeps.spawnSession`): the child as the spawner set it. */
export interface DirectSpawn {
  readonly ownerUserId: UserId
  readonly cwd: string
  readonly agentKind?: string
  readonly initialPrompt?: string
  readonly model?: string
  readonly effort?: string
  readonly forceUnknownModel?: boolean
  readonly issueId?: string
  readonly spawnedBy?: string
  readonly machineId?: string
  readonly name?: string
  readonly workflowRunId?: string
  readonly workflowStepId?: string
  readonly agentProfileId?: string
  readonly credentialId?: CredentialId | null
  readonly concertmaster?: boolean
}

/**
 * A SPAWN OUTSIDE THE ENTRY POINT (POD-8161): `mail.spawnAgent` dispatched directly (inside an
 * open span) is the same `session.launch` record, written in its own unit by the mail's own
 * writer and attributed to the spawner, then waited for. The machine process runs it; no process
 * starts a session in the request.
 */
export async function spawnThroughLaunchRecord(
  effects: Pick<ApiServices['effects'], 'createInUnit' | 'awaitSettled'>,
  writer: SessionWriter,
  spawn: DirectSpawn,
): Promise<SessionSpawnResult | { sessionId: string }> {
  const sessionId = randomUUID() as SessionId
  const effectId = mintDeviceId('eff_')
  await effects.createInUnit(writer, {
    id: effectId,
    kind: SESSION_LAUNCH_KIND,
    target: { kind: 'session', id: sessionId },
    input: {
      ...(spawn.agentKind ? { agentKind: spawn.agentKind } : {}),
      cwd: spawn.cwd,
      ...(spawn.initialPrompt ? { initialPrompt: spawn.initialPrompt } : {}),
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
      },
    },
    createdBy: spawn.ownerUserId,
    // The spawner (`session:<id>`) acts; a spawn with no spawning session acts as its human.
    actor: spawn.spawnedBy?.startsWith('session:') ? spawn.spawnedBy : spawn.ownerUserId,
  })
  return await settledSpawnLaunch(effects, effectId)
}
