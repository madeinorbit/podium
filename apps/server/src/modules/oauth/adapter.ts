/**
 * oidc-provider's storage adapter over `oauth_records` (POD-6318).
 *
 * The provider builds one adapter per model (`new Adapter('RefreshToken')`)
 * and asks it seven questions. Each answer is one statement of
 * `OAuthRecordsRepository`.
 *
 * HASHED KEYS FOR EVERY MODEL. The id of a refresh token, an authorization
 * code, a registration access token or a provider session IS the bearer
 * credential. The row is stored under `sha256(id)` and the payload's `jti`
 * (the id again) is dropped before it is written; `find(id)` restores `jti`
 * from the id it was asked for, which the provider needs to consume or destroy
 * the record. Nothing read out of the table can be replayed. The same rule
 * applies to every other model too (grant, client, interaction, …): they are
 * only ever found by id, a grant id or a session uid, so hashing costs nothing
 * and nobody has to keep a list of which ids are secret.
 *
 * Device flow and CIBA are not enabled, so `findByUserCode` never matches.
 */

import { createHash } from 'node:crypto'
import type { OAuthRecordsRepository } from '../../store/oauth-records'

type Payload = Record<string, unknown>

export function recordKey(id: string): string {
  return createHash('sha256').update(id).digest('base64url')
}

/** Build the adapter class the provider instantiates once per model. */
export function oauthAdapter(records: OAuthRecordsRepository, now: () => number = Date.now) {
  const nowSeconds = () => Math.floor(now() / 1000)

  function decode(
    row: { payload: string; expiresAt: number | null; consumedAt: number | null } | undefined,
    id?: string,
  ): Payload | undefined {
    if (!row) return undefined
    if (row.expiresAt !== null && row.expiresAt <= nowSeconds()) return undefined
    const payload = JSON.parse(row.payload) as Payload
    if (id !== undefined) payload.jti = id
    if (row.consumedAt !== null) payload.consumed = row.consumedAt
    return payload
  }

  return class PodiumOAuthAdapter {
    constructor(readonly model: string) {}

    async upsert(id: string, payload: Payload, expiresIn?: number): Promise<void> {
      const { jti: _jti, ...stored } = payload
      await records.upsert({
        model: this.model,
        key: recordKey(id),
        payload: JSON.stringify(stored),
        expiresAt: expiresIn ? nowSeconds() + expiresIn : null,
        grantId: typeof payload.grantId === 'string' ? payload.grantId : null,
        uid: typeof payload.uid === 'string' ? payload.uid : null,
      })
    }

    async find(id: string): Promise<Payload | undefined> {
      return decode(await records.find(this.model, recordKey(id)), id)
    }

    async findByUid(uid: string): Promise<Payload | undefined> {
      // Only the provider Session is found by uid, and its id is not known here:
      // the provider reads `jti` only to re-save, which it does by uid's record.
      return decode(await records.findByUid(this.model, uid))
    }

    async findByUserCode(_userCode: string): Promise<undefined> {
      return undefined
    }

    async consume(id: string): Promise<void> {
      await records.consume(this.model, recordKey(id), nowSeconds())
    }

    async destroy(id: string): Promise<void> {
      await records.destroy(this.model, recordKey(id))
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      await records.revokeByGrantId(grantId)
    }
  }
}
