import type { ScreenState } from '@podium/client-core/ui'
import type { GitRepositoryWire } from '@podium/model/browser'
import type { PoolRows } from './pool'

/** Header source declarations. Machine storage is the shared schema table.
 * Live readings (host metrics, quota, the connection) are LiveStore
 * conditions (POD-5798), read through the machine model and the store, never
 * copied into rows here. All extension relations are declared here. */
export interface HeaderRows {
  /** The machine record joined with my access row; a fact not mine is absent. */
  machine: Pick<PoolRows['machine'], 'id' | 'name'> & Partial<PoolRows['machine']>
  /** A registered repository and its worktrees, from the checkout records. */
  repository: GitRepositoryWire
  window: Pick<ScreenState, 'view' | 'paneA' | 'fileTabs'>
}
export type HeaderEntity = keyof HeaderRows
export interface HeaderRecord<E extends HeaderEntity = HeaderEntity> {
  kind: E
  id: string
  value: HeaderRows[E] | undefined
}

export const HEADER_SCHEMA = {
  machine: { key: 'id', source: 'replica:machines', model: 'MachineProjection', cold: 'never' },
  repository: {
    key: 'machineId,path',
    source: 'replica:checkouts',
    model: 'GitRepositoryWire',
    cold: 'never',
    revisionFields: { paths: 'path' },
  },
  window: {
    key: 'window',
    source: 'ui:screen',
    fields: ['view', 'paneA', 'fileTabs'],
    cold: 'never',
  },
} as const satisfies Record<HeaderEntity, object>

/** belongsTo and inverse hasMany use one generic maintenance path. Session
 * edges index resident rows only; cold session detail uses the pool loader. */
export const HEADER_RELATIONS = [
  { from: 'session', name: 'machine', key: 'machineId', to: 'machine', inverse: 'sessions' },
  { from: 'repository', name: 'repo', key: 'repoId', to: 'repo', inverse: 'scans' },
] as const

export function isHeaderEntity(entity: string): entity is HeaderEntity {
  return Object.hasOwn(HEADER_SCHEMA, entity)
}
