import { ChannelTargets, type ChannelTargetsDeps } from '../modules/updates/channel-targets'
import { type UpdatesDeps, UpdatesService } from '../modules/updates/service'

/**
 * What a test states about one update service and the process it runs in (POD-8192): the
 * service's own deps, plus the target resolution that is the process's. A test that shares one
 * process between services passes `targets` itself.
 */
export type TestUpdatesDeps = Omit<UpdatesDeps, 'targets'> &
  Omit<ChannelTargetsDeps, 'now'> & { targets?: ChannelTargets }

/**
 * One workspace's update service in a process of its own: its `ChannelTargets` is built from the
 * target deps given here. Like the installation's workspace, it seeds that process from its
 * checkpoint unless the test says otherwise (`restoresTargets: false`).
 */
export function updatesWithTargets(deps: TestUpdatesDeps): UpdatesService {
  const {
    resolveTarget,
    feedPollingEnabled,
    locallyPublished,
    forcedCheckIntervalMs,
    targets,
    ...service
  } = deps
  return new UpdatesService({
    restoresTargets: true,
    ...service,
    targets:
      targets ??
      new ChannelTargets({
        now: () => deps.now(),
        ...(resolveTarget ? { resolveTarget } : {}),
        ...(feedPollingEnabled ? { feedPollingEnabled } : {}),
        ...(locallyPublished ? { locallyPublished } : {}),
        ...(forcedCheckIntervalMs !== undefined ? { forcedCheckIntervalMs } : {}),
      }),
  })
}
