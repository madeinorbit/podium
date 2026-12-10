/**
 * THE HARNESS ACTIONS AS A PERSON SEES THEM (POD-8074): installing, checking, going back,
 * pausing, resuming, taking settings, undoing Podium's changes, removing an agent program and
 * deleting its Podium home on a machine. One declaration per kind.
 *
 * Progress has one channel, the machine's inventory overlay (`download`, `verify`, `setup`): the
 * record says waiting, running or how it ended, and the install screen reads the phase from the
 * machine. Only a running install can be cancelled (the machine stops the download or the
 * set-up; the installed release was never touched); everything else only before it starts.
 */

import type { HarnessCommandResult } from '../messages/installs'
import { type CommandStatusDeclaration, defineCommandStatus } from './define'

type Result = Partial<HarnessCommandResult>

/** Reasons every harness kind can end with. */
const COMMON = {
  'timed-out':
    '{machine} did not finish in time and stopped. Look at the agent program on {machine}, then try again.',
  interrupted: '{machine} restarted while it ran. Nothing of it was kept; try again.',
  'not-available':
    '{machine} cannot manage agent programs. Update Podium on {machine}, then try again.',
  'not-managed': 'Podium does not manage this agent program on {machine}.',
  busy: 'Another install of this agent program runs on {machine}. Try again when it has finished.',
  error: '{machine} could not do it. See the detail, then try again.',
} as const

/** The machine's own words, when it gave any. */
const detailOf = (result: Result): readonly string[] | undefined =>
  result.detail ? [result.detail] : undefined

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`

function declare<Reason extends string>(
  declaration: Omit<CommandStatusDeclaration<Result, Reason | keyof typeof COMMON>, 'reasons'> & {
    readonly reasons: Readonly<Record<Reason, string>>
  },
): CommandStatusDeclaration<Result, Reason | keyof typeof COMMON> {
  return defineCommandStatus<Result, Reason | keyof typeof COMMON>({
    detail: detailOf,
    ...declaration,
    reasons: { ...COMMON, ...declaration.reasons },
  })
}

export const harnessInstallStatus = declare({
  kind: 'harness.install',
  title: 'Install agent program',
  running: 'Installing',
  done: (result) => (result.version ? `Installed ${result.version}` : 'Installed'),
  // Today's cancel: the machine stops the download or the set-up; nothing is restored.
  cancel: 'any-time',
  reasons: {
    'already-installing': 'This agent program is already being installed on {machine}.',
    'install-failed':
      'The release did not install. The installed release is as before. See the detail.',
    'not-installable':
      'The vendor has no newer release Podium can install yet. See the detail.',
    'check-failed': '{machine} could not reach the vendor. Try again later.',
    'install-refused': 'Podium cannot install this agent program on {machine}. See the detail.',
    'vendor-updated': 'This agent program updates itself on {machine}.',
  },
})

export const harnessCheckStatus = declare({
  kind: 'harness.check',
  title: 'Check for an update',
  running: 'Checking for an update',
  done: (result) =>
    result.installed
      ? `Updated${result.version ? ` to ${result.version}` : ''}`
      : result.outcome === 'vendor-updated'
        ? 'The vendor updates it'
        : 'No update',
  cancel: 'before-start',
  reasons: {
    'install-failed':
      'The update did not install. The installed release is as before. See the detail.',
    'not-installable':
      'The vendor has no newer release Podium can install yet. See the detail.',
    'check-failed': '{machine} could not reach the vendor. Try again later.',
  },
})

export const harnessBackStatus = declare({
  kind: 'harness.back',
  title: 'Go back to the previous release',
  running: 'Going back',
  done: (result) => (result.version ? `Went back to ${result.version}` : 'Went back'),
  cancel: 'before-start',
  reasons: {
    'nothing-to-go-back-to': 'There is no previous release to go back to on {machine}.',
    // The runner's reason for a command it can not judge after a restart.
    'interrupted-by-restart': 'It may have run. Look at the installed version.',
  },
})

export const harnessPauseStatus = declare({
  kind: 'harness.pause',
  title: 'Pause updates',
  running: 'Pausing updates',
  done: () => 'Updates paused',
  cancel: 'before-start',
  reasons: {},
})

export const harnessResumeStatus = declare({
  kind: 'harness.resume',
  title: 'Resume updates',
  running: 'Resuming updates',
  done: () => 'Updates resumed',
  cancel: 'before-start',
  reasons: {},
})

export const harnessTakeSettingsStatus = declare({
  kind: 'harness.take-settings',
  title: 'Take my settings',
  running: 'Taking your settings',
  done: () => 'Settings taken',
  cancel: 'before-start',
  reasons: {
    'not-installed': 'Install the agent program for Podium on {machine} before taking settings.',
    'no-home': 'This agent program has no separate Podium home on {machine}.',
    'settings-failed': '{machine} could not take your settings. See the detail.',
  },
})

export const harnessRemoveChangesStatus = declare({
  kind: 'harness.remove-changes',
  title: 'Undo Podium’s changes',
  running: 'Undoing Podium’s changes',
  done: (result) => {
    const restored = (result.changes ?? []).filter((change) => change.status === 'restored')
    return restored.length === 0
      ? 'Nothing to undo'
      : `Undid ${plural(restored.length, 'change', 'changes')}`
  },
  cancel: 'before-start',
  shortfall: (result) =>
    (result.changes ?? []).some((change) => change.status === 'failed')
      ? 'restore-failed'
      : undefined,
  detail: (result) => {
    const lines = (result.changes ?? [])
      .filter((change) => change.status !== 'restored')
      .map((change) =>
        change.status === 'changed'
          ? `${change.path}: kept, it was changed after Podium wrote it`
          : `${change.path}: not restored${change.reason ? ` (${change.reason})` : ''}`,
      )
    return lines.length > 0 ? lines : detailOf(result)
  },
  reasons: {
    'restore-failed':
      'Some of Podium’s changes could not be undone; they are listed. Try again, or undo them by hand.',
  },
})

export const harnessRemoveStatus = declare({
  kind: 'harness.remove',
  title: 'Remove Podium’s copy',
  running: 'Removing Podium’s copy',
  done: (result) =>
    result.pendingSessions
      ? `Removal waits for ${plural(result.pendingSessions, 'running session', 'running sessions')}`
      : 'Podium’s copy removed',
  cancel: 'before-start',
  reasons: {},
})

export const harnessRemoveHomeStatus = declare({
  kind: 'harness.remove-home',
  title: 'Delete Podium home',
  running: 'Deleting the Podium home',
  done: () => 'Podium home deleted',
  cancel: 'before-start',
  reasons: {
    'no-home': 'This agent program has no separate Podium home on {machine}.',
    unconfirmed:
      'Look at the conversations in the home and confirm them before deleting it. Nothing was deleted.',
    'home-changed':
      'The conversations in this home changed. Look at them and confirm again. Nothing was deleted.',
    'home-in-use':
      'Remove Podium’s copy and wait for its running sessions to exit before deleting its home.',
  },
})

/** Every harness kind's declaration. */
export const HARNESS_COMMAND_STATUSES = [
  harnessInstallStatus,
  harnessCheckStatus,
  harnessBackStatus,
  harnessPauseStatus,
  harnessResumeStatus,
  harnessTakeSettingsStatus,
  harnessRemoveChangesStatus,
  harnessRemoveStatus,
  harnessRemoveHomeStatus,
] as const
