import { defineCommandStatus } from './define'

/** The words of a session that is moving to another machine (POD-8058 rule 22). */
const HANDOFF_OPEN = 'The session is moving to another machine; try again when it is there'

/**
 * A running session's model or effort change (POD-8065). Its published input is the patch the
 * person chose (model, effort) and the session; its result says when the change bites and what
 * the driver granted. A refusal of the driver keeps its own words in the result (`detail`).
 */
export const sessionConfigureStatus = defineCommandStatus<
  { ok?: true; effective?: 'immediate' | 'next-turn'; reason?: string; detail?: string },
  | 'not_running'
  | 'needs_user'
  | 'unsupported'
  | 'invalid_value'
  | 'busy'
  | 'session_ended'
  | 'refused'
  | 'too-late'
  | 'timed-out'
  | 'handoff-open'
>({
  kind: 'session.configure',
  title: 'Change model',
  running: 'Changing the model…',
  done: (result) =>
    result.effective === 'immediate' ? 'Changed' : 'Changed from the next message',
  cancel: 'before-start',
  detail: (result) => (result.detail ? [result.detail] : undefined),
  reasons: {
    not_running: 'The session is not running, so its model was not changed.',
    needs_user: 'The agent is waiting for you. Answer it, then change the model.',
    unsupported: "This session's model cannot change while it runs.",
    invalid_value: 'The agent program cannot take that value. Pick another one.',
    busy: 'The agent is busy. Try again when it is idle.',
    session_ended: 'The session ended, so its model was not changed.',
    refused: 'The agent program refused the change. The session runs as before.',
    'too-late':
      'Too late: {machine} got the change after a minute, so it was not made. The session runs as before.',
    'timed-out':
      '{machine} did not confirm the change in time. The session runs as before; check the model and try again.',
    'handoff-open': HANDOFF_OPEN,
  },
})

/**
 * Compacting a running session's context now (POD-8065). `succeeded` means the driver accepted
 * it; the compaction itself is seen in the conversation.
 */
export const sessionCompactStatus = defineCommandStatus<
  { ok?: true; reason?: string; detail?: string },
  | 'busy'
  | 'unsupported'
  | 'not_running'
  | 'needs_user'
  | 'refused'
  | 'too-late'
  | 'timed-out'
  | 'handoff-open'
  | 'interrupted-by-restart'
>({
  kind: 'session.compact',
  title: 'Compact context',
  running: 'Compacting…',
  done: () => 'Compaction started',
  cancel: 'before-start',
  detail: (result) => (result.detail ? [result.detail] : undefined),
  reasons: {
    busy: 'The agent is in a turn. Compact when it is idle.',
    unsupported: 'This agent program cannot compact on request.',
    not_running: 'The session is not running, so it was not compacted.',
    needs_user: 'The agent is waiting for you. Answer it, then compact.',
    refused: 'The agent program refused to compact now.',
    'too-late':
      'Too late: {machine} got the request after a minute, so the context was not compacted.',
    'timed-out':
      '{machine} did not confirm the compaction in time. Check the conversation; it may have run.',
    'handoff-open': HANDOFF_OPEN,
    'interrupted-by-restart': 'Check the conversation; the compaction may have run.',
  },
})
