/**
 * Session satellites with writes outside the session persist funnel (POD-6789).
 * Each hook runs the SOURCE write as a change-log commit: the database
 * captures the rows it changed, and the commit drains that capture in the
 * same transaction, so the session records those rows reach are appended with
 * it (POD-6920). Runtime events and offers already run in the persist funnel;
 * draft documents run in their own commit. A fence that binds an observer lease
 * (POD-7757) is one of these writes, and so is the transcript flag a session's first stored
 * item sets, whoever stores it (the copy of older items is a job, POD-9189), and a chat's history
 * state when the job that fills it from the raw copy is done with it (POD-9204).
 */

import type { LedgerWriter } from '@podium/sync'
import type { SessionStore } from '../store'
import { changeLogCommit } from '../store/change-log-commit'

export function installSessionSourceWrites(
  store: SessionStore,
  writer: Pick<LedgerWriter, 'commit'>,
): void {
  // Joins a change-log commit already running (POD-6920).
  const commit = changeLogCommit(writer)
  store.sync.sessionRecordWrite = commit
  store.repos.sessionRecordWrite = commit
  store.conversations.registry.sessionRecordWrite = commit
  store.observationCheckpoints.sessionRecordWrite = commit
  store.chatItems.sessionRecordWrite = commit
  store.chatHistory.sessionRecordWrite = commit
  store.issues.setSessionRefWrite(commit)
}
