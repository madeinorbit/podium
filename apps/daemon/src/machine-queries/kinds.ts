/**
 * THE KINDS OF MACHINE QUERY THIS DAEMON ANSWERS (POD-8022; design POD-8009 section 4).
 *
 * A feature registers its kind once, at module load, with the function that answers it:
 *
 *     registerQueryKind(K.dirBrowse, (request, ctx) => listDirectories(request.path, …))
 *
 * The request arrives parsed with the kind's shared shape; the runner (`runner.ts`) applies the
 * time limit, measures the answer and sends it. A HANDLER MUST NOT CHANGE THE MACHINE: a query
 * may run twice, or after its asker has gone. Anything that changes the machine is a machine
 * command (`../machine-commands/`). The one exception is `login.install` (POD-8027) and its
 * sandbox twin `login.sandbox-install` (POD-9336): a command is
 * saved and a login file must never be, and its identity guard makes a repeat harmless. Throw {@link QueryFailure} for an outcome a person should
 * read ("No such folder"); any other throw is answered `failed` with its message too.
 *
 * A LIVE CONTROL KIND (POD-8123, `machineControlKind`: `desktop.act`) is registered the same way
 * and DOES change the machine: the server sends it at most once, so its handler runs at most once
 * for one ask. The runner starts the control frames in the order they arrive; a handler that must
 * not overlap its own earlier actions keeps its own line (the desktop's per session).
 */

import type { CredentialHandlerPorts } from '@podium/harness/inventory'
import type {
  AnyMachineQueryKind,
  MACHINE_QUERY_KINDS,
  QueryAnswer,
  QueryParsedRequest,
} from '@podium/protocol'
import type { OlderPages } from '../chat-history/older-pages'
import type { DaemonContext } from '../control/context'
import type { TranscriptArchiveContext } from '../control/transcripts'
import type { HarnessManagementContext, ManagementAccount } from '../harness-management.js'

/** What a handler gets besides the request. */
export interface QueryRunContext {
  /** Raised when the time limit runs out, the server cancels, or the link ends. */
  readonly signal: AbortSignal
  /** The discovery home override (tests, an isolated HOME); undefined means the real home. */
  readonly homeDir: string | undefined
  /** Machine-owned probes, bound by the daemon composition; no session is needed. */
  readonly refreshCheckouts?: () => Promise<boolean>
  readonly refreshInventory?: (
    request: QueryParsedRequest<typeof MACHINE_QUERY_KINDS.machineRefresh>,
    signal: AbortSignal,
  ) => Promise<{ changed: boolean }>
  /** Live machine services, supplied by this daemon's runner, never by the registry. */
  readonly sessions: DaemonContext['sessions']
  readonly cloudSleepCheck?: () => Promise<{
    working: boolean
    terminalOpen: boolean
    workingSessionIds: string[]
    terminalSessionIds: string[]
  }>
  readonly agentRuntime?: DaemonContext['agentRuntime']
  readonly workerClient: DaemonContext['workerClient']
  readonly harnessInstalls?: DaemonContext['harnessInstalls']
  /** The person's desktop homes (POD-7732), for `desktop.sign-in-summary` (POD-8075). */
  readonly desktops?: DaemonContext['desktops']
  /** The ports the login copy reads and writes the machine's own login through (POD-8027). */
  readonly credentials?: () => CredentialHandlerPorts
  /** The account the machine's own logins live in (POD-6534), for `codex.complete` (POD-8028). */
  readonly managementAccount?: () => Promise<ManagementAccount | undefined>
  /** The accounts and homes a transcript is read in, for the transcript kinds (POD-8163). */
  readonly archive?: TranscriptArchiveContext
  /** The older messages of chats that stay on this machine, for `transcript.older` (POD-9520). */
  readonly olderPages?: OlderPages
  /** The usage memo and the account its walk reads, for `usage.read` (POD-8163). */
  readonly usage?: HarnessManagementContext
}

/** An outcome of the question a person should read: answered `failed` with this message. */
export class QueryFailure extends Error {
  constructor(
    message: string,
    readonly reason: 'failed' | 'forbidden' | 'result-too-large' = 'failed',
  ) {
    super(message)
    this.name = 'QueryFailure'
  }
}

export type QueryHandler<Q extends AnyMachineQueryKind> = (
  request: QueryParsedRequest<Q>,
  context: QueryRunContext,
) => QueryAnswer<Q> | Promise<QueryAnswer<Q>>

export interface RegisteredQueryKind {
  readonly spec: AnyMachineQueryKind
  readonly handler: QueryHandler<AnyMachineQueryKind>
}

export interface QueryKinds {
  register<Q extends AnyMachineQueryKind>(kind: Q, handler: QueryHandler<Q>): void
  get(kind: string): RegisteredQueryKind | undefined
}

/** A set of kinds; with `parent`, a kind not registered here is looked up there. */
export function createQueryKinds(parent?: QueryKinds): QueryKinds {
  const kinds = new Map<string, RegisteredQueryKind>()
  return {
    register(spec, handler) {
      if (kinds.has(spec.kind) || parent?.get(spec.kind)) {
        throw new Error(`machine query kind '${spec.kind}' is registered twice`)
      }
      kinds.set(spec.kind, {
        spec,
        handler: handler as unknown as QueryHandler<AnyMachineQueryKind>,
      })
    },
    get: (kind) => kinds.get(kind) ?? parent?.get(kind),
  }
}

/** The daemon's own kinds. */
export const machineQueryKinds: QueryKinds = createQueryKinds()

/** Register a kind with the daemon. One call per kind, at module load. */
export function registerQueryKind<Q extends AnyMachineQueryKind>(
  kind: Q,
  handler: QueryHandler<Q>,
): void {
  machineQueryKinds.register(kind, handler)
}
