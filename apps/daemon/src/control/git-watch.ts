import { answerGitStateProbe } from '../git-watch/probe'
import type { ControlHandlers } from './context'

/** The git state probe, a machine query (POD-7677). */
export const gitWatchHandlers: Pick<ControlHandlers, 'gitStateProbeRequest'> = {
  gitStateProbeRequest: (ctx, msg) => {
    void answerGitStateProbe(msg).then((result) => ctx.send(result))
  },
}
