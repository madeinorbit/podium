/**
 * THE TEST ROUTER OF THE MANY-WORKSPACE HARNESS (POD-8183; design POD-8084, task 8a, DESIGN 2).
 *
 * TEST CODE, NOT A PRODUCT PART. It is the reference for the hosted deployment's real router
 * (podium-cloud, POD-8151): a small reverse proxy that follows cloud-requirements.md R4 to R6.
 *
 * - R4, the selector and the caller's address. It reads the workspace id of a request from
 *   `Podium-Workspace-Id`, the `?workspace=` query or a slug in `Podium-Workspace` (the slug table
 *   is the platform's, given by the harness), removes every selector and sends the id alone in
 *   `Podium-Workspace-Id`. It OVERWRITES `x-forwarded-for` with the caller's address (never
 *   passing on what the caller sent) and states `x-forwarded-proto: https` (it ends TLS).
 * - R5, sticky live traffic. `/daemon`, `/machine`, `/client` and `/desktop-stream/*` of one
 *   workspace go to ONE `machine` process, by a table workspace → process. The table is filled
 *   on first use with the least loaded process (fewest entries); a dial that is refused admission
 *   leaves no entry it made; an entry whose load is queued (`503 workspace_loading`) is kept.
 * - R6, the answers. `workspace_held_elsewhere` (503 body, or close code 4504) corrects the entry
 *   to the holder its body or close reason names (each process's holder id is read from its
 *   operator diagnostics); a bare 4504 from an older process is probed as a plain request.
 *   `workspace_moving` and close code 4503 reassign the workspace to another
 *   process for its next dial; `server_at_capacity` assigns a NEW workspace elsewhere; every other
 *   answer is passed on as it is.
 * - Every other HTTP path goes to the `api` processes in round robin, never sticky; `/feed` goes
 *   to the Sync pool in round robin (any Sync process serves any workspace, POD-6954), never
 *   sticky either.
 *
 * The harness controls the table and the pools (`setPools`, `pin`, `table`). A process that
 * died is taken out of the pool, which removes its entries (R8).
 *
 * MANY CALLERS ON ONE COMPUTER (POD-8096). Every client and daemon of the harness reaches the
 * router from 127.0.0.1, but a server keys its sign-in limit and its failed-admission counts by
 * the caller's address (`admission-refusals.ts`): ten refused dials of one caller would block
 * every other one. With `callerHeader` set, the router takes the caller's address from that
 * request header (each driver sends its own, from a test range) instead of the socket's peer,
 * and removes the header. A real router never trusts such a header: it is the harness's stand-in
 * for many computers, and nothing else changes.
 *
 * ONE NAMED PROCESS (POD-8487). With `pinHeader` set, a request that names a process of the
 * api or Sync pool in that header goes to that process instead of the next in round robin (the
 * header is removed). The harness uses it to spread one workspace's client apps over every Sync
 * process and to send a change through one named api process; a real load balancer spreads
 * them by chance. A name that is not in the pool (a process that died) falls back to round
 * robin, as a load balancer's health check would.
 *
 * `single` mode (the self-hosted control): every request to the one server, nothing rewritten but
 * the caller's address.
 */
import WebSocket from 'ws'
import {
  type NativeServer,
  type NativeServerWebSocket,
  serveNative,
} from '../../gateway/native-socket'
import { WORKSPACE_HEADER, WORKSPACE_ID_HEADER, WORKSPACE_QUERY } from '../../workspace-edge'
import { liveDial } from '../live-dial'

const LIVE_PATHS = ['/daemon', '/machine', '/client']
const isLivePath = (path: string) =>
  LIVE_PATHS.includes(path) || path.startsWith('/desktop-stream/')

/** One upstream process. */
export interface RouterTarget {
  readonly name: string
  readonly url: string
}

export interface MachineTarget extends RouterTarget {
  /** Its holder id, as its `/version` reports it. */
  readonly holderId: string
}

export interface RouterPools {
  readonly machines: readonly MachineTarget[]
  readonly apis: readonly RouterTarget[]
  /** The Sync pool: `/feed` in round robin. */
  readonly syncs: readonly RouterTarget[]
}

/** What the router counted: the harness reports it. */
export interface RouterCounts {
  /** HTTP requests per api process (round robin). */
  readonly apiRequests: Record<string, number>
  /** `/feed` dials per Sync process. */
  readonly feedDials: Record<string, number>
  /** Table corrections by cause. */
  readonly corrections: Record<string, number>
  /** Live dials refused before admission (no entry kept). */
  readonly refusedDials: number
}

interface SocketData {
  upstream: WebSocket
  /** Upstream frames that arrived before the caller's socket opened, in order. */
  pending: (string | Buffer)[]
  open: boolean
  /** The upstream's close, when it came before the caller's socket opened. */
  closedEarly: { code: number; reason: string } | undefined
  workspaceId: string | undefined
  target: string | undefined
  /** Whether this dial made the table entry (and must remove it if it is refused). */
  madeEntry: boolean
  admitted: boolean
  /** The dial as sent upstream, for a bare 4504 from an older process. */
  dial: { url: string; headers: Record<string, string> }
  /** The table correction of a close that came before the caller's socket opened. */
  corrected?: Promise<void>
}

const PASSED_CLOSE = (code: number) =>
  code >= 1000 && code < 5000 && ![1005, 1006, 1015].includes(code)

export class TestRouter {
  private pools: RouterPools = { machines: [], apis: [], syncs: [] }
  private readonly entries = new Map<string, string>()
  /** The process a workspace was moved off (4503): its next dial goes elsewhere if it can. */
  private readonly movedOff = new Map<string, string>()
  private nextApi = 0
  private nextSync = 0
  private server: NativeServer<SocketData> | undefined
  private readonly counts = {
    apiRequests: {} as Record<string, number>,
    feedDials: {} as Record<string, number>,
    corrections: {} as Record<string, number>,
    refusedDials: 0,
  }

  constructor(
    private readonly options: {
      /** Self-hosted control: one server for everything. */
      readonly single?: RouterTarget
      /** The platform's slug table: slug → workspace id. */
      readonly slugs?: ReadonlyMap<string, string>
      /** The request header that names the caller's address (the harness's many callers). */
      readonly callerHeader?: string
      /** The request header that names one api or Sync process to go to (see the file comment). */
      readonly pinHeader?: string
    } = {},
  ) {}

  /** The router's own address, once it listens. */
  get url(): string {
    if (!this.server) throw new Error('the router is not listening')
    return `http://127.0.0.1:${this.server.port}`
  }

  listen(): void {
    const send = (socket: NativeServerWebSocket<SocketData>, frame: string | Buffer) => {
      if (typeof frame === 'string') socket.sendText(frame, false)
      else socket.sendBinary(frame, false)
    }
    this.server = serveNative<SocketData>({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch: (request, server) => this.handle(request, server),
      websocket: {
        data: undefined as unknown as SocketData,
        perMessageDeflate: false,
        // The upstream's own limit applies; the router adds none.
        maxPayloadLength: 64 * 1024 * 1024,
        backpressureLimit: 64 * 1024 * 1024,
        closeOnBackpressureLimit: false,
        idleTimeout: 0,
        sendPings: false,
        open: (socket) => {
          const data = socket.data
          data.open = true
          for (const frame of data.pending.splice(0)) send(socket, frame)
          if (data.closedEarly) {
            const { code, reason } = data.closedEarly
            // The table is corrected before the caller reads the close, so its redial goes
            // where the correction points (as a router in front of the processes would).
            void (data.corrected ?? Promise.resolve()).finally(() => {
              if (PASSED_CLOSE(code)) socket.close(code, reason)
              else socket.terminate()
            })
            return
          }
          data.upstream.on('message', (raw, binary) => {
            this.noteAdmission(data, raw, binary)
            send(socket, binary ? (raw as Buffer) : raw.toString())
          })
          data.upstream.on('close', (code, reason) => {
            const why = reason.toString()
            void this.upstreamClosed(data, code, why).finally(() => {
              if (PASSED_CLOSE(code)) socket.close(code, why)
              else socket.terminate()
            })
          })
        },
        message: (socket, message) => {
          const upstream = socket.data.upstream
          if (upstream.readyState === WebSocket.OPEN) upstream.send(message)
        },
        pong: () => {},
        drain: () => {},
        close: (socket, code, reason) => {
          const upstream = socket.data.upstream
          if (
            upstream.readyState === WebSocket.OPEN ||
            upstream.readyState === WebSocket.CONNECTING
          ) {
            if (code !== undefined && PASSED_CLOSE(code)) upstream.close(code, reason)
            else upstream.terminate()
          }
        },
      },
    })
  }

  async close(): Promise<void> {
    await this.server?.stop(true)
  }

  /** Replace the pools. Entries naming a machine process no longer in the pool are removed (R8). */
  setPools(pools: RouterPools): void {
    this.pools = pools
    const names = new Set(pools.machines.map((machine) => machine.name))
    for (const [workspace, target] of this.entries) {
      if (!names.has(target)) {
        this.entries.delete(workspace)
        this.correct('process gone')
      }
    }
  }

  /**
   * Send the workspace's next live dials to `machine`, whatever the table said (scenario l: a
   * router that is wrong about the holder). Its answers then correct the entry as usual.
   */
  pin(workspaceId: string, machine: string): void {
    this.entries.set(workspaceId, machine)
    this.movedOff.delete(workspaceId)
  }

  /** The table, workspace → machine process name. */
  table(): ReadonlyMap<string, string> {
    return new Map(this.entries)
  }

  stats(): RouterCounts {
    return {
      apiRequests: { ...this.counts.apiRequests },
      feedDials: { ...this.counts.feedDials },
      corrections: { ...this.counts.corrections },
      refusedDials: this.counts.refusedDials,
    }
  }

  private correct(cause: string): void {
    this.counts.corrections[cause] = (this.counts.corrections[cause] ?? 0) + 1
  }

  // ---- R4: the selector ------------------------------------------------------------------

  /** The workspace a request names, by id; undefined when it names none or an unknown slug. */
  private workspaceOf(request: Request, url: URL): string | undefined {
    const id = request.headers.get(WORKSPACE_ID_HEADER)
    if (id) return id
    const query = url.searchParams.get(WORKSPACE_QUERY)
    if (query) return this.options.slugs?.get(query) ?? query
    const slug = request.headers.get(WORKSPACE_HEADER)
    if (slug) return this.options.slugs?.get(slug)
    return undefined
  }

  private forwardHeaders(request: Request, peer: string, workspaceId: string | undefined): Headers {
    const headers = new Headers(request.headers)
    headers.delete('host')
    if (this.options.callerHeader) headers.delete(this.options.callerHeader)
    if (this.options.pinHeader) headers.delete(this.options.pinHeader)
    headers.delete(WORKSPACE_HEADER)
    headers.delete(WORKSPACE_ID_HEADER)
    headers.delete('x-forwarded-for')
    headers.delete('x-forwarded-proto')
    // The response body is passed on as it comes: never re-encoded by the router's fetch.
    headers.set('accept-encoding', 'identity')
    headers.set('x-forwarded-for', peer)
    if (this.options.single) return headers
    headers.set('x-forwarded-proto', 'https')
    if (workspaceId !== undefined) headers.set(WORKSPACE_ID_HEADER, workspaceId)
    return headers
  }

  private upstreamUrl(target: RouterTarget, url: URL): URL {
    const next = new URL(url.pathname + url.search, target.url)
    if (!this.options.single) next.searchParams.delete(WORKSPACE_QUERY)
    return next
  }

  // ---- R5: the table ---------------------------------------------------------------------

  private machineByName(name: string | undefined): MachineTarget | undefined {
    return this.pools.machines.find((machine) => machine.name === name)
  }

  /** The machine process of a workspace's live traffic: its entry, or a new least-loaded one. */
  private machineFor(workspaceId: string): { target: MachineTarget; made: boolean } | undefined {
    const existing = this.machineByName(this.entries.get(workspaceId))
    if (existing) return { target: existing, made: false }
    const load = new Map(this.pools.machines.map((machine) => [machine.name, 0]))
    for (const name of this.entries.values()) {
      if (load.has(name)) load.set(name, (load.get(name) ?? 0) + 1)
    }
    const avoid = this.movedOff.get(workspaceId)
    const candidates = this.pools.machines.filter(
      (machine) => machine.name !== avoid || this.pools.machines.length === 1,
    )
    const chosen = [...candidates].sort(
      (a, b) => (load.get(a.name) ?? 0) - (load.get(b.name) ?? 0),
    )[0]
    if (!chosen) return undefined
    this.entries.set(workspaceId, chosen.name)
    this.movedOff.delete(workspaceId)
    return { target: chosen, made: true }
  }

  /** What an answer of a machine process means for the table (R6). */
  private applyAnswer(
    workspaceId: string,
    target: string,
    made: boolean,
    status: number,
    body: string,
  ): void {
    let error: string | undefined
    let holder: string | undefined
    try {
      const parsed = JSON.parse(body) as { error?: unknown; holder?: unknown }
      error = typeof parsed.error === 'string' ? parsed.error : undefined
      holder = typeof parsed.holder === 'string' ? parsed.holder : undefined
    } catch {
      error = undefined
    }
    if (status === 503 && error === 'workspace_loading') return
    if (status === 503 && error === 'workspace_held_elsewhere' && holder !== undefined) {
      const owner = this.pools.machines.find((machine) => machine.holderId === holder)
      if (owner) {
        this.entries.set(workspaceId, owner.name)
        this.correct('held elsewhere')
        return
      }
    }
    if (status === 503 && error === 'workspace_moving') {
      this.movedOff.set(workspaceId, target)
      this.entries.delete(workspaceId)
      this.correct('moving')
      return
    }
    // Refused admission, at capacity, or any other refusal: an entry this dial made goes.
    if (made && this.entries.get(workspaceId) === target) {
      this.entries.delete(workspaceId)
      this.counts.refusedDials += 1
    }
  }

  private noteAdmission(data: SocketData, raw: WebSocket.RawData, binary: boolean): void {
    if (data.admitted) return
    if (binary) {
      data.admitted = true
      return
    }
    try {
      const type = (JSON.parse(raw.toString()) as { type?: unknown }).type
      if (type === 'welcome' || type === 'peerHelloOk') data.admitted = true
    } catch {
      // Not a frame the router reads.
    }
  }

  private async upstreamClosed(data: SocketData, code: number, reason: string): Promise<void> {
    const { workspaceId, target } = data
    if (workspaceId === undefined || target === undefined) return
    // A queued load still belongs to this process. Keep its entry for the
    // caller's retry, just as the HTTP workspace_loading answer does.
    if (code === 4503 && reason === 'workspace_loading') return
    if (code === 4503) {
      if (this.entries.get(workspaceId) === target) {
        this.entries.delete(workspaceId)
        this.movedOff.set(workspaceId, target)
        this.correct('moved (4503)')
      }
      return
    }
    if (code === 4504) {
      try {
        const hint = JSON.parse(reason) as { reason?: unknown; holder?: unknown } | null
        if (
          hint &&
          (hint.reason === 'workspace_held_elsewhere' || hint.reason === 'holder_not_answering') &&
          typeof hint.holder === 'string' &&
          hint.holder.length > 0
        ) {
          this.applyAnswer(
            workspaceId,
            target,
            false,
            503,
            JSON.stringify({ error: 'workspace_held_elsewhere', holder: hint.holder }),
          )
          return
        }
      } catch {
        // A bare close reason has no JSON holder hint.
      }
      // LEGACY(remove-after: 2027-01): probe servers predating holder hints in 4504 closes.
      // A client credential in the same plain request reaches the hold; a daemon's cannot.
      const machine = this.machineByName(target)
      if (!machine) return
      const url = new URL(data.dial.url)
      url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
      const probe = await fetch(url, {
        headers: data.dial.headers,
      }).catch(() => undefined)
      const body = (await probe?.text()) ?? ''
      this.applyAnswer(workspaceId, target, false, probe?.status ?? 0, body)
      return
    }
    // A dial that ended before it was admitted leaves no entry it made, whoever ended it: a
    // caller that hangs up on a refusal (a daemon whose key was refused) is no holder either
    // (POD-8096 scenario j: one entry per unauthenticated dial otherwise).
    if (!data.admitted && data.madeEntry) {
      this.applyAnswer(workspaceId, target, true, 0, reason)
    }
  }

  // ---- the proxy -------------------------------------------------------------------------

  private async handle(
    request: Request,
    server: NativeServer<SocketData>,
  ): Promise<Response | undefined> {
    const url = new URL(request.url)
    const named = this.options.callerHeader ? request.headers.get(this.options.callerHeader) : null
    const peer = named || (server.requestIP?.(request)?.address ?? '127.0.0.1')
    const single = this.options.single
    const workspaceId = single ? undefined : this.workspaceOf(request, url)
    const headers = this.forwardHeaders(request, peer, workspaceId)
    const live = isLivePath(url.pathname)
    let target: RouterTarget | undefined
    let made = false
    const pinned = this.options.pinHeader ? request.headers.get(this.options.pinHeader) : null
    const pick = (pool: readonly RouterTarget[], next: () => number) =>
      pool.find((entry) => entry.name === pinned) ??
      (pool.length === 0 ? undefined : pool[next() % pool.length])
    if (single) target = single
    else if (url.pathname === '/feed') {
      target = pick(this.pools.syncs, () => this.nextSync++)
      if (target) {
        this.counts.feedDials[target.name] = (this.counts.feedDials[target.name] ?? 0) + 1
      }
    } else if (live) {
      if (workspaceId === undefined) {
        return Response.json({ error: 'workspace_required' }, { status: 400 })
      }
      const chosen = this.machineFor(workspaceId)
      target = chosen?.target
      made = chosen?.made ?? false
    } else {
      target = pick(this.pools.apis, () => this.nextApi++)
      if (target) {
        this.counts.apiRequests[target.name] = (this.counts.apiRequests[target.name] ?? 0) + 1
      }
    }
    if (!target) return Response.json({ error: 'no_process' }, { status: 502 })
    const upstreamUrl = this.upstreamUrl(target, url)
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      return await this.upgrade(request, server, upstreamUrl, headers, {
        workspaceId: live ? workspaceId : undefined,
        target: live ? target.name : undefined,
        made,
      })
    }
    const response = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      ...(request.method === 'GET' || request.method === 'HEAD'
        ? {}
        : { body: await request.arrayBuffer() }),
      redirect: 'manual',
    }).catch(() => undefined)
    if (!response) {
      if (live && workspaceId !== undefined && made) this.entries.delete(workspaceId)
      return Response.json({ error: 'upstream_unreachable' }, { status: 502 })
    }
    if (live && workspaceId !== undefined && response.status >= 400) {
      const body = await response.text()
      this.applyAnswer(workspaceId, target.name, made, response.status, body)
      return new Response(body, { status: response.status, headers: response.headers })
    }
    const passed = new Headers(response.headers)
    passed.delete('content-encoding')
    passed.delete('content-length')
    return new Response(response.body, { status: response.status, headers: passed })
  }

  private async upgrade(
    request: Request,
    server: NativeServer<SocketData>,
    upstreamUrl: URL,
    headers: Headers,
    route: { workspaceId: string | undefined; target: string | undefined; made: boolean },
  ): Promise<Response | undefined> {
    upstreamUrl.protocol = upstreamUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    const forwarded: Record<string, string> = {}
    for (const [name, value] of headers) {
      if (
        ![
          'upgrade',
          'connection',
          'sec-websocket-key',
          'sec-websocket-version',
          'sec-websocket-extensions',
        ].includes(name)
      ) {
        forwarded[name] = value
      }
    }
    const upstream = new WebSocket(liveDial(upstreamUrl), {
      headers: forwarded,
      perMessageDeflate: false,
    })
    const pending: SocketData['pending'] = []
    const data: SocketData = {
      upstream,
      pending,
      open: false,
      closedEarly: undefined,
      workspaceId: route.workspaceId,
      target: route.target,
      madeEntry: route.made,
      admitted: false,
      dial: { url: upstreamUrl.toString(), headers: forwarded },
    }
    // Frames the upstream sends before the caller's socket is open wait here.
    const early = (raw: WebSocket.RawData, binary: boolean) => {
      if (data.open) return
      this.noteAdmission(data, raw, binary)
      pending.push(binary ? (raw as Buffer) : raw.toString())
    }
    upstream.on('message', early)
    const opened = await new Promise<Response | 'open'>((resolve) => {
      upstream.once('open', () => resolve('open'))
      upstream.once('unexpected-response', (_req, response) => {
        let body = ''
        response.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        response.on('end', () => {
          const status = response.statusCode ?? 502
          if (route.workspaceId !== undefined && route.target !== undefined) {
            this.applyAnswer(route.workspaceId, route.target, route.made, status, body)
          }
          resolve(
            new Response(body, {
              status,
              headers: { 'content-type': response.headers['content-type'] ?? 'text/plain' },
            }),
          )
        })
      })
      upstream.once('error', () => {
        if (route.workspaceId !== undefined && route.made) this.entries.delete(route.workspaceId)
        resolve(Response.json({ error: 'upstream_unreachable' }, { status: 502 }))
      })
    })
    if (opened !== 'open') return opened
    // A close before the caller's socket opened is passed on once it does.
    upstream.once('close', (code, reason) => {
      if (data.open) return
      data.closedEarly = { code, reason: reason.toString() }
      data.corrected = this.upstreamClosed(data, code, reason.toString()).catch(() => undefined)
    })
    if (server.upgrade(request, { data })) {
      upstream.off('message', early)
      // Frames between the upgrade and `open` still wait in `pending` (the `open` handler
      // attaches the forwarding listener and flushes them in order).
      upstream.on('message', (raw, binary) => {
        if (data.open) return
        this.noteAdmission(data, raw, binary)
        pending.push(binary ? (raw as Buffer) : raw.toString())
      })
      return undefined
    }
    upstream.terminate()
    return new Response('upgrade failed', { status: 400 })
  }
}
