/**
 * THE MACHINE QUERY RUNNER (POD-8022; design POD-8009 section 4).
 *
 * One `machineQuery` frame in, one `machineQueryAnswer` out:
 *
 * - over {@link MACHINE_QUERY_IN_FLIGHT_ON_DAEMON} queries running: `busy`;
 * - a kind this daemon does not register: `unknown-kind`;
 * - a request that does not fit the kind's shared shape: `invalid`;
 * - otherwise the handler runs under the frame's time limit. Its answer is measured
 *   (`result-too-large` over the kind's bound); a {@link QueryFailure} or any other throw is
 *   `failed` with its message; the limit running out raises the handler's signal and answers
 *   `timeout`.
 *
 * A cancel from the server raises the signal and answers nothing. The end of the link raises
 * every signal and answers nothing: the server ended those queries `link-lost` already.
 *
 * A LIVE CONTROL frame (POD-8123) carries `seq`, numbered on the link by the server process that
 * sent it. It runs in arrival order as every frame does; a number out of line is logged, never
 * dropped (nothing is ever run twice by the server, and a gap means a frame the link lost).
 *
 * In memory only: the running queries (id to abort handle and timer), emptied by the answer, a
 * cancel and the end of the link, and the last control number seen on this link. Nothing is written to the daemon's database and nothing
 * survives a restart; a query whose answer is lost is asked again by its caller.
 */
import { createLogger } from '@podium/logger'
import {
  MACHINE_QUERY_IN_FLIGHT_ON_DAEMON,
  type MachineQueryCancelMessage,
  type MachineQueryMessage,
  type MachineQueryReason,
  machineQueryAnswerBytes,
  machineQueryMessage,
} from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { QueryFailure, type QueryKinds, type QueryRunContext } from './kinds'

const log = createLogger('daemon:machine-queries')

export interface MachineQueryRunnerDeps {
  readonly kinds: QueryKinds
  /** Send a frame to the server; dropped when the link is down. */
  readonly send: (message: DaemonMessage) => void
  /** The parts of the daemon a handler may read. */
  readonly context: () => Omit<QueryRunContext, 'signal'>
}

interface Running {
  readonly abort: AbortController
  readonly timer: ReturnType<typeof setTimeout>
}

export class MachineQueryRunner {
  private readonly running = new Map<string, Running>()
  /** The last live control number seen on this link; 0 at its start. */
  private lastSeq = 0

  constructor(private readonly deps: MachineQueryRunnerDeps) {}

  /** How many queries run now. For tests. */
  get inFlight(): number {
    return this.running.size
  }

  onQuery(message: MachineQueryMessage): void {
    const { id, kind } = message
    // A repeated id is the same query: the first one answers.
    if (this.running.has(id)) return
    if (message.seq !== undefined) {
      if (message.seq !== this.lastSeq + 1) {
        log.warn('a live control frame arrived out of line', {
          kind,
          seq: message.seq,
          expected: this.lastSeq + 1,
        })
      }
      this.lastSeq = Math.max(this.lastSeq, message.seq)
    }
    if (this.running.size >= MACHINE_QUERY_IN_FLIGHT_ON_DAEMON) {
      this.refuse(id, 'busy')
      return
    }
    const registered = this.deps.kinds.get(kind)
    if (!registered) {
      this.refuse(id, 'unknown-kind', `This machine does not answer '${kind}'.`)
      return
    }
    const request = registered.spec.request.safeParse(message.request)
    if (!request.success) {
      this.refuse(id, 'invalid', `The request does not fit '${kind}'.`)
      return
    }
    const abort = new AbortController()
    const timer = setTimeout(() => {
      if (!this.end(id, abort)) return
      abort.abort()
      this.refuse(id, 'timeout')
    }, message.timeoutMs)
    timer.unref?.()
    this.running.set(id, { abort, timer })
    const started = Date.now()
    const { maxAnswerBytes } = registered.spec
    void Promise.resolve()
      .then(() =>
        registered.handler(request.data, { ...this.deps.context(), signal: abort.signal }),
      )
      .then(
        (answer) => {
          if (!this.end(id, abort)) return
          const bytes = machineQueryAnswerBytes(answer)
          if (bytes > maxAnswerBytes) {
            log.warn('a machine query answer is too large', { kind, bytes, maxAnswerBytes })
            this.refuse(id, 'result-too-large', `The answer to '${kind}' is too large to show.`)
            return
          }
          this.deps.send({ type: 'machineQueryAnswer', id, ok: true, answer })
        },
        (err: unknown) => {
          if (!this.end(id, abort)) return
          const text = err instanceof Error ? err.message : String(err)
          log.info('a machine query failed', { kind, durationMs: Date.now() - started })
          this.refuse(
            id,
            err instanceof QueryFailure ? err.reason : 'failed',
            text || `'${kind}' failed.`,
          )
        },
      )
  }

  /** The asker went away: stop the handler, answer nothing. */
  onCancel(message: MachineQueryCancelMessage): void {
    const running = this.running.get(message.id)
    if (!running || !this.end(message.id, running.abort)) return
    running.abort.abort()
  }

  /** The link ended: the server ended every query on it already. Stop them all. */
  linkDown(): void {
    const all = [...this.running.values()]
    this.running.clear()
    // A new link numbers its control frames from 1 again.
    this.lastSeq = 0
    for (const running of all) {
      clearTimeout(running.timer)
      running.abort.abort()
    }
  }

  /** Forget the query if it is still this run; false when something else ended it first. */
  private end(id: string, abort: AbortController): boolean {
    const running = this.running.get(id)
    if (running?.abort !== abort) return false
    clearTimeout(running.timer)
    this.running.delete(id)
    return true
  }

  private refuse(id: string, reason: MachineQueryReason, message?: string): void {
    this.deps.send({
      type: 'machineQueryAnswer',
      id,
      ok: false,
      reason,
      ...(message === undefined ? {} : { message: machineQueryMessage(message) }),
    })
  }
}
