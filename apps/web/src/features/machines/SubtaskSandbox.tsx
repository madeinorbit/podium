import { useCommands } from '@podium/client-core/react'
import type { IssueUpdatePatch } from '@podium/commands'
import type { IssueId } from '@podium/model/browser'
import { ChevronDown } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { useState } from 'react'
import type { Trpc } from '@/app/trpc'
import { PropertyMenu } from '@/lib/PropertyMenu'
import { useCloudPicker } from './cloud-place'

type SubtaskPlace = 'task' | 'parent' | null
export const SubtaskSandbox = observer(function SubtaskSandbox({
  issue,
  disabled,
}: {
  issue: { id: IssueId; subtaskSandbox?: SubtaskPlace }
  disabled: boolean
}) {
  const cloud = useCloudPicker()
  return cloud.enabled ? <SubtaskOptions issue={issue} disabled={disabled} /> : null
})

const SubtaskOptions = observer(function SubtaskOptions({
  issue,
  disabled,
}: {
  issue: { id: IssueId; subtaskSandbox?: SubtaskPlace }
  disabled: boolean
}) {
  const { update } = useCommands<Trpc>().issues
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const options = [
    { value: 'task', label: 'Their own sandboxes' },
    { value: 'parent', label: 'This sandbox' },
    { value: 'auto', label: 'Inherit' },
  ]
  const selected = issue.subtaskSandbox ?? 'auto'
  const save = async (value: string) => {
    const patch: IssueUpdatePatch & { subtaskSandbox: SubtaskPlace } = {
      subtaskSandbox: value === 'task' || value === 'parent' ? value : null,
    }
    setSaving(true)
    setError('')
    try {
      await update(issue.id, patch)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-text-dim">
      Sub-tasks run in
      <PropertyMenu
        selectedValue={selected}
        options={options}
        onSelect={save}
        trigger={
          <button
            type="button"
            aria-label="Sub-tasks run in"
            disabled={saving || disabled}
            className="inline-flex items-center gap-1 rounded bg-chip px-2 py-1 text-text-strong"
          >
            {options.find((option) => option.value === selected)?.label}
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        }
      />
      {error && (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      )}
    </div>
  )
})
