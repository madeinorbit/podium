/**
 * HIBERNATION DECIDED ON THE DAEMON (POD-7681; ADR 15 D1, D2, D4).
 *
 * The daemon decides by itself which idle sessions on its machine to park (end the process, keep
 * the row and its conversation) or to retire (end a shell nobody used and remove its row). Two
 * settings carry what it needs from the server, and the `sessionEnded` report says what it did:
 *
 * - The SETTING `hibernation` (machine scope): the workspace's whole `HibernationPolicy`. Every
 *   machine of the workspace holds the same value. A daemon that holds no policy parks nothing.
 * - The SETTING `hibernation-session` (session scope): the slow facts about one session that only
 *   the server knows (its issue, whether a device holds it, its next scheduled wake-up, whether a
 *   session it started runs).
 * - The REPORT `sessionEnded` with the end kinds `parked` and `retired` (`machine-sessions-held.ts`),
 *   each with the rule that fired ({@link ParkReason}).
 */
import { HibernationPolicy } from '@podium/model'
import { z } from 'zod'

/** The setting key of the workspace's hibernation policy (machine scope). */
export const HIBERNATION_SETTING_KEY = 'hibernation' as const

/** The setting key of one session's parking facts (session scope). */
export const HIBERNATION_SESSION_SETTING_KEY = 'hibernation-session' as const

/** The whole value of the `hibernation` setting: the workspace's policy, as stored. */
export const HibernationSettingValue = HibernationPolicy
export type HibernationSettingValue = z.infer<typeof HibernationSettingValue>

/**
 * The whole value of the `hibernation-session` setting: the slow facts about one session that only
 * the server knows.
 *
 * - `issue`: the issue the session counts under (for a shell, its owning issue), `closed` when it
 *   is finished or deleted. Orders the candidates only; it never makes a session one.
 * - `heldByDevice`: a device shows the session or is attached to it. An input of the shell table
 *   only. How long it has been unheld is the daemon's own clock from the change.
 * - `wakeAt`: when an automation next wakes the session (ISO), or null. Protects it from the
 *   backstop while it lies in the future.
 * - `childrenRunning`: a session this one started is starting or running. Never parked or retired
 *   by the daemon while true.
 */
export const HibernationSessionFacts = z.object({
  issue: z.enum(['closed', 'open', 'none']),
  heldByDevice: z.boolean(),
  wakeAt: z.string().max(64).nullable(),
  childrenRunning: z.boolean(),
})
export type HibernationSessionFacts = z.infer<typeof HibernationSessionFacts>

/**
 * Why the daemon parked or retired a session: the rule that fired.
 *
 * - `memory`: host memory or the sessions' memory stall over the policy's line.
 * - `load`: load per core over the policy's line.
 * - `count`: more idle sessions run than the policy's target.
 * - `backstop`: an agent quiet past the policy's backstop.
 * - `shell-idle`: the shell table on its own pass (an untouched shell nobody holds).
 * - `shell-owner-gone`: the shell table, because the shell's issue is closed.
 * - `shell-backstop`: the shell table's last-resort row.
 */
export const PARK_REASONS = [
  'cloud-sleep',
  'memory',
  'load',
  'count',
  'backstop',
  'shell-idle',
  'shell-owner-gone',
  'shell-backstop',
] as const
export const ParkReason = z.enum(PARK_REASONS)
export type ParkReason = z.infer<typeof ParkReason>
