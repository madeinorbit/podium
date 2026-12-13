import { commandStatusText, worktreeFreeStatus } from '@podium/protocol/command-status'
import { describe, expect, it } from 'vitest'
import { machineReachable, sessionTransition, sessionTransitionLabel } from './session-transition'

describe('sessionTransition (POD-6399)', () => {
  it('is nothing for a session nobody has edited', () => {
    expect(sessionTransition({})).toBeUndefined()
  })

  it('is on its way while the revision is ahead of the observed one', () => {
    expect(sessionTransition({ desired: 'stopped', revision: 2 })).toEqual({ kind: 'stopping' })
    expect(sessionTransition({ desired: 'hibernated', revision: 3, observedRevision: 2 })).toEqual({
      kind: 'hibernating',
    })
    expect(sessionTransition({ desired: 'running', revision: 2 })).toEqual({ kind: 'starting' })
  })

  it('says a start waits for its repository to be cloned onto its machine, untimed (POD-8115)', () => {
    const cloning = { status: 'starting' as const, startWait: 'cloning' as const, revision: 1 }
    expect(sessionTransition({ ...cloning, machineName: 'studio' })).toEqual({
      kind: 'cloning',
      machine: 'studio',
    })
    // Offline or not: the clone is saved and waits for the machine either way.
    expect(sessionTransition(cloning, false)).toEqual({ kind: 'cloning' })
    expect(sessionTransitionLabel({ kind: 'cloning', machine: 'studio' })).toBe(
      'Cloning onto studio… Stop or delete the session to cancel.',
    )
    expect(sessionTransitionLabel({ kind: 'cloning' })).toBe(
      'Cloning onto the machine… Stop or delete the session to cancel.',
    )
    // Once the clone ended, the start is an ordinary start.
    expect(sessionTransition({ status: 'starting', revision: 1 })?.kind).not.toBe('cloning')
  })

  it('names the step of a branch transfer and the machine it waits for (POD-8071)', () => {
    const at = (step: 'tips' | 'export' | 'import') => ({
      status: 'starting' as const,
      startWait: `branch-${step}` as const,
      revision: 1,
      machineName: 'studio',
    })
    expect(sessionTransition(at('tips'))).toEqual({
      kind: 'branch-transfer',
      step: 'tips',
      machine: 'studio',
    })
    // The session's machine offline: a leg it takes waits for it; the export runs elsewhere.
    expect(sessionTransition(at('import'), false)).toEqual({
      kind: 'branch-transfer',
      step: 'import',
      machine: 'studio',
      waiting: true,
    })
    expect(sessionTransition(at('export'), false)).toEqual({
      kind: 'branch-transfer',
      step: 'export',
      machine: 'studio',
    })
    expect(
      sessionTransitionLabel({ kind: 'branch-transfer', step: 'tips', machine: 'studio' }),
    ).toBe('Asking studio what it has… Stop or delete the session to cancel.')
    expect(
      sessionTransitionLabel({
        kind: 'branch-transfer',
        step: 'import',
        machine: 'studio',
        waiting: true,
      }),
    ).toBe(
      'Sending the branch to studio… waiting for studio. Stop or delete the session to cancel.',
    )
    expect(sessionTransitionLabel({ kind: 'branch-transfer', step: 'export' })).toBe(
      'Packing the branch on its machine… Stop or delete the session to cancel.',
    )
  })

  it('is nothing once the controller acknowledged it, whatever the status says', () => {
    // A session that exited on its own keeps desired running: not "Starting…".
    expect(
      sessionTransition({ desired: 'running', revision: 2, observedRevision: 2 }),
    ).toBeUndefined()
  })

  it('shows a refusal of the current revision, and not of an older one', () => {
    const refused = {
      desired: 'stopped' as const,
      revision: 2,
      observedRevision: 2,
      lifecycleFailure: { revision: 2, reason: 'unsaved changes' },
    }
    expect(sessionTransition(refused)).toEqual({
      kind: 'refused',
      desired: 'stopped',
      reason: 'unsaved changes',
    })
    expect(sessionTransitionLabel(sessionTransition(refused)!)).toBe(
      "Couldn't end — unsaved changes",
    )
    // The next edit (painted at revision 3) supersedes it.
    expect(sessionTransition({ ...refused, revision: 3 })).toEqual({ kind: 'stopping' })
  })

  it('says a resume waits for its machine while the machine is not connected (POD-7680)', () => {
    const resuming = { desired: 'running' as const, revision: 2, observedRevision: 1 }
    expect(sessionTransition(resuming, false)).toEqual({ kind: 'waiting-for-machine' })
    expect(sessionTransitionLabel({ kind: 'waiting-for-machine' })).toBe(
      'Waiting for the machine (offline)',
    )
    // A row that names its machine is waited for by name (POD-8068).
    expect(sessionTransition({ ...resuming, machineName: 'studio' }, false)).toEqual({
      kind: 'waiting-for-machine',
      machine: 'studio',
    })
    expect(sessionTransitionLabel({ kind: 'waiting-for-machine', machine: 'studio' })).toBe(
      'Waiting for studio (offline)',
    )
    // Connected, or not known: on its way as before.
    expect(sessionTransition(resuming, true)).toEqual({ kind: 'starting' })
    expect(sessionTransition(resuming)).toEqual({ kind: 'starting' })
    // Only a resume waits for the machine: a stop shows as on its way.
    expect(sessionTransition({ ...resuming, desired: 'stopped' }, false)).toEqual({
      kind: 'stopping',
    })
    // Acknowledged, or live: nothing.
    expect(sessionTransition({ ...resuming, observedRevision: 2 }, false)).toBeUndefined()
  })

  it.each([
    { status: 'starting' as const },
    {
      status: 'hibernated' as const,
      desired: 'running' as const,
      revision: 2,
      observedRevision: 1,
    },
  ])('uses the command strip’s offline waiting line for a $status session on web and phone', (row) => {
    const transition = sessionTransition({ ...row, machineName: 'build-box' }, false)
    if (!transition) throw new Error('the session should wait for its machine')
    const strip = commandStatusText(worktreeFreeStatus, {
      kind: worktreeFreeStatus.kind,
      status: 'pending',
      cancelRequested: false,
      machineOnline: false,
      machineName: 'build-box',
    })
    expect(sessionTransitionLabel(transition)).toBe('Waiting for build-box (offline)')
    expect(sessionTransitionLabel(transition)).toBe(strip.line)
  })

  it('says a new session waits for its machine while its row is starting and the machine is away (POD-7758)', () => {
    // A first start has no wish of its own: the row is `starting` from its creation.
    expect(sessionTransition({ status: 'starting' }, false)).toEqual({
      kind: 'waiting-for-machine',
    })
    // A pending launch painted as a starting row, with its wish to run.
    expect(
      sessionTransition({ status: 'starting', desired: 'running', revision: 1 }, false),
    ).toEqual({ kind: 'waiting-for-machine' })
    // Connected, or not known: no word of its own, as before.
    expect(sessionTransition({ status: 'starting' }, true)).toBeUndefined()
    expect(sessionTransition({ status: 'starting' })).toBeUndefined()
    // A stop of a starting row is a stop, not a wait.
    expect(
      sessionTransition({ status: 'starting', desired: 'stopped', revision: 2 }, false),
    ).toEqual({ kind: 'stopping' })
  })

  it('says a stop or hibernate waits for a machine that is not reachable (POD-8158)', () => {
    const stop = { desired: 'stopped' as const, revision: 2, observedRevision: 1 }
    const park = { desired: 'hibernated' as const, revision: 2, observedRevision: 1 }
    expect(sessionTransition(stop, true, false)).toEqual({
      kind: 'machine-unreachable',
      desired: 'stopped',
    })
    expect(sessionTransitionLabel({ kind: 'machine-unreachable', desired: 'stopped' })).toBe(
      'Machine not reachable. The session stops when it reconnects.',
    )
    expect(sessionTransitionLabel({ kind: 'machine-unreachable', desired: 'hibernated' })).toBe(
      'Machine not reachable. The session hibernates when it reconnects.',
    )
    expect(sessionTransition(park, undefined, false)).toEqual({
      kind: 'machine-unreachable',
      desired: 'hibernated',
    })
    // Reachable or unknown: on its way.
    expect(sessionTransition(stop, true, true)).toEqual({ kind: 'stopping' })
    expect(sessionTransition(stop)).toEqual({ kind: 'stopping' })
    // Acknowledged: nothing, reachable or not.
    expect(sessionTransition({ ...stop, observedRevision: 2 }, false, false)).toBeUndefined()
    // A resume keeps its own wait.
    expect(sessionTransition({ desired: 'running', revision: 2 }, false, false)).toEqual({
      kind: 'waiting-for-machine',
    })
  })

  it('a machine is reachable only when known online (POD-8158)', () => {
    expect(machineReachable({ online: true, onlineKnown: true })).toBe(true)
    expect(machineReachable({ online: false, onlineKnown: true })).toBe(false)
    // The live connection lost or not read yet: the link's holder is out of reach.
    expect(machineReachable({ online: false, onlineKnown: false })).toBe(false)
    expect(
      machineReachable({ online: true, onlineKnown: true, availability: { daemon: false } }),
    ).toBe(false)
  })
})
