import { describe, expect, it } from 'vitest'
import { ControlMessage } from './control'
import { DaemonMessage } from './daemon'
import {
  HARNESS_COMMAND_KINDS,
  HarnessCommandBody,
  HarnessCommandChange,
  HarnessCommandResult,
  HarnessInstallAction,
} from './installs'
import { MACHINE_COMMAND_KINDS } from './machine-commands'
import { CONTROL_PLANE_CLASS, DAEMON_PLANE_CLASS } from './message-class'

const OLD_FRAMES = [
  'Install',
  'Check',
  'Back',
  'Pause',
  'Resume',
  'TakeSettings',
  'RemoveChanges',
  'Remove',
  'HomeRemove',
  'CancelInstall',
] as const

/** Every key, at any depth, of a JSON value. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf)
  if (value === null || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)])
}

describe('managed harness actions as machine commands (POD-8074)', () => {
  it('names one machine command kind per action, each in the kind list', () => {
    expect(Object.keys(HARNESS_COMMAND_KINDS).sort()).toEqual(
      [...HarnessInstallAction.options].sort(),
    )
    for (const kind of Object.values(HARNESS_COMMAND_KINDS)) {
      expect(MACHINE_COMMAND_KINDS as readonly string[]).toContain(kind)
    }
  })

  it.each(OLD_FRAMES)('the %s request and result frames are gone', (action) => {
    const request = { type: `harness${action}Request`, requestId: 'r', harness: 'codex' }
    const reply = { type: `harness${action}Result`, requestId: 'r', ok: true }
    expect(ControlMessage.safeParse(request).success).toBe(false)
    expect(DaemonMessage.safeParse(reply).success).toBe(false)
    expect(Object.hasOwn(CONTROL_PLANE_CLASS, request.type)).toBe(false)
    expect(Object.hasOwn(DAEMON_PLANE_CLASS, reply.type)).toBe(false)
  })

  it('takes a harness and, for a home removal, the conversations shown', () => {
    expect(HarnessCommandBody.parse({ harness: 'codex' })).toEqual({ harness: 'codex' })
    expect(
      HarnessCommandBody.parse({ harness: 'codex', confirmedConversations: ['c-1'] }),
    ).toEqual({ harness: 'codex', confirmedConversations: ['c-1'] })
    expect(HarnessCommandBody.safeParse({ harness: '../outside' }).success).toBe(false)
  })

  it('a result never carries a file content: no prior, no contents, no value', () => {
    const change = HarnessCommandChange.parse({
      id: 1,
      path: '/home/person/.codex/config.toml',
      kind: 'json-key',
      status: 'restored',
      // A stray field of the old change record is dropped, never passed on.
      prior: { contents: 'api_key = "secret"' },
      edit: { kind: 'json-key', path: ['a'], value: 'secret' },
    })
    const result = HarnessCommandResult.parse({ outcome: 'restored', changes: [change] })
    expect(keysOf(result)).not.toContain('prior')
    expect(keysOf(result)).not.toContain('contents')
    expect(keysOf(result)).not.toContain('value')
    expect(JSON.stringify(result)).not.toContain('secret')
  })
})
