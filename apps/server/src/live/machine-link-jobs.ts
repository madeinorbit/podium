/**
 * THE MACHINE-LINK JOBS OF A MACHINE PROCESS (POD-8092; design "Many workspaces per machine
 * process", POD-8084, section 6.2).
 *
 * A kind flagged `needsMachineLink` runs on lane `machine-link`, in the machine process that
 * holds its workspace live. One runner per process with the `machine` role serves every
 * workspace that is live here AND has a daemon link here, or is held permanently (a self-hosted
 * server, whose one workspace runs these kinds with its daemon down, as before). A workspace live
 * with only a client socket is not served: its job would be claimed where no link can serve it.
 *
 * A run holds its workspace's live composition (a `job` hold, released when the run ends) and
 * gets its api and live services. A due row of a workspace that is not in the set waits for a machine of the
 * workspace to connect: nothing here loads a workspace, and no statement names it. At a
 * workspace's FIRST daemon link the runner scans at once, so what came due while no machine was
 * connected runs then, not after a poll.
 */
import type { WorkspaceId } from '@podium/model'
import { JobRunner, type JobRunnerOptions } from '../modules/jobs/runner'
import type { WorkspaceHost } from '../workspace-host'
import type { LiveComposition } from './live-composition'

export interface MachineLinkJobOptions
  extends Omit<JobRunnerOptions, 'lane' | 'workspaces' | 'machineOf' | 'identityOf'> {
  /** The workspaces held permanently in this process: served with or without a daemon link. */
  readonly permanent: ReadonlySet<WorkspaceId>
}

/** Whether a live composition has a daemon link in this process (an attached daemon). */
function linked(live: LiveComposition): boolean {
  return live.live.machines.linkedHereIds().length > 0
}

/**
 * The process's machine-link runner over `host`'s live compositions. Not started: the caller
 * starts and closes it. The first-link wake-up is wired here, on every live composition loaded
 * now and later; it goes with the composition's machine service when the workspace drops.
 */
export function machineLinkJobRunner(
  host: Pick<WorkspaceHost<LiveComposition>, 'loaded' | 'loadedIds' | 'holdLoaded' | 'onLoaded'>,
  options: MachineLinkJobOptions,
): JobRunner {
  const { permanent, ...runnerOptions } = options
  const served = (id: WorkspaceId): boolean => {
    const live = host.loaded(id)
    return live !== undefined && (permanent.has(id) || linked(live))
  }
  const runner = new JobRunner({
    ...runnerOptions,
    lane: 'machine-link',
    workspaces: () => host.loadedIds().filter(served),
    machineOf: (id) => {
      if (!served(id)) return undefined
      const hold = host.holdLoaded(id, 'job')
      if (!hold) return undefined
      return {
        machine: {
          workspaceId: id,
          services: hold.workspace.data.services,
          live: hold.workspace.live,
        },
        // A job keeps nothing of the workspace: its end starts no idle time.
        release: () => hold.release({ linger: false }),
      }
    },
  })
  const watch = (live: LiveComposition): void => {
    const machines = live.live.machines
    machines.onLinkStarted(() => {
      // The workspace's first daemon link: it joined the set; what waited is due now.
      if (machines.linkedHereIds().length === 1) runner.kick()
    })
  }
  for (const id of host.loadedIds()) {
    const live = host.loaded(id)
    if (live) watch(live)
  }
  host.onLoaded(watch)
  return runner
}
