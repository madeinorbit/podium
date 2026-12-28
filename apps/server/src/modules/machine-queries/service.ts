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
 * LIVE CONTROL (POD-8123; `machineControlKind`, the closed list: `desktop.act`): {@link
 * MachineQueryService.act}, the same order and the same two branches, with three differences
 * enforced here, never by the caller:
 * - AT MOST ONCE. The frame is sent once, and nothing sends it again: no cancel, no retry on a
 *   time-out or a reconnect, one pipe call on a connection of its own, and a link holder that
 *   sends a relayed call's id once (a repeated id is answered `unknown`, never sent).
 * - DOUBT IS `unknown`. Once the frame may have left (the time limit ran out, the link or the pipe
 *   broke after the send, the caller went away, the daemon's handler ran out of time), the answer
 *   is `{ status: 'unknown' }`, "The action may have happened". A refusal is thrown only when the
 *   action is known not to have run.
 * - NOTHING WAITS FOR A LINK. No row in `machine_links` is `machine-offline` at once; nothing is
 *   queued anywhere.
 * The process that holds the link numbers every control frame it sends on that link (`seq`, at
 * the send): every asker's actions meet there, so the daemon gets them in one numbered line.
 *
 * A HOLDER READ (POD-8123: `desktop.frame`): a question the process that holds a machine's link
 * answers from its own live memory, without the machine ({@link MachineQueryService.readHolder}).
 * Asked where the link is, it is answered here; elsewhere it is passed over the same pipe. It is a
 * read: it may be asked again.
 *
 * In memory only: the queries waiting on this process's own links (id, machine, the link it went
 * out on, its timer), each link's last control number, and the ids of the relayed control calls
 * this process sent lately (a bounded list). That is live state about sockets, not a copy of a table. Nothing of a query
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
import { workspaceRates } from '../../workspace-rates'
import { wakeForRead } from '../cloud/power'
import {
  type MachineQueryKinds,
  type MayAskInput,
  machineQueryKinds,
  type ServerQueryKind,
} from './kinds'
import {
  type LinkHolderPipe,
  PipeBroken,
  type RelayCall,
  type RelayHandler,
  type RelayResult,
} from './pipe'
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

/** The sentence of a live control action whose outcome nobody knows (POD-8123). */
export const CONTROL_MAY_HAVE_HAPPENED = 'The action may have happened.'

/** How many relayed control call ids a link holder remembers, to never send one twice. */
const RECENT_CONTROL_CALLS = 4096

/**
 * A LIVE CONTROL ACTION'S OUTCOME (POD-8123): the machine's answer, or that the action was sent
 * and nobody can say whether it happened. A refusal (nothing was sent) is thrown instead.
 */
export type ControlOutcome<A> =
  | { readonly status: 'answered'; readonly answer: A }
  | { readonly status: 'unknown'; readonly message: string }

/**
 * A HOLDER READ (POD-8123): a kind, by its shape, that the process holding the machine's link
 * answers from its own memory (`desktop.frame`: the desktop picture its topic holds).
 */
export interface HolderRead {
  readonly spec: AnyMachineQueryKind
  readonly answer: (request: unknown) => unknown | Promise<unknown>
}

/** A live control frame left, and its end is not known: the waiter answers `unknown`. */
class ControlUnknown extends Error {
  constructor(message: string = CONTROL_MAY_HAVE_HAPPENED) {
    super(message)
    this.name = 'ControlUnknown'
  }
}

/** This process's side of the relay (POD-8030). */
export interface MachineQueryRelay {
  /** The random id this process took at its start: the `holder` of the rows it writes. */
  readonly holder: string
  /** The workspace this service asks for, named in every call. */
  readonly workspaceId: string
  /** The pipe to other server processes. */
  readonly pipe: Pick<LinkHolderPipe, 'call' | 'privateTo'>
  /**
   * THIS PROCESS'S OWN LINK-HOLDER ANSWER (POD-8190), in a process with the `machine` role, for
   * a service that holds no link: a row naming this process is passed to the handler its pipe
   * listens with, in the process, rather than refused as left over. A request reaches the
   * machines this process holds only this way: through the relay, as from any other process.
   */
  readonly here?: RelayHandler | undefined
}

/**
 * Pass `call` to the process the machine's row names: over the pipe, or to this process's own
 * link-holder answer when the row names this process and it has one (POD-8190).
 */
async function passToHolder(
  relay: MachineQueryRelay,
  row: { readonly holder: string; readonly address: string },
  call: RelayCall,
  signal: AbortSignal,
): Promise<RelayResult> {
  if (row.holder === relay.holder && relay.here !== undefined) return await relay.here(call, signal)
  return await relay.pipe.call(row.address, call, { signal })
}

export interface MachineQueryServiceDeps {
  readonly kinds?: MachineQueryKinds
  /**
   * The workspace whose machines this process's links reach (POD-8459): a query sent on one counts
   * toward the workspace's query rate (workspace-rates.ts). Absent: no rate (no link here).
   */
  readonly workspaceId?: string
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
  /**
   * The holder reads this process answers from its own memory, by name (POD-8123). Absent in a
   * process without links: it answers none, and asks the link holder.
   */
  readonly holderReads?: (kind: string) => HolderRead | undefined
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
  readonly reject: (refusal: MachineQueryRefused | ControlUnknown) => void
  readonly unlisten: () => void
}

/** The request as it goes out, and its time limit. */
interface Prepared {
  readonly request: unknown
  readonly timeoutMs: number
}

export class MachineQueryService {
  private readonly pending = new Map<string, Pending>()
  /** Each link's last live control number (POD-8123), given at the send. */
  private readonly controlSeq = new WeakMap<MachineLink, number>()
  /** The relayed control call ids this process sent lately, oldest first (POD-8123). */
  private readonly recentControlCalls = new Set<string>()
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
      if (kind.control) {
        throw new MachineQueryRefused(
          'unknown-kind',
          `'${kind.kind}' is live control: it is acted, not asked.`,
        )
      }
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
   * ACT ON A MACHINE: one LIVE CONTROL action of `kind` (POD-8123), sent at most once. Answers the
   * machine's answer, or `unknown` once the frame may have left without an answer. Throws a
   * {@link MachineQueryRefused} only when nothing was sent: the machine is offline (at once, never
   * queued), too old, busy, or the request or the asker does not fit.
   */
  async act<Q extends AnyMachineQueryKind>(
    kind: Q,
    machineId: MachineId,
    request: QueryRequest<Q>,
    options: AskOptions = {},
  ): Promise<ControlOutcome<QueryAnswer<Q>>> {
    const startedAt = this.now()
    try {
      if (!kind.control) {
        throw new MachineQueryRefused(
          'unknown-kind',
          `'${kind.kind}' is a query: it is asked, not acted.`,
        )
      }
      const prepared = await this.prepare(kind, machineId, request, options)
      const link = this.deps.link(machineId)
      const outcome =
        link !== undefined
          ? await this.actHere(
              kind,
              machineId,
              link,
              prepared,
              options.signal,
              randomUUID(),
              startedAt,
            )
          : await this.actThere(kind, machineId, prepared, options)
      if (outcome.status === 'unknown') {
        log.info('a live control action ended unknown', {
          kind: kind.kind,
          machineId,
          durationMs: this.now() - startedAt,
        })
      }
      return outcome as ControlOutcome<QueryAnswer<Q>>
    } catch (error) {
      if (error instanceof MachineQueryRefused) {
        log.info('a live control action was refused', {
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
   * A HOLDER READ (POD-8123): `read` answered by the process that holds the machine's link, from
   * its own memory; the machine is not asked. Here when this process holds the link, else over the
   * pipe. A read: a caller may ask again. Throws a {@link MachineQueryRefused}.
   */
  async readHolder<Q extends AnyMachineQueryKind>(
    read: Q,
    machineId: MachineId,
    request: QueryRequest<Q>,
    options: Pick<AskOptions, 'signal'> = {},
  ): Promise<QueryAnswer<Q>> {
    const parsed = read.request.safeParse(request)
    if (!parsed.success) {
      throw new MachineQueryRefused('invalid', `The request does not fit '${read.kind}'.`)
    }
    if (this.deps.link(machineId) !== undefined) {
      return (await this.readHere(read, machineId, parsed.data)) as QueryAnswer<Q>
    }
    return (await this.askThere(
      read,
      machineId,
      parsed.data,
      read.timeoutMs,
      options,
    )) as QueryAnswer<Q>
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
      // A control handler that ran out of time on the machine may have acted (POD-8123).
      if (query.spec.control && (reason === 'timeout' || reason === 'cancelled')) {
        this.finish(message.id, new ControlUnknown())
        return
      }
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

  /**
   * A link of this process ended: every query sent on it ends `link-lost`, at once; every live
   * control action sent on it ends `unknown` (it may have run before the link went).
   */
  linkEnded(machineId: MachineId, link: MachineLink): void {
    for (const [id, query] of [...this.pending]) {
      if (query.machineId === machineId && query.link === link) {
        this.finish(
          id,
          query.spec.control ? new ControlUnknown() : new MachineQueryRefused('link-lost'),
        )
      }
    }
  }

  /** End every waiting query, for a shutdown. */
  close(): void {
    for (const [id, query] of [...this.pending]) {
      this.finish(
        id,
        query.spec.control
          ? new ControlUnknown()
          : new MachineQueryRefused('link-lost', 'The server is stopping.'),
      )
    }
  }

  /**
   * THE LINK HOLDER'S SIDE OF A RELAYED QUERY (POD-8030): another server process passed `call`
   * over the pipe. The holder checks the kind's asker policy and the member's access again,
   * against its own workspace's current facts, before reading or sending anything.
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
      const read = this.deps.holderReads?.(call.kind)
      const definition = this.kinds.get(call.kind)
      const spec = read?.spec ?? definition?.kind
      if (spec === undefined) {
        throw new MachineQueryRefused('unknown-kind', `The server does not ask '${call.kind}'.`)
      }
      this.assertAsker(spec, call.member)
      // The asker prepared the request (server-owned fields filled from stored facts); its
      // shape declares those fields, so this parse keeps them. Check access again without
      // preparing the request a second time.
      const parsed = spec.request.safeParse(call.request)
      if (!parsed.success) {
        throw new MachineQueryRefused('invalid', `The request does not fit '${spec.kind}'.`)
      }
      await this.authorizeMember(definition, machineId, parsed.data, call.member)
      if (read !== undefined) {
        return { ok: true, answer: await this.readHere(spec, machineId, parsed.data) }
      }
      if (spec.control) return await this.actRelayed(spec, machineId, link, call, startedAt)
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
    const prepared = await this.prepare(spec, machineId, request, options)
    // Only an authorized request for guest files comes here. Cached chat and
    // diff reads need no machine. Queries never queue behind an offline link.
    if (
      (spec.kind.startsWith('file.') || spec.kind === 'dir.browse') &&
      (await wakeForRead(this.deps.store, machineId))
    )
      throw new MachineQueryRefused('busy', 'The sandbox is waking. Try again shortly.')
    return await this.route(
      spec,
      machineId,
      prepared.request,
      prepared.timeoutMs,
      options,
      startedAt,
    )
  }

  /**
   * Steps 1 to 3 and the kind's preparation, for a query and a live control action alike: the kind
   * is defined here, the asker is one it lists, the request fits, a member passes `mayAsk`, and
   * the server-owned fields are filled.
   */
  private async prepare(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    request: unknown,
    options: AskOptions,
  ): Promise<Prepared> {
    const definition = this.kinds.get(spec.kind)
    if (definition === undefined || definition.kind !== spec) {
      throw new MachineQueryRefused('unknown-kind', `The server does not ask '${spec.kind}'.`)
    }
    this.assertAsker(spec, options.member)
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
    await this.authorizeMember(definition, machineId, parsed.data, options.member)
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
    return { request: outgoing.data, timeoutMs }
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
    await this.mayGoOut(spec, machineId)
    this.goesOutNow(machineId, link, signal)
    return await this.send(spec, machineId, link, request, timeoutMs, signal, startedAt)
  }

  /** May the frame go over this machine's link at all: its capabilities, and a secret's safety. */
  private async mayGoOut(spec: AnyMachineQueryKind, machineId: MachineId): Promise<void> {
    if (!this.deps.linkSupports(machineId)) throw new MachineQueryRefused('machine-too-old')
    const capability = this.kinds.get(spec.kind)?.linkCapability
    if (capability !== undefined && this.deps.linkOffers?.(machineId, capability) !== true) {
      throw new MachineQueryRefused('machine-too-old', `The machine's daemon lacks ${capability}.`)
    }
    if (spec.secret) {
      const unsafe = await this.deps.secretLinkUnsafe(machineId)
      if (unsafe !== undefined) throw new MachineQueryRefused('unsafe-link', unsafe)
    }
  }

  /**
   * The last checks, synchronous with the send that follows them: the link routed (and, for a
   * secret, judged) is the one the frame goes out on, and the count of waiting queries holds.
   */
  private goesOutNow(
    machineId: MachineId,
    link: MachineLink,
    signal: AbortSignal | undefined,
  ): void {
    if (this.deps.link(machineId) !== link) throw new MachineQueryRefused('link-lost')
    if (this.waitingOn(machineId) >= MACHINE_QUERY_IN_FLIGHT_PER_MACHINE) {
      throw new MachineQueryRefused('busy')
    }
    if (signal?.aborted) throw new MachineQueryRefused('cancelled')
    // THE WORKSPACE'S QUERY RATE IN THIS PROCESS (POD-8459): checked last, so only a query that
    // would go out now counts.
    const workspaceId = this.deps.workspaceId
    if (workspaceId !== undefined && !workspaceRates().admit(workspaceId, 'machineQueries'))
      throw new MachineQueryRefused('workspace-rate-limited')
  }

  /**
   * HERE, LIVE CONTROL (POD-8123): the checks of a query, then ONE send under `id`. From the send
   * on, any end but the machine's answer or refusal is `unknown`.
   */
  private async actHere(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    link: MachineLink,
    prepared: Prepared,
    signal: AbortSignal | undefined,
    id: string,
    startedAt: number,
  ): Promise<ControlOutcome<unknown>> {
    await this.mayGoOut(spec, machineId)
    this.goesOutNow(machineId, link, signal)
    try {
      const answer = await this.send(
        spec,
        machineId,
        link,
        prepared.request,
        prepared.timeoutMs,
        signal,
        startedAt,
        id,
      )
      return { status: 'answered', answer }
    } catch (error) {
      if (error instanceof ControlUnknown) return { status: 'unknown', message: error.message }
      throw error
    }
  }

  /**
   * THERE, LIVE CONTROL (POD-8123): one read of the machine's row and ONE call to its link holder,
   * on a connection of its own, never made again. No row: `machine-offline` at once. A pipe that
   * nothing listened on never carried it (a refusal); any other break, the time limit or the
   * caller's going away after the call started is `unknown`.
   */
  private async actThere(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    prepared: Prepared,
    options: AskOptions,
  ): Promise<ControlOutcome<unknown>> {
    const row = await this.deps.links.of(machineId)
    if (row === undefined) throw new MachineQueryRefused('machine-offline')
    const relay = this.deps.relay
    if (relay === undefined) {
      throw new MachineQueryRefused('link-lost', 'This server process has no pipe to the others.')
    }
    if (row.holder === relay.holder && relay.here === undefined) {
      // Left over: this process holds no link to the machine, whatever its row says.
      await this.releaseRow(machineId, row.holder)
      throw new MachineQueryRefused('machine-offline')
    }
    if (options.signal?.aborted) throw new MachineQueryRefused('cancelled')
    const unknown = (message = CONTROL_MAY_HAVE_HAPPENED): ControlOutcome<unknown> => ({
      status: 'unknown',
      message,
    })
    const call = new AbortController()
    let ended = false
    const end = (): void => {
      ended = true
      call.abort(new ControlUnknown())
    }
    const timer = setTimeout(end, prepared.timeoutMs + RELAY_MARGIN_MS)
    timer.unref?.()
    options.signal?.addEventListener('abort', end, { once: true })
    let result: RelayResult
    try {
      result = await passToHolder(
        relay,
        row,
        {
          workspaceId: relay.workspaceId,
          machineId,
          kind: spec.kind,
          request: prepared.request,
          timeoutMs: prepared.timeoutMs,
          callId: randomUUID(),
          ...(options.member === undefined ? {} : { member: options.member }),
        },
        call.signal,
      )
    } catch (error) {
      if (ended) return unknown()
      // Nothing listened at the holder's address: the call never reached it.
      if (error instanceof PipeBroken && error.undelivered) {
        throw new MachineQueryRefused('link-lost')
      }
      log.warn('a relayed live control call broke after it may have been sent', {
        kind: spec.kind,
        machineId,
        err: error,
      })
      return unknown()
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', end)
    }
    if (ended) return unknown()
    if ('held' in result) {
      // A process answers at the row's address but holds no link: the row is stale, nothing went.
      await this.releaseRow(machineId, row.holder)
      throw new MachineQueryRefused('machine-offline')
    }
    if ('unknown' in result) return unknown(result.message)
    if (!result.ok) throw new MachineQueryRefused(result.reason, result.message)
    return { status: 'answered', answer: this.checkedAnswer(spec, machineId, result.answer).answer }
  }

  /**
   * THE LINK HOLDER'S SIDE OF A RELAYED LIVE CONTROL CALL (POD-8123): sent once under the call's
   * id. An id this process sent lately is answered `unknown` and not sent again. The asker going
   * away does not cancel it: an action that left is never called back.
   */
  private async actRelayed(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    link: MachineLink,
    call: RelayCall,
    startedAt: number,
  ): Promise<RelayResult> {
    const id = call.callId
    if (id === undefined) {
      throw new MachineQueryRefused('invalid', `A call of '${spec.kind}' must name its id.`)
    }
    if (this.recentControlCalls.has(id)) {
      log.warn('a live control call came again; it is not sent twice', {
        kind: spec.kind,
        machineId,
      })
      return { unknown: true, message: CONTROL_MAY_HAVE_HAPPENED }
    }
    const parsed = spec.request.safeParse(call.request)
    if (!parsed.success) {
      throw new MachineQueryRefused('invalid', `The request does not fit '${spec.kind}'.`)
    }
    this.recentControlCalls.add(id)
    if (this.recentControlCalls.size > RECENT_CONTROL_CALLS) {
      const oldest = this.recentControlCalls.values().next().value
      if (oldest !== undefined) this.recentControlCalls.delete(oldest)
    }
    const timeoutMs = Math.min(call.timeoutMs, spec.timeoutMs)
    const outcome = await this.actHere(
      spec,
      machineId,
      link,
      { request: parsed.data, timeoutMs },
      undefined,
      id,
      startedAt,
    )
    return outcome.status === 'answered'
      ? { ok: true, answer: outcome.answer }
      : { unknown: true, message: outcome.message }
  }

  /** A holder read answered from this process's memory, measured and parsed with its shape. */
  private async readHere(
    spec: AnyMachineQueryKind,
    machineId: MachineId,
    request: unknown,
  ): Promise<unknown> {
    const read = this.deps.holderReads?.(spec.kind)
    if (read === undefined || read.spec !== spec) {
      throw new MachineQueryRefused(
        'unknown-kind',
        `This server process does not answer '${spec.kind}'.`,
      )
    }
    return this.checkedAnswer(spec, machineId, await read.answer(request)).answer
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
    const answeredHere = row.holder === relay.holder
    if (answeredHere && relay.here === undefined) {
      // Left over: this process holds no link to the machine, whatever its row says.
      await this.releaseRow(machineId, row.holder)
      throw new MachineQueryRefused('machine-offline')
    }
    if (spec.secret && !answeredHere && !relay.pipe.privateTo(row.address)) {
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
      result = await passToHolder(
        relay,
        row,
        {
          workspaceId: relay.workspaceId,
          machineId,
          kind: spec.kind,
          request,
          timeoutMs,
          ...(options.member === undefined ? {} : { member: options.member }),
        },
        call.signal,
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
    // Only a live control call is answered `unknown`; a query never is.
    if ('unknown' in result) throw new MachineQueryRefused('link-lost', result.message)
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

  /** The kind's asker policy applies at both the asking process and the link holder. */
  private assertAsker(spec: AnyMachineQueryKind, member: UserId | undefined): void {
    const asker = member === undefined ? 'server' : 'member'
    if (!spec.askedBy.includes(asker)) {
      throw new MachineQueryRefused('forbidden', `'${spec.kind}' may not be asked by a ${asker}.`)
    }
  }

  /** Recheck a member with this service's workspace facts; server asks have no member. */
  private async authorizeMember(
    definition: ServerQueryKind | undefined,
    machineId: MachineId,
    request: unknown,
    member: UserId | undefined,
  ): Promise<void> {
    if (member === undefined) return
    const access = this.deps.access
    if (access === undefined) {
      throw new MachineQueryRefused('forbidden', 'This server process does not ask for a person.')
    }
    await this.mayAsk(definition?.mayAsk, {
      member,
      machineId,
      request,
      machines: access.machines,
      mayUseMachine: access.mayUseMachine,
      store: this.deps.store,
      mayManageMachine: this.deps.mayManageMachine,
    })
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
    id: string = randomUUID(),
  ): Promise<unknown> {
    // A LIVE CONTROL frame (POD-8123) is never called back: no cancel goes after it, and an end
    // other than the machine's answer is `unknown`.
    const control = spec.control
    return new Promise<unknown>((resolve, reject) => {
      if (this.pending.has(id)) {
        reject(new MachineQueryRefused('invalid', 'This action is already on its way.'))
        return
      }
      const onAbort = (): void => {
        if (!this.pending.has(id)) return
        if (control) {
          this.finish(id, new ControlUnknown())
          return
        }
        this.cancelOnDaemon(machineId, id)
        this.finish(id, new MachineQueryRefused('cancelled'))
      }
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        if (control) {
          this.finish(id, new ControlUnknown())
          return
        }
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
      // The link's next control number, given at the send: every asker's actions meet here.
      const seq = control ? (this.controlSeq.get(link) ?? 0) + 1 : undefined
      const sent = this.deps.send(machineId, {
        type: 'machineQuery',
        id,
        kind: spec.kind,
        request,
        timeoutMs,
        ...(seq === undefined ? {} : { seq }),
      })
      if (!sent) {
        // Not sent: nothing left, and the number stays free for the next frame.
        this.finish(id, new MachineQueryRefused('link-lost'))
        return
      }
      if (seq !== undefined) this.controlSeq.set(link, seq)
    })
  }

  private cancelOnDaemon(machineId: MachineId, id: string): void {
    try {
      this.deps.send(machineId, { type: 'machineQueryCancel', id })
    } catch {
      // Best effort: the daemon stops the handler at the time limit anyway.
    }
  }

  private finish(
    id: string,
    refusal: MachineQueryRefused | ControlUnknown | undefined,
    answer?: unknown,
  ): void {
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
