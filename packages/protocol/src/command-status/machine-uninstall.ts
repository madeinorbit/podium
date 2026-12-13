/**
 * `machine.uninstall` AS A PERSON SEES IT (POD-8116): the machine menu's "Uninstall Podium".
 *
 * The command waits for an offline machine and may be cancelled while it waits. Once the machine
 * has it, the machine undoes Podium's edits in its harness folders, schedules the removal of
 * Podium a few seconds later and reports; the server then removes the machine from the workspace.
 * When the report never arrives (the machine was gone before it could send it), the record stays
 * running and says so: removing the machine by hand ends it.
 */

import type { MachineUninstallCommandResult } from '../messages/uninstall'
import { defineCommandStatus } from './define'

type Result = Partial<MachineUninstallCommandResult>

/** The most kept edits a person is shown by name. */
const KEPT_EDITS_SHOWN = 10

/** Today's creation refusal for the machine that runs this server. */
export const UNINSTALL_HOSTS_SERVER_TEXT =
  'This machine runs the server. Run podium uninstall on it instead.'

export const machineUninstallStatus = defineCommandStatus<
  Result,
  | 'not-found'
  | 'hosts-server'
  | 'desktop-supervised'
  | 'server-mode'
  | 'edits-unreadable'
  | 'launch-failed'
  | 'interrupted'
>({
  kind: 'machine.uninstall',
  title: 'Uninstall Podium',
  // While it runs the machine has it and has not reported: the honest line for the case where
  // the report never comes (rule 16 of POD-8058).
  running:
    'Sent to {machine}. It has not confirmed. If the machine is gone, remove it from the list',
  done: (result) =>
    result.removesState === false
      ? 'Podium is being removed; its files stay on the machine. The machine leaves the workspace'
      : 'Podium is being removed. The machine leaves the workspace',
  cancel: 'before-start',
  detail: (result) => {
    const lines: string[] = []
    if (result.error) lines.push(result.error)
    const kept = (result.outcomes ?? []).filter((outcome) => outcome.status !== 'restored')
    for (const outcome of kept.slice(0, KEPT_EDITS_SHOWN)) {
      lines.push(`${outcome.file} (${outcome.harness}): ${outcome.reason ?? outcome.status}`)
    }
    if (kept.length > KEPT_EDITS_SHOWN) lines.push(`and ${kept.length - KEPT_EDITS_SHOWN} more`)
    if (result.removesState === false) {
      lines.push(
        "Podium's files stay on the machine until these are resolved. To remove them anyway, run podium uninstall --force there.",
      )
    }
    return lines.length > 0 ? lines : undefined
  },
  reasons: {
    'not-found': '{machine} is not in this workspace any more.',
    'hosts-server': UNINSTALL_HOSTS_SERVER_TEXT,
    'desktop-supervised':
      'The Podium desktop app runs Podium on {machine}. Quit the app and uninstall it there instead.',
    'server-mode': '{machine} runs the server. Run podium uninstall on it instead.',
    'edits-unreadable':
      'Podium could not read its record of edits on {machine}, so nothing was removed. Run podium uninstall there.',
    'launch-failed':
      'The edits on {machine} were undone, but the removal could not start. Run podium uninstall there.',
    interrupted:
      '{machine} restarted while uninstalling; it may have started removing Podium. If it does not come back, remove it from the list.',
  },
})
