/**
 * `@podium/protocol/command-status` (POD-8015): what a person reads about a machine command, one
 * declaration per kind. Its own entry, with no wire schema and no daemon code behind it: the
 * web app and the phone load it on their first paint.
 *
 * Every kind's declaration is imported here, so `commandStatusOf(kind)` knows it in every
 * process that imports this entry.
 */

export {
  type AnyCommandStatus,
  type CommandCancelRule,
  type CommandEndView,
  type CommandRecordEnd,
  type CommandRecordView,
  type CommandStatusDeclaration,
  commandStatusKinds,
  commandStatusOf,
  defineCommandStatus,
} from './define'
export { fileWriteStatus } from './file-write'
export { folderCreateStatus, folderRenameStatus, repoCreateStatus } from './folders'
export {
  HARNESS_COMMAND_STATUSES,
  harnessBackStatus,
  harnessCheckStatus,
  harnessInstallStatus,
  harnessPauseStatus,
  harnessRemoveChangesStatus,
  harnessRemoveHomeStatus,
  harnessRemoveStatus,
  harnessResumeStatus,
  harnessTakeSettingsStatus,
} from './harness'
export {
  ISSUE_GIT_STATUSES,
  issueMergeStatus,
  issuePrStatus,
  issueRebaseStatus,
} from './issue-git'
export { machineUninstallStatus, UNINSTALL_HOSTS_SERVER_TEXT } from './machine-uninstall'
export {
  ABANDONED_REASON,
  COMMAND_REASONS,
  type CommandReason,
  isCommandReason,
  withMachine,
} from './reasons'
export {
  desktopClearSignInsStatus,
  HOME_MAY_REMAIN,
  homeRemoveStatus,
  LOGIN_MAY_REMAIN,
  loginRemoveStatus,
  NOT_CONNECTED,
} from './removals'
export { repoCloneStatus, SECRET_IN_URL_TEXT } from './repo-clone'
export {
  type SessionInterruptResult,
  STOP_RETRACTED,
  sessionInterruptStatus,
} from './session-interrupt'
export { sessionCompactStatus, sessionConfigureStatus } from './session-model'
export { sessionParkStatus } from './session-park'
export { sessionRunStatus } from './session-run'
export {
  type CommandStatusInput,
  type CommandStatusText,
  type CommandStatusTone,
  commandReasonText,
  commandStatusText,
} from './text'
export { uploadPlaceStatus } from './upload-place'
export {
  type PeekCleanResult,
  peekCleanStatus,
  WORKSPACE_PEEK_RECORD_KIND,
  type WorkspacePeekResult,
  workspacePeekStatus,
} from './workspace-peek'
export { WORK_FOLDER_FAILURE_TEXT, worktreeEnsureStatus } from './worktree-ensure'
export { worktreeFreeStatus } from './worktree-free'
export { worktreeRemoveStatus } from './worktree-remove'
