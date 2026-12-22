import { dayKey, dayLabel } from '../transcript-time'

/** Why the messages from before a session's stored ones are missing, as its record and its
 *  machine tell it (the session model's `olderMessages`). */
export type SessionOlderMessages =
  /** Its machine is online and still sends them. */
  | 'loading'
  /** They are on its machine, which is offline. */
  | 'machine-offline'
  /** Its machine left Podium before it sent them. */
  | 'machine-gone'
  /** Its machine answered: it could not find where they belong. */
  | 'lost'
  /** Its machine keeps failing to read them. */
  | 'unreadable'
  /** Its machine keeps failing to upload them. */
  | 'not-sent'

/** The same, or why this client app could not read the chat from the server. */
export type OlderMessagesReason =
  | SessionOlderMessages
  /** This client app has no connection. */
  | 'app-offline'
  /** It is connected, and the read failed. */
  | 'not-read'

/** What a chat at its start knows about the messages missing above it (POD-9195). */
export interface OlderMessages {
  readonly reason: OlderMessagesReason
  /** The name of the machine the session runs on. */
  readonly machine: string
  /** The time of the oldest message shown (epoch ms); undefined when it has none. */
  readonly oldestAt: number | undefined
  /** The chat shows no message at all. */
  readonly empty: boolean
}

/** The day divider's words, inside a sentence; the time when the oldest message is from today. */
function before(at: number | undefined, now: Date): string {
  if (at === undefined) return 'Older messages'
  const oldest = new Date(at)
  if (dayKey(oldest) === dayKey(now)) {
    const time = oldest.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    return `Messages before ${time} today`
  }
  const day = dayLabel(oldest, now)
  return `Messages before ${day === 'Yesterday' ? 'yesterday' : day}`
}

/** WHY A CHAT'S OLDER MESSAGES ARE NOT HERE, in the words every client app shows (POD-9195). */
export function olderMessagesNote(facts: OlderMessages | null, now: Date): string | null {
  if (facts === null) return null
  const { reason, machine, oldestAt, empty } = facts
  const older = empty ? 'The messages of this chat' : 'Older messages'
  const dated = empty ? older : before(oldestAt, now)
  switch (reason) {
    case 'loading':
      return `${older} are still loading from ${machine}. They will appear here on their own.`
    case 'machine-offline':
      return `${older} are on ${machine}, which is offline. They will appear here once it is back online.`
    case 'machine-gone':
      return `${dated} ${empty ? 'can’t be shown' : 'may be missing'}. They were on ${machine}, which is no longer connected to Podium.`
    case 'lost':
      return `${dated} can’t be shown. Podium couldn’t recover them from ${machine}.`
    case 'unreadable':
      return `${dated} can’t be shown. Podium couldn’t read them on ${machine}.`
    case 'not-sent':
      return `${dated} can’t be shown. Podium couldn’t copy them from ${machine}.`
    case 'app-offline':
      return `You’re offline. ${older} will appear here once you’re connected again.`
    case 'not-read':
      return `${older} couldn’t be loaded. Open the chat again to retry.`
  }
}
