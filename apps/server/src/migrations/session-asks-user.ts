/**
 * The asks_user derivation and the SQLite triggers that maintain it (POD-7123).
 *
 * The shipping SQLite schema is frozen in 20261117220206_session-asks-user, its
 * workspace rebuild, 20261118101338_workspace-keys, and the agent-state rewrite
 * 20261202022625_session-asks-user-row-only (POD-7682: the session row holds the one agent state the
 * daemon reported, so no checkpoint overrides it), and the saved-readings migration (POD-8050: an
 * offer is hidden by `offers.input_seen_at`, not by the session's last input, which left the
 * session row), and the final values' migration (POD-9451: the agent asks through the final state of
 * a stopped session, not through the state the row held while it ran). This declaration renders that
 * complete view and trigger set; the census compares it with the installed schema.
 * Postgres uses the same inputs and expression in captureWrite, without triggers.
 */
import { type RuleSqlDialect, SQLITE_RULE_SQL } from '@podium/sync/collections'
import { type SQL, sql } from 'drizzle-orm'

export const ASKING_INPUTS = [
  {
    table: 'sessions',
    trigger: 'sessions',
    sessionKey: 'id',
    columns: ['final_state_json', 'archived', 'deleted_at'],
    delete: false,
  },
  {
    table: 'offers',
    trigger: 'offers',
    sessionKey: 'session_id',
    columns: ['session_id', 'created_at', 'input_seen_at'],
    delete: true,
  },
] as const

/** Whether the SQLite trigger for this operation can fire. */
export function askingNeeded(
  table: string,
  op: 'i' | 'u' | 'd',
  setColumns?: readonly string[],
): boolean {
  const input = ASKING_INPUTS.find((input) => input.table === table)
  if (input === undefined) return false
  if (op === 'd') return input.delete
  return (
    op === 'i' ||
    setColumns === undefined ||
    setColumns.some((column) => (input.columns as readonly string[]).includes(column))
  )
}

const q = (name: string) => `"${name}"`

/** Pure SQL renderers; neither executes the expression it names. */
export type AskingRowRef = (column: string) => string
export type AskingRelation = (table: string) => string
export const askingRef =
  (alias: string): AskingRowRef =>
  (column) =>
    `${alias}.${q(column)}`

/**
 * The migration's view, over a session relation and its offers.
 * On Postgres a written satellite is its post-write image (RETURNING overlaid on the
 * statement snapshot), and a session write supplies its proposed column values.
 * The final state is the row's own when it is a JSON object (SQL NULL, JSON null and
 * scalars read as none). An empty offer timestamp is never an offer in the published
 * record.
 */
export function askingSelect(
  d: RuleSqlDialect,
  from: SQL,
  row: AskingRowRef = askingRef('r'),
  relation: AskingRelation = q,
): SQL {
  const same = (alias: string) =>
    `${alias}.workspace_id = ${row('workspace_id')} AND ${alias}.session_id = ${row('id')}`
  const state = d.jsonTextPath('final_state', ['state'])
  return sql`${sql.raw(`SELECT workspace_id, session_id,
    CASE WHEN deleted_at IS NULL AND archived = ${d.bool(false)} AND (
      offered OR ${state} IN ('blocked', 'error')
    ) THEN ${d.bool(true)} ELSE ${d.bool(false)} END AS asks
    FROM (
      SELECT ${row('workspace_id')}, ${row('id')} AS session_id, ${row('deleted_at')}, ${row('archived')},
        EXISTS (SELECT 1 FROM ${relation('offers')} AS o
          WHERE ${same('o')} AND o.created_at <> ${d.timestampFloor}
            AND o.input_seen_at IS NULL) AS offered,
        ${d.jsonObject(row('final_state_json'))} AS final_state
      FROM `)}${from}${sql.raw(d.name === 'pg' ? ') AS __asks_state' : ')')}`
}

/** The whole SQLite schema, for a strict comparison with the shipping migrations. */
export function sqliteAskingSchema(render: (query: SQL) => string): ReadonlyMap<string, string> {
  const view = render(askingSelect(SQLITE_RULE_SQL, sql.raw('sessions AS r')))
  const out = new Map<string, string>([
    ['session_asks_user', `CREATE VIEW session_asks_user AS ${view}`],
  ])
  const value = `(SELECT v.asks FROM session_asks_user AS v WHERE v.workspace_id = sessions.workspace_id AND v.session_id = sessions.id)`
  for (const input of ASKING_INPUTS) {
    for (const op of ['i', 'u', ...(input.delete ? (['d'] as const) : [])] as const) {
      const name = `asks_user__${input.trigger}__${op}`
      const verb =
        op === 'i'
          ? 'INSERT'
          : op === 'd'
            ? 'DELETE'
            : `UPDATE OF ${input.columns.map(q).join(', ')}`
      const side = op === 'd' ? 'OLD' : 'NEW'
      const target = (side: string) =>
        `sessions.workspace_id = ${side}.workspace_id AND sessions.id = ${side}.${input.sessionKey}`
      const where =
        op === 'u' && input.table !== 'sessions'
          ? `((${target('OLD')}) OR (${target('NEW')}))`
          : target(side)
      const when =
        op === 'u'
          ? ` WHEN ${input.columns.map((column) => `OLD.${q(column)} IS NOT NEW.${q(column)}`).join(' OR ')}`
          : ''
      out.set(
        name,
        `CREATE TRIGGER ${q(name)} AFTER ${verb} ON ${q(input.table)} FOR EACH ROW${when}
          BEGIN UPDATE sessions SET asks_user = ${value}
            WHERE ${where} AND sessions.asks_user IS NOT ${value}; END`,
      )
    }
  }
  return out
}
