import { issueAgentLabel, issueDefaultAgentKind } from '@podium/client-core/agent-models'
import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import { agentSettingsDraft } from '@podium/client-graph/write/agent-settings-draft'
import type { IssueUpdatePatch } from '@podium/commands'
import { asMachineId, CLOUD_PLACE, HOST_REPOS } from '@podium/model/browser'
import { Check, ChevronDown, Cloud, LoaderCircle } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { type JSX, useEffect, useMemo, useState } from 'react'
import { useCommandTargetMachines } from '@/app/command-launch-data'
import type { Trpc } from '@/app/trpc'
import { Button } from '@/components/ui/button'
import { DropdownMenuOwner } from '@/components/ui/dropdown-menu'
import { CloudChoices } from '@/features/machines/CloudChoices'
import { useCloudPicker } from '@/features/machines/cloud-place'
import { machineOptionLabel, useMachineChoices } from '@/features/machines/machine-choices'
import { CapabilityAgentMenu } from '@/features/setup-agents/CapabilityAgentMenu'
import { agentFleetTileTint, agentIconFor } from '@/lib/agent-tone'
import { EffortPicker, ModelPicker } from '@/lib/ModelEffortPicker'
import { useMyCodingHarness } from '@/lib/my-preferences'
import { PropertyMenu } from '@/lib/PropertyMenu'
import { cn } from '@/lib/utils'
import type { LaunchMachine } from './LaunchBox'
import { useAgentFleet } from './use-agent-fleet-options'

type SettingsIssue = Pick<IssueViewModel, 'id'> &
  Partial<
    Pick<
      IssueViewModel,
      | 'repoPath'
      | 'cloudPlace'
      | 'parentId'
      | 'defaultAgent'
      | 'defaultModel'
      | 'defaultEffort'
      | 'machineId'
    >
  >
type SettingsPatch = Pick<
  IssueUpdatePatch,
  'defaultAgent' | 'defaultModel' | 'defaultEffort' | 'machineId'
>

const ISSUE_HOME_COPY = {
  action: 'hold this issue',
  capability: 'hold worktrees',
  remedy: 'Pair a machine that runs the Podium daemon.',
}

/** The persisted plan for an issue's next agent, shared by every issue viewer. */
export const IssueAgentSettings = observer(function IssueAgentSettings({
  issue,
  machines,
  disabled = false,
  compact = false,
  menuOwner,
  onSavingChange,
}: {
  issue: SettingsIssue
  machines: LaunchMachine[]
  disabled?: boolean
  compact?: boolean
  menuOwner?: string
  onSavingChange?: (saving: boolean) => void
}): JSX.Element {
  const picker = useCloudPicker()
  const updateIssue = useCommands<Trpc>().issues.update
  const codingHarness = useMyCodingHarness()
  const selected = useMemo(
    () => agentSettingsDraft(issue, (patch) => updateIssue(issue.id, patch)),
    [issue, updateIssue],
  )
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [error, setError] = useState('')
  useEffect(() => {
    onSavingChange?.(state === 'saving')
    return () => onSavingChange?.(false)
  }, [state, onSavingChange])
  useEffect(() => {
    if (state !== 'saved') return
    const timeout = window.setTimeout(() => setState('idle'), 1200)
    return () => window.clearTimeout(timeout)
  }, [state])

  const save = (patch: SettingsPatch, placement?: IssueUpdatePatch): void => {
    if (disabled || state === 'saving') return
    if (
      !patch.defaultAgent &&
      ((patch.defaultModel && patch.defaultModel !== 'auto') ||
        (patch.defaultEffort && patch.defaultEffort !== 'auto')) &&
      (!selected.defaultAgent || selected.defaultAgent === 'auto')
    ) {
      patch = { ...patch, defaultAgent: agentKind }
    }
    if (!placement) Object.assign(selected, patch)
    if (!placement && !selected.isDirty) return
    setState('saving')
    setError('')
    void (async () => {
      try {
        if (placement) await updateIssue(issue.id, placement)
        else await selected.submit()
        setState('saved')
      } catch (cause) {
        selected.reset()
        setState('idle')
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    })()
  }

  const agentKind = issueDefaultAgentKind(selected.defaultAgent, codingHarness)
  const AgentIcon = agentIconFor(agentKind)
  const agentFleet = useAgentFleet(issue)
  const machine = machines.find((m) => m.id === selected.machineId)
  const machineChoices = useMachineChoices(
    machines,
    HOST_REPOS,
    ISSUE_HOME_COPY,
    selected.machineId ?? undefined,
  )
  const busy = disabled || state === 'saving'
  const cloud = !!issue.cloudPlace
  // Auto lists the models of the machine the task would start on, as the new-task
  // dialog does: a model that machine does not offer would be dropped at the start.
  const autoMachine = useCommandTargetMachines(agentFleet.repoView, agentFleet.machines, [
    agentKind,
  ])[agentKind]
  const catalogMachineId =
    selected.machineId ?? (autoMachine ? asMachineId(autoMachine) : undefined)
  const catalogMachine = !cloud && catalogMachineId ? { machineId: catalogMachineId } : {}

  return (
    <DropdownMenuOwner value={menuOwner}>
      <div
        data-testid="issue-agent-settings"
        className={cn('flex flex-col gap-1.5', compact && 'text-[11px]')}
      >
        <div className="flex min-h-4 items-center justify-between gap-2">
          <span className="text-[10px] font-semibold tracking-[0.08em] text-muted-foreground/70 uppercase">
            Planned agent
          </span>
          <span role="status" className="flex items-center gap-1 text-[10px] text-muted-foreground">
            {state === 'saving' && (
              <>
                <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
                Saving…
              </>
            )}
            {state === 'saved' && (
              <>
                <Check size={12} className="text-success" aria-hidden="true" />
                Saved
              </>
            )}
          </span>
        </div>
        <div className="overflow-hidden rounded-lg bg-[var(--well-floor)] shadow-[inset_0_0_0_1px_var(--hairline-bar)]">
          <CapabilityAgentMenu
            selectedValue={agentKind}
            options={
              cloud
                ? agentFleet.options.map((o) => ({ ...o, status: picker.status(o.value) }))
                : agentFleet.options
            }
            setup={{ machineId: selected.machineId, machines: agentFleet.setupMachines }}
            onSelect={(value) => {
              if (value !== selected.defaultAgent)
                save({ defaultAgent: value, defaultModel: 'auto', defaultEffort: 'auto' })
            }}
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={compact ? 'Planned agent harness' : 'Agent'}
                title={`Sessions on this task launch with ${issueAgentLabel(agentKind)}`}
                className="h-7 w-full justify-start gap-1.5 rounded-none px-2.5 text-[12px] font-normal text-text-strong"
              >
                <span
                  className={cn(
                    'flex size-[15px] flex-none items-center justify-center rounded-[4px] border',
                    agentFleetTileTint(agentKind),
                  )}
                  aria-hidden="true"
                >
                  {AgentIcon ? <AgentIcon size={10} strokeWidth={1.8} /> : '✳'}
                </span>
                <span className="min-w-0 truncate">{issueAgentLabel(agentKind)}</span>
                <ChevronDown size={13} aria-hidden="true" className="ml-auto text-text-faint" />
              </Button>
            }
          />
          <div className="h-px bg-hairline-bar" aria-hidden="true" />
          <div className="flex items-stretch">
            <ModelPicker
              variant="composer"
              className="min-w-0 shrink flex-1 justify-between"
              agentKind={agentKind}
              cloud={cloud}
              {...catalogMachine}
              disabled={busy}
              value={selected.defaultModel || 'auto'}
              onChange={(value) => {
                if (value !== selected.defaultModel)
                  save({ defaultModel: value, defaultEffort: 'auto' })
              }}
            />
            <EffortPicker
              variant="composer"
              className="min-w-0 shrink flex-1 justify-between border-l-hairline-bar"
              agentKind={agentKind}
              cloud={cloud}
              {...catalogMachine}
              disabled={busy}
              model={selected.defaultModel || 'auto'}
              value={selected.defaultEffort || 'auto'}
              onChange={(value) => {
                if (value !== selected.defaultEffort) save({ defaultEffort: value })
              }}
            />
            <PropertyMenu
              leading={
                <CloudChoices
                  picker={picker}
                  parentId={issue.parentId}
                  value={issue.cloudPlace}
                  onSelect={(place) => save({}, { machineId: CLOUD_PLACE, cloud: place })}
                />
              }
              selectedValue={cloud ? CLOUD_PLACE : (selected.machineId ?? 'auto')}
              footnote={machineChoices.exclusionNote}
              options={[
                { value: 'auto', label: 'auto machine' },
                ...machineChoices.options.map((choice) => ({
                  value: choice.machine.id,
                  label: machineOptionLabel(choice),
                })),
              ]}
              onSelect={(value) => {
                const next = value === 'auto' ? null : asMachineId(value)
                picker.machine(next ?? '')
                if (cloud || next !== selected.machineId) save({}, { machineId: next })
              }}
              trigger={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label="Machine"
                  className="h-7 min-w-0 shrink flex-1 justify-between gap-1 rounded-none border-l-hairline-bar px-2.5 font-mono text-[11px] font-normal text-text-dim"
                >
                  <span className="min-w-0 truncate">
                    {cloud ? (
                      <>
                        <Cloud aria-hidden="true" className="mr-1 inline size-3" />
                        Cloud
                      </>
                    ) : (
                      (machine?.name ?? selected.machineId ?? 'auto')
                    )}
                  </span>
                  <ChevronDown size={13} aria-hidden="true" className="text-text-faint" />
                </Button>
              }
            />
          </div>
        </div>
        {error && (
          <p role="alert" className="text-[10.5px] leading-snug text-destructive">
            {error}
          </p>
        )}
      </div>
    </DropdownMenuOwner>
  )
})
