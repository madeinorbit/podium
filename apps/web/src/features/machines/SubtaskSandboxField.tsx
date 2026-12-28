import { ChevronDown } from 'lucide-react'
import { PropertyMenu } from '@/lib/PropertyMenu'

export type SubtaskPlace = 'task' | 'parent' | null

export function SubtaskSandboxField({
  value,
  disabled,
  error,
  onSelect,
}: {
  value?: SubtaskPlace
  disabled?: boolean
  error?: string
  onSelect: (value: SubtaskPlace) => void
}) {
  const selected = value ?? 'auto'
  const options = [
    { value: 'task', label: 'Their own sandboxes' },
    { value: 'parent', label: 'This sandbox' },
    { value: 'auto', label: 'Inherit' },
  ]
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-text-dim">
      Sub-tasks run in
      <PropertyMenu
        selectedValue={selected}
        options={options}
        onSelect={(next) => onSelect(next === 'task' || next === 'parent' ? next : null)}
        trigger={
          <button
            type="button"
            aria-label="Sub-tasks run in"
            disabled={disabled}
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
}
