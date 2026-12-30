import type { SessionId } from '../ids/brands'
import { resumeKey } from '../ids/keys'
export interface ResumableSession {
  sessionId: SessionId
  status: string
  activityAt?: string | null
  // LEGACY(remove-after: 2027-02): raw server rows use the old clock until POD-9453.
  lastActiveAt?: string | null
  resume?: { kind: string; value: string }
}

/**
 * Collapse duplicate session rows that point at the SAME underlying agent
 * conversation (same resume ref) — e.g. a Codex thread that surfaced twice on
 * resume. Keeps the most useful row per ref (live > starting >
 * hibernated > exited; ties break to the most-recently-active) and preserves
 * order. Sessions with no resume ref are distinct and never merged. Any resume
 * group containing an active row is preserved in full because native identity
 * metadata must never hide or redirect a live Podium session identity.
 */
export function dedupeSessionsByResume<S extends ResumableSession>(sessions: S[]): S[] {
  const rank = (s: S): number => {
    switch (s.status) {
      case 'live':
        return 3
      case 'starting':
        return 2
      case 'hibernated':
        return 1
      default:
        return 0 // exited
    }
  }
  const better = (a: S, b: S): S => {
    if (rank(a) !== rank(b)) return rank(a) > rank(b) ? a : b
    return (a.activityAt ?? a.lastActiveAt ?? '') >= (b.activityAt ?? b.lastActiveAt ?? '') ? a : b
  }
  // A live row is identified only by its Podium session id. If
  // ANY active row shares a native ref with another row, keep the whole group
  // visible: using resume metadata to hide even the parked sibling would make
  // the active row participate in native-id identity/deduplication.
  const activeRefs = new Set<string>()
  for (const session of sessions) {
    if (!session.resume) continue
    if (session.status !== 'live' && session.status !== 'starting') continue
    activeRefs.add(resumeKey(session.resume.kind, session.resume.value))
  }
  const indexByRef = new Map<string, number>()
  const out: S[] = []
  for (const s of sessions) {
    const key = s.resume ? resumeKey(s.resume.kind, s.resume.value) : undefined
    // Any group touching a live row stays fail-visible so every stable Podium
    // id remains independently usable. Only all-parked legacy twins collapse.
    if (!key || activeRefs.has(key)) {
      out.push(s)
      continue
    }
    const at = indexByRef.get(key)
    const existing = at === undefined ? undefined : out[at]
    if (at === undefined || existing === undefined) {
      indexByRef.set(key, out.length)
      out.push(s)
    } else {
      out[at] = better(existing, s)
    }
  }
  return out
}
