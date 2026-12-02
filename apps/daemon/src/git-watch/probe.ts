/**
 * THE GIT STATE OF ONE CHECKOUT, IN ONE ANSWER (POD-7677; ADR 15 D5).
 *
 * The server sends the probe's whole input in one machine query (`gitStateProbeRequest`); the
 * daemon runs the shared probe (`probeGitState` of `@podium/model`, the function the server ran
 * before) over its local git and answers with the whole `IssueGitState`. The server used to send
 * one request per git step, about six per probe.
 */
import { type GitProbeIo, probeGitState } from '@podium/model'
import type { RepoOp } from '@podium/protocol'
import {
  type GitStateProbeRequestMessage,
  type GitStateProbeResultMessage,
  gitProbeTargetFromWire,
} from '@podium/protocol/daemon'
import { localRepoOp } from '../repo-op-exec'

/** This machine's git, as the probe's port. The machine id is ignored: this is the machine. */
export const localGitProbeIo: GitProbeIo = {
  repoOp: async (op, cwd, args) => await localRepoOp(op as RepoOp, cwd, args),
}

/** Answer one probe query. Never throws: a failed probe answers `ok: false` and its reason. */
export async function answerGitStateProbe(
  msg: GitStateProbeRequestMessage,
  io: GitProbeIo = localGitProbeIo,
): Promise<GitStateProbeResultMessage> {
  try {
    const state = await probeGitState(io, gitProbeTargetFromWire(msg.target), msg.now)
    return { type: 'gitStateProbeResult', requestId: msg.requestId, ok: true, state }
  } catch (err) {
    return {
      type: 'gitStateProbeResult',
      requestId: msg.requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
