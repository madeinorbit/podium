import type { IssueRow, SessionStore } from '../../../store'
import type { IssueTextField } from '../../../store/types'

/** The task texts that keep a revision history (POD-6289). */
const ISSUE_TEXT_FIELDS = ['description', 'brief'] as const satisfies readonly IssueTextField[]

/** A row's description and brief, absent spelled `''` so a compare sees text. */
export function issueTexts(row: IssueRow): Record<IssueTextField, string> {
  return { description: row.description ?? '', brief: row.brief ?? '' }
}

export async function recordIssueTextRevisions(
  store: SessionStore,
  now: () => string,
  row: IssueRow,
  before: Record<IssueTextField, string>,
  rev: {
    actor: string | null
    onBehalfOf: string | null
    source: 'create' | 'edit' | 'restore'
    restoredFrom: number | null
  },
): Promise<IssueTextField[]> {
  const issues = store.issues
  const after = issueTexts(row)
  const at = now()
  const recorded: IssueTextField[] = []
  for (const field of ISSUE_TEXT_FIELDS) {
    if (after[field] === before[field]) continue
    if (rev.source !== 'create' && before[field] !== '') {
      if (!(await issues.hasIssueTextRevisions(row.id, field))) {
        await issues.appendIssueTextRevision({
          issueId: row.id,
          field,
          body: before[field],
          source: 'baseline',
          restoredFrom: null,
          issueRevision: null,
          actor: null,
          onBehalfOf: null,
          createdAt: at,
        })
      }
    }
    await issues.appendIssueTextRevision({
      issueId: row.id,
      field,
      body: after[field],
      source: rev.source,
      restoredFrom: rev.restoredFrom,
      issueRevision: row.revision ?? null,
      actor: rev.actor,
      onBehalfOf: rev.onBehalfOf,
      createdAt: at,
    })
    recorded.push(field)
  }
  return recorded
}
