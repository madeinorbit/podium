import type { LedgerWriter } from '@podium/sync'
import { changeLogCommitOpen } from './commit-open'

export type ChangeLogCommit = <T>(write: () => Promise<T>) => Promise<T>

/** The hook over a Ledger writer. */
export function changeLogCommit(ledger: Pick<LedgerWriter, 'commit'>): ChangeLogCommit {
  return async (write) =>
    changeLogCommitOpen()
      ? await write()
      : (await ledger.commit({ write: async () => await write() })).result
}

/** Run `write` through `hook` when one is installed. */
export async function throughChangeLog<T>(
  hook: ChangeLogCommit | undefined,
  write: () => Promise<T>,
): Promise<T> {
  return hook === undefined ? await write() : await hook(write)
}

/**
 * Run a repository write in one transaction: the hook's commit when one is
 * installed (its span is the transaction, so the commit starts before any
 * row is written and needs no capture mark), else the repository's own.
 */
export async function inChangeLogTransaction<T>(
  hook: ChangeLogCommit | undefined,
  transaction: <R>(fn: () => Promise<R>) => Promise<R>,
  write: () => Promise<T>,
): Promise<T> {
  return hook === undefined ? await transaction(write) : await hook(write)
}
