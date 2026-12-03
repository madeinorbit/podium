/**
 * THE TWO SETTINGS THE DAEMON'S HIBERNATION DECIDER READS (POD-7681; ADR 15 D1).
 *
 * - `hibernation` (machine scope): the workspace's whole `HibernationPolicy`, the same value on
 *   every machine of the workspace. Its revision is the policy's, kept with the workspace settings
 *   and raised in the transaction that changes the policy (`SettingsRepository.setSettings`).
 * - `hibernation-session` (session scope): one running session's parking facts, kept in
 *   `session_parking_facts` by {@link ParkingFacts}. A session without a row has no setting, so a
 *   parked, ended or deleted session's setting is dropped on the daemon.
 */
import type { MachineId, SessionId } from '@podium/model'
import {
  HIBERNATION_SESSION_SETTING_KEY,
  HIBERNATION_SETTING_KEY,
  HibernationSessionFacts,
  HibernationSettingValue,
} from '@podium/protocol/daemon'
import { defineMachineSetting } from '../machine-settings'

/** The workspace's hibernation policy, as every machine of the workspace holds it. */
export const hibernationSetting = defineMachineSetting<HibernationSettingValue>({
  key: HIBERNATION_SETTING_KEY,
  scope: 'machine',
  schema: HibernationSettingValue,
  read: async (tx) => ({
    revision: await tx.settings.hibernationRevision(),
    value: (await tx.settings.getSettings()).hibernation,
  }),
})

/** One running session's parking facts. */
export const hibernationSessionSetting = defineMachineSetting<HibernationSessionFacts>({
  key: HIBERNATION_SESSION_SETTING_KEY,
  scope: 'session',
  schema: HibernationSessionFacts,
  read: async (tx, sessionId) => {
    const row = await tx.parkingFacts.get(sessionId as SessionId)
    if (!row) return undefined
    const parsed = HibernationSessionFacts.safeParse(JSON.parse(row.value))
    return parsed.success ? { revision: row.revision, value: parsed.data } : undefined
  },
  scopesOn: async (tx, machineId: MachineId) => await tx.parkingFacts.sessionsOn(machineId),
})
