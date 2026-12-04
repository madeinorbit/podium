import { randomUUID } from 'node:crypto'
import { asCredentialId } from '@podium/model'
import { composedLedgerOf } from '../../ledger-composition'
import { type JobKinds, type JobOutcome, jobKinds } from '../jobs/kinds'
import { recordCredentialEvent } from './events'
import { CREDENTIAL_EXPIRY, EXPIRY_NOTICE_MS } from './expiry'

/** No machine state: the record, its audit and inbox notice commit with the job's finish. */
export function defineCredentialExpiry(registry: JobKinds, now = Date.now) {
  return registry.define({
    ...CREDENTIAL_EXPIRY,
    maxItems: 1,
    run: async (ctx) => {
      const store = ctx.store
      if (!store) throw new Error('credential expiry requires a workspace')
      return await ctx.commit(
        async (): Promise<JobOutcome> => {
          // Read under the workspace write lock, so renewal cannot pass the judgement.
          const record = await store.credentials.get(asCredentialId(ctx.key))
          if (!record?.expiresAt || record.status === 'revoked') return 'done'
          const expiry = Date.parse(record.expiresAt)
          if (!Number.isFinite(expiry)) return 'done'
          const time = now()
          if (time < expiry - EXPIRY_NOTICE_MS) return { again: { at: expiry - EXPIRY_NOTICE_MS } }
          const writer = composedLedgerOf(store)?.writes.system('credentials.expiry')
          if (!writer) throw new Error('credential expiry requires its Ledger composition')
          await writer.commit({
            write: async () => {
              let title: string
              let body: string
              let dedupeKey: string
              if (time >= expiry) {
                const reason = `It expired on ${record.expiresAt?.slice(0, 10)}.`
                if (!(await store.credentials.markAttention(record.id, reason))) return
                await recordCredentialEvent(store, {
                  kind: 'attention',
                  credentialId: record.id,
                  actorUserId: record.ownerUserId,
                  detail: reason,
                })
                title = `${record.label} needs attention`
                body = `${reason} Renew it, or switch its sessions to another credential.`
                dedupeKey = `credential-attention:${record.id}`
              } else {
                if (record.status !== 'ok') return
                const days = Math.max(1, Math.ceil((expiry - time) / (24 * 60 * 60_000)))
                title = `${record.label} expires in ${days} ${days === 1 ? 'day' : 'days'}`
                body = 'Renew it before then: create a new token and paste it into Renew.'
                dedupeKey = `credential-expiring:${record.id}`
              }
              // The notice repository's write funnel also schedules durable push delivery.
              await store.notices.open({
                id: `ntc_${randomUUID()}`,
                recipientUserId: record.ownerUserId,
                kind: 'credential-attention',
                subjectKind: 'credential',
                subjectId: record.id,
                title,
                body,
                dedupeKey,
                createdAt: new Date(time).toISOString(),
              })
            },
          })
          return time < expiry ? { again: { at: expiry } } : 'done'
        },
        (outcome) => outcome,
      )
    },
  })
}

export const CREDENTIAL_EXPIRY_JOB = defineCredentialExpiry(jobKinds)
