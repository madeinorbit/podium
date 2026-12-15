import { Geometry } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  DaemonPtyOutputMetadata,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
} from '../binary-envelope'
import { ClientMessage } from './client'
import { DaemonMessage } from './daemon'

const oversized = [
  { cols: 1001, rows: 1 },
  { cols: 1, rows: 501 },
  { cols: 100_000, rows: 1 },
  { cols: 4000, rows: 200_000 },
  { cols: Number.MAX_SAFE_INTEGER, rows: Number.MAX_SAFE_INTEGER },
]

describe('terminal geometry allocation bounds', () => {
  it.each([
    { cols: 1, rows: 1 },
    { cols: 80, rows: 24 },
    { cols: 1000, rows: 500 },
  ])('accepts a supported grid: $cols x $rows', (geometry) => {
    expect(Geometry.parse(geometry)).toEqual(geometry)
  })

  it.each(oversized)('rejects an oversized grid: $cols x $rows', (geometry) => {
    expect(() => Geometry.parse(geometry)).toThrow()
  })

  it.each(oversized)('rejects daemon reports before broadcast: $cols x $rows', (geometry) => {
    expect(
      DaemonMessage.safeParse({ type: 'geometryApplied', sessionId: 'session-1', geometry })
        .success,
    ).toBe(false)
    expect(
      DaemonMessage.safeParse({
        type: 'bind',
        sessionId: 'session-1',
        cmd: 'sh',
        cwd: '/work',
        agentKind: 'shell',
        geometry,
      }).success,
    ).toBe(false)
  })

  it.each(oversized)('rejects oversized binary pictures: $cols x $rows', (geometry) => {
    const frame = encodeBinaryEnvelope(
      { v: 1, type: 'ptyPicture', sessionId: 'session-1', reason: 'reset', ...geometry },
      new Uint8Array(),
    )
    expect(() => decodeBinaryEnvelope(frame, DaemonPtyOutputMetadata)).toThrow()
  })

  it.each(oversized)('rejects client resize requests: $cols x $rows', (geometry) => {
    expect(
      ClientMessage.safeParse({ type: 'resize', sessionId: 'session-1', ...geometry }).success,
    ).toBe(false)
  })
})
