/**
 * THE /trpc HTTP ROUTE (POD-8673): tRPC's own fetch adapter, mounted on Hono.
 *
 * ONE `TRPCError` CLASS IN THE PROCESS. `@hono/trpc-server` served this route until POD-8673.
 * It has no `exports` map, so Bun loaded its CommonJS build, which `require`d tRPC's
 * CommonJS build: a second copy of tRPC with a `TRPCError` class of its own. That copy turned
 * a thrown error into its answer, recognising a `TRPCError` by `instanceof` against its own
 * class and, failing that, by the name `TRPCError`. A refusal that is a subclass with a name
 * of its own (`HostedModeRefusal`) passed neither test and answered 500 with the generic
 * sentence instead of its own code and words. Importing the adapter here, from this ESM
 * module, keeps the route on the same tRPC as `initTRPC` and every thrown refusal.
 *
 * What the Hono middleware did, this does the same way: the request's body is read
 * through Hono, which caches it, so a middleware that already read it does not leave tRPC
 * an empty stream; and the answer goes out through `c.body`, so the headers earlier
 * middleware set on the context (CORS) stay on it.
 */

import { TRPC_MAX_BATCH_SIZE } from '@podium/protocol'
import {
  type FetchCreateContextFnOptions,
  type FetchHandlerRequestOptions,
  fetchRequestHandler,
} from '@trpc/server/adapters/fetch'
import type { Context as HonoContext, MiddlewareHandler } from 'hono'
import { isAllowedHttpOrigin } from './http-cors'
import type { AppRouter } from './router'
import type { ServerMode } from './server-mode'
import type { Context } from './trpc'

/**
 * CORS controls who can read an answer, not whether a procedure runs. Refuse
 * foreign origins and simple requests before authentication or tRPC's body reader.
 * GET queries can dispatch machine work too, so they also need JSON Content-Type:
 * a navigation cannot send it and a foreign fetch needs a CORS preflight. This
 * uses the same non-safelisted header our JSON mutations already send.
 */
export function trpcRequestGuard(
  allowedOrigins: ReadonlySet<string>,
  mode: ServerMode = 'self-hosted',
): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') return await next()
    // An explicit bearer is not ambient browser authority. Sending Authorization
    // already needs a preflight; the identity guard still validates it and never
    // falls back to a cookie if it is invalid. Keep native callers' wire contract.
    if (/^Bearer(?: |$)/i.test(c.req.header('authorization') ?? '')) return await next()
    c.header('cache-control', 'no-store')
    const origin = c.req.header('origin')
    if (
      origin !== undefined &&
      !isAllowedHttpOrigin(origin, new URL(c.req.url).host, allowedOrigins, mode)
    ) {
      return c.json({ error: 'Origin refused' }, 403)
    }
    const contentType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      const status = contentType === undefined && c.req.method === 'GET' ? 403 : 415
      return c.json({ error: 'tRPC requires Content-Type: application/json' }, status)
    }
    await next()
  }
}

/** The body readers Hono caches; tRPC reaches them through the request it is given. */
type BodyReader = 'arrayBuffer' | 'blob' | 'formData' | 'json' | 'text'
const BODY_READERS = new Set<PropertyKey>(['arrayBuffer', 'blob', 'formData', 'json', 'text'])

/** tRPC's own handler options, less what the route supplies itself. */
type HandlerOptions = Omit<
  FetchHandlerRequestOptions<AppRouter>,
  'req' | 'endpoint' | 'createContext'
>

export type TrpcHttpOptions = HandlerOptions & {
  /** The path the route is mounted under. */
  readonly endpoint?: string
  /** The procedure context, from tRPC's request options and the Hono context. */
  readonly createContext: (opts: FetchCreateContextFnOptions, c: HonoContext) => Promise<Context>
}

/** The /trpc route as a Hono middleware. */
export function trpcHttp(options: TrpcHttpOptions): MiddlewareHandler {
  const { endpoint = '/trpc', createContext, ...rest } = options
  return async (c) => {
    const reads = c.req.method !== 'GET' && c.req.method !== 'HEAD'
    const req = reads
      ? new Proxy(c.req.raw, {
          get(target, property) {
            if (BODY_READERS.has(property)) {
              return () => c.req[property as BodyReader]()
            }
            return Reflect.get(target, property, target)
          },
        })
      : c.req.raw
    const response = await fetchRequestHandler({
      ...(rest as HandlerOptions),
      maxBatchSize: TRPC_MAX_BATCH_SIZE,
      endpoint,
      req,
      createContext: async (opts) => await createContext(opts, c),
    } as FetchHandlerRequestOptions<AppRouter>)
    return response.body === null ? c.body(null, response) : c.body(response.body, response)
  }
}
