/**
 * The guard on POD-3254's column modes, epic POD-3221 step [0.12].
 *
 * The epic set `mode: 'boolean'` on every 0/1 integer column ONCE, here, so that
 * no repository conversion has to touch `schema.ts`. `mode` is type-level and the
 * drizzle snapshot does not record it, so the edit emitted no migration — the
 * full DDL `drizzle-kit generate` produces is byte-identical across the change.
 *
 * THE PART THAT IS NOT FREE, and the reason this file exists: a DEFAULT is
 * recorded. Writing the natural `.default(false)` beside the new mode makes
 * drizzle-kit emit `DEFAULT false` where every migration in the chain wrote
 * `DEFAULT 0`, which is a schema diff and, on SQLite, a table rebuild for no
 * behaviour change at all. So the defaults stay SQL literals. That is invisible
 * in review — `.default(false)` reads as the tidier line — and nothing else in
 * the tree would fail, because `drizzle-kit generate` refuses to run at all while
 * the chain carries the pre-existing non-commutative conflict (POD-3314's
 * sibling, filed outside this epic). Hence a unit assertion on the mechanism: the
 * default must keep the literal spelling of its migration.
 *
 * The column SET is written down rather than derived from the source, because
 * deriving it is the very judgement the issue made: `sessions.ref_draft` is an
 * integer column that looks like a flag and is a number, and a heuristic that
 * reads names would have converted it. The set was derived once, from the store's
 * own read and write idioms (`r.x === 1`, `Boolean(r.x)`, `x ? 1 : 0`), and this
 * is that answer pinned so a later edit has to argue with it.
 */

import { is } from 'drizzle-orm'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import * as schema from './schema'

/** The 0/1 integer columns, `<table>.<column>`. */
const BOOLEAN_COLUMNS = [
  'agent_branches.ask_again',
  'assistant_connections.alerts_on',
  'assistant_connections.all_tasks',
  'automations.enabled',
  // Blob deletion can name a directory prefix (POD-8454).
  'blob_deletions.is_prefix',
  // A checkout's flags and a lost checkout's kind (POD-6644).
  'checkout_lost.root',
  'checkouts.locked',
  'checkouts.prunable',
  'cloud_machines.delete_unsaved',
  'cloud_machines.work_saved',
  // A saved credential sign-in tracks renewal and creation of its login home.
  'credential_sign_in_attempts.home_created',
  'credential_sign_in_attempts.renews',
  'effects.cancel_requested',
  // The effect's scope was confirmed by its target (10a3446426).
  'effects.scope_confirmed',
  'grants.custody',
  // The identity tables come from the shared identity package (POD-6744).
  'identity_session.fixed_expiry',
  'identity_user.email_verified',
  'issue_panel_todos.done',
  'issues.archived',
  'issues.draft',
  'issues.needs_human',
  // A cancel request on a handed-over machine command (POD-7688), the twin of
  // effects.cancel_requested: written `true`, matched `= true`.
  'machine_commands.cancel_requested',
  'machine_commands.files_closed',
  'machines.podium_managed',
  // Person memory (POD-7745): who said a fact, a pinned fact, and evidence the person gave.
  'memory_fact_evidence.said_by_person',
  'memory_facts.pinned',
  'memory_facts.said_by_person',
  'messages.expects_response',
  'quota_windows.partial',
  'sandbox_saves.present',
  // The saved terminal activity: active and busy (POD-7679, POD-8050).
  'session_activity.active',
  'session_activity.busy',
  // The stored agent state came from a live report, not replayed history (POD-7757).
  // Whether the agent's error can be retried (POD-9451).
  'session_agent_state.error_retryable',
  'sessions.agent_state_live',
  'sessions.archived',
  // The materialized asking flag is maintained by the offer/checkpoint triggers.
  'sessions.asks_user',
  // A session marked as the Concertmaster's own (POD-6951, a1277c5057).
  'sessions.concertmaster',
  'sessions.desired_force',
  // The session has stored conversation items (POD-9053).
  'sessions.has_transcript',
  // The last start's run command carried a prompt (POD-9451).
  'sessions.starts_with_prompt',
  // The server's lock against the prompt-title fallback (POD-7671).
  'sessions.title_locked',
  'subscriptions.deliver_notify',
  'subscriptions.deliver_nudge',
  'subscriptions.enabled',
].sort()

interface DeclaredColumn {
  readonly key: string
  readonly columnType: string
  readonly hasDefault: boolean
  readonly defaultValue: unknown
}

function declaredColumns(): DeclaredColumn[] {
  const found: DeclaredColumn[] = []
  for (const value of Object.values(schema)) {
    if (!is(value, SQLiteTable)) continue
    const config = getTableConfig(value)
    for (const column of config.columns) {
      const raw = column as unknown as {
        columnType: string
        hasDefault: boolean
        default: unknown
      }
      found.push({
        key: `${config.name}.${column.name}`,
        columnType: raw.columnType,
        hasDefault: raw.hasDefault,
        defaultValue: raw.default,
      })
    }
  }
  return found
}

describe('the schema column modes', () => {
  it('carries boolean mode on exactly the 0/1 integer columns', () => {
    const declared = declaredColumns()
      .filter((column) => column.columnType === 'SQLiteBoolean')
      .map((column) => column.key)
      .sort()
    expect(declared).toEqual(BOOLEAN_COLUMNS)
  })

  it('keeps the boolean defaults written by the migrations', () => {
    // Only the agent-branches and sandbox-saves migrations wrote DEFAULT true/false.
    // Converting these to 1/0 would cause the same rebuild as changing 0 to false.
    const booleans = declaredColumns()
      .filter((column) => column.columnType === 'SQLiteBoolean' && column.hasDefault)
      .filter((column) => typeof column.defaultValue === 'boolean')
      .map((column) => [column.key, column.defaultValue])
    expect(Object.fromEntries(booleans)).toEqual({
      'agent_branches.ask_again': false,
      'cloud_machines.delete_unsaved': false,
      'cloud_machines.work_saved': false,
      'sandbox_saves.present': true,
    })
  })
})
