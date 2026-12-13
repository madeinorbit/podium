import { createJobKinds, type JobKinds, jobKinds } from './modules/jobs/kinds'
import type { PodiumPlugin } from './plugins'

/** Per-boot plugin definitions, alongside the core kinds without changing their registry. */
export function loadPluginJobKinds(
  plugins: readonly PodiumPlugin[] | undefined,
  core: JobKinds = jobKinds,
): JobKinds {
  if (!plugins?.some((plugin) => plugin.jobKinds)) return core
  const declared = createJobKinds()
  const kinds: JobKinds = {
    define: (definition) => {
      if (core.get(definition.kind)) {
        throw new Error(`job kind '${definition.kind}' is defined twice`)
      }
      return declared.define(definition)
    },
    get: (name) => declared.get(name) ?? core.get(name),
    all: () => [...core.all(), ...declared.all()],
  }
  for (const plugin of plugins) {
    plugin.jobKinds?.({
      define: (definition) => {
        if (!definition.kind.startsWith(`${plugin.name}.`)) {
          throw new Error(
            `plugin '${plugin.name}': job kind '${definition.kind}' must start with '${plugin.name}.'`,
          )
        }
        if (
          (definition.lane !== undefined && definition.lane !== 'worker') ||
          definition.needsMachineLink !== undefined ||
          definition.needsIdentity !== undefined
        ) {
          throw new Error(
            `plugin '${plugin.name}': job kind '${definition.kind}' must use lane 'worker'`,
          )
        }
        return kinds.define(definition)
      },
    })
  }
  return kinds
}
