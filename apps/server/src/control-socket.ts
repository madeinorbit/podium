/**
 * THE SERVER'S CONTROL SOCKET: where a local program asks this server to do
 * something (POD-4640).
 *
 * A user-only unix socket (packages/runtime/src/user-socket.ts): the kernel lets
 * only this OS user connect, so there is no token, and nothing that forwards
 * network traffic to 127.0.0.1 — a Cloudflare tunnel, for one — can reach it.
 * It deliberately answers a SHORT list of routes rather than the whole tRPC
 * surface; each one is a thing a local program needs and a human never types.
 *
 *   POST /v1/public-url   {"url": "...", "confirmUrlChange": true?}
 *       Record this server's public URL and tell Podium Connect at once. The
 *       quick-tunnel utility calls it with each new trycloudflare URL.
 *       200 {"ok":true,"publicUrl":"...","changed":bool}
 *       400 {"ok":false,"error":"..."}   not a URL, or not JSON
 *       409 {"ok":false,"error":"..."}   refused: PODIUM_PUBLIC_URL owns it, this
 *                                        box is not a server, or a different live
 *                                        URL without confirmUrlChange
 *
 *   GET  /v1/login-password
 *       Whether this instance's first admin has a login password yet.
 *       200 {"ok":true,"set":bool}
 *
 *   POST /v1/login-password   {"password": "..."}
 *       Set the first admin's login password on the RUNNING server (POD-3274).
 *       `podium setup` calls it: a password staged in auth.json is only read by
 *       a first boot, so it could neither be set while setup checks the address
 *       nor changed later. Stored as typed, never trimmed (POD-1148).
 *       200 {"ok":true}
 *       400 {"ok":false,"error":"..."}   empty, or not JSON
 *       409 {"ok":false,"error":"..."}   no admin account to hold it
 *
 *   POST /v1/member-recovery   {"email": "..."}
 *       Mint a single-use recovery link for the enabled member with that email
 *       (POD-6298): the self-hosted way back in for someone, admins included,
 *       who has lost their password and has no mail reset. Whoever owns this
 *       OS account owns the server's state already; the link is audited as
 *       issued by the host. `podium auth recovery-link` calls it.
 *       200 {"ok":true,"url":"...","expiresAt":"..."}
 *       400 {"ok":false,"error":"..."}   no email, or not JSON
 *       409 {"ok":false,"error":"..."}   no such enabled member with a password
 *
 *   POST /v1/host-sign-in   {"ttlMs": 60000?}
 *       Issue a one-minute recovery code for the sole active admin.
 *   POST /v1/host-sign-in/redeem   {"code": "..."}
 *       Exchange that code once for a signed device sign-in of kind host.
 *   GET  /v1/version
 *       Read this process's load and runtime diagnostics.
 *   GET  /v1/sign-ins
 *       List live device sign-ins without tokens.
 *   POST /v1/sign-ins/revoke   {"kind": "host"?}
 *       End just this kind of sign-in; defaults to host.
 *
 * Every other method or path is a 404, and a body over 4 KiB a 413.
 */
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import { DeviceSignInKind } from '@podium/protocol'
import type { ApplyPublicUrlResult } from '@podium/runtime/setup'
import { TunnelHealthReport } from '@podium/runtime/tunnel-health'
import type { HostSignIns } from './host-sign-ins'

export const CONTROL_BODY_MAX_BYTES = 4_096

export interface ControlSocketDeps {
  /** Write the public URL; the caller prods the Connect publisher when it changed. */
  tunnelHealth?: (report: TunnelHealthReport) => void
  diagnostics?: () => unknown
  versionDiagnostics?: () => Promise<unknown>
  publishConnect?: () => void
  setPublicUrl(url: string, opts: { confirmUrlChange: boolean }): ApplyPublicUrlResult
  /** The first admin's login password: whether one is set, and setting it. */
  loginPassword?: {
    isSet(): Promise<boolean>
    set(password: string): Promise<{ ok: true } | { ok: false; error: string }>
  }
  hostSignIns?: HostSignIns
  /** A recovery link for the member with this email (POD-6298). */
  memberRecovery?: (
    email: string,
  ) => Promise<{ ok: true; url: string; expiresAt: string } | { ok: false; error: string }>
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readBody(req: IncomingMessage): Promise<string | 'too-large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let over = false
    req.on('data', (chunk: Buffer) => {
      if (over) return
      size += chunk.length
      if (size > CONTROL_BODY_MAX_BYTES) {
        over = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(over ? 'too-large' : Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJson(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<Record<string, unknown> | undefined> {
  const body = await readBody(req)
  if (body === 'too-large') {
    reply(res, 413, { ok: false, error: `body over ${CONTROL_BODY_MAX_BYTES} bytes` })
    return undefined
  }
  let input: unknown
  try {
    input = JSON.parse(body)
  } catch {
    reply(res, 400, { ok: false, error: 'body is not JSON' })
    return undefined
  }
  if (typeof input !== 'object' || input === null) {
    reply(res, 400, { ok: false, error: 'expected a JSON object' })
    return undefined
  }
  return input as Record<string, unknown>
}

/**
 * Only the account running the source can reach this socket. A recovery boot
 * cannot issue sign-ins or run the ordinary control routes against its frozen store.
 */
export function moveRecoveryHandler(
  recover: () => Promise<{ outcome: string; detail?: string }>,
): RequestListener {
  return (req, res) => {
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/v1/move-recover') {
        reply(res, 404, { ok: false, error: 'not found' })
        return
      }
      if (!(await readJson(req, res))) return
      const { outcome, detail } = await recover()
      reply(res, 200, { ok: true, outcome, ...(detail ? { detail } : {}) })
    })().catch(() => {
      reply(res, 503, { ok: false, error: 'Could not check the new server. Try again later.' })
    })
  }
}

export function controlSocketHandler(deps: ControlSocketDeps): RequestListener {
  return (req, res) => {
    void (async () => {
      if (req.url === '/v1/login-password' && deps.loginPassword) {
        if (req.method === 'GET') {
          reply(res, 200, { ok: true, set: await deps.loginPassword.isSet() })
          return
        }
        if (req.method === 'POST') {
          const input = await readJson(req, res)
          if (!input) return
          if (typeof input.password !== 'string' || input.password.trim() === '') {
            reply(res, 400, { ok: false, error: 'expected {"password": non-empty string}' })
            return
          }
          const result = await deps.loginPassword.set(input.password)
          if (result.ok) reply(res, 200, { ok: true })
          else reply(res, 409, { ok: false, error: result.error })
          return
        }
      }
      if (req.method === 'POST' && req.url === '/v1/member-recovery' && deps.memberRecovery) {
        const input = await readJson(req, res)
        if (!input) return
        if (typeof input.email !== 'string' || input.email.trim() === '') {
          reply(res, 400, { ok: false, error: 'expected {"email": non-empty string}' })
          return
        }
        const result = await deps.memberRecovery(input.email.trim())
        reply(res, result.ok ? 200 : 409, result)
        return
      }
      if (deps.hostSignIns) {
        if (req.method === 'GET' && req.url === '/v1/sign-ins') {
          reply(res, 200, await deps.hostSignIns.list())
          return
        }
        if (req.method === 'POST' && req.url === '/v1/host-sign-in') {
          const input = await readJson(req, res)
          if (!input) return
          const { ttlMs } = input
          if (
            ttlMs !== undefined &&
            (typeof ttlMs !== 'number' ||
              !Number.isSafeInteger(ttlMs) ||
              ttlMs < 1 ||
              ttlMs > 8.64e15 - Date.now())
          ) {
            reply(res, 400, { ok: false, error: 'Expected ttlMs as a positive duration.' })
            return
          }
          const result = await deps.hostSignIns.issue(ttlMs)
          reply(res, result.ok ? 200 : 409, result)
          return
        }
        if (req.method === 'POST' && req.url === '/v1/host-sign-in/redeem') {
          const input = await readJson(req, res)
          if (!input) return
          if (typeof input.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.code)) {
            reply(res, 400, { ok: false, error: 'Expected a host recovery code.' })
            return
          }
          const result = await deps.hostSignIns.redeem(input.code)
          reply(res, result.ok ? 200 : 409, result)
          return
        }
        if (req.method === 'POST' && req.url === '/v1/sign-ins/revoke') {
          const input = await readJson(req, res)
          if (!input) return
          const kind = DeviceSignInKind.safeParse(input.kind ?? 'host')
          if (!kind.success) {
            reply(res, 400, { ok: false, error: 'Expected kind: browser, desktop, phone or host.' })
            return
          }
          reply(res, 200, await deps.hostSignIns.revoke(kind.data))
          return
        }
      }
      if (req.method === 'GET' && req.url === '/v1/version' && deps.versionDiagnostics) {
        reply(res, 200, await deps.versionDiagnostics())
        return
      }
      if (req.method === 'GET' && req.url === '/v1/diagnostics' && deps.diagnostics) {
        reply(res, 200, await deps.diagnostics())
        return
      }
      const route = req.url
      if (
        req.method !== 'POST' ||
        !['/v1/public-url', '/v1/tunnel-health', '/v1/connect-publish'].includes(route ?? '')
      ) {
        reply(res, 404, { ok: false, error: 'not found' })
        return
      }
      const input = await readJson(req, res)
      if (!input) return
      if (route === '/v1/tunnel-health') {
        const report = TunnelHealthReport.safeParse(input)
        if (!report.success) {
          reply(res, 400, { ok: false, error: 'Invalid tunnel health report.' })
          return
        }
        if (!deps.tunnelHealth) {
          reply(res, 503, { ok: false, error: 'Tunnel health is unavailable.' })
          return
        }
        deps.tunnelHealth(report.data)
        reply(res, 200, { ok: true })
        return
      }
      if (route === '/v1/connect-publish') {
        if (!deps.publishConnect) {
          reply(res, 503, { ok: false, error: 'Connect publishing is unavailable.' })
          return
        }
        deps.publishConnect()
        reply(res, 200, { ok: true })
        return
      }
      if (typeof input.url !== 'string') {
        reply(res, 400, { ok: false, error: 'expected {"url": string}' })
        return
      }
      const result = deps.setPublicUrl(input.url, {
        confirmUrlChange: input.confirmUrlChange === true,
      })
      if (result.ok) {
        reply(res, 200, { ok: true, publicUrl: result.publicUrl, changed: result.changed })
      } else {
        reply(res, result.reason === 'invalid' ? 400 : 409, { ok: false, error: result.error })
      }
    })().catch((error: unknown) => {
      if (!res.headersSent) reply(res, 500, { ok: false, error: (error as Error).message })
    })
  }
}
