import type { SessionId } from '@podium/model'
import { isIssueMember, isMemberCwd } from '../issue-util'
import { presentOf } from '../modules/live-readings/session-now'
import {
  type SessionRecordReads,
  type SessionSubject,
  subjectFacts,
} from '../modules/sessions/records'
import type { Session } from '../modules/sessions/session'

/**
 * SessionRecords over a map of resident sessions only, for unit tests whose
 * sessions were never written to a store (POD-6160). Selection rules are the
 * real ones (`isIssueMember`, `isMemberCwd`, …); there are no records and
 * nothing to compare. A test of the database path uses a real store and
 * registry.
 */
export function residentRecords(sessions: ReadonlyMap<SessionId, Session>): SessionRecordReads {
  const where = (match: (s: Session) => boolean): SessionSubject[] =>
    [...sessions.values()].filter(match)
  return {
    all: async () => where(() => true),
    issueMembers: async (worktreePath, issueId) =>
      where((s) => isIssueMember(worktreePath, issueId, s)),
    issueMembersMany: async (issues) =>
      new Map(
        issues.map((issue) => [
          issue.issueId,
          where((s) => isIssueMember(issue.worktreePath, issue.issueId, s)),
        ]),
      ),
    underPath: async (worktreePath) =>
      worktreePath ? where((s) => isMemberCwd(worktreePath, s.cwd)) : [],
    onMachine: async (machineId) => where((s) => s.machineId === machineId),
    withStatuses: async (statuses) => where((s) => statuses.includes(s.status)),
    withIdPrefix: async (prefix) => (prefix ? where((s) => s.sessionId.startsWith(prefix)) : []),
    // Without an issue table there is no seq to check: every letter match is a
    // candidate, which the caller's formatted-ref comparison then narrows.
    birthRefCandidates: async (ref) =>
      where((s) => ('draft' in ref ? s.refDraft === ref.draft : s.refLetter === ref.letter)),
    page: async (after, limit) => {
      const all = [...sessions.values()]
        .filter((s) => s.sessionId > after)
        .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1))
      const subjects = all.slice(0, limit)
      return { subjects, next: all.length > limit ? subjects.at(-1)?.sessionId : undefined }
    },
    withResume: async (resume) =>
      where((s) => s.resume?.kind === resume.kind && s.resume.value === resume.value),
    referencingIssues: async (issueIds) =>
      where((s) => s.refIssueId !== null && issueIds.includes(s.refIssueId)),
    seatFacts: async (query) => {
      const issueIds = new Set(query.issueIds ?? [])
      const sessionIds = new Set(query.sessionIds ?? [])
      const resumes = query.resumes ?? []
      return where(
        (s) =>
          sessionIds.has(s.sessionId) ||
          (!!s.issueId && issueIds.has(s.issueId)) ||
          resumes.some((r) => s.resume?.kind === r.kind && s.resume.value === r.value),
      ).map((s) => ({ ...subjectFacts(s), ...presentOf({ ...s, status: s.status }, undefined) }))
    },
    childrenOf: async (parentIds) => {
      const values = new Set(parentIds.map((id) => `session:${id}`))
      return where((s) => s.spawnedBy !== undefined && values.has(s.spawnedBy))
    },
    // The map's order, as the full list has it.
    ownershipOf: async (sessionId) => {
      const s = sessions.get(sessionId)
      return s
        ? {
            sessionId: s.sessionId,
            ownerUserId: s.ownerUserId,
            ...(s.issueId ? { issueId: s.issueId } : {}),
            cwd: s.cwd,
            ...(s.spawnedBy ? { spawnedBy: s.spawnedBy } : {}),
            machineId: s.machineId,
            status: s.status,
            agentKind: s.agentKind,
          }
        : undefined
    },
    resolve: async (ids) => {
      const wanted = new Set(ids)
      return new Map(where((s) => wanted.has(s.sessionId)).map((s) => [s.sessionId, s]))
    },
  }
}
