/**
 * THE GIT STATE OF ONE CHECKOUT, IN ONE ANSWER (POD-7677; ADR 15 D5).
 *
 * The server sends the probe's whole input in one machine query (`git.state`); the
 * daemon runs the shared probe (`probeGitState` of `@podium/model`, the function the server ran
 * before) over its local git and answers with the whole `IssueGitState`. The server used to send
 * one request per git step, about six per probe.
 */
import { type GitProbeIo, probeGitState } from '@podium/model'
import type { RepoOp, QueryRequest, QueryAnswer, MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  gitProbeTargetFromWire,
} from '@podium/protocol/daemon'
import { localRepoOp } from '../repo-op-exec'

/** This machine's git, as the probe's port. The machine id is ignored: this is the machine. */
export const localGitProbeIo: GitProbeIo = {
  repoOp: async (op, cwd, args) => await localRepoOp(op as RepoOp, cwd, args),
}

/** Answer one probe query. Never throws: a failed probe answers `ok: false` and its reason. */
export async function answerGitState(
  msg: QueryRequest<typeof MACHINE_QUERY_KINDS.gitState>,
  io: GitProbeIo = localGitProbeIo,
): Promise<QueryAnswer<typeof MACHINE_QUERY_KINDS.gitState>> {
  try {
    const state = await probeGitState(io, gitProbeTargetFromWire(msg.target), msg.now)
    return { ok: true, state }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
