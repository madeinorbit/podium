// workspace-scoped (POD-6959)
/**
 * COMMAND FILES (POD-8060): the `machine_command_files` table. One row per file a machine
 * command names; the bytes are one object in the workspace's file storage under `storage_key`.
 * Pure persistence: staging, removal and the daemon's reads live in
 * `modules/machine-commands/command-files.ts`.
 *
 * Every read is by key: a command's files by the primary key, "is this object still named" and
 * the orphan audit's reference read by `idx_machine_command_files_key`. The one statement that
 * reads the whole (small) table is the purge's, which drops the rows whose command has gone.
 */

import { and, eq, sql } from 'drizzle-orm'
import type { machineCommandFiles } from '../migrations/schema'
import type { StoreTables, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** One file of one command. */
export interface MachineCommandFileRow {
  readonly commandId: string
  readonly name: string
  readonly size: number
  /** Hex SHA-256 of the bytes. */
  readonly sha256: string
  readonly storageKey: string
  readonly createdAt: number
}

const P = (name: string) => sql.placeholder(name)
const f = (t: StoreTables) => t.machineCommandFiles
const commandIs = (t: StoreTables) => eq(f(t).commandId, param(f(t).commandId, 'commandId'))

const toRow = (r: typeof machineCommandFiles.$inferSelect): MachineCommandFileRow => ({
  commandId: r.commandId,
  name: r.name,
  size: Number(r.size),
  sha256: r.sha256,
  storageKey: r.storageKey,
  createdAt: Number(r.createdAt),
})

/** A creation names its files once; the same command and name again keeps the first row. */
const insertFile = prepared((db, t) =>
  db
    .insert(f(t))
    .values({
      workspaceId: WORKSPACE,
      commandId: P('commandId'),
      name: P('name'),
      size: P('size'),
      sha256: P('sha256'),
      storageKey: P('storageKey'),
      createdAt: P('now'),
    })
    .onConflictDoNothing({ target: [f(t).workspaceId, f(t).commandId, f(t).name] })
    .prepare(),
)

const fileOf = prepared((db, t) =>
  db
    .select()
    .from(f(t))
    .where(inWorkspace(f(t), commandIs(t), eq(f(t).name, param(f(t).name, 'name'))))
    .prepare(),
)

const deleteOfCommand = prepared((db, t) =>
  db
    .delete(f(t))
    .where(inWorkspace(f(t), commandIs(t)))
    .returning({ storageKey: f(t).storageKey })
    .prepare(),
)

const deleteNamed = prepared((db, t) =>
  db
    .delete(f(t))
    .where(inWorkspace(f(t), commandIs(t), eq(f(t).name, param(f(t).name, 'name'))))
    .returning({ storageKey: f(t).storageKey })
    .prepare(),
)

/** Is an object still named by a row? Through `idx_machine_command_files_key`. */
const keyNamed = prepared((db, t) =>
  db
    .select({ one: sql<number>`1` })
    .from(f(t))
    .where(inWorkspace(f(t), eq(f(t).storageKey, param(f(t).storageKey, 'storageKey'))))
    .limit(1)
    .prepare(),
)

/** The rows whose command is gone (purged): the purge's one statement over this small table. */
const deleteOrphaned = prepared((db, t) =>
  db
    .delete(f(t))
    .where(
      inWorkspace(
        f(t),
        sql`NOT EXISTS (SELECT 1 FROM ${t.machineCommands} WHERE ${
          and(
            eq(t.machineCommands.workspaceId, f(t).workspaceId),
            eq(t.machineCommands.id, f(t).commandId),
          ) ?? sql`1 = 1`
        })`,
      ),
    )
    .returning({ storageKey: f(t).storageKey })
    .prepare(),
)

export class MachineCommandFilesRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** Name a command's files, in the creating transaction. */
  async insert(
    commandId: string,
    files: readonly Omit<MachineCommandFileRow, 'commandId' | 'createdAt'>[],
    now: number,
  ): Promise<void> {
    for (const file of files) {
      await insertFile(this.db).run({
        commandId,
        name: file.name,
        size: file.size,
        sha256: file.sha256,
        storageKey: file.storageKey,
        now,
      })
    }
  }

  async get(commandId: string, name: string): Promise<MachineCommandFileRow | undefined> {
    const row = await fileOf(this.db).get({ commandId, name })
    return row ? toRow(row) : undefined
  }

  /** Delete every file row of these commands; the storage keys they named. */
  async deleteOfCommands(commandIds: readonly string[]): Promise<string[]> {
    const keys: string[] = []
    for (const commandId of new Set(commandIds)) {
      for (const row of await deleteOfCommand(this.db).all({ commandId })) {
        keys.push(row.storageKey)
      }
    }
    return keys
  }

  /** Delete these files (by command and name); the storage keys they named. */
  async deleteFiles(
    files: readonly { readonly commandId: string; readonly name: string }[],
  ): Promise<string[]> {
    const keys: string[] = []
    for (const file of files) {
      for (const row of await deleteNamed(this.db).all(file)) keys.push(row.storageKey)
    }
    return keys
  }

  /** Delete the rows whose command no longer exists; the storage keys they named. */
  async deleteOrphaned(): Promise<string[]> {
    return (await deleteOrphaned(this.db).all()).map((row) => row.storageKey)
  }

  /** Of these storage keys, the ones a row still names. */
  async keysStillNamed(keys: readonly string[]): Promise<Set<string>> {
    const named = new Set<string>()
    for (const storageKey of new Set(keys)) {
      if (await keyNamed(this.db).get({ storageKey })) named.add(storageKey)
    }
    return named
  }
}
