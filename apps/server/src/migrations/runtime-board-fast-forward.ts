/**
 * THE ONE-TIME RUNTIME BOARD FAST-FORWARD, AS THE BOOT LOG TELLS IT (POD-7763).
 *
 * The migration `20261204074941_runtime-board-fast-forward` moves a stuck
 * `runtime.board.v1` cursor to the workspace's newest runtime event and writes
 * a receipt in `workspace_meta`; its SQL names the guard. SQL cannot log, so the
 * runner calls {@link reportRuntimeBoardFastForward} after applying it: one line
 * per workspace whose backlog was skipped, with the id range and the count, or
 * one line saying the cursor was healthy and nothing was skipped.
 */

import type { createLogger } from '@podium/logger'
import type { SqlDatabase } from '@podium/runtime/sqlite'

export const RUNTIME_BOARD_FAST_FORWARD_MIGRATION = '20261204074941_runtime-board-fast-forward'
export const RUNTIME_BOARD_FAST_FORWARD_RECEIPT = 'data_migration:runtime-board-fast-forward-v1'

/** The receipt the migration writes, one per workspace it fast-forwarded. */
export interface RuntimeBoardFastForward {
  readonly workspaceId: string
  readonly projector: string
  readonly cursorWas: number
  readonly cursorUpdatedAt: string
  readonly fromId: number
  readonly throughId: number
  readonly skipped: number
  readonly at: string
}

export function runtimeBoardFastForwards(db: SqlDatabase): RuntimeBoardFastForward[] {
  const rows = db
    .prepare('SELECT workspace_id, value FROM workspace_meta WHERE key = ? ORDER BY workspace_id')
    .all(RUNTIME_BOARD_FAST_FORWARD_RECEIPT) as { workspace_id: string; value: string }[]
  return rows.map((row) => ({
    workspaceId: row.workspace_id,
    ...(JSON.parse(row.value) as Omit<RuntimeBoardFastForward, 'workspaceId'>),
  }))
}

export function reportRuntimeBoardFastForward(
  db: SqlDatabase,
  log: ReturnType<typeof createLogger>,
): void {
  const receipts = runtimeBoardFastForwards(db)
  if (receipts.length === 0) {
    log.info('runtime board cursor was not stuck; no runtime events skipped')
    return
  }
  for (const receipt of receipts) {
    log.warn(
      'runtime board cursor fast-forwarded past a stuck backlog; skipped events are not projected',
      { ...receipt },
    )
  }
}
