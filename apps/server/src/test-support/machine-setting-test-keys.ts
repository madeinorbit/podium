/**
 * TEST-ONLY SETTINGS (POD-7689). No production key is registered by the settings task; these two
 * keys exercise the delivery from tests and from the Core test process.
 *
 * Their values live in the database, as a feature's would, so every server process reads the same
 * thing: a workspace key per scope in `workspace_meta`, through the settings repository's receipt
 * keys (`setup_enrollment:` prefixed), as JSON `{ revision, value }` or `null` for "no setting".
 */
import type { MachineId } from '@podium/model'
import { z } from 'zod'
import type { MachineSettingsRegistry } from '../modules/machine-settings'
import type { SessionStore } from '../store'

/** A machine-scoped test key. */
export const TEST_MACHINE_SETTING = 'test-policy'
/** A session-scoped test key. */
export const TEST_SESSION_SETTING = 'test-session-policy'

export const testPolicySchema = z.object({
  minutes: z.number().int().nonnegative(),
  note: z.string().optional(),
})
export type TestPolicy = z.infer<typeof testPolicySchema>

const valueKey = (key: string, scopeId: string) => `machine-setting-test:${key}:${scopeId}`
const sessionsKey = (machineId: string) => `machine-setting-test-sessions:${machineId}`

/** Write a test setting's value at `revision`, or `null` for "the setting no longer exists". */
export async function writeTestSetting(
  store: SessionStore,
  key: string,
  scopeId: string,
  entry: { revision: number; value: unknown } | null,
): Promise<void> {
  await store.settings.recordSetupEnrollment(valueKey(key, scopeId), JSON.stringify(entry))
}

/** The sessions on `machineId` that carry the session-scoped test setting. */
export async function writeTestSettingSessions(
  store: SessionStore,
  machineId: string,
  sessionIds: readonly string[],
): Promise<void> {
  await store.settings.recordSetupEnrollment(sessionsKey(machineId), JSON.stringify(sessionIds))
}

async function readEntry(
  store: SessionStore,
  key: string,
  scopeId: string,
): Promise<{ revision: number; value: TestPolicy } | undefined> {
  const text = await store.settings.setupEnrollmentReceipt(valueKey(key, scopeId))
  if (text === undefined) return undefined
  const entry = JSON.parse(text) as { revision: number; value: TestPolicy } | null
  return entry ?? undefined
}

/** Define both test keys in `registry`. */
export function defineTestSettings(registry: MachineSettingsRegistry): void {
  registry.define({
    key: TEST_MACHINE_SETTING,
    scope: 'machine',
    schema: testPolicySchema,
    read: async (tx, scopeId) => await readEntry(tx, TEST_MACHINE_SETTING, scopeId),
  })
  registry.define({
    key: TEST_SESSION_SETTING,
    scope: 'session',
    schema: testPolicySchema,
    read: async (tx, scopeId) => await readEntry(tx, TEST_SESSION_SETTING, scopeId),
    scopesOn: async (tx, machineId: MachineId) => {
      const text = await tx.settings.setupEnrollmentReceipt(sessionsKey(machineId))
      return text === undefined ? [] : (JSON.parse(text) as string[])
    },
  })
}
