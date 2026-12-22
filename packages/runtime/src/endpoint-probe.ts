/**
 * PROVE THIS MACHINE'S CREDENTIAL AT ANOTHER SERVER: one socket, one handshake, closed again. A
 * machine switches servers only after it (a server move's endpoint commit, and a machine that
 * follows a move it missed). The daemon and the supervisor hold different sockets and present
 * different hellos; the exchange is one.
 */
import { type createHandshakeDialer, MachineChallenge, type PeerHello } from '@podium/protocol'

const PROBE_TIMEOUT_MS = 3_000

export interface EndpointProbe {
  /** Open the socket and report on it. A throw is a failed probe. */
  connect(on: { open(): void; message(raw: string): void; failed(error: Error): void }): {
    send(raw: string): void
    close(): void
  }
  dialer(): ReturnType<typeof createHandshakeDialer>
  /** The hello again, with this machine's answer to the server's challenge. */
  answer(hello: PeerHello, challenge: MachineChallenge): PeerHello | Promise<PeerHello>
}

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error))

export function probeEndpoint(probe: EndpointProbe): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    let dialer: ReturnType<typeof createHandshakeDialer> | undefined
    let hello: PeerHello | undefined
    let challenged = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // It never opened, or closed already.
      }
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(
      () => finish(new Error('promoted server authentication timed out')),
      PROBE_TIMEOUT_MS,
    )
    timer.unref?.()
    const socket = probe.connect({
      open: () => {
        try {
          dialer = probe.dialer()
          hello = dialer.hello()
          socket.send(JSON.stringify(hello))
        } catch (error) {
          finish(asError(error))
        }
      },
      message: (raw) => {
        if (!dialer || !hello || settled) return
        let decoded: unknown
        try {
          decoded = JSON.parse(raw)
        } catch {
          decoded = undefined
        }
        const challenge = MachineChallenge.safeParse(decoded)
        if (challenge.success) {
          if (challenged) {
            finish(new Error('unexpected machine key challenge'))
            return
          }
          challenged = true
          const first = hello
          void (async () => probe.answer(first, challenge.data))()
            .then((answer) => {
              if (!settled) socket.send(JSON.stringify(answer))
            })
            .catch((error: unknown) => finish(asError(error)))
          return
        }
        const step = dialer.receive(raw)
        if (step.action === 'established') finish()
        else if (step.action === 'protocol-error') finish(new Error(step.error))
        else if (step.action === 'rejected')
          finish(new Error(step.reply.message ?? step.reply.reason))
      },
      failed: finish,
    })
  })
}
