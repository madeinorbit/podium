/**
 * WHETHER THIS SERVER KEEPS COPIES OF ITS MACHINES' TRANSCRIPTS (POD-9520): one answer for every
 * path that brings one up.
 *
 * The person decides in Settings, Privacy; `PODIUM_TRANSCRIPT_LAKE` and `config.transcriptLake`
 * sit above that switch. Off means a machine uploads no messages of older sessions, no whole long
 * tool output and no image, and the raw copy is not mirrored. The finished messages of a chat that
 * runs now are stored either way: every client app shows a chat from the store.
 *
 * READ WHEN IT IS NEEDED. The layers above the switch are fixed for the process
 * ({@link bindTranscriptCopies}); the switch itself is read from the database at each question, so
 * a change counts at once in every process. The machines hold it as the setting
 * {@link transcriptCopiesSetting}, and the upload routes refuse on their own account.
 *
 * A HOSTED SERVER ALWAYS KEEPS THEM: its machines come and go, and its chats are read with them
 * gone. There `PODIUM_TRANSCRIPT_LAKE` is about the raw copy only, as before.
 */
import {
  TRANSCRIPT_COPIES_SETTING_KEY,
  TranscriptCopiesSettingValue,
} from '@podium/protocol/daemon'
import { type PodiumConfig, resolveTranscriptLakeSetting } from '@podium/runtime/config'
import type { SessionStore, StoreDatabase } from '../../store'
import { defineMachineSetting } from '../machine-settings'

/** The answer no switch can change, per open database; absent: the switch decides. */
const fixedAnswers = new WeakMap<StoreDatabase, boolean>()

export function bindTranscriptCopies(database: StoreDatabase, fixed: boolean | undefined): void {
  if (fixed === undefined) fixedAnswers.delete(database)
  else fixedAnswers.set(database, fixed)
}

/** What the server's kind, its composition root, the environment and config.json decide. */
export function fixedTranscriptCopies(input: {
  readonly hosted: boolean
  readonly option?: 'on' | 'off' | undefined
  readonly config: PodiumConfig
  readonly env: Record<string, string | undefined>
}): boolean | undefined {
  if (input.hosted) return true
  if (input.option !== undefined) return input.option === 'on'
  const { value, source } = resolveTranscriptLakeSetting(undefined, input.config, input.env)
  return source === 'env' || source === 'file' ? value === 'on' : undefined
}

/** Whether the person's switch decides here: nothing above it does. */
export function transcriptCopiesSwitchable(store: Pick<SessionStore, 'database'>): boolean {
  return !fixedAnswers.has(store.database)
}

/** Whether machines copy their transcripts up to this server, now. */
export async function keepsTranscriptCopies(
  store: Pick<SessionStore, 'database' | 'settings'>,
): Promise<boolean> {
  return (
    fixedAnswers.get(store.database) ??
    (await store.settings.getSettings()).transcripts.mirror ??
    true
  )
}

/** Copies are off, as every machine of the workspace holds it; no setting while they are on. */
export const transcriptCopiesSetting = defineMachineSetting<TranscriptCopiesSettingValue>({
  key: TRANSCRIPT_COPIES_SETTING_KEY,
  scope: 'machine',
  schema: TranscriptCopiesSettingValue,
  // One value only, so one revision: turning copies on drops the setting, and a machine that was
  // away for both changes still holds the right one.
  read: async (tx) =>
    (await keepsTranscriptCopies(tx)) ? undefined : { revision: 1, value: { keep: false } },
})
