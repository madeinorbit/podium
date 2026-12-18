/**
 * THE PIPE BETWEEN SERVER PROCESSES FOR MACHINE QUERIES (POD-8030; design POD-8009 section 5.2).
 *
 * A server process that holds a machine's link (the link holder) listens on this pipe; any
 * server process can call it. One call passes one machine query and gets its result back:
 *
 *     { workspaceId, machineId, kind, request, timeoutMs, member?, callId? }   in
 *     { ok: true, answer } | { ok: false, reason, message? } | { held: false }
 *       | { unknown: true, message? }   out
 *
 * A LIVE CONTROL call (POD-8123) names its `callId`: the link holder sends it to the machine under
 * that id at most once, and answers `unknown` when it sent it and cannot say whether it happened.
 * The asker never calls twice for one action.
 *
 * One HTTP request per call (`POST /machine-query`). The caller names the workspace in a header
 * too so the listener can refuse excess calls with `busy` before reading a query body. Closing
 * the call is closing the request:
 * the link holder's handler gets an aborted signal and cancels the query on the machine, and an
 * asker whose link holder dies gets a broken call at once. Nothing is written or kept: the
 * request and the answer pass through the memory of the two processes and this pipe.
 *
 * A SECOND OPERATION, `holds` (`POST /holds`; POD-8180, design POD-8084 section 3.2 check 2):
 *
 *     { workspaceId, holder }   in
 *     { holder, loaded }        out
 *
 * asked by a process about to load a workspace live, of every other process a `machine_links`
 * row of that workspace names. `holder` in the answer is the id of the process that answered,
 * `loaded` whether the workspace is in its live host now (also while it loads or drains).
 *
 * TWO MORE (POD-9106, the live directory; design POD-9105 sections 3 and 7):
 *
 * - `ready` (`POST /ready`, `{}` in, `{ holder, ready, takes }` out): asked by the live directory
 *   of an api process before it places a workspace on this process: whether it is ready and
 *   takes new workspaces live.
 * - `release` (`POST /release`, `{ workspaceId, holder }` in, `{ holder, released }` out): asked
 *   by the process an operator moves a workspace to, of its holder: drain it here (reason
 *   `moved`, which clears the lease and closes its sockets with 4503). Answered once the drain
 *   ended.
 *
 * TWO ADAPTERS, one interface ({@link LinkHolderPipe}):
 * - LOCAL ({@link socketLinkHolderPipe}): a Unix socket in the server's state folder (folder
 *   0700, socket 0600), the shape of the Sync child's pipe (`gateway/sync-pipe.ts`); the file's
 *   permissions are the sign-in. On Windows a loopback port and a secret made at the start, which
 *   the background worker child is handed in its environment. A self-hosted server uses it, and
 *   its background worker child reaches the main process through it. Nothing to configure.
 * - NETWORK ({@link networkLinkHolderPipe}): an HTTP listener on an internal port, apart from the
 *   public listener. Every process reads its listen address, the address it advertises and a
 *   shared secret from its environment (`PODIUM_INTERNAL_*`, docs/configuration.md); every call
 *   carries the secret, compared in constant time, and a call without it is answered 401.
 *
 * TWO BUILDS ON ONE PIPE (POD-8484). During a rolling deploy the asker and the link holder may be
 * consecutive builds. So every shape here reads an object with fields it does not know (they
 * are dropped; a field a build adds is optional and safe to ignore), a refusal reason it does not
 * know reads as `failed` with its sentence, and a query kind the holder does not define is
 * answered `{ ok: false, reason: 'unknown-kind' }` (`service.ts`), which the asker treats as not
 * available here.
 *
 * PRIVATE. A kind that may carry a secret crosses only a pipe judged private
 * ({@link LinkHolderPipe.privateTo}): a Unix socket, a loopback address, an `https` address, or a
 * deployment that declares its internal path encrypted (`PODIUM_INTERNAL_ENCRYPTED`).
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import { MachineIdField, UserIdField } from '@podium/model'
import {
  MACHINE_QUERY_KIND_MAX,
  MACHINE_QUERY_MAX_ANSWER_BYTES,
  MACHINE_QUERY_MAX_TIMEOUT_MS,
  MACHINE_QUERY_MESSAGE_MAX,
  MachineQueryReason,
} from '@podium/protocol'
import { z } from 'zod'
import { runtimeCounters } from '../../runtime-health'
import { measureWorkspaceLoop, recordPipeCall } from '../../workspace-activity'

const log = createLogger('server:machine-query-pipe')

/** The path of a machine query. */
export const MACHINE_QUERY_PIPE_PATH = '/machine-query'
/** The path of the `holds` question (POD-8180). */
export const HOLDS_PIPE_PATH = '/holds'
/** The header a network call carries the deployment's secret in. */
export const PIPE_SECRET_HEADER = 'x-podium-internal-secret'
/** The workspace charged for a call, checked against the query before dispatch. */
export const PIPE_WORKSPACE_HEADER = 'x-podium-internal-workspace'
/** The largest body either way: the largest answer and room for its frame. */
const PIPE_MAX_BODY_BYTES = MACHINE_QUERY_MAX_ANSWER_BYTES + 64 * 1024
/** Two 256-character strings, even if every character is a six-byte JSON escape. */
const HOLDS_MAX_BYTES = 4096
/** Above the longest time limit a query may have, so the listener never ends a waiting call. */
const PIPE_IDLE_TIMEOUT_S = 255
/** The longest Unix socket path used in the state folder (the Sync child's rule). */
const MAX_SOCKET_PATH = 100

const PipeWorkspace = z.string().min(1).max(256)

/** One call: the query the asking process passes to the link holder. */
export const RelayCall = z
  .object({
    workspaceId: PipeWorkspace,
    machineId: MachineIdField,
    kind: z.string().min(1).max(MACHINE_QUERY_KIND_MAX),
    request: z.unknown(),
    timeoutMs: z.number().int().positive().max(MACHINE_QUERY_MAX_TIMEOUT_MS),
    /** The member who asked; the holder independently rechecks the kind's member access. */
    member: UserIdField.optional(),
    /** A live control call's id (POD-8123): the frame's id on the machine, sent at most once. */
    callId: z.string().uuid().optional(),
  })
  // Not strict: a field of the next build is dropped, not a refused call (POD-8484).
  .strip()
export type RelayCall = z.infer<typeof RelayCall>

/** What a call answers: the link holder's result, or that it holds no link to the machine. */
export const RelayResult = z.union([
  z.object({ ok: z.literal(true), answer: z.unknown() }).strip(),
  z
    .object({
      ok: z.literal(false),
      // A reason the next build added reads as `failed`, its sentence kept (POD-8484).
      reason: MachineQueryReason.catch('failed'),
      message: z.string().max(MACHINE_QUERY_MESSAGE_MAX).optional(),
    })
    .strip(),
  z.object({ held: z.literal(false) }).strip(),
  /** A live control action the holder sent, and whether it happened is not known (POD-8123). */
  z
    .object({
      unknown: z.literal(true),
      message: z.string().max(MACHINE_QUERY_MESSAGE_MAX).optional(),
    })
    .strip(),
])
export type RelayResult = z.infer<typeof RelayResult>

/** The link holder's side of a call: run the query here; `signal` aborts when the call closes. */
export type RelayHandler = (call: RelayCall, signal: AbortSignal) => Promise<RelayResult>

/** The `holds` question: does the process named `holder` hold `workspaceId` live? */
export const HoldsCall = z
  .object({ workspaceId: PipeWorkspace, holder: z.string().min(1).max(256) })
  .strip()
export type HoldsCall = z.infer<typeof HoldsCall>

/** The answer: the id of the process that answered, and whether it has the workspace live. */
export const HoldsAnswer = z
  .object({ holder: z.string().min(1).max(256), loaded: z.boolean() })
  .strip()
export type HoldsAnswer = z.infer<typeof HoldsAnswer>

/** The listener's side of `holds`: answered from memory, at once. */
export type HoldsHandler = (call: HoldsCall) => HoldsAnswer

/** The path of the `ready` question (POD-9106). */
export const READY_PIPE_PATH = '/ready'
/** The path of the `release` request (POD-9106). */
export const RELEASE_PIPE_PATH = '/release'

/** The `ready` answer: whether the process is ready and takes new workspaces live. */
export const ReadyAnswer = z
  .object({ holder: z.string().min(1).max(256), ready: z.boolean(), takes: z.boolean() })
  .strip()
export type ReadyAnswer = z.infer<typeof ReadyAnswer>

/** The `release` request: let go of `workspaceId`, which `holder` (the asked process) holds. */
export const ReleaseCall = HoldsCall
export type ReleaseCall = HoldsCall

/** The `release` answer: whether the asked process held it and drained it. */
export const ReleaseAnswer = z
  .object({ holder: z.string().min(1).max(256), released: z.boolean() })
  .strip()
export type ReleaseAnswer = z.infer<typeof ReleaseAnswer>

/** The listener's other handlers (POD-9106); a process without one answers 404 to it. */
export interface PipeHandlers {
  readonly ready?: () => ReadyAnswer
  readonly release?: (call: ReleaseCall) => Promise<ReleaseAnswer>
}

/**
 * The error codes of a pipe whose other end is not there: nothing listens on the port or the
 * socket file (a killed process closes its port at once), the socket file is gone, or the
 * connection was reset.
 */
const GONE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ConnectionRefused',
  'ENOENT',
  'ECONNRESET',
  'ConnectionClosed',
  'EPIPE',
])

/**
 * The error codes of a call that never reached the other end: nothing listens on the port, or the
 * socket file is gone. A reset or a closed connection may come after the request was read.
 */
const UNDELIVERED_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ConnectionRefused',
  'ENOENT',
])

/** The pipe could not be opened, or broke before the answer came. */
export class PipeBroken extends Error {
  /** The connection was refused or reset: nothing listens at the address (POD-8180). */
  readonly gone: boolean
  /**
   * The call never reached the other end (POD-8123): nothing listened. Only then is a live control
   * action known not to have been sent.
   */
  readonly undelivered: boolean
  constructor(message: string, options?: { code?: string | undefined }) {
    super(message)
    this.name = 'PipeBroken'
    this.gone = options?.code !== undefined && GONE_CODES.has(options.code)
    this.undelivered = options?.code !== undefined && UNDELIVERED_CODES.has(options.code)
  }
}

/** The system error code of a failed fetch (`ECONNREFUSED`, `ENOENT`, …), when it has one. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

export interface LinkHolderPipe {
  /** Which adapter: for logs and `/version`. */
  readonly kind: 'local' | 'network'
  /** How other processes reach this one, once it listens; `undefined` before or without. */
  readonly address: string | undefined
  /** Calls this listener is serving now, by workspace. Empty for a caller-only pipe. */
  readonly inFlight: ReadonlyMap<string, number>
  /**
   * Start listening; `handler` answers every machine query, `holds` every `holds`, `more` the
   * `ready` and `release` calls. Once per pipe.
   */
  listen(handler: RelayHandler, holds: HoldsHandler, more?: PipeHandlers): Promise<void>
  /**
   * Pass one query to the process at `address`. Throws {@link PipeBroken} when the pipe cannot
   * be opened or breaks, and the signal's reason when `signal` aborts (the call is closed).
   */
  call(address: string, call: RelayCall, options: { signal: AbortSignal }): Promise<RelayResult>
  /** Ask the process at `address` whether it holds a workspace live. Throws as {@link call}. */
  holds(address: string, call: HoldsCall, options: { signal: AbortSignal }): Promise<HoldsAnswer>
  /** Ask the process at `address` whether it takes new workspaces live. Throws as {@link call}. */
  ready?(address: string, options: { signal: AbortSignal }): Promise<ReadyAnswer>
  /** Ask the process at `address` to let go of a workspace. Throws as {@link call}. */
  release?(
    address: string,
    call: ReleaseCall,
    options: { signal: AbortSignal },
  ): Promise<ReleaseAnswer>
  /** May a secret cross the pipe to `address`? */
  privateTo(address: string): boolean
  /** Stop listening and remove the socket file. Calls in flight are closed. */
  close(): Promise<void>
}

/** Does `request` carry either accepted secret? Both are compared in constant time. */
export function pipeSecretMatches(
  request: Request,
  secret: string,
  previousSecret?: string,
): boolean {
  // Fixed-size digests let different-length secrets use the same constant-time comparison.
  const sent = createHash('sha256')
    .update(request.headers.get(PIPE_SECRET_HEADER) ?? '')
    .digest()
  const currentMatches = timingSafeEqual(sent, createHash('sha256').update(secret).digest())
  // Evaluate both configured secrets even when the current one matches.
  const previousMatches =
    previousSecret !== undefined &&
    timingSafeEqual(sent, createHash('sha256').update(previousSecret).digest())
  return currentMatches || previousMatches
}

const DEFAULT_PIPE_LIMITS = { total: 64, perWorkspace: 8 } as const
interface PipeLimits {
  readonly total: number
  readonly perWorkspace: number
}

/** One listener's slots. Never queue, and keep no entry after the last call settles. */
class PipeLoad {
  private total = 0
  readonly byWorkspace = new Map<string, number>()

  constructor(private readonly limits: PipeLimits = DEFAULT_PIPE_LIMITS) {}

  admit(id: string): boolean {
    const active = this.byWorkspace.get(id) ?? 0
    if (this.total >= this.limits.total || active >= this.limits.perWorkspace) {
      recordPipeCall(id, 'busy')
      return false
    }
    recordPipeCall(id, 'admitted')
    this.total++
    this.byWorkspace.set(id, active + 1)
    return true
  }

  release(id: string): void {
    const active = this.byWorkspace.get(id)
    if (active === undefined) throw new Error('no active pipe call to release')
    this.total--
    if (active === 1) this.byWorkspace.delete(id)
    else this.byWorkspace.set(id, active - 1)
  }
}

function badRequest(): Response {
  return new Response('bad request', { status: 400 })
}

/** The listener's answer to one request. */
async function answer(
  request: Request,
  handlers: { query: RelayHandler; holds: HoldsHandler; load: PipeLoad; more?: PipeHandlers },
  secret: string | undefined,
  previousSecret?: string,
): Promise<Response> {
  const url = new URL(request.url)
  const ready = url.pathname === READY_PIPE_PATH ? handlers.more?.ready : undefined
  const release = url.pathname === RELEASE_PIPE_PATH ? handlers.more?.release : undefined
  if (
    url.pathname !== MACHINE_QUERY_PIPE_PATH &&
    url.pathname !== HOLDS_PIPE_PATH &&
    ready === undefined &&
    release === undefined
  )
    return new Response('not found', { status: 404 })
  if (secret !== undefined && !pipeSecretMatches(request, secret, previousSecret)) {
    return new Response('unauthorized', { status: 401 })
  }
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
  // The ownership check always goes straight to the live host lookup. Only its own small
  // question may take this path, even when every query slot is occupied.
  if (url.pathname === HOLDS_PIPE_PATH) {
    const length = Number(request.headers.get('content-length'))
    if (!(length > 0 && length <= HOLDS_MAX_BYTES)) return badRequest()
    const parsed = HoldsCall.safeParse(await request.json().catch(() => undefined))
    if (!parsed.success) return badRequest()
    return Response.json(handlers.holds(parsed.data))
  }
  // The live directory's readiness question and an operator move's release (POD-9106).
  if (ready !== undefined) return Response.json(ready())
  if (release !== undefined) {
    const length = Number(request.headers.get('content-length'))
    if (!(length > 0 && length <= HOLDS_MAX_BYTES)) return badRequest()
    const parsed = ReleaseCall.safeParse(await request.json().catch(() => undefined))
    if (!parsed.success) return badRequest()
    return Response.json(await release(parsed.data))
  }

  const workspace = PipeWorkspace.safeParse(request.headers.get(PIPE_WORKSPACE_HEADER))
  if (!workspace.success) return badRequest()
  const id = workspace.data
  if (!handlers.load.admit(id)) {
    // Both askers understand this refusal: nothing went to the machine, and its link stays.
    return Response.json({ ok: false, reason: 'busy' } satisfies RelayResult)
  }
  try {
    const parsed = RelayCall.safeParse(await request.json().catch(() => undefined))
    if (!parsed.success || parsed.data.workspaceId !== id) return badRequest()
    // Its dispatch is its workspace's loop time (POD-8459, workspace-activity.ts).
    return Response.json(
      await measureWorkspaceLoop(id, () => handlers.query(parsed.data, request.signal)),
    )
  } finally {
    handlers.load.release(id)
  }
}

/** Is `hostname` this computer? */
function isLoopback(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '')
  return bare === 'localhost' || bare === '::1' || /^127\./.test(bare)
}

/** The asker's side of a machine query. */
function callAddress(
  address: string,
  body: RelayCall,
  signal: AbortSignal,
  secret: string | undefined,
): Promise<RelayResult> {
  return postTo(address, MACHINE_QUERY_PIPE_PATH, body, signal, secret, RelayResult, {
    // A live control call goes on a connection of its own (POD-8123): never on a kept one that a
    // client may send again on a fresh connection when the kept one turns out closed.
    fresh: body.callId !== undefined,
  })
}

/** The asker's side of `holds`. */
function holdsAt(
  address: string,
  body: HoldsCall,
  signal: AbortSignal,
  secret: string | undefined,
): Promise<HoldsAnswer> {
  return postTo(address, HOLDS_PIPE_PATH, body, signal, secret, HoldsAnswer)
}

/** The asker's side of `ready`. */
function readyAt(
  address: string,
  signal: AbortSignal,
  secret: string | undefined,
): Promise<ReadyAnswer> {
  return postTo(address, READY_PIPE_PATH, {}, signal, secret, ReadyAnswer)
}

/** The asker's side of `release`. */
function releaseAt(
  address: string,
  body: ReleaseCall,
  signal: AbortSignal,
  secret: string | undefined,
): Promise<ReleaseAnswer> {
  return postTo(address, RELEASE_PIPE_PATH, body, signal, secret, ReleaseAnswer)
}

/**
 * The asker's side of every adapter: one request to `address` (`unix:<path>` or an http(s)
 * origin), the secret on a network one.
 */
async function postTo<T>(
  address: string,
  path: string,
  body: RelayCall | HoldsCall | Record<string, never>,
  signal: AbortSignal,
  secret: string | undefined,
  // Input `unknown`: a shape may read a value of the next build into one of its own (`.catch`).
  shape: z.ZodType<T, z.ZodTypeDef, unknown>,
  options: { readonly fresh?: boolean } = {},
): Promise<T> {
  const startedAt = performance.now()
  let outcome: 'answer' | 'busy' | 'timeout' | 'error' = 'error'
  try {
    const result = await postRequest(address, path, body, signal, secret, shape, options)
    const reason = pipeAnswerReason(result)
    outcome = reason === 'busy' || reason === 'timeout' ? reason : 'answer'
    return result
  } catch (error) {
    const reason = pipeAnswerReason(error)
    if (reason === 'timeout' || (error instanceof Error && error.name === 'TimeoutError'))
      outcome = 'timeout'
    throw error
  } finally {
    runtimeCounters.pipeCall(performance.now() - startedAt, outcome)
  }
}

function pipeAnswerReason(value: unknown): unknown {
  return value !== null && typeof value === 'object' && 'reason' in value ? value.reason : undefined
}

async function postRequest<T>(
  address: string,
  path: string,
  body: RelayCall | HoldsCall | Record<string, never>,
  signal: AbortSignal,
  secret: string | undefined,
  shape: z.ZodType<T, z.ZodTypeDef, unknown>,
  options: { readonly fresh?: boolean },
): Promise<T> {
  let url: string
  const init: RequestInit & { unix?: string } = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(path === MACHINE_QUERY_PIPE_PATH && 'workspaceId' in body
        ? { [PIPE_WORKSPACE_HEADER]: body.workspaceId }
        : {}),
    },
    body: JSON.stringify(body),
    signal,
    ...(options.fresh ? { keepalive: false } : {}),
  }
  if (address.startsWith('unix:')) {
    url = `http://localhost${path}`
    init.unix = address.slice('unix:'.length)
  } else if (address.startsWith('http://') || address.startsWith('https://')) {
    url = `${address.replace(/\/+$/, '')}${path}`
    if (secret !== undefined) {
      init.headers = { ...(init.headers as Record<string, string>), [PIPE_SECRET_HEADER]: secret }
    }
  } else {
    throw new PipeBroken(`the address '${address}' is not one this pipe can reach`)
  }
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw new PipeBroken(error instanceof Error ? error.message : String(error), {
      code: errorCodeOf(error),
    })
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw new PipeBroken(error instanceof Error ? error.message : String(error), {
      code: errorCodeOf(error),
    })
  }
  if (!response.ok) throw new PipeBroken(`the link holder answered ${response.status}`)
  if (Buffer.byteLength(text) > PIPE_MAX_BODY_BYTES) {
    throw new PipeBroken('the link holder answered more than a machine query may')
  }
  let parsed: ReturnType<typeof shape.safeParse>
  try {
    parsed = shape.safeParse(JSON.parse(text))
  } catch {
    throw new PipeBroken('the link holder answered something that is not a result')
  }
  if (!parsed.success)
    throw new PipeBroken('the link holder answered something that is not a result')
  return parsed.data
}

type BunServer = { stop(closeActive?: boolean): void | Promise<void>; readonly port?: number }

function serve(options: {
  unix?: string
  hostname?: string
  port?: number
  fetch: (request: Request) => Promise<Response>
}): BunServer {
  const runtime = globalThis as unknown as { Bun: { serve(options: unknown): BunServer } }
  return runtime.Bun.serve({
    ...options,
    idleTimeout: PIPE_IDLE_TIMEOUT_S,
    maxRequestBodySize: PIPE_MAX_BODY_BYTES,
    // A handler error is a 500: the asker reads a broken pipe, never a stack.
    error: () => new Response('error', { status: 500 }),
  })
}

/** Whether a process answers on the Unix socket `path` now. */
function someoneServes(path: string): Promise<boolean> {
  return new Promise((resolveServes) => {
    const probe = connect(path)
    probe.once('connect', () => {
      probe.destroy()
      resolveServes(true)
    })
    probe.once('error', () => resolveServes(false))
  })
}

/** The folder of the local pipe's sockets: in the state folder, or a short one under temp. */
export function localPipeFolder(stateDir: string): string {
  const beside = join(stateDir, 'machine-links')
  // Room for `pipe-<16 hex>.sock`.
  if (Buffer.byteLength(join(beside, 'pipe-0123456789abcdef.sock')) <= MAX_SOCKET_PATH)
    return beside
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  const hash = createHash('sha256').update(stateDir).digest('hex').slice(0, 16)
  return join(tmpdir(), `podium-links-${uid}`, hash)
}

/**
 * Where this process's socket goes: `pipe.sock` in the folder, so a server that restarts takes
 * the same address and answers a stale row (`{ held: false }`). When a live process serves that
 * file (two server processes over one state folder, as a test cluster runs them), a file of its
 * own. Files no live process serves are removed.
 */
async function claimSocketPath(folder: string, holder: string): Promise<string> {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  chmodSync(folder, 0o700)
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.sock')) continue
    const path = join(folder, name)
    if (!(await someoneServes(path))) {
      try {
        unlinkSync(path)
      } catch {
        // Another process removed it first.
      }
    }
  }
  const shared = join(folder, 'pipe.sock')
  if (!existsSync(shared)) return shared
  return join(folder, `pipe-${holder.replace(/-/g, '').slice(0, 16)}.sock`)
}

/**
 * THE LOCAL ADAPTER. `stateDir` is the server's state folder; `holder` names a socket of this
 * process's own when another live process serves the shared one. On Windows: a loopback port and
 * `secret` (made here when absent; hand it to the background worker child).
 */
export function socketLinkHolderPipe(options: {
  readonly stateDir: string
  readonly holder: string
  readonly platform?: NodeJS.Platform
  readonly secret?: string
  readonly limits?: PipeLimits
}): LinkHolderPipe & { readonly secret: string | undefined } {
  const unix = (options.platform ?? process.platform) !== 'win32'
  const secret = unix ? undefined : (options.secret ?? randomBytes(32).toString('base64url'))
  const load = new PipeLoad(options.limits)
  let server: BunServer | undefined
  let socketPath: string | undefined
  let address: string | undefined
  return {
    kind: 'local',
    inFlight: load.byWorkspace,
    secret,
    get address() {
      return address
    },
    async listen(query, holds, more) {
      if (server) throw new Error('the machine query pipe already listens')
      if (unix) {
        const path = await claimSocketPath(localPipeFolder(options.stateDir), options.holder)
        server = serve({
          unix: path,
          fetch: (request) =>
            answer(request, { query, holds, load, ...(more ? { more } : {}) }, undefined),
        })
        chmodSync(path, 0o600)
        socketPath = path
        address = `unix:${path}`
      } else {
        server = serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch: (request) =>
            answer(request, { query, holds, load, ...(more ? { more } : {}) }, secret),
        })
        address = `http://127.0.0.1:${server.port}`
      }
      log.info('machine query pipe listening', { address })
    },
    call: (target, body, { signal }) => callAddress(target, body, signal, secret),
    holds: (target, body, { signal }) => holdsAt(target, body, signal, secret),
    ready: (target, { signal }) => readyAt(target, signal, secret),
    release: (target, body, { signal }) => releaseAt(target, body, signal, secret),
    privateTo: (target) => {
      if (target.startsWith('unix:') || target.startsWith('https://')) return true
      try {
        return isLoopback(new URL(target).hostname)
      } catch {
        return false
      }
    },
    async close() {
      const running = server
      server = undefined
      address = undefined
      await running?.stop(true)
      if (socketPath !== undefined) {
        try {
          unlinkSync(socketPath)
        } catch {
          // Already gone.
        }
        socketPath = undefined
      }
    },
  }
}

/** The network adapter's settings, as {@link resolveLinkHolderPipeSettings} reads them. */
export interface NetworkPipeSettings {
  readonly limits?: PipeLimits
  /** Where the internal listener binds; absent in a process that only calls. */
  readonly listen?: { readonly hostname: string; readonly port: number }
  /** The address other processes reach this one at; required with `listen`. */
  readonly advertise?: string
  /** Every call carries it; every listener requires it. */
  readonly secret: string
  /** Accepted by listeners during rotation; never sent by callers. */
  readonly previousSecret?: string
  /** The deployment declares the internal path encrypted: a secret may cross plain http. */
  readonly encrypted: boolean
}

/** THE NETWORK ADAPTER: an HTTP listener on an internal port, a shared secret on every call. */
export function networkLinkHolderPipe(settings: NetworkPipeSettings): LinkHolderPipe {
  const load = new PipeLoad(settings.limits)
  let server: BunServer | undefined
  let address: string | undefined
  return {
    kind: 'network',
    inFlight: load.byWorkspace,
    get address() {
      return address
    },
    async listen(query, holds, more) {
      if (server) throw new Error('the machine query pipe already listens')
      if (settings.listen === undefined || settings.advertise === undefined) {
        throw new Error(
          'the internal listener needs PODIUM_INTERNAL_LISTEN and PODIUM_INTERNAL_URL',
        )
      }
      server = serve({
        hostname: settings.listen.hostname,
        port: settings.listen.port,
        fetch: (request) =>
          answer(
            request,
            { query, holds, load, ...(more ? { more } : {}) },
            settings.secret,
            settings.previousSecret,
          ),
      })
      address = settings.advertise
      log.info('machine query pipe listening', {
        listen: `${settings.listen.hostname}:${server.port}`,
        address,
      })
    },
    call: (target, body, { signal }) => callAddress(target, body, signal, settings.secret),
    holds: (target, body, { signal }) => holdsAt(target, body, signal, settings.secret),
    ready: (target, { signal }) => readyAt(target, signal, settings.secret),
    release: (target, body, { signal }) => releaseAt(target, body, signal, settings.secret),
    privateTo: (target) => {
      if (settings.encrypted || target.startsWith('https://')) return true
      try {
        return isLoopback(new URL(target).hostname)
      } catch {
        return false
      }
    },
    async close() {
      const running = server
      server = undefined
      address = undefined
      await running?.stop(true)
    },
  }
}

/**
 * The local adapter's secret on Windows, handed by a server to its background worker child so
 * the child can call the server's loopback port. Set by the server, never by a deployment.
 */
export const LOCAL_PIPE_SECRET_ENV = 'PODIUM_MACHINE_QUERY_PIPE_SECRET'

/** The environment variables of the network adapter (docs/configuration.md). */
export const INTERNAL_LISTEN_ENV = 'PODIUM_INTERNAL_LISTEN'
export const INTERNAL_URL_ENV = 'PODIUM_INTERNAL_URL'
export const INTERNAL_SECRET_ENV = 'PODIUM_INTERNAL_SECRET'
export const INTERNAL_SECRET_PREVIOUS_ENV = 'PODIUM_INTERNAL_SECRET_PREVIOUS'
export const INTERNAL_ENCRYPTED_ENV = 'PODIUM_INTERNAL_ENCRYPTED'
export const INTERNAL_MAX_IN_FLIGHT_ENV = 'PODIUM_INTERNAL_MAX_IN_FLIGHT'
export const INTERNAL_MAX_IN_FLIGHT_PER_WORKSPACE_ENV =
  'PODIUM_INTERNAL_MAX_IN_FLIGHT_PER_WORKSPACE'

/** These settings apply to either listener. Setting a cap alone never selects the network. */
function pipeLimits(env: NodeJS.ProcessEnv): PipeLimits {
  function limit(name: string, fallback: number): number {
    const raw = env[name]?.trim()
    if (!raw) return fallback
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 1)
      throw new Error(`${name} must be a positive whole number`)
    return value
  }
  return {
    total: limit(INTERNAL_MAX_IN_FLIGHT_ENV, DEFAULT_PIPE_LIMITS.total),
    perWorkspace: limit(INTERNAL_MAX_IN_FLIGHT_PER_WORKSPACE_ENV, DEFAULT_PIPE_LIMITS.perWorkspace),
  }
}

/** The shortest secret a deployment may set. */
const MIN_SECRET_LENGTH = 32

/**
 * Which adapter this process uses, from its environment. No network settings: the local adapter
 * (every self-hosted server). Otherwise the network adapter, and a setting that is
 * missing or malformed fails the boot with a message naming the variable. `listens`: this process
 * holds daemon links (the `machine` role), so it needs a listen address and an advertised one.
 */
export function resolveLinkHolderPipeSettings(
  env: NodeJS.ProcessEnv,
  listens: boolean,
): NetworkPipeSettings | undefined {
  const listenText = env[INTERNAL_LISTEN_ENV]?.trim() || undefined
  const advertise = env[INTERNAL_URL_ENV]?.trim() || undefined
  const secret = env[INTERNAL_SECRET_ENV] || undefined
  const previousSecret = env[INTERNAL_SECRET_PREVIOUS_ENV] || undefined
  const encryptedText = env[INTERNAL_ENCRYPTED_ENV]?.trim().toLowerCase() || undefined
  if (
    listenText === undefined &&
    advertise === undefined &&
    secret === undefined &&
    previousSecret === undefined
  ) {
    if (encryptedText !== undefined) {
      throw new Error(`${INTERNAL_ENCRYPTED_ENV} is set without ${INTERNAL_SECRET_ENV}`)
    }
    return undefined
  }
  if (secret === undefined || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`${INTERNAL_SECRET_ENV} must be set, at least ${MIN_SECRET_LENGTH} characters`)
  }
  if (previousSecret !== undefined) {
    if (previousSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `${INTERNAL_SECRET_PREVIOUS_ENV} must be at least ${MIN_SECRET_LENGTH} characters`,
      )
    }
    if (previousSecret === secret) {
      throw new Error(`${INTERNAL_SECRET_PREVIOUS_ENV} must differ from ${INTERNAL_SECRET_ENV}`)
    }
  }
  let encrypted = false
  if (encryptedText !== undefined) {
    if (!['1', 'true', '0', 'false'].includes(encryptedText)) {
      throw new Error(`${INTERNAL_ENCRYPTED_ENV} must be 1, true, 0 or false`)
    }
    encrypted = encryptedText === '1' || encryptedText === 'true'
  }
  if (!listens)
    return { secret, ...(previousSecret === undefined ? {} : { previousSecret }), encrypted }
  if (listenText === undefined || advertise === undefined) {
    throw new Error(
      `a process with the machine role needs ${INTERNAL_LISTEN_ENV} and ${INTERNAL_URL_ENV} beside ${INTERNAL_SECRET_ENV}`,
    )
  }
  const match = /^(.+):(\d{1,5})$/.exec(listenText)
  const port = match ? Number(match[2]) : Number.NaN
  if (!match || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`${INTERNAL_LISTEN_ENV} must be <host>:<port>, e.g. 0.0.0.0:18790`)
  }
  let url: URL
  try {
    url = new URL(advertise)
  } catch {
    throw new Error(`${INTERNAL_URL_ENV} must be an http:// or https:// address`)
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(
      `${INTERNAL_URL_ENV} must be an http:// or https:// address with no credentials`,
    )
  }
  return {
    listen: { hostname: (match[1] as string).replace(/^\[|\]$/g, ''), port },
    limits: pipeLimits(env),
    advertise: advertise.replace(/\/+$/, ''),
    secret,
    ...(previousSecret === undefined ? {} : { previousSecret }),
    encrypted,
  }
}

/**
 * THIS PROCESS'S PIPE: the network adapter when the deployment configured one, else the local
 * adapter in the state folder.
 */
export function linkHolderPipeFor(options: {
  readonly env: NodeJS.ProcessEnv
  readonly listens: boolean
  readonly stateDir: string
  readonly holder: string
  readonly platform?: NodeJS.Platform
}): LinkHolderPipe & { readonly secret?: string | undefined } {
  const network = resolveLinkHolderPipeSettings(options.env, options.listens)
  if (network) return networkLinkHolderPipe(network)
  const secret = options.env[LOCAL_PIPE_SECRET_ENV] || undefined
  return socketLinkHolderPipe({
    stateDir: options.stateDir,
    holder: options.holder,
    ...(options.listens ? { limits: pipeLimits(options.env) } : {}),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(secret === undefined ? {} : { secret }),
  })
}
