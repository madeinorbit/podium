/** Credential refusals for a workspace that cannot be bound, using the real route contract. */
import type { IdentityCore } from '@podium/identity'
import type { ServerReadiness, WorkspaceId } from '@podium/model'
import { Hono } from 'hono'
import { getPath } from 'hono/utils/url'
import { registerAuthRoute } from './auth-route'
import { limitRequestBody } from './edge-limits'
import { podiumCors } from './http-cors'
import { createMemberOfRequest, type MemberOfRequest } from './identity/member-of-request'
import { registerMcpRoute } from './mcp-route'
import { authReadinessBoundary } from './readiness-boundary'

export async function unresolvedCredentialResponse(
  request: Request,
  workspaceId: WorkspaceId,
  options: {
    readonly core: Pick<IdentityCore, 'workspace'>
    readonly factsOf: MemberOfRequest['factsOf']
    readonly allowedOrigins: ReadonlySet<string>
    readonly publicUrl: () => string | undefined
    readonly readiness: () => ServerReadiness
  },
): Promise<Response | undefined> {
  const path = getPath(request)
  if (path !== '/auth/login' && path !== '/mcp') return undefined
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.header('cache-control', 'no-store')
    await next()
  })
  app.use('*', limitRequestBody)
  if (path === '/mcp') {
    // No session can belong to a workspace that does not exist. Reuse the handler's
    // token refusal and transport negotiation, including forged token headers.
    registerMcpRoute(app, {
      mcpToolSpecs: () => [],
      callMcpTool: async () => {
        throw new Error('an unresolved workspace cannot admit an MCP caller')
      },
    })
    return await app.fetch(request)
  }
  const identity = options.core.workspace(workspaceId)
  try {
    const memberOfRequest = createMemberOfRequest({
      workspaceId,
      identity,
      users: { get: async () => undefined },
      trustedProxyHops: 0,
      factsOf: options.factsOf,
      publicUrl: options.publicUrl,
    })
    app.use('/auth/*', podiumCors({ mode: 'hosted', allowed: options.allowedOrigins }))
    app.use('/auth/*', authReadinessBoundary(options.readiness))
    registerAuthRoute(app, () => ({
      identity,
      memberOfRequest,
      // Password checks and their shared attempt limits still run. Even a valid
      // password proves no membership here; the handler revokes any issued sign-in.
      memberOfAccount: async () => undefined,
      allowedOrigins: options.allowedOrigins,
      mode: 'hosted',
      publicUrl: options.publicUrl,
    }))
    return await app.fetch(request)
  } finally {
    identity.release()
  }
}
