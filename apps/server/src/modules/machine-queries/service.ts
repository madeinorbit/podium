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
 * 4. {@link MachineQueryService.route} decides where the query goes, in two branches:
 *    - HERE, the machine's link in this process: a link that did not accept machine.queries.v1,
 *      or the kind's own `linkCapability`, is `machine-too-old`; a secret kind goes only over a
 *      link judged safe now, as a login file does (`unsafe-link`); at most
 *      {@link MACHINE_QUERY_IN_FLIGHT_PER_MACHINE} queries wait on one machine (`busy`); the
 *      frame is sent, never queued: a send that does not go is `link-lost`;
 *    - THERE, the relay (POD-8030; design POD-8009 section 5.3): the machine's row of
 *      `machine_links` names the server process that holds its link, and the query is passed to
 *      it over the pipe between server processes (`pipe.ts`). No row: `machine-offline`, at once.
 *      The link holder runs the HERE branch ({@link MachineQueryService.answerRelayed}) and never
 *      passes a query on a second time;
 * 5. the answer is measured (`result-too-large`) and parsed with the kind's shape (`invalid`), in
 *    the link holder and again in the asking process.
 *
 * The query ends with its answer, its time limit (`timeout`), the caller's signal (`cancelled`,
 * and a best-effort cancel to the daemon) or the end of the link it went out on (`link-lost`, at
 * once). An answer from another machine or another link is dropped and logged and the query
 * keeps waiting (POD-1175); a late or unknown one is dropped silently.
 *
 * A relayed query ends the same ways, seen from the asker: the pipe breaks or cannot be opened
 * (the link holder died) is `link-lost` at once; the asker's own timer (the kind's limit plus
 * {@link RELAY_MARGIN_MS}) covers a link holder that hangs; the caller's signal closes the call,
 * and the link holder cancels the query on the machine.
 *
 * In memory only: the queries waiting on this process's own links (id, machine, the link it went
 * out on, its timer). That is live state about sockets, not a copy of a table. Nothing of a query
 * is written to the database (the row of `machine_links` names a machine, a process and an
 * address), and while nothing is in flight there is no timer, poll, row or read. Bodies are never
 * logged: a log line names the kind, the machine, the duration, the reason and the sizes.
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type { MachineId, UserId } from '@podium/model'
import {
  type AnyMachineQueryKind,
  MACHINE_QUERY_IN_FLIGHT_PER_MACHINE,
  MACHINE_QUERY_MESSAGE_MAX,
  type MachineQueryAnswerMessage,
  type MachineQueryReason,
  machineQueryAnswerBytes,
  type QueryAnswer,
  type QueryRequest,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import { clientRefusalCode } from '../../client-refusal'
import type { MachineLinksRepository } from '../../store/machine-links'
import { type MachineQueryKinds, type MayAskInput, machineQueryKinds } from './kinds'
import { type LinkHolderPipe, PipeBroken, type RelayCall, type RelayResult } from './pipe'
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

/** How much longer than the kind's limit an asker waits on a relayed query: the pipe's time. */
export const RELAY_MARGIN_MS = 2_000

/** This process's side of the relay (POD-8030). */
export interface MachineQueryRelay {
  /** The random id this process took at its start: the `holder` of the rows it writes. */
  readonly holder: string
  /** The workspace this service asks for, named in every call. */
  readonly workspaceId: string
  /** The pipe to other server processes. */
  readonly pipe: Pick<LinkHolderPipe, 'call' | 'privateTo'>
}

export interface MachineQueryServiceDeps {
  readonly kinds?: MachineQueryKinds
  /** This process's live link to the machine, or `undefined`. Compared by identity. */
  readonly link: (machineId: MachineId) => MachineLink | undefined
  /** The machine's link in this process accepted machine.queries.v1. */
  readonly linkSupports: (machineId: MachineId) => boolean
  /**
   * The machine's link in this process accepted `capability`: a kind's `linkCapability`. Absent
   * (a process without links): no link offers anything.
   */
  readonly linkOffers?: (machineId: MachineId, capability: string) => boolean
  /**
   * Send a frame to the machine's daemon over this process's link. False when it was not sent: no
   * link here, or the link did not accept machine.queries.v1. Never queued.
   */
  readonly send: (machineId: MachineId, message: ControlMessage) => boolean
  /**
   * Which server process holds a machine's link (`machine_links`). Read only when this process
   * has no link to the machine: one read by the primary key.
   */
  readonly links: Pick<MachineLinksRepository, 'of' | 'release'>
  /** The pipe to the link holder. Absent (a test's lone registry): a row is `link-lost`. */
  readonly relay?: MachineQueryRelay | undefined
  /** Why a secret may not cross the machine's live link now, if it may not. */
  readonly secretLinkUnsafe: (machineId: MachineId) => Promise<string | undefined>
  /**
   * What a kind's `mayAsk` reads. Absent in a process that checks no member (the background
   * worker, whose jobs ask as server code): a member's ask there is `forbidden`.
   */
  readonly access?:
    | {
        /** The machines a kind's `mayAsk` reads. */
        readonly machines: MayAskInput['machines']
        /** May this member use this machine now? Handed to `mayAsk`. */
        readonly mayUseMachine: (member: UserId, machineId: MachineId) => Promise<boolean>
      }
    | undefined
  /** The workspace's stored facts, which `mayAsk` and a kind's preparation (`forMachine`) read. */
  readonly store: MayAskInput['store']
  /** Management access for queries that inspect a Podium-owned harness home. */
  readonly mayManageMachine?: (member: UserId, machineId: MachineId) => Promise<boolean>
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
    let checked: { readonly answer: unknown; readonly bytes: number }
    try {
      checked = this.checkedAnswer(query.spec, machineId, message.answer)
    } catch (error) {
      this.finish(message.id, error as MachineQueryRefused)
      return
    }
    log.debug('a machine query was answered', {
      kind: query.spec.kind,
      machineId,
      bytes: checked.bytes,
      durationMs: this.now() - query.startedAt,
    })
    this.finish(message.id, undefined, checked.answer)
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

  /**
   * THE LINK HOLDER'S SIDE OF A RELAYED QUERY (POD-8030): another server process passed `call`
   * over the pipe. The asker checked the member; the pipe is trusted and nothing is asked again.
   * With this process's link to the machine the HERE branch runs, as for a query asked here;
   * without one the answer is `{ held: false }`, never a second pass. `signal` aborts when the
   * call closes: the query ends and the machine is told to cancel.
   */
  async answerRelayed(call: RelayCall, signal: AbortSignal): Promise<RelayResult> {
    if (this.deps.relay !== undefined && call.workspaceId !== this.deps.relay.workspaceId) {
      return { held: false }
    }
    const machineId = call.machineId as MachineId
    const link = this.deps.link(machineId)
    if (link === undefined) return { held: false }
    const startedAt = this.now()
    try {
      const definition = this.kinds.get(call.kind)
      if (definition === undefined) {
        throw new MachineQueryRefused('unknown-kind', `The server does not ask '${call.kind}'.`)
      }
      const spec = definition.kind
      // The asker prepared the request (server-owned fields filled from stored facts); its
      // shape declares those fields, so this parse keeps them. Neither the access check nor the
      // preparation runs again here.
      const parsed = spec.request.safeParse(call.request)
      if (!parsed.success) {
        throw new MachineQueryRefused('invalid', `The request does not fit '${spec.kind}'.`)
      }
      if (signal.aborted) throw new MachineQueryRefused('cancelled')
      const timeoutMs = Math.min(call.timeoutMs, spec.timeoutMs)
      const answer = await this.askHere(
        spec,
        machineId,
        link,
        parsed.data,
        timeoutMs,
        signal,
        startedAt,
      )
      return { ok: true, answer }
    } catch (error) {
      if (!(error instanceof MachineQueryRefused)) throw error
      log.debug('a relayed machine query was refused here', {
        kind: call.kind,
        machineId,
        reason: error.reason,
        durationMs: this.now() - startedAt,
      })
      return {
        ok: false,
        reason: error.reason,
        message: error.message.slice(0, MACHINE_QUERY_MESSAGE_MAX),
      }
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
      const access = this.deps.access
      if (access === undefined) {
        throw new MachineQueryRefused('forbidden', 'This server process does not ask for a person.')
      }
      await this.mayAsk(definition.mayAsk, {
        member: options.member,
        machineId,
        request: parsed.data,
        machines: access.machines,
        mayUseMachine: access.mayUseMachine,
        store: this.deps.store,
        mayManageMachine: this.deps.mayManageMachine,
      })
    }
    const prepared = definition.forMachine
      ? await definition.forMachine(parsed.data, {
          member: options.member,
          machineId,
          store: this.deps.store,
        })
      : parsed.data
    const outgoing = spec.request.safeParse(prepared)
    if (!outgoing.success) {
      throw new MachineQueryRefused('invalid', `The server request does not fit '${spec.kind}'.`)
    }
    if (options.signal?.aborted) throw new MachineQueryRefused('cancelled')
    const timeoutMs = Math.min(options.timeoutMs ?? spec.timeoutMs, spec.timeoutMs)
    return await this.route(spec, machineId, outgoing.data, timeoutMs, options, startedAt)
  }

  /**
   * WHERE THE QUERY GOES, the one method that decides it: over this process's own link to the
   * machine (HERE), or passed to the server process that holds it (THERE, the relay). When the
   * Machine service exists (design POD-8009 section 5.5) only this method changes.
   */
  private async route(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    request: unknown,
    timeoutMs: number,
    options: AskOptions,
    startedAt: number,
  ): Promise<unknown> {
    const link = this.deps.link(machineId)
    if (link !== undefined) {
      return await this.askHere(
        spec,
        machineId,
        link,
        request,
        timeoutMs,
        options.signal,
        startedAt,
      )
    }
    return await this.askThere(spec, machineId, request, timeoutMs, options)
  }

  /** HERE: over this process's link, which is `link` when the query reached this branch. */
  private async askHere(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    link: MachineLink,
    request: unknown,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    startedAt: number,
  ): Promise<unknown> {
    if (!this.deps.linkSupports(machineId)) throw new MachineQueryRefused('machine-too-old')
    const capability = this.kinds.get(spec.kind)?.linkCapability
    if (capability !== undefined && this.deps.linkOffers?.(machineId, capability) !== true) {
      throw new MachineQueryRefused('machine-too-old', `The machine's daemon lacks ${capability}.`)
    }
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
    if (signal?.aborted) throw new MachineQueryRefused('cancelled')
    return await this.send(spec, machineId, link, request, timeoutMs, signal, startedAt)
  }

  /**
   * THERE: the relay (design POD-8009 section 5.3). One read of the machine's row, then one call
   * to the link holder's pipe. Nothing of the query is written; a row is deleted only where its
   * `holder` is still the one read.
   */
  private async askThere(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    request: unknown,
    timeoutMs: number,
    options: AskOptions,
  ): Promise<unknown> {
    const row = await this.deps.links.of(machineId)
    if (row === undefined) throw new MachineQueryRefused('machine-offline')
    const relay = this.deps.relay
    if (relay === undefined) {
      throw new MachineQueryRefused('link-lost', 'This server process has no pipe to the others.')
    }
    if (row.holder === relay.holder) {
      // Left over: this process holds no link to the machine, whatever its row says.
      await this.releaseRow(machineId, row.holder)
      throw new MachineQueryRefused('machine-offline')
    }
    if (spec.secret && !relay.pipe.privateTo(row.address)) {
      throw new MachineQueryRefused(
        'unsafe-link',
        'The path to the server process connected to the machine may not carry a secret.',
      )
    }
    if (options.signal?.aborted) throw new MachineQueryRefused('cancelled')
    const call = new AbortController()
    let ended: MachineQueryRefused | undefined
    const end = (refusal: MachineQueryRefused): void => {
      ended ??= refusal
      call.abort(refusal)
    }
    const timer = setTimeout(
      () => end(new MachineQueryRefused('timeout')),
      timeoutMs + RELAY_MARGIN_MS,
    )
    timer.unref?.()
    const onAbort = (): void => end(new MachineQueryRefused('cancelled'))
    options.signal?.addEventListener('abort', onAbort, { once: true })
    let result: RelayResult
    try {
      result = await relay.pipe.call(
        row.address,
        {
          workspaceId: relay.workspaceId,
          machineId,
          kind: spec.kind,
          request,
          timeoutMs,
          ...(options.member === undefined ? {} : { member: options.member }),
        },
        { signal: call.signal },
      )
    } catch (error) {
      if (ended !== undefined) throw ended
      if (!(error instanceof PipeBroken)) {
        log.warn('a relayed machine query failed in the pipe', {
          kind: spec.kind,
          machineId,
          err: error,
        })
      }
      throw new MachineQueryRefused('link-lost')
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    if (ended !== undefined) throw ended
    if ('held' in result) {
      // A process answers at the row's address but holds no link: the row is stale.
      await this.releaseRow(machineId, row.holder)
      throw new MachineQueryRefused('machine-offline')
    }
    if (!result.ok) throw new MachineQueryRefused(result.reason, result.message)
    return this.checkedAnswer(spec, machineId, result.answer).answer
  }

  /** Delete the machine's row where `holder` still holds it; a failure is logged, not thrown. */
  private async releaseRow(machineId: MachineId, holder: string): Promise<void> {
    try {
      await this.deps.links.release(machineId, holder)
    } catch (err) {
      log.warn('could not delete a stale machine link row', { machineId, err })
    }
  }

  /** The answer, measured and parsed with the kind's shape, and its size. Throws the refusal. */
  private checkedAnswer(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    answer: unknown,
  ): { readonly answer: unknown; readonly bytes: number } {
    const bytes = machineQueryAnswerBytes(answer)
    if (bytes > spec.maxAnswerBytes) {
      log.warn('a machine query answer is too large', {
        kind: spec.kind,
        machineId,
        bytes,
        maxAnswerBytes: spec.maxAnswerBytes,
      })
      throw new MachineQueryRefused('result-too-large')
    }
    const parsed = spec.answer.safeParse(answer)
    if (!parsed.success) {
      log.warn('a machine query answer does not fit its kind', {
        kind: spec.kind,
        machineId,
        bytes,
      })
      throw new MachineQueryRefused('invalid')
    }
    return { answer: parsed.data, bytes }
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
