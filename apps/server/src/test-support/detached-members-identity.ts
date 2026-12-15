/** The hosted identity port: native Postgres transactions, separate from the server store. */
import { createIdentityCore, type IdentityConfig } from '@podium/identity'
import { newMemberId } from '@podium/model'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'

export async function detachedMembersIdentity(
  url: string,
  memberExists?: IdentityConfig['memberExists'],
  memberLimit?: IdentityConfig['memberLimit'],
) {
  const sql = postgres(url, { max: 1, onnotice: () => {} })
  const db = drizzle({ client: sql })
  const core = await createIdentityCore({
    database: {
      dialect: 'pg',
      db,
      transaction: (run) => db.transaction(async (tx) => await run(tx)),
      // This fixture applies memberships explicitly through its test's catch-up.
      membershipChanged: async () => {},
    },
    secret: 'detached-members-test-secret-with-no-production-use',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    accounts: 'local',
    hosts: { kind: 'self-hosted' },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId,
    ...(memberExists ? { memberExists } : {}),
    ...(memberLimit ? { memberLimit } : {}),
  })
  return { core, close: () => sql.end({ timeout: 5 }) }
}
