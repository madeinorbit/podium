/**
 * THE REQUEST BROKER STAYS GONE (POD-8079).
 *
 * The server once asked a machine through one general request broker: it sent a request frame
 * with a request id, kept a promise for it in a map in this process, and settled it from the
 * machine's `*Result` frame. A server restart, a second server process or a lost link lost the
 * answer. Every use became a machine command (stored, delivered again, ended by a report), a
 * machine query (POD-8022) or a transport of its own, and the broker was deleted.
 *
 * Three checks keep it that way:
 *
 * 1. No source file in `apps/` or `packages/` names the broker or its parts.
 * 2. Every frame on the machine link that carries a `requestId`, or whose type ends in `Request`
 *    or `Result`, is listed below with the reason it may exist. A new request/result pair fails
 *    here until it is listed, and a listed frame that is gone fails too.
 * 3. No server module keeps a map of pending answers (`map.set(id, { …resolve / settle… })`)
 *    outside the files listed below, with the same two-way check.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { MachineSupervisorControlMessage, MachineSupervisorMessage } from '@podium/protocol'
import { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import type { z } from 'zod'

const SERVER_SRC = join(import.meta.dirname, '..')
const REPO = join(SERVER_SRC, '..', '..')
const SELF = relative(REPO, join(import.meta.dirname, 'request-broker-absence.test.ts'))

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) sourceFiles(full, acc)
    else if (/\.(ts|tsx)$/.test(entry)) acc.push(full)
  }
  return acc
}

/** The `src` folder of every app and package. */
function workspaceSources(): string[] {
  const files: string[] = []
  for (const group of ['apps', 'packages']) {
    for (const name of readdirSync(join(REPO, group))) {
      const src = join(REPO, group, name, 'src')
      try {
        if (statSync(src).isDirectory()) sourceFiles(src, files)
      } catch {
        // A package without a `src` folder holds no code of this kind.
      }
    }
  }
  return files
}

/** The broker, its port, its kinds, its settle door, the service built on it, and their files. */
const BROKER_NAMES = [
  'DaemonRequestBroker',
  'DaemonRequestPort',
  'DaemonRequestKind',
  'daemonRequestKind',
  'requestDaemon',
  'settleDaemonReply',
  'DaemonRpcService',
  'RpcDaemonPort',
  'RpcDaemonFrame',
  'modules/daemon-request',
  'machines/rpc',
]

/**
 * Every frame on the machine link that looks like one half of a request and its result, with the
 * reason it may. None of them is answered into a promise held by a general correlator.
 */
const REQUEST_LIKE_FRAMES: Record<string, string> = {
  // The daemon asks and the server answers (the server holds nothing for these).
  terminalInputResult: 'the daemon receipt for terminal input (ADR 12); applied from the frame',
  agentRelayRequest: 'the agent command relay: a CLI call inside a session asks (ADR 7 D2)',
  agentRelayResult: 'the answer to agentRelayRequest',
  sessionStartMaterialRequest: "a session.run command's start material, asked by the daemon",
  sessionStartMaterial: 'the answer to sessionStartMaterialRequest (POD-7680)',
  machineCommandFileRead: 'a running machine command reads its file (POD-8060); the daemon asks',
  machineCommandFileData: 'the answer to machineCommandFileRead',
  machineCommandFileWrite: 'a running machine command writes its file (POD-8071); the daemon asks',
  machineCommandFileWritten: 'the answer to machineCommandFileWrite',
  // The history backfill (POD-9060): the daemon asks; the server answers from rows.
  // A sandbox's git (POD-9341): its daemon asks; the server answers from the member's own sources.
  gitCredentialRequest: 'a sandbox daemon asks for a git login for one address',
  gitCredential: 'the answer to gitCredentialRequest',
  gitIdentityRequest: 'a sandbox daemon asks for the name its commits carry',
  gitIdentity: 'the answer to gitIdentityRequest',
  machineUploadTokenRequest: 'the daemon asks for an upload token (POD-9060)',
  machineUploadToken: 'the answer to machineUploadTokenRequest',
  chatHistoryListRequest: 'the daemon asks which sessions need their history (POD-9060)',
  chatHistoryList: 'the answer to chatHistoryListRequest',
  chatHistoryResult: 'the daemon says what became of a session history (POD-9060)',
  chatHistoryResultSaved: 'the answer to chatHistoryResult',
  // The browser-open flow: the daemon asks a person's client app; nothing on the server waits.
  sessionOpenUrl: 'an agent asks to open a link; a client app answers',
  sessionOpenUrlResult: 'what became of the link, applied from the frame',
  sessionOpenUrlCallback: "the client app's answer, passed on to the daemon",
  sessionOpenUrlDismiss: "the client app's dismissal, passed on to the daemon",
  // Facts applied from the frame.
  machineSessionsHeldRequest: 'the held-session census after a connect (POD-7684)',
  machineSessionsHeld: 'the census, applied from the frame; nothing waits for it',
  sessionKillResult: 'a kill receipt, applied from the frame; nothing waits for it',
  // The server move's own transport over this process's links (POD-8122, POD-8356 exception).
  serverTransferPrepareRequest: 'a server move leg (POD-8356)',
  serverTransferChunkRequest: 'a server move leg (POD-8356)',
  serverTransferValidateRequest: 'a server move leg (POD-8356)',
  serverTransferPromoteRequest: 'a server move leg (POD-8356)',
  serverTransferAbortRequest: 'a server move leg (POD-8356)',
  serverTransferAcknowledgeRequest: 'a server move leg (POD-8356)',
  serverTransferInspectRequest: 'a server move leg (POD-8356)',
  serverTransferResult: "the answer to a server move's transfer leg (POD-8356)",
  serverEndpointProbeRequest: 'a server move leg (POD-8356)',
  serverEndpointCommitRequest: 'a server move leg (POD-8356)',
  serverEndpointResumeRequest: 'a server move leg (POD-8356)',
  serverEndpointResult: "the answer to a server move's endpoint leg (POD-8356)",
  // The update path, on the machine supervisor's link: never touched by this removal.
  updateSpaceCheck: 'the update space preview (the update path)',
  updateSpaceResult: 'the answer to updateSpaceCheck (the update path)',
}

/** Server files that may keep a map of pending answers, and why. */
const PENDING_ANSWER_MAPS: Record<string, string> = {
  'apps/server/src/modules/machine-queries/service.ts':
    'the machine query transport (POD-8022): asked once, refused at once without a link',
  'apps/server/src/modules/server-transfer/transport.ts':
    "the server move's own transport (POD-8122, POD-8356 exception)",
  'apps/server/src/modules/machines/update-space-requests.ts':
    'the update space preview on the supervisor link (the update path)',
  'apps/server/src/sync-worker/worker-client.ts':
    "the sync worker's transfer jobs: a process of this server, not a machine",
}

type FrameUnion = { readonly options: readonly z.ZodTypeAny[] }

function requestLikeFrames(): string[] {
  const unions: FrameUnion[] = [
    ControlMessage,
    DaemonMessage,
    MachineSupervisorControlMessage,
    MachineSupervisorMessage,
  ] as unknown as FrameUnion[]
  const found = new Set<string>()
  for (const union of unions) {
    for (const option of union.options) {
      const shape = (option as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>
      const type = (shape.type as z.ZodLiteral<string>).value
      if ('requestId' in shape || /(Request|Result)$/.test(type)) found.add(type)
    }
  }
  return [...found].sort()
}

/** `x.set(key, { … resolve | reject | settle | finish … })`: a promise's settle function kept by key. */
const PENDING_ANSWER =
  /\.set\(\s*[^,()]+,\s*\{[^{}]*?\b(resolve|reject|settle|finish)\b[^{}]*?\}\s*\)/s

describe('the request broker stays gone (POD-8079)', () => {
  it('no source names the broker or its parts', () => {
    const named: string[] = []
    for (const file of workspaceSources()) {
      const path = relative(REPO, file)
      if (path === SELF) continue
      const text = readFileSync(file, 'utf8')
      for (const name of BROKER_NAMES) if (text.includes(name)) named.push(`${path}: ${name}`)
    }
    expect(named).toEqual([])
  })

  it('every request or result frame on the machine link is listed with its reason', () => {
    expect(requestLikeFrames()).toEqual(Object.keys(REQUEST_LIKE_FRAMES).sort())
  })

  it('no server module keeps a map of pending machine answers outside the listed transports', () => {
    const holders: string[] = []
    for (const file of sourceFiles(SERVER_SRC)) {
      const path = relative(REPO, file)
      if (path.endsWith('.test.ts') || path.includes('/test-support/')) continue
      // The MCP route keeps a synchronous audit callback on the HTTP request.
      // Ignore just this entry so a machine reply map in the same file still fails.
      const source = readFileSync(file, 'utf8')
      const checked =
        path === 'apps/server/src/modules/assistant-mcp/route.ts'
          ? source.replace('this.admitted.set(request, { token, line, finish })', '')
          : source
      if (PENDING_ANSWER.test(checked)) holders.push(path)
    }
    expect(holders.sort()).toEqual(Object.keys(PENDING_ANSWER_MAPS).sort())
  })
})
