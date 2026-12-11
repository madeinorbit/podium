/**
 * `logs.setLevel` — THE OPERATOR REACHING A RUNNING CLIENT (POD-1920, chunk 7 of
 * [spec:2026-08-11-logging-strategy-design]).
 *
 * Its whole job is to turn "raise this one user's client to `debug`" into `setLogLevel` frames
 * on the client app connections that match a selector.
 *
 * ---------------------------------------------------------------------------
 * THE RAISE IS A ROW, WITH AN ABSOLUTE DEADLINE (POD-8164)
 * ---------------------------------------------------------------------------
 * Any process may take the command, an api process too, and it holds no client socket. So the
 * command saves the workspace's newest raise (`settings.saveClientLogLevel`: level, selector,
 * deadline) and, after the commit, sends the `client-log-level` wake-up. Every process holding
 * client sockets ({@link ClientLogLevelHolder}) reads the row and pushes the frame down the
 * `/client` socket of each matching connection, with the time left until the deadline. It also
 * pushes it to a matching client that says `hello` before the deadline. A client never holds a
 * raise past the deadline the operator was told: a reconnect or a reload gets only the time
 * left, and after the deadline nothing is pushed. A null level puts the matching clients back
 * to their default and ends the saved raise.
 *
 * ---------------------------------------------------------------------------
 * THE REPLY IS THE DISCOVERY MECHANISM
 * ---------------------------------------------------------------------------
 * There is no separate "list connected clients" query. Each socket holder writes which of its
 * connections it reached (`settings.saveClientLogLevelAnswer`, one row per holder) and sends the
 * wake-up again; the command waits for the first answer to its raise, a few seconds at most,
 * and replies with the connections the answers name, each with the self-description it sent in
 * `hello`. So an operator with no idea what is connected raises everything, reads who that
 * was, and narrows on the next call. When no holder answers in time, the reply has no
 * `clients`: the raise is saved and reaches matching clients as they connect.
 *
 * A `clientId` selector names one connection, as a previous reply listed it. When that
 * connection is gone by the time a holder reads the raise, nothing happens, and a new
 * connection never matches it: its id is new.
 */

import { randomUUID } from 'node:crypto'
import { type LogLevelTarget, type LogsSetLevelInput, MAX_SET_LEVEL_TTL_MS } from '@podium/commands'
import { createLogger, describeError } from '@podium/logger'
import type { MachineId } from '@podium/model'
import type { ClientLogOrigin, ServerMessage } from '@podium/protocol'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'

const log = createLogger('server:logs')

/** A raise without `ttlMs` lasts this long (the client app's own default before POD-8164). */
export const DEFAULT_CLIENT_LEVEL_TTL_MS = 30 * 60 * 1000

/** How long `setLevel` waits for a socket holder's answer before replying without `clients`. */
export const CLIENT_LEVEL_ANSWER_WAIT_MS = 3_000

/**
 * The connection set, narrowed to what a raise needs: who is connected, and how
 * to hand one of them a frame.
 *
 * A PORT rather than the gateway's `ClientRegistry` because this module is a
 * feature and the registry is the gateway's (POD-390). The registry satisfies
 * this structurally; the feature says which connections a message is for, and
 * the gateway remains the only thing that touches a socket.
 */
export interface ClientConnectionsPort {
  values(): IterableIterator<{ id: string; origin?: ClientLogOrigin }>
  /** The account-events path (ADR 7 Amendment 2): topic when held, else the frame. */
  deliverAccountEvent(
    conn: { id: string },
    msg: Extract<ServerMessage, { type: 'setLogLevel' }>,
  ): void
}

/** One connection a raise reached, as the operator needs to see it. */
export interface RaisedClient {
  clientId: string
  role?: string
  v?: string
  machineId?: MachineId
}

export interface SetLevelResult {
  /** What the level now is on the clients below; `null` means "their default". */
  level: LogsSetLevelInput['level']
  /** The saved raise's deadline, Unix milliseconds. */
  until: number
  /** The connections the socket holders reached; absent when none answered in time. */
  clients?: RaisedClient[]
}

/** The saved raise: the workspace's newest `logs.setLevel`. */
export interface ClientLogRaise {
  readonly id: string
  readonly level: LogsSetLevelInput['level']
  readonly until: number
  readonly target?: LogLevelTarget
}

/** One socket holder's answer to a raise. */
interface ClientLogAnswer {
  readonly raiseId: string
  readonly clients: RaisedClient[]
}

/** What the command and the holder need of the store. */
export type ClientLogLevelStore = Pick<
  SessionStore,
  'settings' | 'transact' | 'database' | 'workspaceId'
>

function parsed<T>(json: string | undefined): T | undefined {
  if (json === undefined) return undefined
  try {
    return JSON.parse(json) as T
  } catch {
    return undefined
  }
}

/** Does this connection match the selector? Absent selector fields do not
 *  constrain, so an empty selector matches every connection — see the contract's
 *  `logLevelTarget`. A field that IS given must match, and a connection with no
 *  `origin` at all therefore cannot match a `role` or `machineId` selector: it
 *  never told us, and guessing would raise the wrong client. */
function matches(conn: { id: string; origin?: ClientLogOrigin }, target?: LogLevelTarget): boolean {
  if (!target) return true
  if (target.clientId !== undefined && target.clientId !== conn.id) return false
  if (target.role !== undefined && target.role !== conn.origin?.role) return false
  if (target.machineId !== undefined && target.machineId !== conn.origin?.machineId) return false
  return true
}

/** The frame for a raise at `now`, or none once a raise's deadline has passed. */
function frameOf(
  raise: ClientLogRaise,
  now: number,
): Extract<ServerMessage, { type: 'setLogLevel' }> | undefined {
  if (raise.level === null) return { type: 'setLogLevel', level: null }
  const left = raise.until - now
  if (left <= 0) return undefined
  return { type: 'setLogLevel', level: raise.level, ttlMs: Math.min(left, MAX_SET_LEVEL_TTL_MS) }
}

function described(conn: { id: string; origin?: ClientLogOrigin }): RaisedClient {
  return {
    clientId: conn.id,
    ...(conn.origin?.role !== undefined ? { role: conn.origin.role } : {}),
    ...(conn.origin?.v !== undefined ? { v: conn.origin.v } : {}),
    ...(conn.origin?.machineId !== undefined ? { machineId: conn.origin.machineId } : {}),
  }
}

/**
 * THE COMMAND, IN ANY PROCESS: save the raise, then wait for the socket holders' answers to it.
 */
export class ClientLogLevels {
  private readonly now: () => number
  private readonly waitMs: number

  constructor(
    private readonly store: ClientLogLevelStore,
    options: { now?: () => number; answerWaitMs?: number } = {},
  ) {
    this.now = options.now ?? Date.now
    this.waitMs = options.answerWaitMs ?? CLIENT_LEVEL_ANSWER_WAIT_MS
  }

  async setLevel(input: LogsSetLevelInput): Promise<SetLevelResult> {
    const raise: ClientLogRaise = {
      id: randomUUID(),
      level: input.level,
      until:
        this.now() + Math.min(input.ttlMs ?? DEFAULT_CLIENT_LEVEL_TTL_MS, MAX_SET_LEVEL_TTL_MS),
      ...(input.target !== undefined ? { target: input.target } : {}),
    }
    // Listening before the write: an answer cannot come before the raise it answers.
    const answered = this.answersTo(raise.id)
    try {
      await this.store.transact(async () => {
        await this.store.settings.saveClientLogLevel(JSON.stringify(raise))
        afterCommit(
          () =>
            this.store.database.wakeUps.publishClientLogLevels(this.store.workspaceId, ['raise']),
          'client log level wake-up',
        )
      })
    } catch (error) {
      answered.cancel()
      throw error
    }
    const clients = await answered.done
    // The server's own record of an act performed on somebody else's client, at
    // a level the server's default (`info`) shows. `to`, not `level`: the record
    // shape owns `level` and DROPS a caller field of that name.
    log.info('client log level command', {
      to: input.level,
      until: raise.until,
      reached: clients?.length ?? 'unanswered',
    })
    return { level: raise.level, until: raise.until, ...(clients ? { clients } : {}) }
  }

  /** The connections the answers to `raiseId` name, once one is saved; undefined at the limit. */
  private answersTo(raiseId: string): {
    done: Promise<RaisedClient[] | undefined>
    cancel(): void
  } {
    const { store } = this
    let settle: (clients: RaisedClient[] | undefined) => void = () => {}
    const done = new Promise<RaisedClient[] | undefined>((resolve) => {
      settle = resolve
    })
    let ended = false
    const read = async (): Promise<RaisedClient[] | undefined> => {
      const answers = (await store.settings.clientLogLevelAnswers())
        .map((row) => parsed<ClientLogAnswer>(row.json))
        .filter((answer) => answer?.raiseId === raiseId)
      if (answers.length === 0) return undefined
      return answers.flatMap((answer) => answer?.clients ?? [])
    }
    const end = (clients: RaisedClient[] | undefined) => {
      if (ended) return
      ended = true
      clearTimeout(limit)
      unsubscribe()
      settle(clients)
    }
    const unsubscribe = store.database.wakeUps.subscribeClientLogLevels(
      store.workspaceId,
      (names) => {
        if (names !== undefined && !names.includes('reached')) return
        void read().then(
          (clients) => {
            if (clients) end(clients)
          },
          (error: unknown) =>
            log.warn('client log level answer unread', { error: describeError(error) }),
        )
      },
    )
    // At the limit, one last read: the wake-up may have been lost.
    const limit = setTimeout(() => {
      void read().then(end, () => end(undefined))
    }, this.waitMs)
    return { done, cancel: () => end(undefined) }
  }
}

/**
 * THE PROCESS HOLDING CLIENT SOCKETS: on the wake-up, push the saved raise to the matching
 * connections and answer which; at each client's `hello`, push it if it matches. The id of the
 * raise last pushed is live state about this process's own sockets, not a copy of the row.
 */
export class ClientLogLevelHolder {
  /** This holder's answer row's name: one per process and workspace, for its life. */
  private readonly holder = randomUUID()
  private applied: string | undefined
  private queue: Promise<void> = Promise.resolve()
  private readonly unsubscribe: () => void
  private readonly now: () => number

  constructor(
    private readonly store: ClientLogLevelStore,
    private readonly clients: ClientConnectionsPort,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now
    this.unsubscribe = store.database.wakeUps.subscribeClientLogLevels(
      store.workspaceId,
      (names) => {
        if (names !== undefined && !names.includes('raise')) return
        this.queue = this.queue.then(
          () => this.apply(),
          () => this.apply(),
        )
      },
    )
  }

  /** A client said `hello`: push it the saved raise if it matches and is not past its deadline. */
  async greeted(conn: { id: string; origin?: ClientLogOrigin }): Promise<void> {
    const raise = parsed<ClientLogRaise>(await this.store.settings.clientLogLevel())
    // A null level is every client's default already; a new connection never has the id a
    // `clientId` selector named.
    if (raise === undefined || raise.level === null || raise.target?.clientId !== undefined) return
    if (!matches(conn, raise.target)) return
    const frame = frameOf(raise, this.now())
    if (frame) this.clients.deliverAccountEvent(conn, frame)
  }

  close(): void {
    this.unsubscribe()
  }

  private async apply(): Promise<void> {
    try {
      const raise = parsed<ClientLogRaise>(await this.store.settings.clientLogLevel())
      if (raise === undefined || raise.id === this.applied) return
      this.applied = raise.id
      const frame = frameOf(raise, this.now())
      const reached: RaisedClient[] = []
      for (const conn of this.clients.values()) {
        if (!matches(conn, raise.target)) continue
        if (frame) this.clients.deliverAccountEvent(conn, frame)
        reached.push(described(conn))
      }
      const answer: ClientLogAnswer = { raiseId: raise.id, clients: reached }
      await this.store.transact(async () => {
        // Answers to an older raise are no one's any more: a holder that is gone left its row.
        const stale = (await this.store.settings.clientLogLevelAnswers())
          .filter((row) => row.holder !== this.holder)
          .filter((row) => parsed<ClientLogAnswer>(row.json)?.raiseId !== raise.id)
          .map((row) => row.holder)
        await this.store.settings.saveClientLogLevelAnswer(
          this.holder,
          JSON.stringify(answer),
          stale,
        )
        afterCommit(
          () =>
            this.store.database.wakeUps.publishClientLogLevels(this.store.workspaceId, ['reached']),
          'client log level answer wake-up',
        )
      })
    } catch (error) {
      log.warn('client log level not applied', { error: describeError(error) })
    }
  }
}
