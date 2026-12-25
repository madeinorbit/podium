import { describe, expect, it } from 'vitest'
import { launchRefusal } from './launch-refusal'

const base = {
  refusal: 'Studio is offline.',
  agentLabel: 'Codex',
  picked: false,
  anyMachineWorks: false,
  machines: [{ name: 'Studio', online: true, reconnecting: false, denied: false }],
}

describe('launchRefusal', () => {
  it('offers any machine when only the picked one refuses', () => {
    expect(launchRefusal({ ...base, picked: true, anyMachineWorks: true })).toEqual({
      text: 'Studio is offline.',
      action: 'any-machine',
    })
  })

  it('tells offline, no access, no copy and no agent apart', () => {
    const studio = { name: 'Studio', online: true, reconnecting: false, denied: false }
    const text = (machines: typeof base.machines) => launchRefusal({ ...base, machines }).text
    expect(text([])).toContain('No machine has this project')
    expect(text([{ ...studio, online: false }])).toContain('Studio is offline')
    expect(text([{ ...studio, reconnecting: true }])).toBe('Reconnecting to Studio…')
    expect(text([{ ...studio, denied: true }])).toContain('do not have access')
    expect(launchRefusal(base).action).toBe('set-up-agents')
  })
})
