/**
 * THE GENERIC REPORT KIND OF A SAVED READING (POD-8050, acceptance 11), on a test-only topic.
 *
 * `defineSavedReadingKind` finds the report kind from the reading's declaration, saves the body
 * without its key and time, and sends a changed value to the key's watchers. It drops (saves
 * nothing, no error) a report for a session that is not starting or live; the report mechanism
 * refuses an unknown, tombstoned or other-machine session before `apply`
 * (`machine-reports.test.ts`, "refuses every session kind ... as not-yours").
 */
import { asMachineId, type SessionStatus } from '@podium/model'
import type { MachineReportKindSpec } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { MachineReportApplyContext } from '../machine-reports/registry'
import {
  defineSavedReadingKind,
  type SavedReadingDeclarations,
  type SavedReadingPorts,
} from './kind'

const TOPIC = 'test.saved'
const report: MachineReportKindSpec = {
  kind: 'testSaved',
  form: 'value',
  body: z.object({ sessionId: z.string(), observedAt: z.string(), level: z.number() }),
  maxBytes: 1024,
}
const declarations: SavedReadingDeclarations = {
  parts: new Map([[TOPIC, { topic: TOPIC, source: { report: 'testSaved' } }]]) as never,
  kinds: { testSaved: report },
}

function fixture(saved = true) {
  const saveReading = vi.fn(async () => saved)
  const changed = vi.fn(async () => {})
  const ports: SavedReadingPorts = { savedReadings: { saveReading, changed } as never }
  const ctx = (sessionStatus?: SessionStatus): MachineReportApplyContext<SavedReadingPorts> => ({
    machineId: asMachineId('m-1'),
    seq: 1,
    epoch: 1,
    now: 0,
    ports,
    later: [],
    ...(sessionStatus ? { sessionStatus } : {}),
  })
  const kind = defineSavedReadingKind<SavedReadingPorts>(TOPIC, declarations)
  return { kind, ctx, saveReading, changed }
}

const body = { sessionId: 's-1', observedAt: '2026-12-09T10:00:00.000Z', level: 3 }

describe('defineSavedReadingKind', () => {
  it('names the declared report kind and saves the value without its key and time', async () => {
    const { kind, ctx, saveReading, changed } = fixture()
    expect(kind.kind.kind).toBe('testSaved')
    expect(kind.subject).toBe('session')
    const result = await kind.apply!(body, ctx('live'))
    expect(result).toBe(true)
    expect(saveReading).toHaveBeenCalledWith(
      TOPIC,
      's-1',
      { level: 3 },
      '2026-12-09T10:00:00.000Z',
      asMachineId('m-1'),
    )
    await kind.afterCommit!(result, body, ctx('live'))
    expect(changed).toHaveBeenCalledWith(TOPIC, 's-1')
  })

  it('drops a report for a session that is not starting or live: no save, no watcher', async () => {
    for (const status of [undefined, 'hibernated', 'exited'] as const) {
      const { kind, ctx, saveReading, changed } = fixture()
      const result = await kind.apply!(body, ctx(status as SessionStatus | undefined))
      expect(result, String(status)).toBe(false)
      await kind.afterCommit!(result, body, ctx(status as SessionStatus | undefined))
      expect(saveReading).not.toHaveBeenCalled()
      expect(changed).not.toHaveBeenCalled()
    }
    const starting = fixture()
    expect(await starting.kind.apply!(body, starting.ctx('starting'))).toBe(true)
  })

  it('sends nothing when the save wrote nothing (a late or repeated value)', async () => {
    const { kind, ctx, changed } = fixture(false)
    const result = await kind.apply!(body, ctx('live'))
    expect(result).toBe(false)
    await kind.afterCommit!(result, body, ctx('live'))
    expect(changed).not.toHaveBeenCalled()
  })

  it('refuses a topic that is not a saved reading, an unknown report kind and an event kind', () => {
    expect(() => defineSavedReadingKind('test.none', declarations)).toThrow(/not a saved reading/)
    expect(() => defineSavedReadingKind(TOPIC, { parts: declarations.parts, kinds: {} })).toThrow(
      /unknown report kind/,
    )
    expect(() =>
      defineSavedReadingKind(TOPIC, {
        parts: declarations.parts,
        kinds: { testSaved: { ...report, form: 'event' } },
      }),
    ).toThrow(/not a value kind/)
  })
})
