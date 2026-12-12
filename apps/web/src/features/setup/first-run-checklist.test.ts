import { describe, expect, it } from 'vitest'
import {
  type ChecklistMachine,
  checklistState,
  reportedAgents,
  showsChecklist,
} from './first-run-checklist'

/** A machine paired to a new workspace, as the creator's catalog shows it. */
const laptop = (patch: Record<string, unknown> = {}): ChecklistMachine =>
  ({
    id: 'machine-laptop',
    name: 'laptop',
    // A machine that runs agents: the daemon is assigned (not a server-only host).
    serviceAssignment: { server: false, agentExecution: true },
    online: true,
    inventory: {
      agents: [
        { kind: 'claude-code', installed: true },
        { kind: 'codex', installed: true },
        { kind: 'grok', installed: false },
      ],
    },
    ...patch,
  }) as unknown as ChecklistMachine

const empty: { machines: ChecklistMachine[]; sessionStarted: boolean; invited: boolean } = {
  machines: [],
  sessionStarted: false,
  invited: false,
}

describe('each step ticks itself from live data', () => {
  it('starts with nothing done', () => {
    const state = checklistState(empty)
    expect(state).toMatchObject({ paired: false, online: null, offline: null, done: 0 })
  })

  it('ticks the machine once one is online, naming what it reported', () => {
    const state = checklistState({ ...empty, machines: [laptop()] })
    expect(state.paired).toBe(true)
    expect(state.online?.name).toBe('laptop')
    expect(state.agents).toEqual(['claude-code', 'codex'])
    expect(state.done).toBe(1)
  })

  it('does not tick a paired machine that is offline, but names it', () => {
    const state = checklistState({ ...empty, machines: [laptop({ online: false })] })
    expect(state.paired).toBe(false)
    expect(state.offline?.name).toBe('laptop')
    expect(state.done).toBe(0)
  })

  it('ignores a machine this person may not use', () => {
    const state = checklistState({ ...empty, machines: [laptop({ use: 'denied' })] })
    expect(state).toMatchObject({ paired: false, offline: null })
  })

  it('ticks the session and the invitation independently', () => {
    expect(checklistState({ ...empty, sessionStarted: true }).done).toBe(1)
    expect(checklistState({ ...empty, invited: true }).done).toBe(1)
    expect(checklistState({ machines: [laptop()], sessionStarted: true, invited: true }).done).toBe(
      3,
    )
  })

  it('falls back to the harness history when the inventory has not arrived', () => {
    expect(
      reportedAgents(
        laptop({
          inventory: null,
          harnessVersions: [
            { harness: 'codex', version: '1', firstSeen: '2026-12-01' },
            { harness: 'codex', version: '2', firstSeen: '2026-12-02' },
          ],
        }),
      ),
    ).toEqual(['codex'])
  })
})

describe('who sees the checklist, and when it gives way to the composer', () => {
  const state = (facts: Partial<typeof empty> = {}) => checklistState({ ...empty, ...facts })
  const base = { creator: true, hosted: true, dismissed: false }

  it('shows to the creator of an empty hosted workspace', () => {
    expect(showsChecklist({ ...base, state: state() })).toBe(true)
  })

  it('stays while a machine is online but nothing has started', () => {
    expect(showsChecklist({ ...base, state: state({ machines: [laptop()] }) })).toBe(true)
  })

  it('gives way once a machine is online and a session started', () => {
    expect(
      showsChecklist({ ...base, state: state({ machines: [laptop()], sessionStarted: true }) }),
    ).toBe(false)
  })

  it('never shows to someone who joined, or after it was put away', () => {
    expect(showsChecklist({ ...base, creator: false, state: state() })).toBe(false)
    expect(showsChecklist({ ...base, dismissed: true, state: state() })).toBe(false)
  })

  it('on a self-hosted server, shows only while no machine can run agents', () => {
    expect(showsChecklist({ ...base, hosted: false, state: state() })).toBe(true)
    expect(showsChecklist({ ...base, hosted: false, state: state({ machines: [laptop()] }) })).toBe(
      false,
    )
  })
})
