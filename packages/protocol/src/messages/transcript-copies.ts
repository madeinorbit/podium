/**
 * WHETHER A MACHINE COPIES CHATS UP TO THE SERVER (POD-9520): the person's choice in Settings,
 * Privacy ("Keep a copy of every transcript on the server"), `PODIUM_TRANSCRIPT_LAKE` or
 * `config.transcriptLake`, as the machines know it.
 *
 * The text of a chat that runs now always goes to the server: the chat is shown from there. What
 * this turns off is the rest: the messages of older sessions, whole long tool outputs and images.
 *
 * The setting EXISTS ONLY WHILE COPIES ARE OFF. A machine without it copies, which is the default
 * and what every machine of a hosted server does; turning copies on again drops it.
 */
import { z } from 'zod'

/** The setting key (machine scope). */
export const TRANSCRIPT_COPIES_SETTING_KEY = 'transcript-copies' as const

/** The whole value: copies are off. */
export const TranscriptCopiesSettingValue = z.object({ keep: z.literal(false) })
export type TranscriptCopiesSettingValue = z.infer<typeof TranscriptCopiesSettingValue>
