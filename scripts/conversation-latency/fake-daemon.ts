/**
 * THE FAKE DAEMON of the conversation latency check (POD-9062).
 *
 * It asks the live directory where to dial (`/live/where`, with the machine token's proof, as a
 * daemon does before every dial, POD-9105), dials the real `/daemon` socket there with the seeded
 * machine's token, binds the seeded sessions
 * (`peerHello.bindingSessionIds`), says its report link is empty, and then sends finished items
 * as a daemon does: one `runtimeEvent` with an `item` event of kind `complete` each. It runs in
 * the check's own process, on the same machine as the browser, so the time it stamps an item
 * with and the time the browser draws it are read off one clock (`Date.now()` here,
 * `performance.timeOrigin + performance.now()` there).
 *
 * Machine "on" is this daemon connected; machine "off" is no daemon at all.
 */
import type { TranscriptItem } from '@podium/model'
import { DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION } from '@podium/protocol'
import { machineLiveProofHeaders } from '@podium/runtime/live-proof'
import { liveDialUrl, resolveLive } from '@podium/runtime/workspace-target'

/** The capability a daemon offers to send machine reports (POD-7725). */
const MACHINE_REPORTS_CAP = 'machine.reports.v1'

export interface FakeDaemonOptions {
  readonly port: number
  readonly machine: { readonly id: string; readonly name: string; readonly token: string }
  readonly sessionIds: readonly string[]
}

export class FakeDaemon {
  private socket: WebSocket | undefined
  private counter = Date.now()
  private reportEpoch = 0
  private reportsIssued = 0
  private reportsConfirmed = 0
  private inventorySent = false
  /** Server frames seen, by type: evidence that items were taken. */
  readonly received: Record<string, number> = {}
  readonly errors: string[] = []
  /** What happened on the socket, in order: open, close codes, the first frames. */
  readonly trail: string[] = []

  constructor(private readonly options: FakeDaemonOptions) {}

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN
  }

  async connect(): Promise<void> {
    const { port, machine } = this.options
    const answer = await resolveLive(
      {
        serverUrl: `http://127.0.0.1:${port}`,
        use: 'daemon',
        wire: { v: DAEMON_WIRE_VERSION, vmin: MIN_DAEMON_WIRE_VERSION },
      },
      {
        headers: () =>
          machineLiveProofHeaders({
            machineId: machine.id,
            credential: { kind: 'machineToken', token: machine.token },
            selector: '',
            sign: () => {
              throw new Error('a token machine signs nothing')
            },
          }),
      },
    )
    if (!answer.ok)
      throw new Error(`fake daemon: live directory refused: ${JSON.stringify(answer)}`)
    const url = liveDialUrl(`ws://127.0.0.1:${port}/daemon?v=${DAEMON_WIRE_VERSION}`, answer.target)
    this.trail.push(`dial ${url.replace(/([?&]t=)[^&]+/, '$1…')}`)
    await this.dial(url)
  }

  private dial(url: string): Promise<void> {
    const { machine, sessionIds } = this.options
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      this.socket = socket
      const timer = setTimeout(
        () => reject(new Error('fake daemon: no peerHelloOk in 15 s')),
        15_000,
      )
      socket.onclose = (event) => {
        this.trail.push(`close ${event.code} ${event.reason}`)
        clearTimeout(timer)
        reject(new Error(`fake daemon: socket closed ${event.code} ${event.reason}`))
      }
      socket.onopen = () => {
        this.trail.push('open')
        socket.send(
          JSON.stringify({
            type: 'peerHello',
            v: DAEMON_WIRE_VERSION,
            caps: [MACHINE_REPORTS_CAP],
            credential: { kind: 'machineToken', token: machine.token, machineHint: machine.id },
            bindingSessionIds: sessionIds,
            claims: { hostname: machine.name },
          }),
        )
      }
      socket.onmessage = (event) => {
        if (typeof event.data !== 'string') return
        let message: { type?: string; epoch?: number; through?: number }
        try {
          message = JSON.parse(event.data)
        } catch {
          return
        }
        const type = message.type ?? 'unknown'
        if (this.trail.length < 40) this.trail.push(`frame ${String(event.data).slice(0, 300)}`)
        this.received[type] = (this.received[type] ?? 0) + 1
        if (type === 'peerHelloOk') {
          clearTimeout(timer)
          socket.send(
            JSON.stringify({
              type: 'machineReportsState',
              databaseId: `bench-${machine.id}`,
              epoch: this.reportEpoch,
              issued: this.reportsIssued,
              confirmed: this.reportsConfirmed,
              waiting: 0,
            }),
          )
          resolve()
        } else if (type === 'machineReportsResume') {
          this.reportEpoch = message.epoch ?? 0
          this.reportsConfirmed = message.through ?? 0
          if (!this.inventorySent) {
            this.inventorySent = true
            socket.send(
              JSON.stringify({
                type: 'machineReports',
                epoch: this.reportEpoch,
                items: [
                  {
                    seq: ++this.reportsIssued,
                    kind: 'machineInventory',
                    // One agent installed and signed in, as on a working machine: without it
                    // the phone opens on its agent setup instead of the task list.
                    body: {
                      os: 'linux',
                      arch: 'x64',
                      agents: [
                        {
                          kind: 'claude',
                          installed: true,
                          version: '9.9.9',
                          path: 'claude',
                          login: { state: 'in', account: 'bench' },
                        },
                      ],
                      tools: [],
                    },
                  },
                ],
              }),
            )
          }
        } else if (type === 'peerHelloRejected') {
          clearTimeout(timer)
          reject(new Error(`fake daemon rejected: ${event.data}`))
        }
      }
      socket.onerror = () => {
        if (this.errors.length < 20) this.errors.push('socket error')
      }
    })
  }

  /** Send one finished item; answers the epoch ms it was sent at. */
  emit(sessionId: string, item: TranscriptItem): number {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN)
      throw new Error('fake daemon is not connected')
    const k = ++this.counter
    const at = new Date().toISOString()
    const sentAt = Date.now()
    socket.send(
      JSON.stringify({
        type: 'runtimeEvent',
        deliveryId: `latency-${sessionId}-${k}`,
        sessionId,
        event: {
          t: 'item',
          item: { kind: 'complete', item },
          at,
          provenance: 'live',
          cursor: { segmentId: `latency-${sessionId}`, components: { seq: k } },
          observerGeneration: 1,
          turnEpoch: 0,
        },
      }),
    )
    return sentAt
  }

  close(): void {
    this.socket?.close()
    this.socket = undefined
  }
}
