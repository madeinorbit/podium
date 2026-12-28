import type { ClientServerCapabilities, ServerReadiness } from '@podium/model'
import type { Hono } from 'hono'
import type { MembershipCatchUpStatus } from './identity/identity-changes'
import { SELF_HOSTED_CAPABILITIES, type ServerCapabilities } from './server-mode'

export function publicServerInfo(capabilities: ServerCapabilities) {
  // Unbound and public even on hosted. Never spread internal flags or workspace data.
  return {
    capabilities: {
      hosted: capabilities.mode === 'hosted',
      ...(capabilities.noticeEmail ? { noticeEmail: true as const } : {}),
      ...(capabilities.assistantAddress ? { assistantAddress: capabilities.assistantAddress } : {}),
      serverUpdates: capabilities.serverUpdates,
      serverTransfer: capabilities.serverTransfer,
      setupRoutes: capabilities.setupRoutes,
      hostSignIn: capabilities.hostSignIn,
      hostMachine: capabilities.hostMachine,
    } satisfies ClientServerCapabilities,
  }
}

/** Public, non-secret lifecycle status. This route stays independent from the
 * setup compatibility route so setup composition can evolve in its owner lane. */
export function registerReadinessRoute(
  app: Hono,
  readiness: () => ServerReadiness | Promise<ServerReadiness>,
  /** Hosted with a separate identity database: how its changes are followed (POD-7947). */
  membershipCatchUp?: (
    request: Request,
  ) => MembershipCatchUpStatus | undefined | Promise<MembershipCatchUpStatus | undefined>,
  capabilities: ServerCapabilities = SELF_HOSTED_CAPABILITIES,
): void {
  const server = publicServerInfo(capabilities)
  /**
   * 503 WHILE THE DATA PLANE IS BLOCKED (PDM-26), body unchanged.
   *
   * A platform health check reads the STATUS CODE and nothing else — that is
   * what a container orchestrator, a load balancer and an uptime monitor all
   * do. Answering 200 with a body that says `dataPlane: 'blocked'` told every
   * one of them that an instance which cannot serve any work is healthy, and
   * the only readers who ever learned otherwise were the ones already parsing
   * the body. The BODY IS UNTOUCHED, so every existing client reads exactly
   * what it read before; only the code now agrees with it.
   */
  app.get('/readiness', async (c) => {
    const status = await readiness()
    const followed = await membershipCatchUp?.(c.req.raw)
    return c.json(
      {
        ...status,
        server,
        ...(followed ? { membershipCatchUp: followed } : {}),
      },
      status.dataPlane === 'available' ? 200 : 503,
    )
  })
  if (!capabilities.setupRoutes) return
  app.get('/setup/mobile', async (c) => {
    const status = await readiness()
    if (status.dataPlane === 'available') return c.redirect('/')
    const pending = status.state === 'activation_pending'
    const heading = pending
      ? 'Setup is saved; Podium needs to restart'
      : 'Finish setup on the server'
    const body = pending
      ? 'Restart Podium on the server, then retry. No setup changes are needed.'
      : 'This Podium server is online, but it is not ready for other devices yet. On the server, run podium setup, finish access and login choices, then retry here.'
    c.header('cache-control', 'no-store')
    c.header(
      'content-security-policy',
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    )
    return c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title>
<style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#16171a;color:#f2f3f5;font:16px/1.55 system-ui,sans-serif}.card{width:min(520px,100%);padding:30px;border:1px solid #34363c;border-radius:16px;background:#1d1f23}.label{color:#d9b477;font:600 11px/1.2 ui-monospace,monospace;letter-spacing:.16em}h1{margin:12px 0;font-size:28px;line-height:1.12}p{margin:0;color:#a8adb6}code{color:#f2f3f5}a{display:inline-block;margin-top:24px;padding:10px 18px;border-radius:9px;background:#d9b477;color:#16171a;font-weight:650;text-decoration:none}</style></head>
<body><main class="card"><div class="label">SERVER NOT READY</div><h1>${heading}</h1><p>${body.replace('podium setup', '<code>podium setup</code>')}</p><a href="/">Retry</a></main></body></html>`)
  })
}
