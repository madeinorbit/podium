/**
 * THE ROLLOUT WINDOW, AGAINST A REAL SERVER (POD-1203, POD-308 AC 4, POD-1316).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE EXISTS AND WHY POD-308 REFUSED TO WRITE IT
 * ---------------------------------------------------------------------------
 *
 * POD-308 shipped the version-negotiation mechanism with nothing calling it, and
 * declined this verification in one line: *"verifying a 426 against an edge
 * nothing constructs would be a test of my fixture."* That was right. The
 * construction site exists now — `gateway/feed-serving.ts`, wired into the client
 * mux — so the claim is testable against the product, and the shape of the test
 * is what makes it a product claim: a real `startServer`, real WebSockets, real
 * JSON frames, and clients that announce themselves exactly as the shipped
 * builds do.
 *
 * ---------------------------------------------------------------------------
 * AUTHENTICATION IS NOT OPTIONAL (POD-317 / POD-1356 / this issue)
 * ---------------------------------------------------------------------------
 *
 * Every real `/client?cap=sync.http.v1` and `/feed?cap=sync.http.v1` upgrade is refused unless
 * the handshake carries a
 * session cookie minted through the real login route. An unauthenticated
 * socket never reaches version negotiation — it dies at the cookie gate
 * (`client-socket.ts`), and waiting for frames from it is a 20s false positive
 * for "the wire window is broken". This suite logs in once via
 * `loginTestClient` and passes `Cookie` on every handshake.
 *
 * ---------------------------------------------------------------------------
 * THE SUPPORTED BUILD AND REFUSED PEERS
 * ---------------------------------------------------------------------------
 *
 * A hello without a version means wire 1. The previous bundled build announces
 * the wire below the floor. Both are refused and receive no entity frames. The minimum
 * supported build receives bootstrap and live updates; a future version is
 * refused too. Authentication and welcome remain available to refused peers so
 * their version guard can display the update state.
 *
 * The refusing arms depend on facts this file sets directly — a missing
 * `wireVersion` (→ 1) and a `wireVersion` outside
 * `[MIN_CLIENT_WIRE_VERSION, CLIENT_WIRE_VERSION]` — and there is no privileged client
 * that skips the check. Do not raise the test deadline to paper over a refusal:
 * a fixed-deadline wait that always times out can no longer say NO.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import {
  CAP_METADATA_DELTA,
  CLIENT_WIRE_VERSION,
  MIN_CLIENT_WIRE_VERSION,
  SYNC_WIRE_VERSION_HEADER,
  TRPC_REQUEST_HEADERS,
} from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { AppRouter } from '../router'
import { loginTestClient } from '../test-support/client-auth'
import { liveDial } from '../test-support/live-dial'
import { startSyncWorkerTestServer } from '../test-support/sync-worker-server'

const CLIENT_PASSWORD = 'wire-window-client-password'

const ENTITY_FRAMES = new Set([
  'sessionsChanged',
  'automationsChanged',
  'automationRunsChanged',
  'metadataDelta',
  'feedBootstrap',
  'feedDelta',
])

const priorStateDir = process.env.PODIUM_STATE_DIR!

describe('the wire window, over real sockets', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startSyncWorkerTestServer>>
  let cookieHeader: string
  let machineId: string
  let trpc: ReturnType<typeof createTRPCClient<AppRouter>>
  let originalPassword: string | undefined

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-wire-window-'))
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({ configVersion: 2, mode: 'all-in-one', persistence: 'systemd' }),
    )
    process.env.PODIUM_STATE_DIR = stateDir
    originalPassword = process.env.PODIUM_PASSWORD
    process.env.PODIUM_PASSWORD = CLIENT_PASSWORD
    handle = await startSyncWorkerTestServer({
      stateDir,
      member: { email: 'wire@example.test', password: CLIENT_PASSWORD },
    })
    cookieHeader = (
      await loginTestClient({
        origin: `http://127.0.0.1:${handle.port}`,
        email: 'wire@example.test',
        password: CLIENT_PASSWORD,
      })
    ).cookieHeader
    machineId = handle.machineId
    trpc = createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `http://127.0.0.1:${handle.port}/trpc`,
          headers: { ...TRPC_REQUEST_HEADERS, Cookie: cookieHeader },
        }),
      ],
    })
    await trpc.sessions.create.mutate({
      agentKind: 'shell',
      cwd: '/repo/before-the-deploy',
      machineId: asMachineId(machineId),
    })
  })

  afterAll(async () => {
    await handle?.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    if (originalPassword === undefined) delete process.env.PODIUM_PASSWORD
    else process.env.PODIUM_PASSWORD = originalPassword
    rmSync(stateDir, { recursive: true, force: true })
  })

  /**
   * A real socket that announces itself the way a build does: `/feed`, the saved-data socket the
   * Sync child serves, or `/client`, the request socket, which carries no saved data (POD-7769).
   */
  async function connect(hello: Record<string, unknown>, path: '/feed' | '/client' = '/feed') {
    const frames: ServerMessage[] = []
    const ws = new WebSocket(liveDial(`ws://127.0.0.1:${handle.port}${path}?cap=sync.http.v1`), {
      headers: { ...TRPC_REQUEST_HEADERS, Cookie: cookieHeader },
    })
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    })
    // `clientId` and `viewport` are required by the frame schema; every shipped
    // client sends them and a frame without them is dropped before it is routed.
    ws.send(
      JSON.stringify({
        type: 'hello',
        clientId: '',
        viewport: { cols: 80, rows: 24, dpr: 1 },
        ...hello,
      }),
    )
    return {
      ws,
      frames,
      types: () => frames.map((m) => m.type),
      nextMatching(pred: (m: ServerMessage) => boolean): Promise<ServerMessage> {
        const already = frames.find(pred)
        if (already) return Promise.resolve(already)
        return new Promise((resolve) => {
          const onMessage = (raw: import('ws').RawData) => {
            const msg = JSON.parse(raw.toString()) as ServerMessage
            if (!pred(msg)) return
            ws.off('message', onMessage)
            resolve(msg)
          }
          ws.on('message', onMessage)
        })
      },
    }
  }

  it('serves the minimum supported build and refuses stale, previous and future builds', async () => {
    // Both an unversioned shell and the previous bundled build are refused.
    const stale = await connect({ caps: [CAP_METADATA_DELTA, 'sync.http.v1'] })
    const previous = await connect({
      caps: [CAP_METADATA_DELTA, 'sync.http.v1'],
      wireVersion: MIN_CLIENT_WIRE_VERSION - 1,
    })
    // The minimum supported build uses the canonical projection vocabulary.
    const current = await connect({
      caps: [CAP_METADATA_DELTA, 'sync.http.v1'],
      wireVersion: MIN_CLIENT_WIRE_VERSION,
    })
    // 3. BEYOND THE WINDOW.
    const beyond = await connect({
      caps: [CAP_METADATA_DELTA, 'sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION + 1,
    })
    // The current build's request socket: welcomed with no shape tokens, never saved data.
    const request = await connect(
      { caps: [CAP_METADATA_DELTA, 'sync.http.v1'], wireVersion: CLIENT_WIRE_VERSION },
      '/client',
    )

    // Control plane works for every admitted socket (auth + welcome), including
    // the two peers the entity plane will refuse. Wait on current's world first
    // so the refusals below are asserted after hello has been processed, not by
    // spinning until the deadline.
    // A refused hello gets no welcome or entity data. The admitted peer is
    // the positive control for this same socket/authority boundary.
    await current.nextMatching((m) => m.type === 'welcome')

    const admitted = await current.nextMatching((m) => m.type === 'feedResume')
    expect(admitted.type).toBe('feedResume')
    if (admitted.type !== 'feedResume') throw new Error('missing resume grant')
    // Initial rows are fetched through HTTP, independently of live-feed admission.
    const response = await fetch(`http://127.0.0.1:${handle.port}/sync/bootstrap`, {
      headers: {
        ...TRPC_REQUEST_HEADERS,
        Cookie: cookieHeader,
        [SYNC_WIRE_VERSION_HEADER]: String(CLIENT_WIRE_VERSION),
      },
    })
    expect(response.status).toBe(200)
    const records = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const changes = records
      .filter((record) => record.type === 'feedBootstrap')
      .flatMap((record) => record.changes)
    expect(
      changes.some((c) => c.entity === 'session' && c.value?.cwd === '/repo/before-the-deploy'),
    ).toBe(true)

    // Snapshot refused peers AFTER the admitted peer has been fully served: by
    // then their hellos have been processed (connect order is stale → current →
    // beyond, and current's bootstrap only runs after its own hello).
    const staleAfterHello = stale.frames.length
    const previousAfterHello = previous.frames.length
    const beyondAfterHello = beyond.frames.length

    // A write AFTER all three connected.
    await trpc.sessions.create.mutate({
      agentKind: 'shell',
      cwd: '/repo/after-the-deploy',
      machineId: asMachineId(machineId),
    })

    // The current build gets the canonical frame for the write.
    const currentDelta = (await current.nextMatching(
      (m) =>
        m.type === 'feedDelta' &&
        m.changes.some(
          (change) =>
            change.entity === 'session' &&
            (change.value as { cwd?: string } | undefined)?.cwd === '/repo/after-the-deploy',
        ),
    )) as {
      fromSeq: number
      seq: number
      minAvailableSeq: number
      changes: { entity: string; value?: { cwd?: string } | null }[]
    }
    expect(currentDelta.fromSeq).toBeGreaterThanOrEqual(admitted.seq)
    expect(currentDelta.minAvailableSeq).toBeGreaterThanOrEqual(0)
    expect(
      currentDelta.changes.some(
        (c) => c.entity === 'session' && c.value?.cwd === '/repo/after-the-deploy',
      ),
    ).toBe(true)

    // THE REFUSALS. Control plane works (`welcome` asserted above). From the
    // moment each peer announced a version this server will not serve on the
    // entity plane, it receives NO entity frame in either wire's vocabulary.
    //
    //   stale / previous → unsupported-version (below the floor)
    //   beyond → unsupported-version (outside [min, wire])
    //
    // There is no `426` ServerMessage for either — client-mux leaves the peer
    // registered for control traffic and sets `entityServingRefused` so the
    // prepared-publication worker also stops (see client-mux.renegotiate). The
    // browser's own version guard polls `/version` and hard-reloads; that is the
    // working half of the backstop, asserted below.
    expect(
      stale
        .types()
        .slice(staleAfterHello)
        .filter((t) => ENTITY_FRAMES.has(t)),
    ).toEqual([])
    expect(
      previous
        .types()
        .slice(previousAfterHello)
        .filter((t) => ENTITY_FRAMES.has(t)),
    ).toEqual([])
    expect(
      beyond
        .types()
        .slice(beyondAfterHello)
        .filter((t) => ENTITY_FRAMES.has(t)),
    ).toEqual([])
    // …and the paired half, or "it received nothing" is equally true of a socket
    // that was never connected: the supported peer DID receive entity frames over
    // the same window.
    expect(current.types().filter((t) => ENTITY_FRAMES.has(t)).length).toBeGreaterThan(0)
    // The request socket of the same build: welcomed, and no saved data at all (POD-7769).
    const welcome = await request.nextMatching((m) => m.type === 'welcome')
    expect(welcome).not.toHaveProperty('kindTokens')
    expect(request.types().filter((t) => ENTITY_FRAMES.has(t) || t.startsWith('feed'))).toEqual([])

    // …and the contract its self-update is driven by. `apps/web`'s version guard
    // fetches exactly this and hard-reloads when its own CLIENT_WIRE_VERSION is below
    // `minSupportedVersion` or differs from `wireVersion`, which is the working
    // half of the 426 backstop for a browser holding a cached bundle.
    // The floor refuses every build that required the retired record.
    const version = (await (await fetch(`http://127.0.0.1:${handle.port}/version`)).json()) as {
      wireVersion: number
      minSupportedVersion: number
      feedScoping: string
    }
    expect(version).toMatchObject({
      wireVersion: CLIENT_WIRE_VERSION,
      minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
      feedScoping: 'per-principal',
    })

    for (const peer of [stale, previous, current, beyond, request]) peer.ws.close()
  })
})
