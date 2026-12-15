/**
 * THE GENERIC REPORT KIND OF A SAVED READING (POD-8050, finding F7 of POD-8053).
 *
 * `defineSavedReadingKind(topic)` builds the machine report kind of a saved reading from its
 * declaration: the report kind is the reading's `source.report`, `apply` saves the body (minus
 * `sessionId` and `observedAt`) with {@link SavedReadings.saveReading}, and `afterCommit` sends a
 * changed value to the key's watchers.
 *
 * It DROPS a report (no row, no error, confirmed as saved) when its record does not exist, is
 * tombstoned, or belongs to another machine than the reporter: the report mechanism refuses
 * those `not-yours` before `apply` (`machine-reports/service.ts`), so `apply` checks only what is
 * left: a session that is not `starting` or `live`, whose status the batch read with ownership.
 *
 * A reading that needs its own merge or more duties writes the long form instead, with the same
 * drops (`session.activity`: `reportActivity` in `sessions/daemon-lifecycle.ts`).
 */
import { SAVED_LIVE_PARTS, type SavedLivePart, type SavedLiveTopic } from '@podium/model'
import { MACHINE_REPORT_KINDS, type MachineReportKindSpec } from '@podium/protocol/daemon'
import { defineReportKind, type ReportKindDefinition } from '../machine-reports/registry'
import type { SavedReadings } from './saved-readings'

/** The ports a saved reading's kind applies through. */
export interface SavedReadingPorts {
  readonly savedReadings: Pick<SavedReadings, 'saveReading' | 'changed'>
}

/** Where `defineSavedReadingKind` finds a topic's declaration and its report kind; tests pass their own. */
export interface SavedReadingDeclarations {
  readonly parts: ReadonlyMap<string, Pick<SavedLivePart, 'topic' | 'source'>>
  readonly kinds: Readonly<Record<string, MachineReportKindSpec>>
}

const DECLARED: SavedReadingDeclarations = {
  parts: SAVED_LIVE_PARTS,
  kinds: MACHINE_REPORT_KINDS as unknown as Readonly<Record<string, MachineReportKindSpec>>,
}

/** The report kind of the saved reading `topic`, from its declaration. */
export function defineSavedReadingKind<Ports extends SavedReadingPorts>(
  topic: SavedLiveTopic | (string & {}),
  declarations: SavedReadingDeclarations = DECLARED,
): ReportKindDefinition<MachineReportKindSpec, Ports, boolean> {
  const part = declarations.parts.get(topic)
  if (!part) throw new Error(`'${topic}' is not a saved reading`)
  const kind = declarations.kinds[part.source.report]
  if (!kind)
    throw new Error(
      `the saved reading '${topic}' names an unknown report kind '${part.source.report}'`,
    )
  if (kind.form !== 'value')
    throw new Error(`the source of the saved reading '${topic}' is not a value kind`)
  return defineReportKind<MachineReportKindSpec, Ports, boolean>({
    kind,
    subject: 'session',
    key: (body) => (body as { sessionId: string }).sessionId,
    apply: async (body, ctx) => {
      const status = ctx.sessionStatus
      if (status !== 'starting' && status !== 'live') return false
      const { sessionId, observedAt, ...value } = body as {
        sessionId: string
        observedAt: string
      } & Record<string, unknown>
      return await ctx.ports.savedReadings.saveReading(
        topic as SavedLiveTopic,
        sessionId,
        value as never,
        observedAt,
        ctx.machineId,
      )
    },
    afterCommit: async (changed, body, ctx) => {
      if (!changed) return
      await ctx.ports.savedReadings.changed(
        topic as SavedLiveTopic,
        (body as { sessionId: string }).sessionId,
      )
    },
  })
}
