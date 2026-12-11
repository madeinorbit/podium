/**
 * A FILE'S BYTES FROM A MACHINE, AS A MACHINE QUERY (POD-8194).
 *
 * The file asset route (a picture, a PDF or a download a client app loads) and the issue
 * artifact pull read a file on a machine one slice at a time with `file.asset`: it asks, changes
 * nothing and is never saved. The artifact pull walks a folder with `file.list`, the query the
 * file browser asks (POD-8024; the snapshot's own listing request is gone, POD-8079). Every server process can ask it (the api role and the background
 * worker through the relay, POD-8030), because everything the server needs comes from rows: the
 * session row names the machine and the cwd, the registered repositories name a root's machine
 * and its repository. No resident session, no daemon link, no request broker.
 *
 * The kind is defined at module load. `relay.ts` and the link-less query service
 * (`machine-queries/without-links.ts`) import this module, so every server role defines it.
 */
import { isMachinePathWithinRoot, type MachineId, type SessionId } from '@podium/model'
import { type DirListAnswer, MACHINE_QUERY_KINDS, type QueryRequest } from '@podium/protocol'
import type { SessionStore } from '../../store'
import { defineQueryKind } from '../machine-queries/kinds'
import { isMachineQueryRefused, type MachineQueryRefused } from '../machine-queries/refusal'
import type { MachineQueryService } from '../machine-queries/service'
import { prepareFileRead } from './machine-queries'

export { ASSET_SLICE_BYTES } from '@podium/protocol'

const K = MACHINE_QUERY_KINDS

defineQueryKind({
  kind: K.fileAsset,
  // The sandbox is the server's, from rows: a caller's value is dropped before parsing.
  serverFields: ['cwd', 'knownPath', 'repoRoot'],
  // Asked by server code only (`askedBy: ['server']`): the route checks the person first.
  forMachine: async (request, ctx) => ({
    ...(await prepareFileRead(request, ctx)),
    offset: request.offset,
    length: request.length,
  }),
})

/** Where the bytes are: a session's file, or a file under a checkout root on a named machine. */
export type AssetTarget =
  | { readonly sessionId: SessionId; readonly path: string }
  | { readonly machineId: MachineId; readonly root: string; readonly path: string }

/** One slice: the bytes and the whole file's size, or why there are none, in today's words. */
export type AssetSlice =
  | {
      readonly ok: true
      /** The whole file's size, not the slice's. */
      readonly size: number
      readonly contentType: string
      readonly bytes: Buffer
    }
  | { readonly ok: false; readonly error: string; readonly tooLarge?: true }

export interface AssetReadPorts {
  readonly queries: Pick<MachineQueryService, 'ask'>
  readonly store: { readonly sessions: Pick<SessionStore['sessions'], 'loadSession'> } & {
    readonly machines: Pick<SessionStore['machines'], 'getMachine'>
  }
}

/**
 * Read `length` bytes at `offset` (at most {@link ASSET_SLICE_BYTES}). A session's machine
 * comes from its row; a refusal is answered with the words the old request answered, so the
 * route and the artifact pull keep their status codes and texts. Asks once; never retries.
 */
export async function readAssetSlice(
  ports: AssetReadPorts,
  target: AssetTarget,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<AssetSlice> {
  let machineId: MachineId
  let request: QueryRequest<typeof K.fileAsset>
  if ('sessionId' in target) {
    const row = await ports.store.sessions.loadSession(target.sessionId)
    if (!row) return { ok: false, error: 'no session' }
    machineId = row.machineId
    request = { sessionId: target.sessionId, path: target.path, offset, length }
  } else {
    machineId = target.machineId
    request = { root: target.root, path: target.path, offset, length }
  }
  try {
    const answer = await ports.queries.ask(K.fileAsset, machineId, request, { signal })
    return {
      ok: true,
      size: answer.size,
      contentType: answer.contentType,
      bytes: Buffer.from(answer.dataBase64, 'base64'),
    }
  } catch (error) {
    if (!isMachineQueryRefused(error)) throw error
    return { ok: false, ...(await refusalWords(ports, machineId, error)) }
  }
}

/**
 * The entries of one folder under a registered root on a machine: `file.list`, asked by server
 * code, its sandbox the root's registered repository. A refusal is a listing that is not `ok`,
 * in the same words as a refused slice. Asks once; never retries.
 */
export async function listMachineDir(
  ports: Pick<AssetReadPorts, 'queries' | 'store'>,
  target: { readonly machineId: MachineId; readonly root: string; readonly path: string },
): Promise<DirListAnswer> {
  try {
    return await ports.queries.ask(K.fileList, target.machineId, {
      root: target.root,
      path: target.path,
    })
  } catch (error) {
    if (!isMachineQueryRefused(error)) throw error
    const { error: words } = await refusalWords(ports, target.machineId, error)
    return { ok: false, path: target.path, entries: [], error: words }
  }
}

/** Today's words for a refusal: the offline sentences name the machine, as the broker's did. */
async function refusalWords(
  ports: Pick<AssetReadPorts, 'store'>,
  machineId: MachineId,
  refusal: MachineQueryRefused,
): Promise<{ readonly error: string; readonly tooLarge?: true }> {
  switch (refusal.reason) {
    case 'machine-offline':
      return { error: `machine '${await machineName(ports, machineId)}' is offline` }
    case 'link-lost':
      return {
        error: `machine '${await machineName(ports, machineId)}' went offline before it answered; the request may have run`,
      }
    case 'timeout':
      return { error: 'timeout' }
    case 'result-too-large':
      return { error: refusal.message, tooLarge: true }
    default:
      // `failed` and `forbidden` carry the daemon's or the preparation's word ('not found',
      // 'outside workspace', 'session not found'); the rest the mechanism's sentence.
      return { error: refusal.message }
  }
}

async function machineName(
  ports: Pick<AssetReadPorts, 'store'>,
  machineId: MachineId,
): Promise<string> {
  try {
    return (await ports.store.machines.getMachine(machineId))?.name ?? machineId
  } catch {
    // The id says which machine as well as the name would.
    return machineId
  }
}

/**
 * The machine of a root that names none, from rows: the one machine with a registered repository
 * that holds `root` (as `RepoRegistry.machinesForRoot` reads it). Undefined when none or several
 * do; the old request took the first machine with a live link instead, which an api process does
 * not know.
 */
export async function assetRootMachine(
  store: { readonly repos: Pick<SessionStore['repos'], 'listRepos'> },
  root: string,
): Promise<MachineId | undefined> {
  const machines = new Set(
    (await store.repos.listRepos())
      .filter((repo) => isMachinePathWithinRoot(repo.path, root))
      .map((repo) => repo.machineId),
  )
  return machines.size === 1 ? [...machines][0] : undefined
}
