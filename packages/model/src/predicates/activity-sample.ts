/** What a moment of a session's history shows in a timeline; `off`: its agent had ended. */
export type ActivitySampleKind = 'working' | 'attention' | 'idle' | 'off'

const KIND: Readonly<Record<string, ActivitySampleKind>> = {
  working: 'working',
  compacting: 'working',
  needs_user: 'attention',
  errored: 'attention',
  ended: 'off',
}

/**
 * One sample of `sessions.activityHistory`. The recorded history still names the old detection's
 * phases, and its rows stay as they were written, so a timeline reads them through here.
 */
export function activitySample(sample: { readonly at: string; readonly phase: string }): {
  at: number
  kind: ActivitySampleKind
} {
  return { at: Date.parse(sample.at), kind: KIND[sample.phase] ?? 'idle' }
}
