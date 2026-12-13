/**
 * THE SERVER MOVE'S OWN TRANSPORT (POD-8122). An exception, and named as one.
 *
 * Every other request to a machine is a machine command (it changes the machine: its row is in
 * the database, its end is a database write) or a machine query (it changes nothing). A server
 * move can be neither: the database that holds command rows is the thing being moved, it is
 * fenced while the move runs, and the move's steps CHANGE the target machine and the address
 * every daemon connects to. So the move sends its own ten request frames here, from the one
 * process that holds the daemon links (the machine process), and matches each answer to its
 * request by id. Its record is its own journal on the server's disk, not a row.
 *
 * WHAT IT DOES NOT DO. It never sends a frame twice: an answer that does not come within the
 * leg's time limit, or a link that closes while the request waits, is answered `unknown`, and
 * the move's driver decides from its journal what to ask next (`inspectServerTransfer` changes
 * nothing). A machine with no link in this process is answered `not-sent` at once: nothing
 * went out. It keeps nothing after an answer. It serves ONLY the frames of the server move:
 * nothing outside `modules/server-transfer/` may import it (scripts/check-boundaries.ts,
 * rule `server-move-transport-private`), so no other feature can grow a second request broker
 * on it.
 */
import type { MachineId } from '@podium/model'
import type { ServerEndpointResultMessage, ServerTransferResultMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'

/** The ten request frames of a server move: seven to the target, three to every machine. */
export type ServerMoveRequestType =
  | 'serverTransferPrepareRequest'
  | 'serverTransferChunkRequest'
  | 'serverTransferValidateRequest'
  | 'serverTransferPromoteRequest'
  | 'serverTransferAbortRequest'
  | 'serverTransferAcknowledgeRequest'
  | 'serverTransferInspectRequest'
  | 'serverEndpointProbeRequest'
  | 'serverEndpointCommitRequest'
  | 'serverEndpointResumeRequest'

export type ServerMoveRequest = Extract<ControlMessage, { type: ServerMoveRequestType }>

/** The two answer frames, as the gateway routes them here. */
export type ServerMoveResultFrame = ServerTransferResultMessage | ServerEndpointResultMessage

type Reply<F extends ServerMoveResultFrame> = Omit<F, 'type' | 'requestId'>

/** One leg's answer: the machine's reply, or what is known about the frame without one. */
export type ServerMoveAnswer<F extends ServerMoveResultFrame> =
  | { readonly kind: 'answered'; readonly reply: Reply<F> }
  /** Nothing went out: no link here, or the send was refused before the frame left. */
  | { readonly kind: 'not-sent'; readonly detail: string; readonly error?: unknown }
  /** The frame went out and no answer came: the machine may or may not have acted on it. */
  | { readonly kind: 'unknown'; readonly detail: string }

export interface ServerMoveTransportDeps {
  /** Send on this process's link; may reject with the send's refusal (a promotion's key). */
  send(machineId: MachineId, frame: ControlMessage): void | Promise<void>
  /** Whether this process holds a live link to the machine's daemon now. */
  linked(machineId: MachineId): boolean
}

export interface ServerMoveTransport {
  /** Send one leg to `machineId` and wait at most `timeoutMs` for its answer. */
  request<F extends ServerMoveResultFrame>(
    machineId: MachineId,
    answer: F['type'],
    timeoutMs: number,
    build: (requestId: string) => ServerMoveRequest,
  ): Promise<ServerMoveAnswer<F>>
  /** An answer frame from `machineId` (the authenticated transport's machine). */
  onResult(machineId: MachineId, frame: ServerMoveResultFrame): void
  /** The machine's link in this process closed: its waiting legs are answered `unknown`. */
  linkClosed(machineId: MachineId): void
}

interface Waiting {
  readonly machineId: MachineId
  readonly answer: ServerMoveResultFrame['type']
  settle(frame: ServerMoveResultFrame | undefined, detail: string): void
}

export function serverMoveTransport(deps: ServerMoveTransportDeps): ServerMoveTransport {
  let counter = 0
  const waiting = new Map<string, Waiting>()
  return {
    async request<F extends ServerMoveResultFrame>(
      machineId: MachineId,
      answer: F['type'],
      timeoutMs: number,
      build: (requestId: string) => ServerMoveRequest,
    ): Promise<ServerMoveAnswer<F>> {
      if (!deps.linked(machineId))
        return { kind: 'not-sent', detail: `no daemon of ${machineId} is connected here` }
      const requestId = `${answer === 'serverEndpointResult' ? 'sm' : 'st'}-move-${++counter}`
      const frame = build(requestId)
      return await new Promise<ServerMoveAnswer<F>>((resolve) => {
        const timer = setTimeout(
          () => settle(undefined, `no answer within ${timeoutMs} ms`),
          timeoutMs,
        )
        timer.unref?.()
        const settle = (reply: ServerMoveResultFrame | undefined, detail: string): void => {
          if (!waiting.delete(requestId)) return
          clearTimeout(timer)
          if (reply === undefined) {
            resolve({ kind: 'unknown', detail })
            return
          }
          const { type: _type, requestId: _id, ...rest } = reply
          resolve({ kind: 'answered', reply: rest as Reply<F> })
        }
        const refused = (error: unknown): void => {
          if (!waiting.delete(requestId)) return
          clearTimeout(timer)
          const detail = error instanceof Error ? error.message : String(error)
          resolve({ kind: 'not-sent', detail, error })
        }
        waiting.set(requestId, { machineId, answer, settle })
        try {
          Promise.resolve(deps.send(machineId, frame)).catch(refused)
        } catch (error) {
          refused(error)
        }
      })
    },
    onResult(machineId, frame) {
      const entry = waiting.get(frame.requestId)
      // Late (the leg was already answered `unknown`), foreign, or of the other frame kind:
      // dropped. An answer from a machine the leg was not sent to never settles it (POD-1175).
      if (!entry || entry.machineId !== machineId || entry.answer !== frame.type) return
      entry.settle(frame, 'answered')
    },
    linkClosed(machineId) {
      for (const entry of [...waiting.values()]) {
        if (entry.machineId === machineId)
          entry.settle(undefined, `the link of ${machineId} closed before it answered`)
      }
    },
  }
}
