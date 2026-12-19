import { settingsAuditAttribution } from '../../store/settings-audit'
import { localRefreshOf } from '../local-refresh'
import type { SyncWriteContext } from '../sync-write/registry'
/**
 * THE TEN FLEET HANDLERS (POD-384) — L3, joined to their L1 contracts in
 * `registry.ts`.
 *
 * Each one is the body of the `router.ts` procedure it replaces, MOVED and not
 * rewritten: the same services, the same error codes, the same return values.
 * The migration's claim is that nothing changed except where the metadata lives,
 * and a handler that "improved" its behaviour on the way past would make that
 * claim unverifiable.
 *
 * ONE THING IS INJECTED RATHER THAN IMPORTED. `buildJoinCommand` lives under
 * `apps/server/src/hub/`, and `roles.ts` rule 1 says core never imports hub —
 * this module is core. So the composition root (which IS allowed to bridge
 * roles) hands the pairing handler a `joinCommand` port. That is the same
 * hexagonal seam the rest of the pack uses, and it is why the hub-only
 * dependency does not drag the whole fleet module into the hub role.
 */

import type { machineMoveServerInput } from '@podium/commands'
import { createLogger } from '@podium/logger'
import {
  asMachineId,
  HOST_REPOS,
  isMachinePathWithinRoot,
  joinMachinePath,
  type MachineId,
  machinePathsEqual,
  mintDeviceId,
  type UserId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { ApiMachines } from '../../api-services'
import { failureTextLogged, typedRefusal } from '../../client-error-diagnostics'
import type { CommandPrincipal } from '../../command-principal'
import { attributionOf, onBehalfOfUser } from '../../command-principal'
import type { MachineDiscoveryResult } from '../../repo-discovery'
import type { PreparedRepoAdd, RepoRegistry } from '../../repo-registry'
import { normalizeRepoPath, type SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import { type Context, serverMoveRefusal } from '../../trpc'
import type { ScanReposResult } from '../checkouts/query'
import { familyState } from '../derived-family'
import { awaitEffect } from '../effects/await'
import { linkedOperationId, operationIdForEffect } from '../operations/effects'
import { SELF_HOSTED_ONLY_MESSAGE } from '../operations/instance-effect-kinds'
import { cloneThroughCommand } from '../repos/clone-route'
import { holdHostedGrant } from '../server-transfer/hosted-grant'
import {
  normalizedHostedOrigin,
  normalizedPublicUrl,
  resolvedTransferPort,
} from '../server-transfer/service'
import { machinesForPrincipal } from '../sessions/command-ctx'
import { refusalAsTrpcError, submitFromRoute } from '../sync-write/route-adapter'
import type { MachineApplyOutcome } from '../updates/service'
import { type FleetAuthzDeps, fleetAuthzDeps, fleetAuthzFailure, fleetUsePredicate } from './authz'
import {
  FOLDER_SCAN_KIND,
  FOLDER_SCAN_WAIT_MS,
  MACHINE_SCAN_KIND,
  MACHINE_SCAN_WAIT_MS,
  type MachineScanInput,
  runMachineEffect,
  sameScan,
} from './discovery-effects'
import {
  DIR_OP_FAILED,
  FOLDER_CREATE_KIND,
  FOLDER_EFFECT_WAIT_MS,
  FOLDER_RENAME_KIND,
  type FolderEffectResult,
  REPO_CREATE_KIND,
} from './folder-effects'
import type { ServerMoveEffectInput } from './server-move-effect'
import { SERVER_MOVE_EFFECT_KIND } from './server-move-effect'
import { uninstallThroughCommand } from './uninstall-route'
import { MACHINE_UPDATE_KIND, MACHINE_UPDATE_WAIT_MS } from './update-effect'

const log = createLogger('server:fleet')

/** What the composition root supplies that core may not import for itself. */
export interface FleetPorts {
  /**
   * The `podium join …` line for a freshly minted pairing code, or `null` when
   * this instance has no public URL to join to. Built from `hub/machines-join`
   * at the composition root.
   */
  joinCommand: (
    pairCode: string,
    podiumManaged?: boolean,
    workspaceId?: string,
    channel?: import('@podium/model').UpdateChannel,
    installerUrl?: string,
  ) => string | null
}

/**
 * What every fleet handler is called with: the tRPC context, the parsed input,
 * and the injected ports.
 *
 * RETURN TYPES ARE INFERRED, NOT DECLARED, and that is load-bearing rather than
 * a style choice. `CommandContract` carries no output schema, so a handler
 * annotated `=> unknown` would type every derived procedure's output `unknown`
 * — and the damage lands on the WEB CLIENT, where `AppRouter` inference is what
 * makes `api.machines.rename.mutate(…)` checked at all. That is not a compile
 * error here; it is a silent loss of checking at every call site, and
 * `router.machines.test.ts` caught it the first time this file declared them.
 */
export interface FleetArgs<In> {
  ctx: Context
  input: In
  ports: FleetPorts
}

/** The erased handler shape the heterogeneous registry table holds. */
export type FleetHandler<In, Out> = (args: FleetArgs<In>) => Out | Promise<Out>

/**
 * What a fleet write ON THE SYNC WRITE ENTRY POINT runs with (POD-6417): the
 * principal the transport resolved, the gate's view of it, and the rows.
 * Never a request: the same handler serves `sync.submit` and the old routes'
 * adapters, inside the entry point's one unit of work.
 */
export interface FleetWriteEnv {
  /** The machines from rows (`ApiServices.machines`, POD-8188): the machine writes and their answer. */
  readonly machines: ApiMachines
  readonly principal: CommandPrincipal
  readonly authz: FleetAuthzDeps
  readonly repos: RepoRegistry
  readonly store: SessionStore
  /** The command's own writer (ADR 12 D9): its repo writes commit on it. */
  readonly writer: SyncWriteContext['ledger']
  /** Origin lookups (including per-path refusals) gathered before the unit of work. */
  readonly repoAdds?: ReadonlyMap<string, PromiseSettledResult<PreparedRepoAdd>>
}

export interface FleetSyncArgs<In> {
  env: FleetWriteEnv
  input: In
}

export type FleetSyncHandler<In, Out> = (args: FleetSyncArgs<In>) => Out | Promise<Out>

/** The caller's view of the fleet, which every machine write answers with: read
 *  after the write, so it shows the grants the write changed. */
const machinesFor = async (env: FleetWriteEnv) =>
  await machinesForPrincipal({ machines: env.machines }, env.principal)

/** The machines a request's caller sees, from the api services' rows in any process (POD-8127). */
const machinesOfCaller = async (ctx: Context) =>
  await machinesForPrincipal(
    { machines: familyState(ctx).services.machines },
    (await fleetAuthzDeps(ctx)).principal,
  )

/** A machine or repository write's failure as its caller gets it: a refusal
 *  (an unknown machine, a relative repo path, a taken prefix) with its own code
 *  and words, anything else unchanged, which the transports answer as a fault
 *  with a log reference. Re-coding every throw as BAD_REQUEST with its cause
 *  chain sent store faults, SQL and all, to the client as a refusal (POD-7617). */
const badRequest = (e: unknown): never => {
  throw typedRefusal(e) ?? e
}

// ---------------------------------------------------------------------------
// machines.* — hub role
// ---------------------------------------------------------------------------

export const machineSetAssignmentHandler = async ({
  env,
  input,
}: FleetSyncArgs<{
  id: string
  assignment: import('@podium/model').MachineServiceAssignment
  requestId: string
}>) => {
  await env.machines.changeAssignment(asMachineId(input.id), input.assignment, input.requestId)
  return await machinesFor(env)
}

/** A `machine.update` effect record (POD-6417): the release feed, then the grant. */
export const machineApplyUpdateHandler = async ({ ctx, input }: FleetArgs<{ id: string }>) => {
  const machineId = asMachineId(input.id)
  const row = await runMachineEffect(ctx, {
    command: 'machines.applyUpdate',
    kind: MACHINE_UPDATE_KIND,
    machineId,
    input: {},
    waitMs: MACHINE_UPDATE_WAIT_MS,
  }).catch((error: unknown) => {
    // The machine went away between the gate and the run: the route's answer.
    if (error instanceof TRPCError && error.message === 'machine not found') {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'machine not found' })
    }
    throw error
  })
  return {
    machines: await machinesOfCaller(ctx),
    outcome: row.result as MachineApplyOutcome,
  }
}

export const machineShareHandler = async ({
  env,
  input,
}: FleetSyncArgs<{
  id: string
  grantee: string
  verb: 'see' | 'use' | 'manage'
  acknowledgeSharedMachine?: boolean
}>) => {
  const authz = env.authz
  const principal = authz.principal
  const attribution = attributionOf(principal)
  if (attribution.onBehalfOf === null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'machine sharing requires a human owner' })
  }
  await env.machines.shareMachine(asMachineId(input.id), input.grantee, input.verb, {
    actor: attribution.actor,
    onBehalfOf: attribution.onBehalfOf,
    manage: fleetUsePredicate(authz, 'manage'),
    // A transport caller must have seen the shared-machine warning (POD-6300).
    acknowledgeSharedMachine: input.acknowledgeSharedMachine === true,
  })
  return await machinesFor(env)
}

export const machineUnshareHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ id: string; grantee: string; verb: 'see' | 'use' | 'manage' }>) => {
  const authz = env.authz
  const owner = onBehalfOfUser(authz.principal)
  if (owner === null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'machine sharing requires a human owner' })
  }
  await env.machines.unshareMachine(asMachineId(input.id), input.grantee, input.verb, owner, {
    manage: fleetUsePredicate(authz, 'manage'),
    attribution: settingsAuditAttribution(authz.principal),
  })
  return await machinesFor(env)
}

/**
 * Hand a machine to another person (POD-1480) — the surface D19.4d's ownership
 * transition never had.
 *
 * The OUTGOING owner is read off the transport principal and the INCOMING one
 * off the input, and that asymmetry is the whole security shape: a frame may
 * nominate a recipient, it may not nominate who is asking (ADR 3 D7). A
 * principal with no human behind it — the in-process system principal — cannot
 * own a machine and therefore cannot give one away.
 */
export const machineTransferOwnershipHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ id: string; newOwnerUserId: UserId }>) => {
  const authz = env.authz
  const owner = onBehalfOfUser(authz.principal)
  if (owner === null) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'machine ownership transfer requires a human owner',
    })
  }
  try {
    await env.machines.transferMachineOwnership(
      asMachineId(input.id),
      input.newOwnerUserId,
      owner,
      {
        manage: fleetUsePredicate(authz, 'manage'),
        attribution: settingsAuditAttribution(authz.principal),
      },
    )
  } catch (e) {
    return badRequest(e)
  }
  return await machinesFor(env)
}

/** Explicit adoption defaults to the authenticated human, never an inferred owner. */
export const machineAdoptHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ id: string; newOwnerUserId?: UserId }>) => {
  const authz = env.authz
  const actor = onBehalfOfUser(authz.principal)
  const recipient = input.newOwnerUserId ?? actor
  if (recipient === null || actor === null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'adoption requires a human recipient' })
  }
  try {
    await env.machines.adoptMachine(asMachineId(input.id), recipient, actor, {
      manage: fleetUsePredicate(authz, 'manage'),
      attribution: settingsAuditAttribution(authz.principal),
    })
  } catch (e) {
    return badRequest(e)
  }
  return await machinesFor(env)
}

export const machineSupersedeHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ id: MachineId; replacementId: MachineId }>) => {
  const authz = env.authz
  const actor = onBehalfOfUser(authz.principal)
  if (actor === null)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'supersession requires a human administrator',
    })
  try {
    await env.machines.supersedeMachine(input.id, input.replacementId, actor, {
      manage: fleetUsePredicate(authz, 'manage'),
      attribution: settingsAuditAttribution(authz.principal),
    })
  } catch (error) {
    return badRequest(error)
  }
  return await machinesFor(env)
}

export const machineRevokeHandler = async ({ env, input }: FleetSyncArgs<{ id: string }>) => {
  await env.machines.revokeMachine(asMachineId(input.id), {
    attribution: settingsAuditAttribution(env.principal),
  })
  return await machinesFor(env)
}

/**
 * Uninstall Podium from a machine and remove it (managed installs §12 item 14). An adapter over
 * the `machine.uninstall` command (POD-8116, `uninstall-route.ts`): the record is created as the
 * caller and waited for in the database; the route answers each home edit's outcome and the
 * machines the caller sees now. The machine leaves by the background worker's job.
 */
export const uninstallMachineHandler = async ({
  ctx,
  input,
}: FleetArgs<{ id: string; force?: boolean }>) => {
  const answer = await uninstallThroughCommand(ctx, {
    id: asMachineId(input.id),
    ...(input.force ? { force: true } : {}),
  })
  return {
    machines: await machinesOfCaller(ctx),
    ...answer,
  }
}

/** How long `machines.moveServer` waits for its record to name its operation. */
export const SERVER_MOVE_START_WAIT_MS = 60_000

/**
 * Move authority only after the target reports a durable promotion. An adapter
 * (POD-6358): the request is a `server.move` effect record created through
 * `sync.submit` as this caller, run by the Operations engine; the route waits
 * until the record names its operation and answers as it always did.
 */
export const machineMoveServerHandler = async ({
  ctx,
  input,
}: FleetArgs<z.infer<typeof machineMoveServerInput>>) => {
  // From the data composition's store, in any process (POD-8127); a server without a machine of
  // its own is not the single-process self-hosted server a move runs on (POD-8160).
  const store = familyState(ctx).store
  if (store.hostMachine === null)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SELF_HOSTED_ONLY_MESSAGE })
  // A move to Podium Cloud (POD-9041): the grant is held sealed here and the record names it by
  // its SHA-256 only. A move to a machine: the input's own checks answer as before.
  let effectInput: ServerMoveEffectInput
  let effectTarget: { kind: 'machine'; id: string }
  if ('hosted' in input) {
    const origin = normalizedHostedOrigin({
      origin: input.hosted.origin,
      confirmation: input.confirmation,
    })
    const grantSha256 = await holdHostedGrant(store, input.hosted.grant)
    effectInput = { hosted: { origin, grantSha256 }, confirmation: input.confirmation }
    effectTarget = { kind: 'machine', id: store.hostMachine.id }
  } else {
    resolvedTransferPort(input, normalizedPublicUrl(input))
    effectInput = input
    effectTarget = { kind: 'machine', id: input.targetMachineId }
  }
  const id = mintDeviceId('eff_')
  const { reply, cause } = await submitFromRoute(ctx, {
    command: 'effects.create',
    input: {
      id,
      kind: SERVER_MOVE_EFFECT_KIND,
      target: effectTarget,
      input: effectInput,
    },
  })
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    throw refusalAsTrpcError('machines.moveServer', reply.refusal)
  }
  const row = await awaitEffect(
    { repo: store.effects, localRefresh: localRefreshOf(store) },
    id,
    (r) => linkedOperationId(r) !== undefined,
    SERVER_MOVE_START_WAIT_MS,
  )
  const operationId = row === undefined ? undefined : linkedOperationId(row)
  if (operationId === operationIdForEffect(id)) return { started: true as const, operationId }
  if (operationId !== undefined) return { started: false as const, alreadyRunning: operationId }
  if (row?.status === 'failed' && row.error?.code === 'no-operation-kind') {
    throw new Error('server-move operation kind is unavailable')
  }
  throw new TRPCError({
    code: row?.status === 'failed' ? 'PRECONDITION_FAILED' : 'TIMEOUT',
    message:
      row?.error?.message ??
      `The server move request ${id} has not started yet; its status shows on every device.`,
  })
}

export const machinePairingCodeHandler = async ({
  ctx,
  input,
}: FleetArgs<
  | {
      copyAgentCredentials?: boolean
      podiumManaged?: boolean
      replaceMachineId?: string
      clientRegistration?: { machineId: string; publicKey?: string }
    }
  | undefined
>): Promise<{
  code: string
  joinCommand: string | null
}> => {
  // Refuse before minting touches either the rate counter or the grant.
  const { store, services } = familyState(ctx)
  if (store.transferFenceActive) throw serverMoveRefusal()

  // WHO THE MACHINE WILL BELONG TO IS DECIDED HERE, AT MINT (POD-1079, ADR 9 D6
  // M3: "a newly paired machine is private to its pairer").
  //
  // Resolved from the transport principal, never from the pair frame: the daemon
  // that later redeems this code supplies its own id, name and hostname, and if
  // it could also supply an owner then pairing would be an identity claim from a
  // payload (ADR 3 D7). A code minted by nobody — a system principal, which has
  // no human — carries `null`, and a machine paired with it is owned by nobody
  // and usable by nobody, which is the fail-closed arm rather than a crash.
  // The machines from rows (POD-8188): every process mints and checks a code.
  const machines = services.machines
  const { principal } = await fleetAuthzDeps(ctx)
  const pairer = onBehalfOfUser(principal)
  if (input?.clientRegistration) {
    if (principal.kind !== 'user' || principal.capability.role !== 'admin' || pairer === null)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'client registration requires an authenticated administrator login',
      })
    const code = await machines.mintClientRegistrationCode(
      { ...input.clientRegistration, machineId: asMachineId(input.clientRegistration.machineId) },
      pairer,
    )
    return { code, joinCommand: null }
  }
  if (input?.replaceMachineId) {
    const row = await store.machines.getMachine(asMachineId(input.replaceMachineId))
    const authorized =
      principal.kind !== 'system' &&
      (principal.capability.role === 'admin' ||
        (pairer !== null &&
          (await machines.effectiveOwner(asMachineId(input.replaceMachineId))) === pairer))
    if (!authorized)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'replacement requires an administrator or the machine grantee',
      })
    if (!row?.revokedAt)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'replacement requires a revoked machine',
      })
  } else if (principal.kind !== 'user' || pairer === null) {
    // NEW ENROLLMENT IS ANY MEMBER'S, FOR THEIR OWN CUSTODY (POD-6883). The fleet
    // gate has already required an enabled account; the machine goes into the
    // minter's custody with their `use`, exactly as an admin's does. An agent
    // never mints one: a machine is a person's to bring.
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'new enrollment requires a signed-in member',
    })
  }
  // The code is bound to the minter as they are now: any change to their
  // authority (disable, removal, role) ends it at redeem (`enrollment.ts`).
  const ownerAuthzGeneration =
    pairer === null ? undefined : await machines.ownerAuthzGeneration(pairer)
  const grant = {
    ...(pairer === null ? {} : { ownerUserId: pairer }),
    ...(ownerAuthzGeneration === undefined ? {} : { ownerAuthzGeneration }),
    ...(input?.copyAgentCredentials ? { copyAgentCredentials: true } : {}),
    podiumManaged: input?.podiumManaged ?? true,
  }
  const code = input?.replaceMachineId
    ? await machines.mintReplacementPairingCode(
        asMachineId(input.replaceMachineId),
        grant,
        principal.capability.role === 'admin',
      )
    : await machines.mintPairingCode(grant)

  // The tRPC adapter adds the join line once, using the router's port.
  return { code, joinCommand: null }
}

/**
 * The `podium join …` line for a minted code, from the composition's port. Apart
 * from the mint because the port is the router's (`router.ts`): the plain
 * registration mints, and its route adds the line (POD-6593).
 */
export async function pairingJoinCommand(
  { ctx, input, ports }: FleetArgs<{ podiumManaged?: boolean } | undefined>,
  code: string,
): Promise<string | null> {
  return ports.joinCommand(
    code,
    input?.podiumManaged ?? true,
    ctx.workspaceId,
    // The workspace's settings are available even when only another process runs machines.
    await familyState(ctx).services.machines.fleetChannel(),
    ctx.daemonInstallerUrl,
  )
}

/**
 * REFUSE BEFORE ROUNDTRIPPING (POD-2700 §2.5).
 *
 * Every handler below reaches through a machine's daemon to touch its disk —
 * browse, clone, create, rename, scan. Without this the caller's reward for
 * naming a machine that runs no daemon is a 35-second "no daemon answered"
 * timeout, indistinguishable from a flaky network, and for an OFFLINE machine
 * the queued op may still run later. Naming the axis up front is the difference
 * between "wake it up" and "it can never do this".
 *
 * The `use` axis is already decided a layer above, by `authz.ts`'s per-command
 * gate, so this adds the structural and liveness ones — the two that were
 * missing.
 */
const requireRepoHost = async (
  ctx: Context,
  machineId: MachineId,
  action: string,
): Promise<void> => {
  // Its refusals are typed with their words (POD-7617); a fault stays a fault.
  // From the machine rows and `machine_links` (POD-8190), in any process.
  await familyState(ctx).services.machines.requireCapability(machineId, HOST_REPOS, action)
}

// ---------------------------------------------------------------------------
// repos.*
// ---------------------------------------------------------------------------

async function addRepo(env: FleetWriteEnv, path: string, machineId?: MachineId, prefix?: string) {
  const prepared = env.repoAdds?.get(path)
  if (prepared?.status === 'rejected') throw prepared.reason
  if (prepared?.status === 'fulfilled') {
    await env.repos.addPrepared(env.writer, prepared.value, prefix)
  } else {
    await env.repos.add(env.writer, path, machineId, prefix)
  }
}

export const repoAddHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ path: string; machineId?: MachineId; prefix?: string }>) => {
  try {
    await addRepo(env, input.path, input.machineId, input.prefix)
  } catch (e) {
    badRequest(e)
  }
  return await env.repos.list()
}

/**
 * Each path is added independently so one bad entry does not drop the rest, and
 * the failures come BACK rather than being thrown — the selection screen renders
 * them. Preserved exactly; see the contract's rationale for why this is a
 * separate command rather than `repos.add` over a list.
 */
export const repoAddManyHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ paths: string[]; machineId?: MachineId }>) => {
  const failed: { path: string; message: string }[] = []
  for (const path of input.paths) {
    try {
      // A refused path is refused before it writes (`RepoRegistry.add` checks
      // first), so the rest still register in the same unit of work.
      await addRepo(env, path, input.machineId)
    } catch (e) {
      failed.push({ path, message: failureTextLogged(e, log, 'repo add failed') })
    }
  }
  return { repos: await env.repos.list(), failed }
}

export const repoRemoveHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ path: string; machineId?: MachineId }>) => {
  await env.repos.remove(env.writer, input.path, input.machineId)
  return await env.repos.list()
}

export const repoSetPrefixHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ path: string; prefix: string; machineId?: MachineId }>) => {
  try {
    await env.repos.setPrefix(env.writer, input.path, input.prefix, input.machineId)
  } catch (e) {
    badRequest(e)
  }
  return await env.store.repos.listRepos()
}

/**
 * The branch was checked on the machine at the target check, before the unit
 * of work (`sync-write.ts`, POD-6417): here it is only stored.
 */
export const repoSetDefaultParentBranchHandler = async ({
  env,
  input,
}: FleetSyncArgs<{ path: string; branch: string | null; machineId?: MachineId }>) => {
  try {
    await env.repos.storeDefaultParentBranch(env.writer, input.path, input.branch, input.machineId)
  } catch (e) {
    badRequest(e)
  }
  return await env.store.repos.listRepos()
}

/**
 * A clone is the machine command `repo.clone` (POD-8082): the route waits for its record, and the
 * command's end registered the repository in whichever process ended it.
 */
export const repoCloneGithubHandler = async ({
  ctx,
  input,
}: FleetArgs<{ machineId: MachineId; repository: string; destination: string }>) => {
  const path = await cloneThroughCommand(ctx, input)
  return { path, repos: await ctx.repos.list() }
}

/**
 * THE PICKER'S WRITE PATH (POD-1295), as effect records (POD-6417).
 *
 * Each asks for a saved machine command through effects.create and waits on its database
 * record. Creation checks rows; offline machines keep the request waiting for up to 60 s.
 */
const folderFailure = (code: string | undefined) =>
  code === DIR_OP_FAILED || code === 'already-exists'
    ? ('BAD_REQUEST' as const)
    : ('PRECONDITION_FAILED' as const)

export const repoCreateFolderHandler = async ({
  ctx,
  input,
}: FleetArgs<{ machineId: MachineId; parentPath: string; name: string }>) => {
  const row = await runMachineEffect(ctx, {
    command: 'repos.createFolder',
    kind: FOLDER_CREATE_KIND,
    machineId: input.machineId,
    input: { parentPath: input.parentPath, name: input.name },
    waitMs: FOLDER_EFFECT_WAIT_MS,
    failedCode: folderFailure,
  })
  return { path: (row.result as FolderEffectResult).path }
}

export const repoCreateRepoHandler = async ({
  ctx,
  input,
}: FleetArgs<{ machineId: MachineId; parentPath: string; name: string }>) => {
  const row = await runMachineEffect(ctx, {
    command: 'repos.createRepo',
    kind: REPO_CREATE_KIND,
    machineId: input.machineId,
    input: { parentPath: input.parentPath, name: input.name },
    waitMs: FOLDER_EFFECT_WAIT_MS,
    failedCode: folderFailure,
  })
  return { path: (row.result as FolderEffectResult).path, repos: await ctx.repos.list() }
}

export const repoRenameFolderHandler = async ({
  ctx,
  input,
}: FleetArgs<{
  machineId: MachineId
  parentPath: string
  currentName: string
  name: string
}>) => {
  const row = await runMachineEffect(ctx, {
    command: 'repos.renameFolder',
    kind: FOLDER_RENAME_KIND,
    machineId: input.machineId,
    input: { parentPath: input.parentPath, currentName: input.currentName, name: input.name },
    waitMs: FOLDER_EFFECT_WAIT_MS,
    failedCode: folderFailure,
  })
  return { path: (row.result as FolderEffectResult).path }
}

// ---------------------------------------------------------------------------
// discovery.* — the `use` family
// ---------------------------------------------------------------------------

/**
 * THE FAN-OUT IS NARROWED, NOT REFUSED (POD-1079).
 *
 * This is the one fleet command whose input names no machine: it refreshes every
 * ONLINE machine. The gate cannot turn that into a single yes/no, so it hands
 * down the predicate instead and the scan visits only the machines this
 * principal holds `use` on. Refusing the whole command whenever one machine in
 * the fleet was somebody else's would make a shared instance unusable; scanning
 * them all would walk a colleague's filesystem through their daemon, which is
 * precisely what `use` is a boundary against.
 */
/**
 * Look again at every machine the caller may use (POD-6644). The checkouts the
 * scans find reach every device as `checkout` records; the reply is only the
 * scans' diagnostics, a request answer for the view that asked. No client asks
 * this at boot: the records are the boot read.
 */
export const discoveryRefreshReposHandler = async ({ ctx }: FleetArgs<void>) => ({
  diagnostics: await ctx.repos.rescanUsable(fleetUsePredicate(await fleetAuthzDeps(ctx), 'use')),
})

/** A `folder.scan` effect record (POD-6396). */
export const discoveryScanFolderHandler = async ({
  ctx,
  input,
}: FleetArgs<{ path: string; maxDepth?: number; machineId?: MachineId }>) => {
  // The machine is optional here; when it is omitted the scan resolves through
  // `defaultMachine()`. The checkout query checks hosting and liveness in
  // the process that runs the effect, so api processes need no local link.
  const machineId = input.machineId ?? (await familyState(ctx).services.machines.defaultMachine())
  const row = await runMachineEffect(ctx, {
    command: 'discovery.scanFolder',
    kind: FOLDER_SCAN_KIND,
    machineId,
    input: {
      path: input.path,
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
    },
    waitMs: FOLDER_SCAN_WAIT_MS,
  })
  return row.result as ScanReposResult
}

/** A `machine.scan` effect record (POD-6396); the same scan already running there is joined. */
export const discoveryScanMachineHandler = async ({
  ctx,
  input,
}: FleetArgs<{ machineId: MachineId; deep?: boolean; atPath?: string }>) => {
  const scan: MachineScanInput = {
    deep: input.deep ?? true,
    ...(input.atPath === undefined ? {} : { atPath: input.atPath }),
  }
  const row = await runMachineEffect(ctx, {
    command: 'discovery.scanMachine',
    kind: MACHINE_SCAN_KIND,
    machineId: input.machineId,
    input: scan,
    waitMs: MACHINE_SCAN_WAIT_MS,
    joins: (running) => sameScan(running, scan),
  })
  return row.result as MachineDiscoveryResult
}
