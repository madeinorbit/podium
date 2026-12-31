/**
 * WHETHER THIS MACHINE COPIES ITS CHATS UP (POD-9520), over the daemon's own settings store: on
 * while there is no setting, off while there is one, across a restart, and told when it changes.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openDaemonDatabase } from '../db'
import { createDaemonSettings } from '../settings'
import { TranscriptCopies } from './copies'

const MACHINE = 'copies-machine'
const id = { scope: 'machine', scopeId: MACHINE, key: 'transcript-copies' } as const
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'transcript-copies-'))
  for (const name of ['state', 'db']) mkdirSync(join(dir, name))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('on without the setting, off with it, on again when it is dropped; it survives a restart', async () => {
  const guard = acquireStateRootLock({ stateDir: join(dir, 'state'), instanceUuid: randomUUID() })
  const open = () => {
    const database = openDaemonDatabase({ dir: join(dir, 'db'), guard })
    const settings = createDaemonSettings({ database, send: () => {}, canSend: () => false })
    const copies = new TranscriptCopies(settings, () => MACHINE)
    const heard: boolean[] = []
    copies.onChange((on) => heard.push(on))
    settings.start()
    return { database, settings, copies, heard }
  }
  const first = open()
  expect(first.copies.on()).toBe(true)
  first.settings.receive({
    type: 'machineSettingSet',
    ...id,
    revision: 1,
    value: { keep: false },
  })
  expect(first.copies.on()).toBe(false)
  await first.settings.idle()
  expect(first.heard).toEqual([false])
  first.settings.close()
  first.copies.close()
  first.database.close()

  const second = open()
  expect(second.copies.on()).toBe(false)
  second.settings.receive({ type: 'machineSettingDrop', ...id })
  await Promise.resolve()
  await second.settings.idle()
  expect(second.copies.on()).toBe(true)
  await new Promise((resolve) => setImmediate(resolve))
  expect(second.heard).toEqual([true])
  second.settings.close()
  second.database.close()
  guard.release()
})

test('a daemon without settings copies', () => {
  expect(new TranscriptCopies(undefined, () => MACHINE).on()).toBe(true)
})
