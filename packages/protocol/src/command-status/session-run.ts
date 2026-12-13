import { defineCommandStatus } from './define'

/**
 * A start or resume keeps its status on the session row (POD-8019). This declaration only
 * supplies its words: the command kind has no effect record and a newer desired state cancels
 * it. There is no separate cancel action for a start.
 */
export const sessionRunStatus = defineCommandStatus({
  kind: 'session.run',
  title: 'Start the session',
  running: 'Starting…',
  cancel: 'never',
  reasons: {
    'session-archived': 'The session is archived. Restore it, then start it again.',
    'no-resume-ref': 'The session has no saved conversation to resume. Start a new session.',
    'session-moved': 'The session moved to another machine. Start it again on its current machine.',
    'unknown-session': 'The session no longer exists. Start a new session.',
    'not-allowed':
      'You may no longer start this session with its login. Check your workspace access and choose an available login, then try again.',
    'not-running': 'The session is no longer running, so it was not restarted. Start it again.',
    'session-ended': 'The session ended before its start reached the machine. Start a new session.',
    'invalid-selection':
      'The selected model or effort is unavailable. Choose another selection and start the session again.',
    'work-folder-unavailable':
      'The session’s work folder is unavailable. Check its repository and worktree, then try again.',
    'start-lost':
      '{machine} lost the start. Check whether the session is running before trying again.',
    'start-cancelled': 'The session start was cancelled. Start it again when you are ready.',
    'start-failed':
      'The session could not be started. Check the machine and login, then try again.',
  },
})
