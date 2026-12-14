import { randomUUID } from 'node:crypto'
import type { ParentControlLink } from '@podium/runtime/parent-control'
import type { SessionStore } from './store'

type MaybePromise<T> = T | Promise<T>

/** The database owner performs backup work, including when the update runs in its machine child. */
export interface UpdateBackupStore {
  preflightUpdateBackup(): MaybePromise<Awaited<ReturnType<SessionStore['preflightUpdateBackup']>>>
  seedUpdateBackup(
    target: Parameters<SessionStore['seedUpdateBackup']>[0],
  ): ReturnType<SessionStore['seedUpdateBackup']>
  discardUpdateBackupSeed(): MaybePromise<void>
  latestDatabaseSnapshot(): MaybePromise<string | undefined>
}

export function isUpdateBackupRequest(request: Record<string, unknown>): boolean {
  return request.kind === 'update-backup'
}

/** Only this server's owned lifecycle child can ask. No caller-supplied paths are accepted. */
export async function answerUpdateBackupRequest(
  owner: UpdateBackupStore,
  request: Record<string, unknown>,
): Promise<unknown> {
  switch (request.action) {
    case 'preflight':
      return await owner.preflightUpdateBackup()
    case 'seed': {
      const migrations = request.migrations
      if (
        migrations !== undefined &&
        (!Array.isArray(migrations) || migrations.some((name) => typeof name !== 'string'))
      )
        throw new Error('Invalid update backup migration list')
      return await owner.seedUpdateBackup(
        migrations === undefined ? {} : { schema: { migrations: migrations as string[] } },
      )
    }
    case 'discard':
      return await owner.discardUpdateBackupSeed()
    case 'latest':
      return await owner.latestDatabaseSnapshot()
    default:
      throw new Error('Unknown update backup action')
  }
}

/** Bound to the child's own API-parent line, independently of that parent's supervisor. */
export function machineChildUpdateBackup(
  line: Pick<ParentControlLink, 'request'>,
): UpdateBackupStore {
  const ask = async <T>(action: string, extra: Record<string, unknown> = {}): Promise<T> => {
    const requestId = randomUUID()
    const answer = await line.request(requestId, {
      requestId,
      kind: 'update-backup',
      action,
      ...extra,
    })
    if (answer.ok !== true)
      throw new Error(
        typeof answer.error === 'string'
          ? answer.error
          : 'The database owner refused update backup',
      )
    return answer.value as T
  }
  return {
    preflightUpdateBackup: () => ask('preflight'),
    seedUpdateBackup: (target) => ask('seed', { migrations: target.schema?.migrations }),
    discardUpdateBackupSeed: () => ask('discard'),
    latestDatabaseSnapshot: () => ask('latest'),
  }
}
