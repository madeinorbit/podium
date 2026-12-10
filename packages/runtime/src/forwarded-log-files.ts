/**
 * WHERE A SERVER KEEPS THE LOG RECORDS OTHERS FORWARD TO IT, PER WORKSPACE (POD-8104).
 *
 * A server process appends two kinds of forwarded records under its log folder: a client app's
 * (`logs.forward`) under `clients/`, and a machine's daemon (a raised or warning daemon) under
 * `fleet/`. Both are kept per workspace, on a self-hosted server too (its one workspace):
 *
 * - `clients/<workspace>/<origin>.ndjson`
 * - `fleet/<workspace>/<machine>.ndjson`
 *
 * A machine id is proposed by the daemon at pairing and a client origin is what the client says
 * about itself, so either can be the same in two workspaces: the workspace folder keeps their
 * records apart. The server builds its file names here and the command line that reads the
 * host's files resolves them here too, so the two cannot disagree.
 *
 * Every name is built from an id through the same allowlist: no `..`, no slash, bounded length.
 */

/** A file or folder name from an id: lower case, `[a-z0-9._-]`, at most 48 characters. */
export function logFileKey(id: string): string {
  const safe = id
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 48)
  return safe.length > 0 ? safe : 'unknown'
}

/**
 * The folder of a workspace's forwarded records, under `clients/` or `fleet/`. A workspace id is
 * not lower-cased: two ids that differ only in case are two folders. Anything outside the
 * allowlist becomes `_`.
 */
export function workspaceLogFolder(workspaceId: string): string {
  const safe = workspaceId
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 96)
  return safe.length > 0 ? safe : 'unknown'
}

/** `fleet/<workspace>/<machine>.ndjson`, relative to the log folder. */
export function fleetLogFile(workspaceId: string, machineId: string): string {
  return `fleet/${workspaceLogFolder(workspaceId)}/${logFileKey(machineId)}.ndjson`
}

/** `clients/<workspace>/<origin>.ndjson`, relative to the log folder; `origin` is its file key. */
export function clientLogFile(workspaceId: string, origin: string): string {
  return `clients/${workspaceLogFolder(workspaceId)}/${origin}.ndjson`
}
