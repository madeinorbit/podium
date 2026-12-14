/** A person's confirmed message joins the curated conversation durably. */
import { asSessionId } from '@podium/model'
import type { ServerFeatureFacts } from '@podium/protocol'
import { isFeatureEnabledFromFacts } from '../../features'
import type { SessionStore } from '../../store'
import { recordDelivered } from './service'

/** The entry id and INSERT ON CONFLICT make redelivery and retries harmless. */
export async function recordDeliveredMessage(
  store: SessionStore,
  messageId: string,
  facts: ServerFeatureFacts,
): Promise<boolean> {
  const message = await store.messages.getMessage(messageId)
  if (
    message === null ||
    message.toKind !== 'session' ||
    message.toId === null ||
    message.fromKind !== 'operator' ||
    message.deliveryStatus !== 'confirmed'
  )
    return false
  return await recordDelivered(
    {
      entries: store.concertmaster,
      enabled: async () =>
        isFeatureEnabledFromFacts('concertmaster', await store.settings.getSettings(), facts),
      message: async () => message,
      session: async (id) => {
        const row = await store.sessions.getSession(id)
        return row === undefined
          ? undefined
          : {
              concertmaster: row.concertmaster === true,
              agentKind: row.agentKind,
              deleted: Boolean(row.deletedAt),
            }
      },
    },
    asSessionId(message.toId),
    messageId,
  )
}
