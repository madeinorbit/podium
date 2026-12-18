/**
 * `GET /live/where`: THE LIVE DIRECTORY (POD-9106; design "Direct machine connections",
 * POD-9105, sections 3 and 4; the wire is `@podium/protocol` `live-directory.ts`).
 *
 * On the api role of both editions. Bound by the workspace edge as a `credential` route: the
 * caller proves itself here, on the bound workspace's data composition:
 *
 * - a daemon with a {@link MACHINE_PROOF_HEADER} (its key's signature over the request's own
 *   selector and a time within {@link MACHINE_PROOF_SKEW_MS}, or its bearer token), against its
 *   machine row;
 * - anybody else with the sign-in a member route takes, resolved in the bound workspace.
 *
 * A caller that may not dial the workspace gets exactly what an unknown workspace answers:
 * `404 workspace_not_found`. The answer names the workspace by id, its live base and a connect
 * token for one dial (`connect-token.ts`). Hosted: the slot comes from the lease row, or is
 * placed (`directory.ts`). Self-hosted: its own origin, slot {@link SELF_HOSTED_SLOT}.
 */

import { createLogger } from '@podium/logger'
import { asMachineId } from '@podium/model'
import {
  LIVE_AVOID_QUERY,
  LIVE_SLOT_PATTERN,
  LIVE_USE_QUERY,
  LIVE_USES,
  LIVE_WHERE_PATH,
  type LiveUse,
  type LiveWhereAnswer,
  liveWhereTranscript,
  MACHINE_PROOF_HEADER,
  MACHINE_PROOF_SKEW_MS,
  parseMachineProof,
  SELF_HOSTED_SLOT,
} from '@podium/protocol'
import type { Hono } from 'hono'
import { WORKSPACE_NOT_FOUND } from '../identity/member-of-request'
import { countPairingAttempt } from '../pairing-admission'
import { isSecureRequest } from '../request-scheme'
import type { ServerMode } from '../server-mode'
import type { DataComposition } from '../workspace-composition'
import { readWorkspaceSelectors, workspaceOf } from '../workspace-edge'
import { type ConnectKeys, type ConnectPrincipal, mintConnectToken } from './connect-token'
import { type DirectoryPorts, whereIsLive } from './directory'

const log = createLogger('server:live-directory')

export interface LiveDirectoryRouteDeps {
  readonly mode: ServerMode
  /** The deployment's connect keys; absent on a hosted process not configured for direct dials. */
  readonly keys: ConnectKeys | undefined
  /** Hosted: the slot list and what placement asks. Absent: the route answers 503. */
  readonly directory?: DirectoryPorts
  /** Self-hosted: how far `x-forwarded-proto` is believed, for the base's scheme. */
  readonly trustedProxyHops?: number
  readonly now?: () => number
}

/** The part of the data composition the route reads. */
export type DirectoryComposition = Pick<DataComposition, 'id' | 'memberOfRequest'> & {
  readonly store: {
    readonly liveHolder: Pick<DataComposition['store']['liveHolder'], 'read'>
    readonly machines: Pick<DataComposition['store']['machines'], 'proveCredential'>
    readonly machinePairingCodes: Pick<DataComposition['store']['machinePairingCodes'], 'peek'>
    readonly workspaceId: DataComposition['store']['workspaceId']
    readonly database: {
      readonly countedLimits: Pick<DataComposition['store']['database']['countedLimits'], 'count'>
    }
  }
}

const json = (body: unknown, status: number, retryAfter?: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }),
    },
  })

const notFound = (): Response => json(WORKSPACE_NOT_FOUND.body, WORKSPACE_NOT_FOUND.status)

/** The selector value the request sent, as a daemon signs it: '' when it sent none. */
function signedSelector(request: Request): string | undefined {
  const read = readWorkspaceSelectors(request)
  if (read.kind === 'invalid') return undefined
  return read.selectors[0]?.value ?? ''
}

/** Who the caller is in `composition`, or undefined when it proves nothing there. */
async function principalOf(
  request: Request,
  composition: DirectoryComposition,
  now: number,
): Promise<ConnectPrincipal | undefined> {
  const header = request.headers.get(MACHINE_PROOF_HEADER)
  if (header !== null) {
    const proof = parseMachineProof(header)
    if (proof === undefined) return undefined
    let machineId: ReturnType<typeof asMachineId>
    try {
      machineId = asMachineId(proof.machineId)
    } catch {
      return undefined
    }
    if (proof.kind === 'pair') {
      // Counted against the workspace's pairing budget, as the socket hello's peek is; not spent.
      if (!(await countPairingAttempt(composition.store, now))) return undefined
      const open = await composition.store.machinePairingCodes.peek(proof.pairCode, now)
      return open === undefined ? undefined : { kind: 'pairing', id: proof.machineId }
    }
    if (proof.kind === 'token') {
      const proven = await composition.store.machines.proveCredential(machineId, {
        token: proof.token,
      })
      return proven ? { kind: 'machine', id: proof.machineId } : undefined
    }
    if (Math.abs(now - proof.issuedAtMs) > MACHINE_PROOF_SKEW_MS) return undefined
    const selector = signedSelector(request)
    if (selector === undefined) return undefined
    const proven = await composition.store.machines.proveCredential(machineId, {
      transcript: liveWhereTranscript({
        machineId: proof.machineId,
        selector,
        issuedAtMs: proof.issuedAtMs,
      }),
      signature: proof.signature,
    })
    return proven ? { kind: 'machine', id: proof.machineId } : undefined
  }
  const member = await composition.memberOfRequest(request)
  return member.kind === 'member' ? { kind: 'member', id: member.memberId } : undefined
}

/** The self-hosted base: the origin the caller addressed. */
function ownOrigin(request: Request, trustedProxyHops: number): string {
  const url = new URL(request.url)
  const secure = isSecureRequest(
    request.url,
    request.headers.get('x-forwarded-proto') ?? undefined,
    trustedProxyHops,
  )
  return `${secure ? 'https' : 'http'}://${url.host}`
}

/** Answer one directory request, already bound to `composition` by the edge. */
export async function answerLiveWhere(
  request: Request,
  composition: DirectoryComposition,
  deps: LiveDirectoryRouteDeps,
): Promise<Response> {
  const now = (deps.now ?? Date.now)()
  const url = new URL(request.url)
  const uses = url.searchParams.getAll(LIVE_USE_QUERY)
  const avoids = url.searchParams.getAll(LIVE_AVOID_QUERY)
  const use = (uses[0] ?? 'client') as LiveUse
  const avoid = avoids[0]
  if (
    uses.length > 1 ||
    avoids.length > 1 ||
    !(LIVE_USES as readonly string[]).includes(use) ||
    (avoid !== undefined && !LIVE_SLOT_PATTERN.test(avoid))
  )
    return json(
      { error: 'live_where_invalid', message: 'use and avoid are named at most once each.' },
      400,
    )
  const principal = await principalOf(request, composition, now)
  if (principal === undefined || (principal.kind === 'pairing' && use !== 'machine'))
    return notFound()
  if (deps.keys === undefined)
    return json(
      {
        error: 'live_directory_unconfigured',
        message: 'This server does not hand out live addresses.',
      },
      503,
    )
  if (deps.mode === 'self-hosted') {
    const { token, expiresInMs } = mintConnectToken(
      deps.keys,
      { workspaceId: composition.id, slot: SELF_HOSTED_SLOT, principal, use },
      now,
    )
    return json(
      {
        workspaceId: composition.id,
        slot: SELF_HOSTED_SLOT,
        base: ownOrigin(request, deps.trustedProxyHops ?? 0),
        token,
        expiresInMs,
      } satisfies LiveWhereAnswer,
      200,
    )
  }
  if (deps.directory === undefined)
    return json(
      { error: 'live_directory_unconfigured', message: 'This server has no slot list.' },
      503,
    )
  const lease = await composition.store.liveHolder.read()
  const where = await whereIsLive(deps.directory, composition.id, lease, avoid)
  if (where.kind === 'none') {
    log.warn('no machine process takes the workspace', { workspaceId: composition.id, avoid })
    return json(
      { error: 'server_at_capacity', message: 'No machine process takes this workspace now.' },
      503,
      1,
    )
  }
  const { token, expiresInMs } = mintConnectToken(
    deps.keys,
    { workspaceId: composition.id, slot: where.slot.slot, principal, use },
    now,
  )
  return json(
    {
      workspaceId: composition.id,
      slot: where.slot.slot,
      base: where.slot.base,
      token,
      expiresInMs,
    } satisfies LiveWhereAnswer,
    200,
  )
}

/** Register the route on the api role's app. */
export function registerLiveDirectoryRoute(app: Hono, deps: LiveDirectoryRouteDeps): void {
  app.get(LIVE_WHERE_PATH, async (c) =>
    answerLiveWhere(c.req.raw, workspaceOf<DataComposition>(c.req.raw), deps),
  )
}
