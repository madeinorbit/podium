import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { configureLevelsFromEnv } from '../level-control'
import { createLogger, resetLogging } from '../logger'
import type { LogRecord } from '../record'
import { addSink } from '../sinks'
import {
  bindLogContext,
  currentLogContext,
  runOutsideLogContext,
  runWithLogContext,
} from './context'

function collector(): LogRecord[] {
  const seen: LogRecord[] = []
  addSink({ name: 'collector', write: (record) => seen.push(record) })
  return seen
}

const log = createLogger('server:test')
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1))

beforeEach(() => {
  resetLogging()
  configureLevelsFromEnv({})
})
afterEach(() => resetLogging())

describe('runWithLogContext (POD-8104)', () => {
  it('names the context on records written in it, across timers and awaits, and not outside', async () => {
    const seen = collector()
    const done = runWithLogContext({ workspaceId: 'ws_a' }, async () => {
      log.warn('sync')
      await tick()
      log.warn('after await')
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          log.warn('in a timer')
          resolve()
        }, 1),
      )
    })
    log.warn('outside')
    await done
    expect(seen.map((record) => [record.msg, record.workspaceId])).toEqual([
      ['sync', 'ws_a'],
      ['outside', undefined],
      ['after await', 'ws_a'],
      ['in a timer', 'ws_a'],
    ])
  })

  it('keeps two interleaved contexts apart', async () => {
    const seen = collector()
    const serve = (id: string) =>
      runWithLogContext({ workspaceId: id }, async () => {
        for (let i = 0; i < 3; i++) {
          await tick()
          log.warn(`step ${i}`, { serving: id })
        }
      })
    await Promise.all([serve('ws_a'), serve('ws_b')])
    expect(seen).toHaveLength(6)
    for (const record of seen) expect(record.workspaceId).toBe(record.serving)
  })

  it("keeps the call's own workspaceId inside another workspace's context", () => {
    const seen = collector()
    runWithLogContext({ workspaceId: 'ws_a' }, () => log.warn('about b', { workspaceId: 'ws_b' }))
    expect(seen[0]?.workspaceId).toBe('ws_b')
  })

  it('merges an inner context over the outer one', () => {
    const seen = collector()
    runWithLogContext({ workspaceId: 'ws_a', entry: 'request' }, () =>
      runWithLogContext({ workspaceId: 'ws_b' }, () => log.warn('inner')),
    )
    expect(seen[0]).toMatchObject({ workspaceId: 'ws_b', entry: 'request' })
  })
})

describe('runOutsideLogContext', () => {
  it('starts a timer that names no workspace, even when started inside one', async () => {
    const seen = collector()
    let fire: () => void = () => undefined
    const fired = new Promise<void>((resolve) => {
      fire = resolve
    })
    runWithLogContext({ workspaceId: 'ws_a' }, () => {
      runOutsideLogContext(() =>
        setTimeout(() => {
          log.warn('process timer')
          fire()
        }, 1),
      )
      expect(currentLogContext()).toEqual({ workspaceId: 'ws_a' })
    })
    await fired
    expect(seen[0]?.msg).toBe('process timer')
    expect(seen[0]?.workspaceId).toBeUndefined()
  })
})

describe('bindLogContext', () => {
  it('runs a callback in the context it was bound in, whoever calls it', () => {
    const seen = collector()
    const listeners: (() => void)[] = []
    runWithLogContext({ workspaceId: 'ws_a' }, () =>
      listeners.push(bindLogContext(() => log.warn('a listener'))),
    )
    listeners.push(bindLogContext(() => log.warn('a process listener')))
    // The emitter calls back from another workspace's context.
    runWithLogContext({ workspaceId: 'ws_b' }, () => {
      for (const listener of listeners) listener()
    })
    expect(seen.map((record) => [record.msg, record.workspaceId])).toEqual([
      ['a listener', 'ws_a'],
      ['a process listener', undefined],
    ])
  })
})
