/**
 * ONE ENGINE'S LINK TO ITS HOST, HELD ACROSS A DROPPED CONNECTION (POD-9253).
 *
 * The engine runs under podium-host and outlives any one connection to it, so a
 * connection that drops says nothing about the engine. This link dials the host
 * again from the last byte it saw, and the family reading the engine's output
 * never notices.
 *
 * Two things make a silent repair dishonest, and both are reported as a
 * {@link EngineChannelLoss} instead: input that was on its way when the
 * connection dropped (nobody can say how much of it the engine got), and output
 * the host no longer holds. A host that cannot be reached again is the third.
 */

import type { EngineAttachment, EngineChannelLoss } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import {
  HOST_WRITE_CHUNK,
  type HostDurableAttachment,
  HostErr,
  HostError,
} from '@podium/process/durable'

const log = createLogger('daemon:engine-link')

/** The waits before each attempt to reach the host again. */
const RELINK_DELAYS_MS = [0, 250, 1000] as const
/** A link that drops again this soon after a repair is not repaired again. */
const RELINK_SETTLED_MS = 5000

export interface EngineLinkOptions {
  label: string
  session: HostDurableAttachment
  /** Where `session` started reading. */
  fromSeq: bigint | 'tail'
  reattach(fromSeq: bigint): Promise<HostDurableAttachment>
  relinkDelaysMs?: readonly number[]
}

export function linkEngine(opts: EngineLinkOptions): EngineAttachment {
  const { label } = opts
  let session = opts.session
  let state: 'up' | 'relinking' | 'lost' = 'up'
  let disposed = false
  let exited = false
  let leased = false
  let welcomed = false
  /** Where to resume when this session never delivered a byte. */
  let startSeq = opts.fromSeq === 'tail' ? undefined : opts.fromSeq
  /** Writes the host has not answered. */
  let unsettled = 0
  let relinkedAt = 0
  /** What the family asked for while the link was down, in order. */
  const waiting: { run(): void; drop(error: Error): void }[] = []
  const dataCbs = new Set<(seq: bigint, data: Buffer) => void>()
  const exitCbs = new Set<(code: number, signal: number) => void>()
  const lostCbs = new Set<(loss: EngineChannelLoss) => void>()

  const dropWaiting = (error: Error): void => {
    for (const next of waiting.splice(0)) next.drop(error)
  }

  const lose = (loss: EngineChannelLoss): void => {
    if (state === 'lost' || disposed || exited) return
    state = 'lost'
    log.warn('lost the channel to an engine', { label, ...loss })
    dropWaiting(new Error(loss.detail))
    for (const cb of [...lostCbs]) cb(loss)
  }

  const bind = (bound: HostDurableAttachment, relink: boolean): void => {
    const { connection } = bound
    connection.onData((seq, data) => {
      if (session !== bound) return
      for (const cb of [...dataCbs]) cb(seq, data)
    })
    connection.onExit((code, signal) => {
      if (session !== bound || exited) return
      exited = true
      dropWaiting(new Error('the engine exited'))
      for (const cb of [...exitCbs]) cb(code, signal)
    })
    connection.onClose(() => {
      // Before WELCOME, `ready` carries the failure; during a repair, the
      // attempt itself does.
      if (session !== bound || !welcomed || state !== 'up' || disposed || exited) return
      if (unsettled > 0) {
        lose({
          detail: 'the connection to its host dropped while input was on its way',
          inputUncertain: true,
        })
        return
      }
      if (relinkedAt > 0 && Date.now() - relinkedAt < RELINK_SETTLED_MS) {
        lose({ detail: 'the connection to its host keeps dropping', inputUncertain: false })
        return
      }
      void relinkSession()
    })
    if (!relink) return
    connection.onGap(() => {
      if (session !== bound) return
      lose({
        detail: 'part of its output was lost while the connection to its host was down',
        inputUncertain: false,
      })
    })
  }

  const relinkSession = async (): Promise<void> => {
    state = 'relinking'
    log.warn('engine connection dropped; reconnecting', { label })
    for (const delay of opts.relinkDelaysMs ?? RELINK_DELAYS_MS) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      if (disposed) return
      const from = session.connection.lastSeq ?? startSeq ?? 0n
      let next: HostDurableAttachment | undefined
      try {
        next = await opts.reattach(from)
        startSeq = from
        session = next
        bind(next, true)
        if (disposed) {
          next.dispose()
          return
        }
        const welcome = await next.ready
        if (disposed || exited || state !== 'relinking') return
        if (leased && !welcome.lease) {
          next.dispose()
          lose({ detail: 'another writer took the engine over', inputUncertain: false })
          return
        }
        if (!next.connection.isOpen) throw new Error('the connection dropped again')
      } catch (err) {
        log.warn('engine reconnect failed', { label, err })
        next?.dispose()
        continue
      }
      state = 'up'
      relinkedAt = Date.now()
      log.info('engine connection restored', { label })
      for (const queued of waiting.splice(0)) queued.run()
      return
    }
    lose({ detail: 'its host could not be reached again', inputUncertain: false })
  }

  const send = async (data: Uint8Array): Promise<number> => {
    unsettled += 1
    try {
      return await session.connection.write(data)
    } catch (err) {
      // The host refused it. Input that went out in one piece never reached the
      // engine; longer input may have, in part. An exited engine reports its
      // own end.
      if (err instanceof HostError && err.code !== HostErr.EXITED) {
        lose({ detail: err.message, inputUncertain: data.byteLength > HOST_WRITE_CHUNK })
      }
      throw err
    } finally {
      unsettled -= 1
    }
  }

  bind(session, false)
  const ready = session.ready.then((welcome) => {
    welcomed = true
    leased = welcome.lease
    startSeq ??= welcome.seqHigh
    return {
      lease: welcome.lease,
      ...(welcome.childPid !== undefined ? { childPid: welcome.childPid } : {}),
      ...(welcome.seqHigh !== undefined ? { seqHigh: welcome.seqHigh } : {}),
    }
  })

  return {
    ready,
    connection: {
      onData(cb) {
        dataCbs.add(cb)
        return () => dataCbs.delete(cb)
      },
      onExit(cb) {
        exitCbs.add(cb)
        return () => exitCbs.delete(cb)
      },
      onLost(cb) {
        lostCbs.add(cb)
        return () => lostCbs.delete(cb)
      },
      signal(signum) {
        if (state !== 'relinking' || exited) {
          session.connection.signal(signum)
          return
        }
        waiting.push({ run: () => session.connection.signal(signum), drop: () => {} })
      },
      write(data) {
        if (disposed || exited || state === 'lost') {
          return Promise.reject(new Error('the channel to the engine is gone'))
        }
        if (state === 'up') return send(data)
        return new Promise((resolve, reject) => {
          waiting.push({ run: () => void send(data).then(resolve, reject), drop: reject })
        })
      },
    },
    dispose() {
      if (disposed) return
      disposed = true
      dropWaiting(new Error('the engine attachment was released'))
      session.dispose()
    },
  }
}
