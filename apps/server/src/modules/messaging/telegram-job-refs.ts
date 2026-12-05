import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'

export const TELEGRAM_POLL: JobKindRef<undefined> = {
  kind: 'telegram.poll',
  lane: 'worker',
  payload: NO_PAYLOAD,
}
export const TELEGRAM_DISPATCH: JobKindRef<undefined> = {
  kind: 'telegram.dispatch',
  lane: 'machine-link',
  payload: NO_PAYLOAD,
}
export const TELEGRAM_REPLIES: JobKindRef<undefined> = {
  kind: 'telegram.replies',
  lane: 'worker',
  payload: NO_PAYLOAD,
}
export const TELEGRAM_PRUNE: JobKindRef<undefined> = {
  kind: 'telegram.prune',
  lane: 'worker',
  payload: NO_PAYLOAD,
}
export const TELEGRAM_PRUNE_BATCH_ROWS = 100
// Seven days of dispatch receipts aid debugging and replay deduplication, well
// beyond Telegram's 24-hour recovery and pairing windows. Unfinished work has no expiry.
export const TELEGRAM_RETENTION_MS = 7 * 24 * 60 * 60_000

/** Include the bot so an old configuration's dispatcher cannot consume a new bot's inbox. */
export const telegramChatJobKey = (botId: string, chatId: string) => JSON.stringify([botId, chatId])
