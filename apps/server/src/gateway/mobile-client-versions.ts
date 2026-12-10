/** Server-side release evidence. Self-reported versions never authorize a client. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { WorkspaceId } from '@podium/model'
import type { ClientLogOrigin } from '@podium/protocol'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { runOutsideLogContext } from '../workspace-log-context'

const DAY = 86_400_000
export const MOBILE_OBSERVATION_MAX_GAP_MS = 120_000
export interface MobileVersionObservation {
  appVersion: string
  firstSeenAt: number
  lastSeenAt: number
  connections: number
  connected: number
}
export interface MobileVersionHistory {
  observedSince: number
  updatedAt: number
  versions: MobileVersionObservation[]
}

export interface MobileVersionFile {
  schema: 2
  workspaces: (MobileVersionHistory & { workspaceId: string })[]
}

function validHistory(value: MobileVersionHistory): boolean {
  return (
    Number.isFinite(value.observedSince) &&
    Number.isFinite(value.updatedAt) &&
    Array.isArray(value.versions) &&
    value.versions.length <= 256 &&
    value.versions.every(
      (row) =>
        typeof row.appVersion === 'string' &&
        Number.isFinite(row.firstSeenAt) &&
        Number.isFinite(row.lastSeenAt) &&
        Number.isFinite(row.connections),
    )
  )
}

/** A file reader must select a workspace before producing an adoption report. */
export function mobileVersionHistory(
  file: MobileVersionFile,
  workspaceId: string,
): MobileVersionHistory | undefined {
  if (file.schema !== 2 || !Array.isArray(file.workspaces)) return undefined
  const history = file.workspaces.find((row) => row.workspaceId === workspaceId)
  if (!history || !validHistory(history)) return undefined
  return {
    observedSince: history.observedSince,
    updatedAt: history.updatedAt,
    versions: history.versions.map((row) => ({ ...row })),
  }
}

/** Unknown native/web-mobile builds and unidentified connections fail the gate closed. */
export function mobileVersionReport(
  history: MobileVersionHistory,
  release: string,
  releasedAt: number,
  now: number,
  supportedWebVersions: readonly string[] = [],
) {
  const parse = (value: string): number[] | undefined => {
    const match = /^(\d+)\.(\d+)\.(\d+)\+(\d+)$/.exec(value)
    return match ? match.slice(1).map(Number) : undefined
  }
  const minimum = parse(release)
  if (!minimum || !Number.isFinite(releasedAt) || releasedAt > now) {
    throw new Error(
      'A native release version (marketing+build) and its past release time are required',
    )
  }
  const supported = (version: string): boolean => {
    if (supportedWebVersions.includes(version)) return true
    const candidate = parse(version)
    if (!candidate) return false
    for (let index = 0; index < minimum.length; index++) {
      const actual = candidate[index] ?? 0
      const expected = minimum[index] ?? 0
      if (actual !== expected) return actual > expected
    }
    return true
  }
  const versions = history.versions.map((row) => ({ ...row, supported: supported(row.appVersion) }))
  const unsupported = versions.filter((row) => !row.supported)
  const quietSince = Math.max(
    releasedAt,
    history.observedSince,
    ...unsupported.map((row) => row.lastSeenAt),
  )
  const observationCurrent =
    now >= history.updatedAt && now - history.updatedAt <= MOBILE_OBSERVATION_MAX_GAP_MS
  const connectedOlder = unsupported.reduce((sum, row) => sum + row.connected, 0)
  return {
    release,
    releasedAt: new Date(releasedAt).toISOString(),
    observedSince: new Date(history.observedSince).toISOString(),
    updatedAt: new Date(history.updatedAt).toISOString(),
    observationCurrent,
    connectedOlder,
    quietSince: new Date(quietSince).toISOString(),
    eligibleAt: new Date(quietSince + 7 * DAY).toISOString(),
    consecutiveQuietDays: Math.max(0, (now - quietSince) / DAY),
    step7Ready: observationCurrent && connectedOlder === 0 && now - quietSince >= 7 * DAY,
    versions: versions.map((row) => ({
      ...row,
      firstSeenAt: new Date(row.firstSeenAt).toISOString(),
      lastSeenAt: new Date(row.lastSeenAt).toISOString(),
    })),
  }
}

/** A bounded summary survives disconnects and server restarts. Coverage restarts after a gap. */
export class MobileClientVersions {
  private readonly histories = new Map<string, MobileVersionHistory>()
  private readonly clients = new Map<string, Map<string, string>>()
  private readonly timer: ReturnType<typeof setInterval>
  private persistedAt: number
  private healthy = true

  constructor(
    private readonly path: string,
    private readonly now = Date.now,
    interval = 60_000,
  ) {
    const time = now()
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as
        | MobileVersionFile
        | (MobileVersionHistory & { schema: 1 })
      // LEGACY(remove-after: 2027-03): adopt the pre-workspace self-hosted version cache once; removal drops its old observations. Checkpoints always write schema 2.
      const previous =
        value.schema === 1 && validHistory(value)
          ? [{ ...value, workspaceId: SELF_HOSTED_WORKSPACE_ID }]
          : value.schema === 2 && Array.isArray(value.workspaces)
            ? value.workspaces
            : []
      for (const history of previous) {
        if (typeof history.workspaceId !== 'string' || !validHistory(history)) continue
        // Restart is a coverage boundary: no previous socket is still connected here.
        this.histories.set(history.workspaceId, {
          observedSince: time,
          updatedAt: time,
          versions: history.versions.map((row) => ({ ...row, connected: 0 })),
        })
      }
    } catch {
      /* Missing/corrupt evidence starts a new observation window. */
    }
    this.persistedAt = time
    this.checkpoint()
    // The process's one interval (POD-8148), whatever call built it: outside any workspace's log
    // context (POD-8104).
    this.timer = runOutsideLogContext(() => setInterval(() => this.checkpoint(), interval))
    this.timer.unref?.()
  }

  /** Copies only this workspace's evidence; callers cannot mutate the writer's records. */
  snapshot(workspaceId: WorkspaceId): MobileVersionHistory {
    const history = this.histories.get(workspaceId)
    return history
      ? { ...history, versions: history.versions.map((row) => ({ ...row })) }
      : { observedSince: this.now(), updatedAt: this.now(), versions: [] }
  }

  connected(workspaceId: WorkspaceId, clientId: string, origin: ClientLogOrigin | undefined): void {
    const version =
      origin?.role === 'mobile'
        ? origin.v?.trim() || 'unknown'
        : origin === undefined
          ? 'unidentified'
          : undefined
    let clients = this.clients.get(workspaceId)
    const previous = clients?.get(clientId)
    if (previous === version) return
    if (previous !== undefined) this.disconnected(workspaceId, clientId)
    if (version === undefined) return
    const time = this.now()
    clients = this.clients.get(workspaceId) ?? new Map()
    this.clients.set(workspaceId, clients)
    let history = this.histories.get(workspaceId)
    if (history === undefined) {
      history = { observedSince: time, updatedAt: time, versions: [] }
      this.histories.set(workspaceId, history)
    }
    let row = history.versions.find((item) => item.appVersion === version)
    if (!row) {
      // Overflow remains an unsupported observation, never an untracked connection.
      const key = history.versions.length >= 255 ? 'overflow' : version
      row = history.versions.find((item) => item.appVersion === key)
      if (!row) {
        row = { appVersion: key, firstSeenAt: time, lastSeenAt: time, connections: 0, connected: 0 }
        history.versions.push(row)
      }
    }
    row.connections++
    row.lastSeenAt = time
    clients.set(clientId, row.appVersion)
    this.checkpoint()
  }

  disconnected(workspaceId: WorkspaceId, clientId: string): void {
    const clients = this.clients.get(workspaceId)
    const version = clients?.get(clientId)
    if (version === undefined) return
    const row = this.histories
      .get(workspaceId)
      ?.versions.find((item) => item.appVersion === version)
    if (row) row.lastSeenAt = this.now()
    clients?.delete(clientId)
    if (clients?.size === 0) this.clients.delete(workspaceId)
    this.checkpoint()
  }

  /** Heartbeat records long-lived older clients, including ones that send no further frames. */
  checkpoint(): void {
    const time = this.now()
    const gap =
      !this.healthy ||
      time < this.persistedAt ||
      time - this.persistedAt > MOBILE_OBSERVATION_MAX_GAP_MS
    for (const [workspaceId, history] of this.histories) {
      if (gap) history.observedSince = time
      const counts = new Map<string, number>()
      for (const version of this.clients.get(workspaceId)?.values() ?? []) {
        counts.set(version, (counts.get(version) ?? 0) + 1)
      }
      for (const row of history.versions) {
        row.connected = counts.get(row.appVersion) ?? 0
        if (row.connected > 0) row.lastSeenAt = time
      }
      history.updatedAt = time
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.tmp`
      const file: MobileVersionFile = {
        schema: 2,
        workspaces: [...this.histories].map(([workspaceId, history]) => ({
          workspaceId,
          ...history,
        })),
      }
      writeFileSync(temporary, JSON.stringify(file), { mode: 0o600 })
      renameSync(temporary, this.path)
      this.persistedAt = time
      this.healthy = true
    } catch {
      this.healthy = false
    }
  }

  close(): void {
    clearInterval(this.timer)
    this.checkpoint()
  }
}
