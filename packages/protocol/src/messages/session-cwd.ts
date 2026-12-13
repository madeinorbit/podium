/**
 * THE FOLDER A SESSION WORKS IN, AS A MACHINE REPORT (POD-8004; ADR 15 D6).
 *
 * The daemon resolves the folder the agent's hooks report (and the one `podium worktree`
 * declares) to the root of its checkout, classifies it with git, and sets the session's current
 * value of the `sessionCwd` kind (`machine-reports.ts`). An unchanged root stores nothing and
 * sends nothing; a move made while the link is down waits, and only the newest folder of a session
 * is sent after the reconnect. Nothing else carries it to the server: no frame and no runtime
 * event.
 *
 * `declaredAt` is set only when the agent DECLARED the folder (`podium worktree`): each declaration
 * is then a new value and is reported even for the root the session already has, because the
 * server adopts the worktree for the session's issue on every report, and a session may have been
 * attached to its issue after its folder was first reported. A move the hooks observed carries
 * none.
 */
import { SessionIdField } from '@podium/model'
import { z } from 'zod'

/** The longest folder path, in characters. */
export const SESSION_CWD_MAX_CHARS = 4096
/** The largest body of the kind, in bytes of its JSON text: two full paths and a branch. */
export const SESSION_CWD_REPORT_MAX_BYTES = 16 * 1024

/** What a folder is, classified by git on the machine (the only side that can run it). */
export const SessionCwdKind = z.enum(['main', 'worktree', 'none'])
export type SessionCwdKind = z.infer<typeof SessionCwdKind>

/** The body of a `sessionCwd` report: the root of the checkout the session works in. */
export const SessionCwdReport = z.object({
  sessionId: SessionIdField,
  /** The resolved root of the checkout (not the agent's raw working directory). */
  cwd: z.string().min(1).max(SESSION_CWD_MAX_CHARS),
  /** The repository's main checkout, a linked worktree, or no git at all. Only a linked worktree
   *  may be adopted as an issue's worktree. */
  kind: SessionCwdKind,
  /** The branch checked out there; only for a linked worktree, absent when detached. */
  branch: z.string().min(1).max(1024).optional(),
  /** The main checkout of the repository `cwd` belongs to: matched against the issue's
   *  repository before adopting. */
  repoRoot: z.string().min(1).max(SESSION_CWD_MAX_CHARS).optional(),
  /** When the agent declared this folder (`podium worktree`); absent for an observed move. */
  declaredAt: z.string().datetime().optional(),
})
export type SessionCwdReport = z.infer<typeof SessionCwdReport>
