import { describe, expect, it } from 'vitest'
import { composeNotice } from './compose-notice'

const ready: Parameters<typeof composeNotice>[0] = {
  loading: false,
  connected: true,
  hasMachines: true,
  canAddProject: true,
  hasProject: true,
  hasCheckout: true,
  machineDenied: false,
  canSave: true,
  shell: false,
  machineOnline: true,
  ready: true,
  signInFirst: false,
  readiness: { state: 'ready' },
  agentLabel: 'Codex',
  projectLabel: 'podium',
  machineLabel: 'Studio',
  hasPrompt: true,
  attachmentCount: 0,
}

describe('composeNotice', () => {
  it('says nothing when the task can start, or while the choices load', () => {
    expect(composeNotice(ready)).toBeUndefined()
    expect(composeNotice({ ...ready, loading: true, hasProject: false })).toBeUndefined()
  })

  it('names a missing project as missing, never as not checked out', () => {
    const notice = composeNotice({ ...ready, hasProject: false, hasCheckout: false, ready: false })
    expect(notice?.text).toContain('There is no project yet')
    expect(notice?.text).not.toContain('checked out')
    expect(notice?.action).toBe('add-project')
  })

  it('asks for a machine before a project', () => {
    const none = { ...ready, hasMachines: false, hasProject: false, canAddProject: false }
    expect(composeNotice(none)?.action).toBe('open-settings')
  })

  it('offers the setup sheet for an agent that is not installed', () => {
    const missing = composeNotice({ ...ready, ready: false, readiness: { state: 'missing' } })
    expect(missing).toEqual({
      text: 'Codex is not installed on Studio.',
      action: 'set-up-agents',
    })
  })
})
