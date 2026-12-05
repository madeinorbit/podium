import type { HarnessExecArgv, HarnessExecOptions } from '@podium/harness'
import { harnessAdapterFor } from '@podium/harness'
import type { HarnessAgent } from '@podium/model'

/** @deprecated Unified with protocol's HarnessAgent (#158); kept as an alias. */
export type HarnessAgentKind = HarnessAgent

export type { HarnessExecArgv }

export function buildHarnessExec(agent: HarnessAgent, opts: HarnessExecOptions): HarnessExecArgv {
  const manifest = harnessAdapterFor(agent)
  if (!manifest) throw new Error(`no harness manifest for agent kind ${String(agent)}`)
  // Declared-unsupported is a DIFFERENT failure from unknown-kind, and the message
  // says which: the harness exists, it just cannot serve a one-shot turn.
  if (!manifest.exec.supported)
    throw new Error(
      `harness ${manifest.kind} declares one-shot exec unsupported: ${manifest.exec.reason}`,
    )
  return manifest.exec.value(opts)
}
