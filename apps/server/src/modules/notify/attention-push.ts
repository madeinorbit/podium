import type { AgentRuntimeState, SessionId, UserId } from '@podium/model'
import { z } from 'zod'
import { attentionNotice } from '../../notify'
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

/** Before-value reaction: the session repository calls this inside its state write. */
export async function scheduleAttentionPush(
  store: SessionStore,
  sessionId: SessionId,
  ownerUserId: UserId | undefined,
  prev: AgentRuntimeState | undefined,
  next: AgentRuntimeState | undefined,
): Promise<void> {
  if (!ownerUserId || !next || !attentionNotice('', prev, next)) return
  await scheduleJob(store.database, ATTENTION_PUSH, {
    workspaceId: store.workspaceId,
    key: sessionId,
    payload: { ownerUserId },
  })
}
