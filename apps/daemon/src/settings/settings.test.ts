/**
 * Settings held by the daemon (POD-7689), against a real daemon database in a temporary folder.
 *
 * Brief tests 1, 3, 4, 6, 7 on the daemon side, and acceptance 1, 2, 3 and 8: a value is stored
 * before its handler runs, an older revision is ignored, a handler never sees an older revision
 * after a newer one, a restart with no link applies what is pending, a drop removes the row, a
 * refusal and an unknown key are stored and reported, and the held list goes out after a connect
 * and the changed entry after an apply.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { afterEach, describe, expect, it } from 'vitest'
import { type DaemonDatabase, listDaemonSettings, openDaemonDatabase } from '../db'
import {
  createDaemonSettings,
  type DaemonSettings,
  type SettingApplyContext,
  type SettingApplyResult,
  type SettingSchema,
} from '.'

type Held = Extract<DaemonMessage, { type: 'machineSettingsHeld' }>

interface Policy {
  readonly minutes: number
}

/** A handwritten schema: the daemon takes no zod dependency, and the module asks only safeParse. */
const policySchema: SettingSchema<Policy> = {
  safeParse(value) {
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as { minutes?: unknown }).minutes === 'number'
    ) {
      return { success: true, data: value as Policy }
    }
    return { success: false, error: { message: 'minutes must be a number' } }
  },
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function heldGuard(): InstanceGuardHandle {
  const guard = acquireStateRootLock({
    stateDir: tempDir('daemon-settings-state-'),
    instanceUuid: randomUUID(),
  })
  cleanups.push(() => guard.release())
  return guard
}

/** One daemon "process": the database and the settings on it, with a link that can be up. */
function daemon(dir: string, guard: InstanceGuardHandle) {
  const database: DaemonDatabase = openDaemonDatabase({ dir, guard })
  const sent: Held[] = []
  const link = { up: false }
  const settings: DaemonSettings = createDaemonSettings({
    database,
    send: (message) => sent.push(message),
    canSend: () => link.up,
  })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    settings.close()
    database.close()
  }
  cleanups.push(close)
  return { database, settings, sent, link, close }
}

const set = (revision: number, value: unknown, scopeId = 'm1') =>
  ({
    type: 'machineSettingSet',
    scope: 'machine',
    scopeId,
    key: 'hibernation',
    revision,
    value,
  }) as const

/** A promise the test resolves by hand, to hold a handler mid-apply. */
function gate() {
  let open: () => void = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

describe('settings held by the daemon', () => {
  it('stores a value before its handler runs and reports the outcome (test 1)', async () => {
    const d = daemon(tempDir('daemon-settings-'), heldGuard())
    d.link.up = true
    const seen: { stored: number | undefined; value: Policy; revision: number }[] = []
    d.settings.registerSettingHandler('hibernation', {
      schema: policySchema,
      apply: (value, context) => {
        // The row is in the database before the handler is called.
        const stored = d.settings.currentSetting('machine', 'm1', 'hibernation')?.revision
        seen.push({ stored, value, revision: context.revision })
        return { outcome: 'done' }
      },
    })
    d.settings.start()
    d.settings.receive(set(1, { minutes: 30 }))
    await d.settings.idle()

    expect(seen).toEqual([{ stored: 1, value: { minutes: 30 }, revision: 1 }])
    expect(listDaemonSettings(d.database)).toMatchObject([
      { scope: 'machine', scopeId: 'm1', key: 'hibernation', revision: 1, actedOnRevision: 1 },
    ])
    expect(d.sent).toEqual([
      {
        type: 'machineSettingsHeld',
        complete: false,
        settings: [
          {
            scope: 'machine',
            scopeId: 'm1',
            key: 'hibernation',
            revision: 1,
            actedOnRevision: 1,
            outcome: 'done',
          },
        ],
      },
    ])

    // A revision that is not newer is ignored: not stored, not applied.
    d.settings.receive(set(1, { minutes: 99 }))
    await d.settings.idle()
    expect(seen).toHaveLength(1)
    expect(d.settings.currentSetting('machine', 'm1', 'hibernation')?.value).toEqual({
      minutes: 30,
    })
  })

  it('ends on the newest of two quick revisions and never goes back (test 3)', async () => {
    const d = daemon(tempDir('daemon-settings-'), heldGuard())
    const calls: number[] = []
    const superseded: boolean[] = []
    const first = gate()
    d.settings.registerSettingHandler('hibernation', {
      schema: policySchema,
      apply: async (_value, context: SettingApplyContext): Promise<SettingApplyResult> => {
        calls.push(context.revision)
        if (context.revision === 1) {
          await first.opened
          superseded.push(context.superseded())
        }
        return { outcome: 'done' }
      },
    })
    d.settings.start()
    d.settings.receive(set(1, { minutes: 10 }))
    d.settings.receive(set(2, { minutes: 20 }))
    d.settings.receive(set(3, { minutes: 30 }))
    // An older revision arriving late is ignored.
    d.settings.receive(set(2, { minutes: 20 }))
    first.open()
    await d.settings.idle()

    // 1 was running when 2 and 3 arrived; 2 is skipped, 3 is applied next, nothing older after.
    expect(calls).toEqual([1, 3])
    // The handler of 1 could see that a newer revision had arrived while it ran.
    expect(superseded).toEqual([true])
    expect(listDaemonSettings(d.database)[0]).toMatchObject({ revision: 3, actedOnRevision: 3 })
  })

  it('applies a stored setting after a restart with no link (test 4)', async () => {
    const dir = tempDir('daemon-settings-')
    const guard = heldGuard()
    const before = daemon(dir, guard)
    // No handler for the key yet, and not started: the value is stored, nothing is applied.
    before.settings.receive(set(5, { minutes: 45 }))
    expect(listDaemonSettings(before.database)[0]).toMatchObject({
      revision: 5,
      actedOnRevision: 0,
    })
    before.close()

    const after = daemon(dir, guard)
    const applied: number[] = []
    after.settings.registerSettingHandler('hibernation', {
      schema: policySchema,
      apply: (value) => {
        applied.push(value.minutes)
        return { outcome: 'done' }
      },
    })
    expect(after.link.up).toBe(false)
    after.settings.start()
    await after.settings.idle()
    expect(applied).toEqual([45])
    expect(listDaemonSettings(after.database)[0]).toMatchObject({
      revision: 5,
      actedOnRevision: 5,
      outcome: 'done',
    })
    // Nothing was sent: there is no link. The next connect sends the whole list.
    expect(after.sent).toEqual([])
    after.link.up = true
    after.settings.linkUp()
    expect(after.sent).toEqual([
      {
        type: 'machineSettingsHeld',
        complete: true,
        settings: [
          {
            scope: 'machine',
            scopeId: 'm1',
            key: 'hibernation',
            revision: 5,
            actedOnRevision: 5,
            outcome: 'done',
          },
        ],
      },
    ])
  })

  it('stores a refusal with its reason, and refuses an unknown key (tests 7, acceptance 8)', async () => {
    const d = daemon(tempDir('daemon-settings-'), heldGuard())
    d.link.up = true
    d.settings.registerSettingHandler('hibernation', {
      schema: policySchema,
      apply: () => ({ outcome: 'refused', reason: 'sessions are pinned' }),
    })
    d.settings.start()
    d.settings.receive(set(1, { minutes: 30 }))
    d.settings.receive({
      type: 'machineSettingSet',
      scope: 'machine',
      scopeId: 'm1',
      key: 'from-a-newer-server',
      revision: 4,
      value: { anything: true },
    })
    // A value the handler's schema refuses is refused, not applied.
    d.settings.receive(set(1, { minutes: 'soon' }, 'm2'))
    await d.settings.idle()

    const rows = listDaemonSettings(d.database)
    expect(rows).toMatchObject([
      {
        key: 'from-a-newer-server',
        revision: 4,
        actedOnRevision: 4,
        outcome: 'refused',
        reason: 'unknown-key',
      },
      { key: 'hibernation', scopeId: 'm1', outcome: 'refused', reason: 'sessions are pinned' },
      { key: 'hibernation', scopeId: 'm2', outcome: 'refused' },
    ])
    expect(rows[2]?.reason).toMatch(/^invalid-value: minutes must be a number/)
    const reported = d.sent.flatMap((message) => message.settings)
    expect(reported).toContainEqual({
      scope: 'machine',
      scopeId: 'm1',
      key: 'from-a-newer-server',
      revision: 4,
      actedOnRevision: 4,
      outcome: 'refused',
      reason: 'unknown-key',
    })
    expect(reported).toContainEqual(
      expect.objectContaining({ key: 'hibernation', reason: 'sessions are pinned' }),
    )

    // A handler registered later applies what was refused as unknown.
    const late: unknown[] = []
    d.settings.registerSettingHandler('from-a-newer-server', {
      schema: { safeParse: (value) => ({ success: true, data: value }) },
      apply: (value) => {
        late.push(value)
        return { outcome: 'done' }
      },
    })
    await d.settings.idle()
    expect(late).toEqual([{ anything: true }])
    expect(listDaemonSettings(d.database)[0]).toMatchObject({
      key: 'from-a-newer-server',
      actedOnRevision: 4,
      outcome: 'done',
      reason: null,
    })
  })

  it('drops a setting whose scope no longer exists (test 6) and keeps confirmations', async () => {
    const d = daemon(tempDir('daemon-settings-'), heldGuard())
    const dropped: string[] = []
    d.settings.registerSettingHandler('hibernation', {
      schema: policySchema,
      apply: () => ({ outcome: 'done' }),
      dropped: (id) => {
        dropped.push(id.scopeId)
      },
    })
    d.settings.start()
    d.settings.receive(set(1, { minutes: 30 }, 'm1'))
    d.settings.receive(set(2, { minutes: 15 }, 'm2'))
    await d.settings.idle()

    d.settings.receive({
      type: 'machineSettingsConfirm',
      settings: [{ scope: 'machine', scopeId: 'm2', key: 'hibernation', actedOnRevision: 2 }],
    })
    d.settings.receive({
      type: 'machineSettingDrop',
      scope: 'machine',
      scopeId: 'm1',
      key: 'hibernation',
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(dropped).toEqual(['m1'])
    expect(listDaemonSettings(d.database)).toMatchObject([
      { scopeId: 'm2', actedOnRevision: 2, confirmedRevision: 2 },
    ])
    expect(d.settings.currentSetting('machine', 'm1', 'hibernation')).toBeUndefined()
  })

  it('sends nothing while the link has not accepted settings', async () => {
    const d = daemon(tempDir('daemon-settings-'), heldGuard())
    d.settings.registerSettingHandler('hibernation', {
      schema: policySchema,
      apply: () => ({ outcome: 'done' }),
    })
    d.settings.start()
    d.settings.receive(set(1, { minutes: 30 }))
    await d.settings.idle()
    d.settings.linkUp()
    expect(d.sent).toEqual([])
  })
})
