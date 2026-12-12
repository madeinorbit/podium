/**
 * THE PLAIN WRITE ROUTES (ADR 12 D8 and D9, POD-6593): the tRPC adapters onto
 * the plain entry, generated from the plain registry (`plain-command/commands.ts`;
 * `builder.ts` says why only this directory builds a mutation).
 *
 * A route exists only for a registration whose declaration names tRPC among its
 * transports; asking for one that does not fails at module load. The procedure
 * does not parse: the entry does, after the coarse check, so a refused caller
 * learns nothing from validation errors.
 */

import { type Context, issueCaller, liveBridge } from '../../trpc'
import { familyState } from '../derived-family'
import { plainCommands } from '../plain-command/commands'
import type { PlainCommandRefusal } from '../plain-command/entry'
import { buildWriteRoute, type RouteMiddleware, unparsed, type WriteRoute } from './builder'
import { plainRefusalAsTrpcError } from './refusals'

/** What a plain route does with a front-door refusal. */
export type PlainRefused = (
  refusal: PlainCommandRefusal,
  call: { readonly ctx: Context; readonly input: unknown },
) => Promise<never> | never

export interface PlainRouteSpec {
  readonly use?: readonly RouteMiddleware[]
  /** The route's own words for a refusal; {@link plainRefusalAsTrpcError} by default. */
  readonly refused?: PlainRefused
  /** A handler error as the route answers it (a redaction, a status code). */
  readonly failed?: (error: unknown, call: { readonly input: unknown }) => unknown
  /** The applied result as this transport answers it, when the route adds what
   *  only it has (a port of the router's). */
  readonly answer?: (
    result: unknown,
    call: { readonly ctx: Context; readonly input: unknown },
  ) => unknown
}

/** A route onto the plain entry for the registration named `name`. */
export function plainRoute<In = unknown, Out = unknown>(
  name: string,
  spec: PlainRouteSpec = {},
): WriteRoute<In, Out> {
  const registry = plainCommands()
  const command = registry.lookup(name)
  if (command === undefined) {
    throw new Error(
      `write routes: ${name} is not in the plain registry (plain-command/commands.ts)`,
    )
  }
  if (!command.door.exposedOn('trpc')) {
    throw new Error(`write routes: ${name} is not exposed on trpc, so it has no tRPC route`)
  }
  return buildWriteRoute(
    { registration: name, path: 'plain' },
    unparsed,
    spec.use ?? [],
    async (call) => {
      let reply: Awaited<ReturnType<typeof registry.run>>
      try {
        // The workspace from the data composition and the live services when a handler reads them
        // (POD-8158): a command that needs no live state (`cloud.stop`) runs in an api process.
        reply = await registry.run(name, {
          principal: call.ctx.principal,
          workspaceId: call.ctx.workspace?.id ?? call.ctx.registry.workspaceId,
          transport: 'trpc',
          input: call.input,
          caller: issueCaller(call.ctx),
          live: () => liveBridge(call.ctx),
          services: familyState(call.ctx).services,
          request: call.ctx,
        })
      } catch (error) {
        if (spec.failed === undefined) throw error
        throw spec.failed(error, call)
      }
      if (reply.outcome === 'applied') {
        return spec.answer === undefined ? reply.result : await spec.answer(reply.result, call)
      }
      if (spec.refused !== undefined) return await spec.refused(reply.refusal, call)
      throw plainRefusalAsTrpcError(name, reply.refusal)
    },
  ) as WriteRoute<In, Out>
}
