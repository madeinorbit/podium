/** Shared accounts for hosted Core fixtures; the default fixture keeps local accounts. */
import { createIdentityCore } from '@podium/identity'
import { asWorkspaceId, newMemberId } from '@podium/model'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import type { StartServerOptions } from '../server-options'
import { StoreDatabase, storeWakeUpOptions } from '../store'

export async function openCoreTestSharedIdentity(location: string) {
  const database = await StoreDatabase.open(location, null, {
    bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
    migrateAtBoot: false,
    wakeUp: storeWakeUpOptions(),
  })
  try {
    const store = await database.workspace(SELF_HOSTED_WORKSPACE_ID)
    // Platform identity has its own cleanup owner, rather than a local workspace job.
    const { expiryCreated: _localDeadline, ...port } = store.identityDatabase()
    const core = await createIdentityCore({
      database: port,
      // The hosted identity key belongs to the platform, independently of a
      // Podium installation's outside vault key. Keep this test-only key stable
      // across Core processes and restarts, including a deliberately locked vault.
      secret: 'shared-core-identity-fixture-signing-key',
      loginMethods: { password: true },
      mail: null,
      selfSignUp: false,
      accounts: 'shared',
      hosts: { kind: 'self-hosted' },
      sameMachine: null,
      rateLimit: { storage: 'database' },
      newMemberId,
      memberExists: (id, memberId) => database.memberExists(asWorkspaceId(id), memberId),
    })
    const workspaces: NonNullable<StartServerOptions['workspaces']> = {
      identityCore: core,
      identity: (id) => (deps) =>
        core.workspace(id, {
          rows: deps.memberRows,
          cursor: deps.appliedCursor,
          // Model the hosted seam: membership changes are caught up outside
          // the identity transaction, never inside another workspace's lock.
          sameDatabase: false,
        }),
    }
    return { workspaces, close: async () => await database.close() }
  } catch (error) {
    await database.close()
    throw error
  }
}
