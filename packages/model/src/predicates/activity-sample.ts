/** What a moment of a session's history shows in a timeline; `off`: its agent had ended. */
export type ActivitySampleKind = 'working' | 'attention' | 'idle' | 'off'

const KIND: Readonly<Record<string, ActivitySampleKind>> = {
  working: 'working',
  blocked: 'attention',
  error: 'attention',
  // The old detection's phases, on rows from before POD-9453.
  compacting: 'working',
  needs_user: 'attention',
  errored: 'attention',
  ended: 'off',
}

/**
 * One sample of `sessions.activityHistory`: what the agent did from then on, in the words of
 * `AgentState`, or of the old detection on an older row. A timeline reads them through here.
 */
export function activitySample(sample: { readonly at: string; readonly phase: string }): {
  at: number
  kind: ActivitySampleKind
} {
  return { at: Date.parse(sample.at), kind: KIND[sample.phase] ?? 'idle' }
}
