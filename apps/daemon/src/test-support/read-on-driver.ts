/**
 * A TERMINAL DRIVER'S ITEM SIDE, FOR A TEST THAT RUNS THE SERVER TOO (POD-9567): the real read-on
 * and its gate over a list that stands for the agent's file. A server test takes it from here,
 * because only the daemon may take the harness's host entry.
 */
import {
  type AgentSessionHandle,
  ReadOnGate,
  type ReadOnOutcome,
  type ReadOnStart,
  readOnOnce,
} from '@podium/harness/driver/host'
import type { SessionId, TranscriptItem } from '@podium/model'

export function readOnDriver(input: {
  readonly sessionId: SessionId
  /** The agent's file, oldest first; the test appends to it. */
  readonly file: readonly TranscriptItem[]
  /** A finished item leaves the driver. */
  readonly send: (item: TranscriptItem) => void
}): { readonly handle: AgentSessionHandle; readonly emit: (item: TranscriptItem) => void } {
  const holder: { readOnGate: ReadOnGate; readingOn?: Promise<ReadOnOutcome> } = {
    readOnGate: new ReadOnGate(),
  }
  const emit = (item: TranscriptItem): void => {
    if (!holder.readOnGate.hold(item)) input.send(item)
  }
  const handle = {
    binding: { sessionId: input.sessionId, driver: 'claude-terminal', family: 'terminal' },
    readOn: (start: ReadOnStart) =>
      readOnOnce(holder, {
        start,
        history: async () => ({ items: [...input.file], hasMore: false }),
        emit,
        current: () => true,
      }),
  } as unknown as AgentSessionHandle
  return { handle, emit }
}
