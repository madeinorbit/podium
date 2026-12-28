/**
 * SOURCE 2: A GIT TOKEN IN THE MEMBER'S OWN VAULT (POD-9341): a credential of the type
 * `git.token`, whose host is the one git asks for. Only the member's own: a token someone shared
 * would push as that person. The newest that works answers.
 */
import type { SessionStore } from '../../store'
import { SecretUnavailableError, withSecret } from '../credentials/vault'
import type { GitLoginSource } from './source'

export function vaultSource(
  store: Pick<SessionStore, 'credentials' | 'vault'>,
  now: () => number,
): GitLoginSource {
  return {
    id: 'vault',
    find: async ({ userId, host }) => {
      const tokens = (await store.credentials.listVisibleTo(userId))
        .filter(
          (record) =>
            record.ownerUserId === userId &&
            record.type === 'git.token' &&
            record.identity.host === host,
        )
        .reverse()
      let hint: string | undefined
      for (const record of tokens) {
        const expired = record.expiresAt !== null && Date.parse(record.expiresAt) <= now()
        if (record.status !== 'ok' || expired) {
          hint ??= `Your git token "${record.label}" needs attention.`
          continue
        }
        try {
          const password = await withSecret(store, record.id, async (secret) =>
            secret.toString('utf8'),
          )
          return {
            login: { username: record.identity.username ?? 'x-access-token', password },
            credentialId: record.id,
          }
        } catch (error) {
          if (!(error instanceof SecretUnavailableError)) throw error
          hint ??= `Your git token "${record.label}" needs attention.`
        }
      }
      return hint === undefined ? { none: true } : { none: true, hint }
    },
  }
}
