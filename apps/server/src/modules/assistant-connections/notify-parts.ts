/**
 * WHAT THE HOSTED EDITION GIVES A BOT'S ALERTS (POD-9406), `PodiumPlugin.assistantAlerts`: in
 * every process, since Settings is served by one and the job runs in another. Without it (every
 * self-hosted server, which serves no assistants) alerts cannot be switched on.
 */
import type { WorkspaceId } from '@podium/model'
import type { PodiumPlugin } from '../../plugins'
import type { StoreDatabase } from '../../store'
import type { workspaceFetch } from '../../workspace-fetch'

export interface PluginAssistantAlerts {
  /** Where the web app shows this workspace, for the link in an alert: `<app origin>/w/<slug>`. */
  workspaceAppUrl(workspaceId: WorkspaceId): Promise<string>
  /** Podium's own domains, lower case. No alert goes to one or to a name below one. */
  readonly ownHosts: readonly string[]
}

export interface AssistantAlertParts extends PluginAssistantAlerts {
  /** Tests pass their own network. */
  readonly send?: Parameters<typeof workspaceFetch>[1]
  readonly resolve?: Parameters<typeof workspaceFetch>[2]
}

/** Live process parts only, by database, as the ended connection's job holds its plugins. */
const parts = new WeakMap<StoreDatabase, AssistantAlertParts>()

export function bindAssistantAlertParts(database: StoreDatabase, given: AssistantAlertParts): void {
  parts.set(database, given)
}

/** Give this process's database the plugins' answer; the first plugin that has one answers. */
export function bindAssistantAlerts(
  database: StoreDatabase,
  plugins: readonly Pick<PodiumPlugin, 'assistantAlerts'>[] | undefined,
): void {
  const given = plugins?.find((plugin) => plugin.assistantAlerts)?.assistantAlerts
  if (given) bindAssistantAlertParts(database, given)
}

export const assistantAlertParts = (database: StoreDatabase): AssistantAlertParts | undefined =>
  parts.get(database)
