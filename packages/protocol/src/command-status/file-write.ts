/**
 * `file.write` AS A PERSON SEES IT (POD-8060): saving a file from the editor. The record shows
 * the path, the size and the base it was saved against, never the text.
 *
 * A save waits for its machine at most a minute (`start-by-passed` after that). Once the machine
 * has it, the person may "Stop waiting" while the machine is offline (`abandon`): the record ends
 * `unknown`, `abandoned`, and the text leaves the server.
 */

import type { FileWriteCommandResult } from '../messages/machine-commands'
import { defineCommandStatus } from './define'

type Result = Partial<FileWriteCommandResult>

export const fileWriteStatus = defineCommandStatus<
  Result,
  | 'conflict'
  | 'refused'
  | 'not-written'
  | 'write-failed'
  | 'timed-out'
  | 'handoff-open'
  | 'check-file'
  | 'abandoned'
>({
  kind: 'file.write',
  title: 'Save file',
  running: 'Saving',
  done: () => 'Saved',
  cancel: 'abandon',
  detail: (result) => (result.error ? [result.error] : undefined),
  reasons: {
    conflict: 'The file changed on the machine since you opened it. Reload it, then save again.',
    refused:
      'The file is not in a place Podium may write: inside .git, or outside a registered repository.',
    'not-written': 'The save did not reach the file. Save again.',
    'write-failed': '{machine} could not write the file. See the detail, then save again.',
    'timed-out': '{machine} took too long to save the file; nothing was written. Save again.',
    'handoff-open': 'The session is moving to another machine; try again when it is there',
    'check-file': '{machine} restarted while it saved the file. Check the file.',
    abandoned: 'The save may still reach the file when {machine} is back. Check the file.',
  },
})
