/** Folder picker writes, saved as commands (POD-8061). Paths and names are published; no text. */
import type { FolderCommandResult } from '../messages/machine-commands'
import { defineCommandStatus } from './define'

const reasons = {
  refused: 'The change was refused. See the detail.',
  registered:
    'The folder holds a registered repository. Remove the registration before renaming it.',
  'dir-op': 'The machine could not change the folder. See the detail.',
  'lost-track': 'The machine restarted during the change. Check the folder before trying again.',
  'not-done': 'The change did not finish. Try again.',
  'already-exists': 'The folder already exists',
  'not-allowed-here': 'This machine cannot host repositories. See the detail.',
  'machine-unknown': 'The machine no longer exists.',
  'path-invalid': 'The machine returned an invalid folder path.',
  'prefix-unavailable': 'The repository prefix is unavailable.',
  'repo-busy': 'The repository was busy; try again',
  'git-locked': 'Git is locked by another process. See the detail, then try again.',
} as const

const detail = (result: Partial<FolderCommandResult>) => (result.error ? [result.error] : undefined)
const common = { cancel: 'before-start' as const, reasons, detail }
export const folderCreateStatus = defineCommandStatus<Partial<FolderCommandResult>>({
  ...common,
  kind: 'folder.create',
  title: 'Create folder',
  running: 'Creating the folder',
  done: () => 'Created',
})
export const folderRenameStatus = defineCommandStatus<Partial<FolderCommandResult>>({
  ...common,
  kind: 'folder.rename',
  title: 'Rename folder',
  running: 'Renaming the folder',
  done: () => 'Renamed',
})
export const repoCreateStatus = defineCommandStatus<Partial<FolderCommandResult>>({
  ...common,
  kind: 'repo.create',
  title: 'Create repository',
  running: 'Creating the repository',
  done: () => 'Created and registered',
})
