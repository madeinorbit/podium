import type { SessionId, UserId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { JobKindRef } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

export const AttentionPushPayload = z.object({
  ownerUserId: z.string(),
})

export const ATTENTION_PUSH: JobKindRef<z.infer<typeof AttentionPushPayload>> = {
  kind: 'notify.attention-push',
  lane: 'worker',
  payload: AttentionPushPayload,
}

/** An agent newly asks for its person or failed (`tell-agent-state.ts`), in the report's transaction. */
export async function scheduleAttentionPush(
  store: SessionStore,
  sessionId: SessionId,
  ownerUserId: UserId,
): Promise<void> {
  await scheduleJob(store.database, ATTENTION_PUSH, {
    workspaceId: store.workspaceId,
    key: sessionId,
    payload: { ownerUserId },
  })
}
