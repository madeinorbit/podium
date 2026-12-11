/**
 * A PLUGIN'S PER-WORKSPACE HOOKS, CALLED BY A COMPOSITION (POD-8184): `onWorkspace` by the data
 * composition, `onMachineWorkspace` by the live composition. Loads nothing of the live layer.
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { PodiumPlugin } from './plugins'

const log = createLogger('server:plugins')

/**
 * Call `hook` of every plugin that has it, in order, for workspace `id`. Returns what ends them
 * all, in reverse order, each isolated: a plugin's end that throws is logged and the others run.
 * A hook that throws ends the hooks called before it and throws, naming the plugin: the
 * composition's load fails.
 */
export function openPluginHooks(
  plugins: readonly PodiumPlugin[] | undefined,
  id: WorkspaceId,
  hook: (plugin: PodiumPlugin) => undefined | (() => void),
): () => void {
  const ends: { name: string; end: () => void }[] = []
  const endAll = () => {
    for (const { name, end } of ends.splice(0).reverse()) {
      try {
        end()
      } catch (err) {
        log.error("a plugin's workspace end threw", { plugin: name, workspaceId: id, err })
      }
    }
  }
  for (const plugin of plugins ?? []) {
    let end: undefined | (() => void)
    try {
      end = hook(plugin)
    } catch (err) {
      log.error("a plugin's workspace hook threw; the workspace does not load", {
        plugin: plugin.name,
        workspaceId: id,
        err,
      })
      endAll()
      throw new Error(`plugin ${plugin.name} failed to open workspace ${id}`, { cause: err })
    }
    if (typeof end === 'function') ends.push({ name: plugin.name, end })
  }
  return endAll
}
