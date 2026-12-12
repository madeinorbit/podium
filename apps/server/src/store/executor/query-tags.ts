/**
 * WHICH PROCESS ROLE AND ROUTE A DATABASE STATEMENT IS FOR (POD-8545).
 *
 * The database console (PlanetScale Insights, `pg_stat_activity`) groups load by statement
 * text. With `PODIUM_DATABASE_QUERY_TAGS=1` the Postgres driver (pg-driver.ts) appends a
 * SQLCommenter comment to every statement it sends for a caller, before any trailing
 * semicolon:
 *
 *   SELECT … WHERE id = $1 /*role='api',route='trpc.issues.list'*\/
 *
 * - `role`: the part of the process the work belongs to: `api` (an HTTP request), `machine`
 *   (a socket of the machine role), `worker` (a job run) or `sync` (the Sync process). Entered
 *   with {@link runWithQueryRoute}; outside every entry the process's own role list, joined
 *   with `+` (`api+machine+worker` on a self-hosted server), set once at start by
 *   {@link setProcessQueryRole}.
 * - `route`: what is being served: `trpc.<procedure>`, `http <entry path>`, `socket <path>`,
 *   `job.<kind>`. Bounded by the code, never by data: no id, name or slug.
 *
 * THE WORKSPACE IS NOT IN THE TEXT. postgres.js prepares one statement per distinct text per
 * connection and keeps it for the connection's life, so a workspace id in the text multiplies
 * the prepared statements of every connection by the workspaces it serves: 4.6 times on a
 * machine connection with 50 workspaces, and 16 % on its p95 (POD-8545; the table is in
 * docs/agents/server-data.md, "Statement tags"). So each transaction names its workspace in
 * `application_name` instead ({@link SET_APPLICATION_NAME}).
 * `PODIUM_DATABASE_QUERY_TAGS=text-workspace` puts it in the text, for a re-measurement only.
 *
 * The values are escaped as the SQLCommenter specification says: URL-encoded, a `'` escaped
 * with a backslash, and the pairs sorted by key. A URL-encoded value cannot contain `*\/`, so
 * no value can end the comment. SQLite never tags: the bun driver does not read this module.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { EnvSource } from '@podium/runtime/config'

/** The setting: unset or `0` tags nothing; `1` tags role and route. */
export const QUERY_TAGS_ENV = 'PODIUM_DATABASE_QUERY_TAGS'

/**
 * How the Postgres driver tags its statements.
 *
 * - `off`: nothing (the default; self-hosted).
 * - `role-route`: role and route in the text, the workspace in `application_name` per
 *   transaction (`PODIUM_DATABASE_QUERY_TAGS=1`; hosted sets it).
 * - `text-workspace`: role, route and workspace in the text. Rejected by the measurement;
 *   kept so the measurement can be repeated.
 */
export type QueryTagMode = 'off' | 'role-route' | 'text-workspace'

/** The mode `env` names. An unknown value throws: a typo must not silently tag nothing. */
export function queryTagModeFrom(env: EnvSource = process.env): QueryTagMode {
  const raw = env[QUERY_TAGS_ENV]?.trim()
  if (raw === undefined || raw === '' || raw === '0') return 'off'
  if (raw === '1') return 'role-route'
  if (raw === 'text-workspace') return 'text-workspace'
  throw new Error(`${QUERY_TAGS_ENV} must be 0, 1 or text-workspace; got '${raw}'`)
}

/** The role and route a call is serving. */
export interface QueryRoute {
  readonly role: string
  readonly route: string
}

const storage = new AsyncLocalStorage<QueryRoute>()
let processRole = 'server'

/** Set once at start: the role a statement names outside every entry. */
export function setProcessQueryRole(roles: Iterable<string>): void {
  const names = [...roles].sort()
  processRole = names.length === 0 ? 'server' : names.join('+')
}

/** Run `fn` as work of `route` in `role`: its statements, and those of what it starts, name them. */
export function runWithQueryRoute<T>(role: string, route: string, fn: () => T): T {
  return storage.run({ role, route }, fn)
}

/** Run `fn` with the route changed and the role kept (a tRPC procedure inside an HTTP request). */
export function runWithQueryRouteNamed<T>(route: string, fn: () => T): T {
  return storage.run({ role: storage.getStore()?.role ?? processRole, route }, fn)
}

/** The role and route of the current call; the process's role and `-` outside every entry. */
export function currentQueryRoute(): QueryRoute {
  return storage.getStore() ?? { role: processRole, route: '-' }
}

/** One value or key as SQLCommenter serializes it: URL-encoded, `'` escaped. */
function serialize(value: string): string {
  return encodeURIComponent(value).replaceAll("'", "\\'")
}

/** The SQLCommenter comment of `tags`: pairs sorted by key, `key='value'`, comma-joined. */
export function sqlCommenterComment(tags: Readonly<Record<string, string>>): string {
  const pairs = Object.keys(tags)
    .sort()
    .map((key) => `${serialize(key)}='${serialize(tags[key] as string)}'`)
  return `/*${pairs.join(',')}*/`
}

/**
 * `sql` with `comment` appended, before a trailing semicolon (PlanetScale reads a comment
 * only there). Trailing whitespace is dropped. A statement that already carries a comment is
 * left as it is, as the specification says.
 */
export function withSqlComment(sql: string, comment: string): string {
  if (sql.includes('/*')) return sql
  const trimmed = sql.trimEnd()
  if (trimmed.endsWith(';')) return `${trimmed.slice(0, -1).trimEnd()} ${comment};`
  return `${trimmed} ${comment}`
}

/** The comment for the current call, with `workspace` when it goes in the text. */
export function currentQueryComment(workspace: string | undefined): string {
  const { role, route } = currentQueryRoute()
  return sqlCommenterComment(workspace === undefined ? { role, route } : { role, route, workspace })
}

/**
 * The statement that names a transaction's workspace: `SET LOCAL application_name`, as a
 * parameterised `set_config`, so it is one prepared statement on a connection whatever the
 * workspace (a SET takes no parameter, and its text would be one statement per workspace).
 * It ends with the transaction, so a pooled connection carries no workspace to the next one.
 */
export const SET_APPLICATION_NAME = "SELECT set_config('application_name', $1, true)"

/** The `application_name` of a workspace's transaction: `podium:<id>`, at most 63 bytes. */
export function workspaceApplicationName(workspaceId: string): string {
  return `podium:${workspaceId}`.slice(0, 63)
}
