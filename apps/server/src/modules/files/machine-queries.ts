/** File viewer queries: authorize from stored facts; fill the daemon's sandbox here. */
import {
  HOST_REPOS,
  isMachinePathWithinRoot,
  machineRejectionMessage,
  resolveMachinePath,
} from '@podium/model'
import { MACHINE_QUERY_KINDS, type QueryParsedRequest } from '@podium/protocol'
import { knownPathsFor } from '../../file-relay-policy'
import { isPrivateOwner } from '../../private-resources'
import { inferRepoFromRoots } from '../../repo-registry'
import { defineQueryKind, type ForMachineContext, type MayAskInput } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { runtimeTranscriptDeltaFromEvent } from '../sessions/runtime-transcript'
import { mergeTranscriptItems } from '../sessions/transcript-merge'

const K = MACHINE_QUERY_KINDS
type ReadRequest = QueryParsedRequest<typeof K.fileRead>
type ListRequest = QueryParsedRequest<typeof K.fileList>

function forbidden(message: string): never {
  throw new MachineQueryRefused('forbidden', message)
}

async function mayRead(input: MayAskInput<typeof K.fileRead> | MayAskInput<typeof K.fileList>) {
  const { request, machineId, member, store, mayUseMachine, machines } = input
  if ('sessionId' in request) {
    const row = await store.sessions.loadSession(request.sessionId)
    if (!row || row.machineId !== machineId || !isPrivateOwner(member, row.ownerUserId)) {
      forbidden('session not found')
    }
  } else {
    // Privacy precedes the root check: a refused member learns nothing about another checkout.
    if (!(await mayUseMachine(member, machineId))) forbidden('checkout not found')
    await repositoryRoot(request.root, { store, machineId })
  }
  const rejection = await machines.capabilityRejection(machineId, HOST_REPOS)
  if (rejection && rejection !== 'offline' && rejection !== 'reconnecting') {
    forbidden(
      machineRejectionMessage(await machines.machineName(machineId), rejection, 'read files'),
    )
  }
}

async function repositoryRoot(
  root: string,
  { store, machineId }: Pick<ForMachineContext, 'store' | 'machineId'>,
): Promise<string> {
  const repo = inferRepoFromRoots(await store.repos.listRepoPaths(machineId), root)
  return repo ?? forbidden('root is not a known repository path')
}

function contained(root: string, path: string, knownPath = false): string {
  const absolute = resolveMachinePath(root, path)
  if (!knownPath && !isMachinePathWithinRoot(root, absolute)) forbidden('outside workspace')
  return absolute
}

/**
 * Fill a read's sandbox from stored facts: the session row's cwd and its transcript-known paths,
 * or the registered repository of a root. `file.asset` (`asset-query.ts`) prepares the same way.
 */
export async function prepareFileRead(
  request: ReadRequest,
  ctx: ForMachineContext,
): Promise<ReadRequest> {
  if ('sessionId' in request) {
    const row = await ctx.store.sessions.loadSession(request.sessionId)
    if (!row || row.machineId !== ctx.machineId) forbidden('session not found')
    // The same durable transcript projection used to restore a parked session, without a Session.
    const events = await ctx.store.events.listRuntimeTranscriptEvents(request.sessionId)
    const reset = events.findLastIndex((event) => event.t === 'transcript-reset')
    const items = mergeTranscriptItems(
      [],
      events
        .slice(Math.max(0, reset))
        .flatMap((event) => runtimeTranscriptDeltaFromEvent(event)?.items ?? []),
    )
    const knownPath = knownPathsFor(items).has(request.path)
    return {
      sessionId: request.sessionId,
      cwd: row.cwd,
      path: contained(row.cwd, request.path, knownPath),
      knownPath,
    }
  }
  const repoRoot = await repositoryRoot(request.root, ctx)
  return {
    root: request.root,
    cwd: request.root,
    path: contained(request.root, request.path),
    knownPath: false,
    repoRoot,
  }
}

defineQueryKind({
  kind: K.fileRead,
  serverFields: ['cwd', 'knownPath', 'repoRoot'],
  mayAsk: mayRead,
  forMachine: prepareFileRead,
})

defineQueryKind({
  kind: K.fileList,
  serverFields: ['repoRoot'],
  mayAsk: mayRead,
  forMachine: async (request: ListRequest, ctx) => ({
    root: request.root,
    path: contained(request.root, request.path ?? request.root),
    repoRoot: await repositoryRoot(request.root, ctx),
  }),
})
