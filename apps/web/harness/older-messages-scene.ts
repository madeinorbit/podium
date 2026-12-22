/** The scenes of the older-messages note (POD-9195), shared by the web and the phone page. */
import { type OlderMessagesReason, olderMessagesNote } from '@podium/client-core/values'
import type { TranscriptItem } from '@podium/model'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 14, minute)).toISOString()

export const items: TranscriptItem[] = [
  { id: 'q1', role: 'user', ts: at(2), text: 'Does the export keep the column order now?' },
  {
    id: 'a1',
    role: 'assistant',
    ts: at(4),
    answer: true,
    text: 'Yes. The export reads the columns in the order the table shows them, and a test covers it.',
  },
  { id: 'q2', role: 'user', ts: at(9), text: 'Good. Add the totals row too.' },
  {
    id: 'a2',
    role: 'assistant',
    ts: at(15),
    answer: true,
    text: 'Added. The totals row is the last line of the file, and empty columns stay empty.',
  },
]

/** `?why=<reason>` and `&empty=1`. */
export function sceneNote(params: URLSearchParams): { note: string | null; empty: boolean } {
  const empty = params.get('empty') === '1'
  return {
    empty,
    note: olderMessagesNote(
      {
        reason: (params.get('why') ?? 'loading') as OlderMessagesReason,
        machine: 'studio',
        empty,
        oldestAt: empty ? undefined : Date.parse(at(2)),
      },
      new Date(Date.UTC(2026, 11, 22, 12)),
    ),
  }
}
