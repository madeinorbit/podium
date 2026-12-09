/**
 * ASKING A MACHINE (POD-8022; design POD-8009 sections 4, 5.6 and 7).
 *
 * One per workspace store, in every server process. `ask` is the only door: server code calls it
 * directly, and a person reaches it through the one generic tRPC query (`queries.ts`). It asks
 * once and never retries; a refusal is a {@link MachineQueryRefused} with a reason from the closed
 * list. In order:
 *
 * 1. the kind is defined here, and the asker (a member, or server code) is one it lists;
 * 2. the request fits the kind's shape (`invalid`);
 * 3. a member passes the kind's `mayAsk` (`forbidden`);
 * 4. {@link MachineQueryService.route} decides where the query goes. Today it has one branch: the
 *    machine's link in this process. With none here it answers `machine-offline` when the
 *    machine's saved availability shows no daemon connected anywhere (or cannot be read), else
 *    `not-linked-here`; a link that did not accept machine.queries.v1 is `machine-too-old`. The
 *    machine query relay (POD-8030) adds its branch there and nowhere else;
 * 5. at most {@link MACHINE_QUERY_IN_FLIGHT_PER_MACHINE} queries wait on one machine (`busy`);
 * 6. a secret kind goes only over a link judged safe now, as a login file does (`unsafe-link`);
 * 7. the frame is sent, never queued: a send that does not go is `link-lost`;
 * 8. the answer is measured (`result-too-large`) and parsed with the kind's shape (`invalid`).
 *
 * The query ends with its answer, its time limit (`timeout`), the caller's signal (`cancelled`,
 * and a best-effort cancel to the daemon) or the end of the link it went out on (`link-lost`, at
 * once). An answer from another machine or another link is dropped and logged and the query
 * keeps waiting (POD-1175); a late or unknown one is dropped silently.
 *
 * In memory only: the queries waiting on this process's own links (id, machine, the link it went
 * out on, its timer). That is live state about sockets, not a copy of a table. Nothing is written
 * to the database, and while nothing is in flight there is no timer, poll, row or read. Bodies are
 * never logged: a log line names the kind, the machine, the duration, the reason and the sizes.
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type { MachineId, UserId } from '@podium/model'
import {
  type AnyMachineQueryKind,
  MACHINE_QUERY_IN_FLIGHT_PER_MACHINE,
  type MachineQueryAnswerMessage,
  type MachineQueryReason,
  machineQueryAnswerBytes,
  type QueryAnswer,
  type QueryRequest,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import { clientRefusalCode } from '../../client-refusal'
import { type MachineQueryKinds, type MayAskInput, machineQueryKinds } from './kinds'
import { MachineQueryRefused } from './refusal'

const log = createLogger('server:machine-queries')

/** The reasons a daemon may answer with; any other is read as `invalid`. */
const DAEMON_REASONS: ReadonlySet<MachineQueryReason> = new Set<MachineQueryReason>([
  'forbidden',
  'busy',
  'timeout',
  'cancelled',
  'unknown-kind',
  'invalid',
  'result-too-large',
  'failed',
])

/** A live link in this process, compared by identity only. */
export type MachineLink = object

export interface MachineQueryServiceDeps {
  readonly kinds?: MachineQueryKinds
  /** This process's live link to the machine, or `undefined`. Compared by identity. */
  readonly link: (machineId: MachineId) => MachineLink | undefined
  /** The machine's link in this process accepted machine.queries.v1. */
  readonly linkSupports: (machineId: MachineId) => boolean
  /**
   * Send a frame to the machine's daemon over this process's link. False when it was not sent: no
   * link here, or the link did not accept machine.queries.v1. Never queued.
   */
  readonly send: (machineId: MachineId, message: ControlMessage) => boolean
  /**
   * Does the machine's SAVED availability show a daemon connected to some server process?
   * `undefined` when it cannot tell. Read only when this process has no link to the machine.
   */
  readonly daemonConnectedSomewhere: (machineId: MachineId) => Promise<boolean | undefined>
  /** Why a secret may not cross the machine's live link now, if it may not. */
  readonly secretLinkUnsafe: (machineId: MachineId) => Promise<string | undefined>
  /** The machines a kind's `mayAsk` reads. */
  readonly machines: MayAskInput['machines']
  /** May this member use this machine now? Handed to `mayAsk`. */
  readonly mayUseMachine: (member: UserId, machineId: MachineId) => Promise<boolean>
  readonly store: MayAskInput['store']
  readonly now?: () => number
}

export interface AskOptions {
  /** The caller went away: the query ends `cancelled`. */
  readonly signal?: AbortSignal | undefined
  /** A shorter time limit than the kind's; a longer one is cut to the kind's. */
  readonly timeoutMs?: number | undefined
  /** The signed-in member who asks; absent when server code asks. */
  readonly member?: UserId | undefined
}

interface Pending {
  readonly machineId: MachineId
  readonly link: MachineLink
  readonly spec: AnyMachineQueryKind
  readonly startedAt: number
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolve: (answer: unknown) => void
  readonly reject: (refusal: MachineQueryRefused) => void
  readonly unlisten: () => void
}

export class MachineQueryService {
  private readonly pending = new Map<string, Pending>()
  private readonly kinds: MachineQueryKinds
  private readonly now: () => number

  constructor(private readonly deps: MachineQueryServiceDeps) {
    this.kinds = deps.kinds ?? machineQueryKinds
    this.now = deps.now ?? Date.now
  }

  /** The kind defined with this name, for an asker that names it by text (the tRPC query). */
  definedKind(name: string): AnyMachineQueryKind | undefined {
    return this.kinds.get(name)?.kind
  }

  /** Queries waiting now, in this process. For tests. */
  get inFlight(): number {
    return this.pending.size
  }

  /** Ask `machineId` the question `kind`, once. Throws {@link MachineQueryRefused}. */
  async ask<Q extends AnyMachineQueryKind>(
    kind: Q,
    machineId: MachineId,
    request: QueryRequest<Q>,
    options: AskOptions = {},
  ): Promise<QueryAnswer<Q>> {
    const startedAt = this.now()
    try {
      return (await this.askOnce(kind, machineId, request, options, startedAt)) as QueryAnswer<Q>
    } catch (error) {
      if (error instanceof MachineQueryRefused) {
        log.info('a machine query was refused', {
          kind: kind.kind,
          machineId,
          reason: error.reason,
          durationMs: this.now() - startedAt,
        })
      }
      throw error
    }
  }

  /**
   * THE DAEMON'S ANSWER, from the authenticated transport's machine. Matched by id to a query
   * that went out on this machine's current link here; anything else is dropped.
   */
  onAnswer(machineId: MachineId, message: MachineQueryAnswerMessage): void {
    const query = this.pending.get(message.id)
    if (!query) return
    if (query.machineId !== machineId || this.deps.link(machineId) !== query.link) {
      // POD-1175: an answer settles only the query sent to the machine and link that answer.
      log.warn('dropped a machine query answer from another machine or link', {
        kind: query.spec.kind,
        machineId: query.machineId,
        answeredBy: machineId,
      })
      return
    }
    if (!message.ok) {
      const reason =
        message.reason !== undefined && DAEMON_REASONS.has(message.reason)
          ? message.reason
          : 'invalid'
      this.finish(message.id, new MachineQueryRefused(reason, message.message))
      return
    }
    const bytes = machineQueryAnswerBytes(message.answer)
    if (bytes > query.spec.maxAnswerBytes) {
      log.warn('a machine query answer is too large', {
        kind: query.spec.kind,
        machineId,
        bytes,
        maxAnswerBytes: query.spec.maxAnswerBytes,
      })
      this.finish(message.id, new MachineQueryRefused('result-too-large'))
      return
    }
    const parsed = query.spec.answer.safeParse(message.answer)
    if (!parsed.success) {
      log.warn('a machine query answer does not fit its kind', {
        kind: query.spec.kind,
        machineId,
        bytes,
      })
      this.finish(message.id, new MachineQueryRefused('invalid'))
      return
    }
    log.debug('a machine query was answered', {
      kind: query.spec.kind,
      machineId,
      bytes,
      durationMs: this.now() - query.startedAt,
    })
    this.finish(message.id, undefined, parsed.data)
  }

  /** A link of this process ended: every query sent on it ends `link-lost`, at once. */
  linkEnded(machineId: MachineId, link: MachineLink): void {
    for (const [id, query] of [...this.pending]) {
      if (query.machineId === machineId && query.link === link) {
        this.finish(id, new MachineQueryRefused('link-lost'))
      }
    }
  }

  /** End every waiting query, for a shutdown. */
  close(): void {
    for (const id of [...this.pending.keys()]) {
      this.finish(id, new MachineQueryRefused('link-lost', 'The server is stopping.'))
    }
  }

  private async askOnce(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    request: unknown,
    options: AskOptions,
    startedAt: number,
  ): Promise<unknown> {
    const definition = this.kinds.get(spec.kind)
    if (definition === undefined || definition.kind !== spec) {
      throw new MachineQueryRefused('unknown-kind', `The server does not ask '${spec.kind}'.`)
    }
    const asker = options.member === undefined ? 'server' : 'member'
    if (!spec.askedBy.includes(asker)) {
      throw new MachineQueryRefused('forbidden', `'${spec.kind}' may not be asked by a ${asker}.`)
    }
    // Discard before parsing: even a malformed caller value in a server-owned field is ignored.
    if (definition.serverFields?.length && typeof request === 'object' && request !== null) {
      const clean = { ...request } as Record<string, unknown>
      for (const field of definition.serverFields) delete clean[field]
      request = clean
    }
    const parsed = spec.request.safeParse(request)
    if (!parsed.success) {
      throw new MachineQueryRefused('invalid', `The request does not fit '${spec.kind}'.`)
    }
    if (options.member !== undefined) {
      await this.mayAsk(definition.mayAsk, {
        member: options.member,
        machineId,
        request: parsed.data,
        machines: this.deps.machines,
        mayUseMachine: this.deps.mayUseMachine,
        store: this.deps.store,
      })
    }
    const prepared = definition.forMachine
      ? await definition.forMachine(parsed.data, {
          member: options.member,
          machineId,
          machines: this.deps.machines,
          mayUseMachine: this.deps.mayUseMachine,
          store: this.deps.store,
        })
      : parsed.data
    const outgoing = spec.request.safeParse(prepared)
    if (!outgoing.success) {
      throw new MachineQueryRefused('invalid', `The server request does not fit '${spec.kind}'.`)
    }
    if (options.signal?.aborted) throw new MachineQueryRefused('cancelled')
    const link = await this.route(machineId)
    if (spec.secret) {
      const unsafe = await this.deps.secretLinkUnsafe(machineId)
      if (unsafe !== undefined) throw new MachineQueryRefused('unsafe-link', unsafe)
    }
    // The link routed (and, for a secret, judged) is the one the frame goes out on.
    if (this.deps.link(machineId) !== link) throw new MachineQueryRefused('link-lost')
    // Nothing is awaited from here to the send, so the link and the count hold.
    if (this.waitingOn(machineId) >= MACHINE_QUERY_IN_FLIGHT_PER_MACHINE) {
      throw new MachineQueryRefused('busy')
    }
    if (options.signal?.aborted) throw new MachineQueryRefused('cancelled')
    const timeoutMs = Math.min(options.timeoutMs ?? spec.timeoutMs, spec.timeoutMs)
    return await this.send(
      spec,
      machineId,
      link,
      outgoing.data,
      timeoutMs,
      options.signal,
      startedAt,
    )
  }

  /**
   * WHERE THE QUERY GOES. One branch today: this process's link to the machine. The machine query
   * relay (POD-8030) adds the branch for a link held by another server process here, and deletes
   * `not-linked-here`.
   */
  private async route(machineId: MachineId): Promise<MachineLink> {
    const link = this.deps.link(machineId)
    if (link !== undefined) {
      if (!this.deps.linkSupports(machineId)) throw new MachineQueryRefused('machine-too-old')
      return link
    }
    const connected = await this.deps.daemonConnectedSomewhere(machineId).catch(() => undefined)
    throw new MachineQueryRefused(connected === true ? 'not-linked-here' : 'machine-offline')
  }

  /** A kind's access check: a refusal it throws is `forbidden` unless it names its own reason. */
  private async mayAsk(
    check: ((input: MayAskInput) => Promise<void> | void) | undefined,
    input: MayAskInput,
  ): Promise<void> {
    if (check === undefined) throw new MachineQueryRefused('forbidden')
    try {
      await check(input)
    } catch (error) {
      if (error instanceof MachineQueryRefused) throw error
      // A branded refusal (a TRPCError or a domain refusal) carries a sentence for the person.
      if (clientRefusalCode(error) !== undefined || isTrpcRefusal(error)) {
        throw new MachineQueryRefused('forbidden', (error as Error).message)
      }
      throw error
    }
  }

  private waitingOn(machineId: MachineId): number {
    let count = 0
    for (const query of this.pending.values()) if (query.machineId === machineId) count++
    return count
  }

  private send(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    link: MachineLink,
    request: unknown,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    startedAt: number,
  ): Promise<unknown> {
    const id = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.has(id)) return
        this.cancelOnDaemon(machineId, id)
        this.finish(id, new MachineQueryRefused('cancelled'))
      }
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.cancelOnDaemon(machineId, id)
        this.finish(id, new MachineQueryRefused('timeout'))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        machineId,
        link,
        spec,
        startedAt,
        timer,
        resolve,
        reject,
        unlisten: () => signal?.removeEventListener('abort', onAbort),
      })
      const sent = this.deps.send(machineId, {
        type: 'machineQuery',
        id,
        kind: spec.kind,
        request,
        timeoutMs,
      })
      if (!sent) this.finish(id, new MachineQueryRefused('link-lost'))
    })
  }

  private cancelOnDaemon(machineId: MachineId, id: string): void {
    try {
      this.deps.send(machineId, { type: 'machineQueryCancel', id })
    } catch {
      // Best effort: the daemon stops the handler at the time limit anyway.
    }
  }

  private finish(id: string, refusal: MachineQueryRefused | undefined, answer?: unknown): void {
    const query = this.pending.get(id)
    if (!query) return
    this.pending.delete(id)
    clearTimeout(query.timer)
    query.unlisten()
    if (refusal) query.reject(refusal)
    else query.resolve(answer)
  }
}

function isTrpcRefusal(error: unknown): error is TRPCError {
  return error instanceof TRPCError && error.code !== 'INTERNAL_SERVER_ERROR'
}
