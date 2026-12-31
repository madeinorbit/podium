/**
 * THE PROCEDURES A SELF-HOSTED PARENT ASKS ITS MACHINE CHILD (POD-8168).
 *
 * Server updates, their rollout and the operations engine that drives them (a server move's
 * included) run on a self-hosted server only, in the process with the machine role (POD-8160
 * option c, POD-8190): the update rollout (`Context.updateRollout`). The installation's telemetry
 * emitter is that process's too. A self-hosted server runs that role in its machine child, and
 * its parent, which serves the HTTP app, holds none of them.
 *
 * So the parent passes each call of these procedures to its machine child, one call per request
 * over the machine pipe (`ChildPipe.call`), with the client's headers and the connection facts it
 * relays for a socket. The child answers it with the same router and handlers, after the same
 * sign-in and workspace checks (its own, on the relayed facts, as for `/client`), and the parent
 * answers the client with the child's result or refusal. A batch of calls splits at the
 * procedure: the others are answered where they are.
 *
 * Nothing is kept: the call and its answer pass through the two processes' memory. A hosted
 * process has no machine child and answers these from the rows or refuses them as before.
 */
import { TRPCError } from '@trpc/server'
import type { TRPC_ERROR_CODE_KEY } from '@trpc/server/rpc'

/** One call the parent passes on: the procedure, its kind and its raw input. */
export interface MachineChildCall {
  readonly path: string
  readonly type: 'query' | 'mutation'
  readonly input: unknown
  readonly signal?: AbortSignal
}

/** Procedures named in full; every procedure of the families below is passed on. */
const PROCEDURES = new Set([
  // The example report and the star card read the installation's emitter.
  'telemetry.preview',
  'telemetry.recordGithubStar',
  // A stored crash is offered to the emitter's crash tier.
  'logs.crash',
])

/** Families whose every procedure reads the update rollout or its operations engine. */
const FAMILIES = ['updates.', 'operations.']

/** Whether a procedure is answered by the machine child of a self-hosted server. */
export function runsInMachineChild(path: string): boolean {
  if (path.includes(',')) return false
  return PROCEDURES.has(path) || FAMILIES.some((family) => path.startsWith(family))
}

/**
 * The tRPC path of a call to the child: one procedure. A mutation without input goes as a batch
 * of one: tRPC reads the body of every JSON POST, an empty one is no JSON, and `null` is an
 * input (POD-9598). In a batch the input is simply not there.
 */
export function machineChildCallPath(call: MachineChildCall): {
  path: string
  method: 'GET' | 'POST'
  body?: string
} {
  const input = call.input === undefined ? undefined : JSON.stringify(call.input)
  if (call.type === 'query') {
    return {
      path: `/trpc/${call.path}${input === undefined ? '' : `?input=${encodeURIComponent(input)}`}`,
      method: 'GET',
    }
  }
  if (input === undefined)
    return { path: `/trpc/${call.path}?batch=1`, method: 'POST', body: '{}' }
  return { path: `/trpc/${call.path}`, method: 'POST', body: input }
}

const RESTARTING = 'The server is restarting its machine process. Try again in a moment.'

/** A tRPC answer as the child sent it: its data, or its refusal thrown as the child's. */
export async function machineChildAnswer(answer: Response): Promise<unknown> {
  const text = await answer.text()
  let body: unknown
  try {
    body = JSON.parse(text)
    // A batch of one answers with a list of one.
    if (Array.isArray(body)) body = body[0]
  } catch {
    body = undefined
  }
  const parsed = (typeof body === 'object' && body !== null ? body : {}) as {
    result?: { data?: unknown }
    error?: unknown
  }
  const error = parsed.error
  if (typeof error === 'object' && error !== null) {
    // tRPC's refusal: its code is in `data.code` (`TRPC_ERROR_CODE_KEY`).
    const { message, data } = error as { message?: unknown; data?: { code?: unknown } }
    throw new TRPCError({
      code:
        typeof data?.code === 'string'
          ? (data.code as TRPC_ERROR_CODE_KEY)
          : 'INTERNAL_SERVER_ERROR',
      message: typeof message === 'string' ? message : 'refused',
    })
  }
  if (answer.ok && parsed.result !== undefined) return parsed.result.data
  // Not tRPC's answer: the pipe's own `server_not_ready`, or a stopping child's.
  if (answer.status === 503)
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: RESTARTING })
  throw new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: `The machine process answered ${answer.status}.`,
  })
}
