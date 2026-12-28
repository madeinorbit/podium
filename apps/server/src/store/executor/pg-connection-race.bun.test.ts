/**
 * A Postgres close can overtake a deferred write (POD-8861). Exercise the installed
 * client, including its CommonJS build, with a controlled socket and flush queue.
 * Replaying a cancelled flush models the callback already dispatched when the
 * close arrives. The real restart under write load lives in many-workspaces/load.ts.
 * A close during Prepare must also reject the reservation's queued queries (POD-8963).
 */
import { describe, expect, it } from 'bun:test'
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'

const require = createRequire(import.meta.url)
const commonJs = require(
  fileURLToPath(new URL('../cjs/src/index.js', import.meta.resolve('postgres'))),
) as typeof postgres

/** The driver takes a socket factory, which its types leave out. */
type DriverOptions = Parameters<typeof postgres>[1] & { socket(): Promise<Socket> }

const ready = Buffer.from([90, 0, 0, 0, 5, 73])
const transactionReady = Buffer.from([90, 0, 0, 0, 5, 84])
const complete = Buffer.concat([Buffer.from([67, 0, 0, 0, 13]), Buffer.from('SELECT 1\0'), ready])

async function until(test: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!test()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

for (const [build, factory] of [
  ['ES module', postgres],
  ['CommonJS', commonJs],
] as const) {
  describe(`Postgres deferred writes (${build})`, () => {
    for (const replay of ['closed', 'reconnected', 'cancelled'] as const) {
      const name = {
        closed: 'ignores a cancelled flush dispatched after the socket closes',
        reconnected: 'ignores an empty late flush on the next connection',
        cancelled: 'discards the old buffer and schedules writes on the next connection',
      }[replay]
      it(name, async () => {
        const original = globalThis.setImmediate
        const flushes: (() => void)[] = []
        const sockets: { socket: Socket; writes: Buffer[] }[] = []
        // Hold only the driver's flush, leaving its connection timers and the
        // test runner on real timers. Each timer still has a cancellable handle.
        globalThis.setImmediate = ((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
          if (callback.name !== 'nextWrite') return original(callback, ...args)
          flushes.push(() => callback(...args))
          return original(() => {})
        }) as typeof setImmediate
        const sql = factory('postgres://test:test@localhost/test', {
          max: 1,
          ssl: false,
          fetch_types: false,
          connect_timeout: 30,
          max_lifetime: 0,
          backoff: () => 0,
          socket: () => {
            const socket = new Socket()
            const writes: Buffer[] = []
            socket.write = ((chunk: Uint8Array) => {
              writes.push(Buffer.from(chunk))
              return true
            }) as Socket['write']
            sockets.push({ socket, writes })
            return Promise.resolve(socket)
          },
        } as DriverOptions)
        try {
          const interrupted = sql.unsafe('SELECT 1').execute()
          // Observe rejection before delivering close, without swallowing the assertion.
          void interrupted.catch(() => {})
          await until(() => flushes.length > 0, 'the first startup flush')
          flushes.shift()?.()
          sockets[0]?.socket.emit('data', ready)
          await until(() => flushes.length > 0, 'the query flush')
          const cancelled = flushes.shift() as () => void
          sockets[0]?.socket.emit('close', false)
          await expect(interrupted).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
          if (replay === 'closed') expect(cancelled).not.toThrow()

          const resumed = sql.unsafe('SELECT 2').execute()
          void resumed.catch(() => {})
          await until(() => sockets.length === 2, 'the new connection')
          await until(() => flushes.length > 0, 'the next startup flush')
          flushes.shift()?.()
          const next = sockets[1] as (typeof sockets)[number]
          expect(next.writes).toHaveLength(1)
          const startup = next.writes[0] as Buffer
          // A startup packet contains only its own bytes, never the lost query.
          expect(startup.readUInt32BE(0)).toBe(startup.length)
          expect(startup.includes(Buffer.from('SELECT 1'))).toBe(false)
          if (replay === 'reconnected') {
            expect(cancelled).not.toThrow()
            expect(next.writes).toHaveLength(1)
          }
          next.socket.emit('data', ready)
          await until(() => flushes.length > 0, 'the reconnected query flush')
          flushes.shift()?.()
          expect(next.writes[1]?.includes(Buffer.from('SELECT 2'))).toBe(true)
          next.socket.emit('data', complete)
          expect((await resumed).command).toBe('SELECT')
        } finally {
          globalThis.setImmediate = original
          await sql.end({ timeout: 0 })
          for (const { socket } of sockets) socket.destroy()
        }
      }, 10_000)
    }
  })

  describe(`Postgres reserved batches (${build})`, () => {
    it.each([
      'fatal',
      'socket',
    ] as const)('keeps a dying connection out of the pool after %s and an old release away from its successor', async (ending) => {
      const sockets: { socket: Socket; writes: Buffer[] }[] = []
      const sql = factory('postgres://test:test@localhost/test', {
        max: 1,
        ssl: false,
        fetch_types: false,
        connect_timeout: 30,
        max_lifetime: 0,
        backoff: () => 0,
        socket: () => {
          const socket = new Socket()
          const writes: Buffer[] = []
          socket.write = ((chunk: Uint8Array) => {
            writes.push(Buffer.from(chunk))
            return true
          }) as Socket['write']
          sockets.push({ socket, writes })
          return Promise.resolve(socket)
        },
      } as DriverOptions)
      const connect = async (index: number) => {
        await until(() => (sockets[index]?.writes.length ?? 0) > 0, 'startup')
        const peer = sockets[index] as (typeof sockets)[number]
        peer.socket.emit('data', ready)
        peer.socket.emit('drain')
        return peer
      }
      try {
        const reserving = sql.reserve()
        const peer = await connect(0)
        const first = await reserving
        const query = first.unsafe('SELECT 1').execute()
        void query.catch(() => {})
        await until(
          () => peer.writes.some((wire) => wire.includes(Buffer.from('SELECT 1'))),
          'query',
        )
        // A fatal response or socket error arrives before close. The caller's finally
        // releases in that gap, but this connection cannot serve another lease.
        if (ending === 'fatal') {
          const body = Buffer.from('SFATAL\0VFATAL\0C57P01\0Mterminating connection\0\0')
          const header = Buffer.alloc(5)
          header[0] = 69
          header.writeUInt32BE(body.length + 4, 1)
          peer.socket.emit('data', Buffer.concat([header, body]))
        } else {
          peer.socket.emit(
            'error',
            Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
          )
        }
        await expect(query).rejects.toMatchObject({
          code: ending === 'fatal' ? '57P01' : 'ECONNRESET',
        })
        first.release()
        let nextGranted = false
        const nextReservation = sql.reserve().then((reserved) => {
          nextGranted = true
          return reserved
        })
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(nextGranted).toBe(false)
        peer.socket.emit('close', ending === 'socket')
        await connect(1)
        const second = await nextReservation
        // A late close of the old lease must not return the successor's connection.
        first.release()
        let thirdGranted = false
        const thirdReservation = sql.reserve().then((reserved) => {
          thirdGranted = true
          return reserved
        })
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(thirdGranted).toBe(false)
        second.release()
        const third = await thirdReservation
        third.release()
      } finally {
        await sql.end({ timeout: 0 })
        for (const { socket } of sockets) socket.destroy()
      }
    }, 10_000)

    for (const kind of ['reserve', 'begin'] as const) {
      it(`rejects every queued query when a ${kind} connection closes during Prepare`, async () => {
        const sockets: { socket: Socket; writes: Buffer[] }[] = []
        const sql = factory('postgres://test:test@localhost/test', {
          max: 1,
          ssl: false,
          fetch_types: false,
          connect_timeout: 30,
          max_lifetime: 0,
          backoff: () => 0,
          socket: () => {
            const socket = new Socket()
            const writes: Buffer[] = []
            socket.write = ((chunk: Uint8Array) => {
              writes.push(Buffer.from(chunk))
              return true
            }) as Socket['write']
            sockets.push({ socket, writes })
            return Promise.resolve(socket)
          },
        } as DriverOptions)
        let settled = 0
        let batch: Promise<PromiseSettledResult<unknown>[]> | undefined
        const run = async (reserved: Pick<typeof sql, 'unsafe'>) => {
          batch = Promise.allSettled(
            [1, 2, 3].map((value) =>
              reserved
                .unsafe(`SELECT $1::int AS value_${value}`, [value], { prepare: true })
                .execute()
                .finally(() => {
                  settled += 1
                }),
            ),
          )
          return await batch
        }
        try {
          const interrupted = kind === 'reserve' ? sql.reserve().then(run) : sql.begin(run)
          void interrupted.catch(() => {})
          await until(() => (sockets[0]?.writes.length ?? 0) > 0, 'the startup flush')
          const first = sockets[0] as (typeof sockets)[number]
          first.socket.emit('data', ready)
          if (kind === 'reserve') first.socket.emit('drain')
          if (kind === 'begin') {
            await until(
              () => first.writes.some((wire) => wire.includes(Buffer.from('begin '))),
              'BEGIN',
            )
            first.socket.emit(
              'data',
              Buffer.concat([
                Buffer.from([67, 0, 0, 0, 10]),
                Buffer.from('BEGIN\0'),
                transactionReady,
              ]),
            )
          }
          await until(
            () => first.writes.some((wire) => wire.includes(Buffer.from('value_1'))),
            'Prepare',
          )
          expect(first.writes.some((wire) => wire.includes(Buffer.from('value_2')))).toBe(false)
          first.socket.emit('close', false)
          await until(() => settled === 3, 'all three reserved queries to reject')
          expect(await batch).toEqual(
            [1, 2, 3].map(() => ({
              status: 'rejected',
              reason: expect.objectContaining({ code: 'CONNECTION_CLOSED' }),
            })),
          )
          if (kind === 'begin')
            await expect(interrupted).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
          else await interrupted
        } finally {
          await sql.end({ timeout: 0 })
          for (const { socket } of sockets) socket.destroy()
        }
      }, 10_000)
    }
  })
}
