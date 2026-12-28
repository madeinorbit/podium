import {
  AUTO,
  decodeModelPick,
  draftForReportedModels,
  encodeModelPick,
  type IssueAgentKind,
  issueDefaultAgentKind,
} from '@podium/client-core/agent-models'
import type { ModelCatalog, ModelCatalogStatus } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import type { CloudPlace, MachineId } from '@podium/model'

export interface LaunchConfiguration {
  /** False/absent pins agentKind; true leaves the configured coding role authoritative. */
  inheritAgent?: boolean
  agentKind: IssueAgentKind
  modelPick: string
  effort: string
  /** Empty means the authority chooses an eligible host at start time. */
  machineId: string
}

export interface LaunchMachineOption {
  value: string
  label: string
  disabled?: boolean
  reason?: string
}

export interface LaunchPlan {
  configuration: LaunchConfiguration
  cloud?: CloudPlace
  refusal?: string
}

/** Auto still needs an eligible destination; it is a placement choice, not a bypass. */
export function autoLaunchMachineOption(
  machines: readonly LaunchMachineOption[],
  agentLabel: string,
): LaunchMachineOption {
  if (machines.some((machine) => machine.value !== '' && !machine.disabled)) {
    return { value: '', label: 'Auto' }
  }
  return {
    value: '',
    label: 'Auto',
    disabled: true,
    reason: `No available machine can run ${agentLabel} for this repository.`,
  }
}

export function launchPlanCanSubmit(
  plan: LaunchPlan | null,
): plan is LaunchPlan & { refusal?: undefined } {
  return plan !== null && plan.refusal === undefined
}

/** Explicit picks are safe only when this exact agent has an authoritative list. */
export function hasAuthoritativeLaunchCatalog(
  catalog: ModelCatalog,
  status: ModelCatalogStatus,
  agentKind: IssueAgentKind,
): boolean {
  return status === 'ready' && (catalog[agentKind]?.length ?? 0) > 0
}

export function selectLaunchAgent(
  value: LaunchConfiguration,
  agentKind: IssueAgentKind,
): LaunchConfiguration {
  return { ...value, inheritAgent: false, agentKind, modelPick: AUTO, effort: AUTO }
}

export function selectInheritedLaunchAgent(value: LaunchConfiguration): LaunchConfiguration {
  return { ...value, inheritAgent: true, modelPick: AUTO, effort: AUTO }
}

export function selectLaunchModel(
  value: LaunchConfiguration,
  modelPick: string,
): LaunchConfiguration {
  return {
    ...value,
    inheritAgent: modelPick === AUTO ? value.inheritAgent : false,
    modelPick,
    effort: AUTO,
  }
}

export function selectLaunchEffort(
  value: LaunchConfiguration,
  effort: string,
): LaunchConfiguration {
  return {
    ...value,
    inheritAgent: effort === AUTO ? value.inheritAgent : false,
    effort,
  }
}

export function selectLaunchMachine(
  value: LaunchConfiguration,
  machineId: string,
): LaunchConfiguration {
  return { ...value, machineId }
}

export function launchConfigurationForIssue(
  issue: Partial<Pick<IssueViewModel, 'defaultAgent' | 'defaultModel' | 'defaultEffort'>> & {
    machineId?: MachineId | null
  },
  codingHarness?: string | null,
): LaunchConfiguration {
  const agentKind = issueDefaultAgentKind(issue.defaultAgent, codingHarness)
  return {
    inheritAgent: !issue.defaultAgent || issue.defaultAgent === AUTO,
    agentKind,
    modelPick:
      issue.defaultModel && issue.defaultModel !== AUTO
        ? encodeModelPick(agentKind, issue.defaultModel)
        : AUTO,
    effort: issue.defaultEffort || AUTO,
    machineId: issue.machineId ?? '',
  }
}

/** Normalize retired catalog selections and surface machine truth before submission. */
export function normalizeLaunchConfiguration(
  value: LaunchConfiguration,
  catalog: ModelCatalog,
  machines: readonly LaunchMachineOption[],
  catalogStatus: ModelCatalogStatus = 'ready',
): LaunchPlan {
  const machine = value.machineId
    ? machines.find((option) => option.value === value.machineId)
    : machines.find((option) => option.value === '')
  const refusal = value.machineId
    ? !machine
      ? 'The selected machine is no longer available for this repository.'
      : machine.disabled
        ? (machine.reason ?? 'The selected machine is unavailable.')
        : undefined
    : machine?.disabled
      ? (machine.reason ?? 'No machine is available for automatic placement.')
      : undefined

  const decoded = decodeModelPick(value.modelPick)
  // Catalog arrival, not a repository/machine selection event, governs the
  // pills. Preserve concrete choices while loading or no list is reported.
  const draft = { model: decoded.model, effort: value.effort }
  const normalized =
    decoded.agentKind && decoded.agentKind !== value.agentKind
      ? { model: AUTO, effort: AUTO }
      : (draftForReportedModels(
          draft,
          catalogStatus === 'ready' ? catalog[value.agentKind] : undefined,
        ) ?? draft)
  const modelPick = normalized.model === AUTO ? AUTO : value.modelPick
  const effort = normalized.effort

  return {
    configuration: { ...value, modelPick, effort },
    ...(refusal ? { refusal } : {}),
  }
}

export function launchConfigurationPatch(configuration: LaunchConfiguration): {
  defaultAgent?: string
  defaultModel: string
  defaultEffort: string
  machineId: MachineId | null
} {
  const decoded = decodeModelPick(configuration.modelPick)
  // A model or effort belongs to the agent catalog shown when it was chosen.
  // Pin that agent even if an older caller leaves inheritAgent set, otherwise a
  // later settings read could pair the override with a different harness.
  const pinsDisplayedAgent =
    !configuration.inheritAgent || decoded.model !== AUTO || configuration.effort !== AUTO
  return {
    ...(pinsDisplayedAgent ? { defaultAgent: configuration.agentKind } : {}),
    defaultModel: decoded.model === AUTO ? AUTO : decoded.model,
    defaultEffort: configuration.effort || AUTO,
    machineId: configuration.machineId ? (configuration.machineId as MachineId) : null,
  }
}
