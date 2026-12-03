/**
 * THE NAMED COLUMNS OF THE CHANGE CAPTURE (POD-7844; POD-7833 design D5).
 *
 * A reaction may say it cares only when certain columns of a source changed
 * (`on.sources[].columns`). For each (kind, source) the union of the columns any reaction
 * names is kept here, and both capture generators read it: the SQLite update trigger of such
 * a source (`capture-triggers.ts`) and the Postgres capture form of a write on it
 * (`capture-pg.ts`) also write `sync_capture.changed`, the named columns whose value changed,
 * each followed by a comma (`a,b,`; empty when none did). They compare as the capture's own
 * changed flags already do, so it costs no statement. A source no reaction names columns on
 * generates exactly the SQL it did before, and its `changed` stays NULL.
 *
 * The reaction registry fills it at definition (`modules/reactions/define.ts`), at module load,
 * so the columns are known before a store opens: the SQLite triggers are created from them at
 * every start (`installChangeCapture`), and a Postgres write renders its capture form when it
 * is built. Every process of one build declares the same reactions, so the triggers one of
 * them installs serve all. A `changed` the capture did not write (NULL on an update) reads as
 * "unknown", and a column filter then matches: at least once, never lost.
 */

import type { MetadataEntityKind } from '@podium/protocol'

/** The columns reactions name, per kind and source index of the kind's declaration. */
export interface CaptureColumns {
  /** The SQL names of the named columns of `kind`'s source `source`, sorted; none: undefined. */
  named(kind: MetadataEntityKind, source: number): readonly string[] | undefined
}

/** What {@link NamedCaptureColumns.snapshot} returns and `restore` takes back. */
export type CaptureColumnsSnapshot = ReadonlyMap<string, readonly string[]>

const keyOf = (kind: MetadataEntityKind, source: number): string => `${kind}\u0000${source}`

/** A set of named columns that grows as reactions are defined. */
export class NamedCaptureColumns implements CaptureColumns {
  private byKey = new Map<string, readonly string[]>()

  named(kind: MetadataEntityKind, source: number): readonly string[] | undefined {
    return this.byKey.get(keyOf(kind, source))
  }

  /** Add `columns` to the named columns of `kind`'s source `source`. */
  add(kind: MetadataEntityKind, source: number, columns: Iterable<string>): void {
    const key = keyOf(kind, source)
    const all = new Set(this.byKey.get(key) ?? [])
    for (const column of columns) {
      if (column.includes(',') || column.includes("'")) {
        throw new Error(`capture: column '${column}' cannot be a named column`)
      }
      all.add(column)
    }
    if (all.size > 0) this.byKey.set(key, [...all].sort())
  }

  /** The current entries, for a test that puts them back afterwards. */
  snapshot(): CaptureColumnsSnapshot {
    return new Map(this.byKey)
  }

  restore(snapshot: CaptureColumnsSnapshot): void {
    this.byKey = new Map(snapshot)
  }
}

/** The server's named columns: every reaction of every registry defined in this process. */
export const CAPTURE_COLUMNS = new NamedCaptureColumns()

/** No named columns: the capture as it was before reactions could name any. */
export const NO_CAPTURE_COLUMNS: CaptureColumns = { named: () => undefined }
