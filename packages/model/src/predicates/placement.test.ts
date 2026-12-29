import { describe, expect, it } from 'vitest'
import { asMachineId } from '../ids/brands'
import { machineRejection, runAgent } from './machine-capability'
import { agentCapabilityRejection, preferredMachineChoices } from './machine-selection'
import {
  CLOUD_OPTIONS_WITH_MACHINE,
  cloudPlaceFromFlags,
  placeFields,
  readPlacement,
  resolveSandboxChoice,
  type SandboxStartFacts,
  sandboxStartProgress,
} from './placement'

const laptop = asMachineId('laptop')

describe('a machine, or the cloud', () => {
  it('reads every way to say it', () => {
    expect(readPlacement({})).toBeUndefined()
    expect(readPlacement({ machineId: laptop })).toEqual({ kind: 'machine', machineId: laptop })
    expect(readPlacement({ machineId: null })).toEqual({ kind: 'automatic' })
    expect(readPlacement({ machineId: 'cloud' })).toEqual({ kind: 'cloud', place: {} })
    expect(readPlacement({ cloud: { size: 'small' } })).toEqual({
      kind: 'cloud',
      place: { size: 'small' },
    })
    expect(() => readPlacement({ machineId: laptop, cloud: {} })).toThrow(
      CLOUD_OPTIONS_WITH_MACHINE,
    )
    // On a task's record the pin and the wish exclude each other.
    expect(placeFields({ machineId: 'cloud' })).toEqual({ machineId: null, cloudPlace: {} })
    expect(placeFields({ machineId: laptop })).toEqual({ machineId: laptop, cloudPlace: null })
    expect(placeFields({})).toEqual({})
  })

  it('reads the command line, and names the flag that is wrong', () => {
    expect(cloudPlaceFromFlags({ machine: 'laptop' })).toBeUndefined()
    expect(cloudPlaceFromFlags({ machine: 'cloud', sandbox: 'own', size: 'large' })).toEqual({
      sandbox: 'own',
      size: 'large',
    })
    expect(() => cloudPlaceFromFlags({ machine: 'laptop', size: 'large' })).toThrow('--size')
    expect(() => cloudPlaceFromFlags({ machine: 'cloud', size: 'huge' })).toThrow(
      'small, medium, large',
    )
  })

  it('takes the first answer for which sandbox', () => {
    expect(resolveSandboxChoice({})).toBe('task')
    expect(resolveSandboxChoice({ member: 'own' })).toBe('own')
    expect(resolveSandboxChoice({ parents: 'parent', member: 'own' })).toBe('parent')
    expect(resolveSandboxChoice({ task: 'task', parents: 'parent' })).toBe('task')
    expect(resolveSandboxChoice({ start: laptop, task: 'own' })).toBe(laptop)
  })
})

describe('a sandbox among the machines', () => {
  const made = {
    id: 'box',
    name: 'Cloud sandbox',
    online: false,
    sandbox: true,
    serviceAssignment: { server: false, agentExecution: true },
    availability: { daemon: false },
  }

  it('is never offered, and before its first report has the agents of the image', () => {
    expect(preferredMachineChoices([made])).toEqual([])
    expect(agentCapabilityRejection(made, 'codex')).toBeUndefined()
    expect(machineRejection(made, runAgent('claude-code'))).toBeUndefined()
    expect(agentCapabilityRejection(made, 'hermes')).toBe('harness-missing')
    expect(agentCapabilityRejection({ ...made, use: 'denied' as const }, 'codex')).toBe(
      'unauthorized',
    )
    // The same row without the mark is an offline machine; with a report it speaks for itself.
    expect(agentCapabilityRejection({ ...made, sandbox: false }, 'codex')).toBe('offline')
    expect(agentCapabilityRejection({ ...made, inventory: { agents: [] } }, 'codex')).toBe(
      'offline',
    )
  })
})

describe('what a person sees while a sandbox starts', () => {
  const facts = (patch: Partial<SandboxStartFacts> & { power?: string }): SandboxStartFacts => {
    const { power = 'awake', ...rest } = patch
    return {
      cloud: {
        powerDesired: 'awake',
        powerObserved: power as SandboxStartFacts['cloud']['powerObserved'],
        failureReason: power === 'failed' ? 'No room.' : null,
        observedAt: '2026-12-28T10:00:00.000Z',
        createdAt: '2026-12-28T10:00:00.000Z',
      },
      online: false,
      codeOpen: true,
      loginOpen: false,
      runOpen: true,
      ...rest,
    }
  }

  it.each([
    ['being made', facts({ power: 'provisioning' }), 'sandbox'],
    ['waking', facts({ power: 'waking', codeOpen: false }), 'sandbox'],
    ['up, its daemon not there yet', facts({}), 'connecting'],
    [
      'connected, though its report was lost',
      facts({ power: 'provisioning', online: true }),
      'code',
    ],
    [
      'preparing',
      facts({ online: true, codeOpen: false, setupOpen: true, loginOpen: true }),
      'setup',
    ],
    ['cloned', facts({ online: true, codeOpen: false, loginOpen: true }), 'signing-in'],
    ['signed in', facts({ online: true, codeOpen: false }), 'agent'],
    ['running', facts({ online: true, codeOpen: false, runOpen: false }), undefined],
  ])('%s', (_what, given, step) => {
    const progress = sandboxStartProgress(given)
    expect(progress.step).toBe(step)
    expect(progress.failure).toBeUndefined()
  })

  it('names the step that failed and why', () => {
    expect(
      sandboxStartProgress(facts({ power: 'failed', codeOpen: false, runOpen: false })),
    ).toEqual({ step: 'sandbox', done: [], failure: 'No room.' })
    expect(
      sandboxStartProgress(
        facts({ online: true, codeOpen: false, runOpen: false, startFailure: 'Not signed in.' }),
      ),
    ).toEqual({
      step: 'agent',
      done: ['sandbox', 'connecting', 'code', 'setup', 'signing-in'],
      failure: 'Not signed in.',
    })
  })
})
