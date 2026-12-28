import { here } from '@podium/client-graph/lookup'
import {
  CLOUD_MACHINE_SIZES,
  type CloudMachineSize,
  type CloudPlace,
  type SandboxChoice,
} from '@podium/model/browser'
import { Check, Cloud } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import type { ReactNode } from 'react'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu'
import { MENU_HINT } from '@/lib/menu-surface'
import type { CloudPicker } from './cloud-place'
import { sandboxes } from './sandbox-view'

export const sizeLabel: Record<CloudMachineSize, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
}
const cpu: Record<CloudMachineSize, number> = { small: 2, medium: 4, large: 8 }
const resources = (size: CloudMachineSize) => `${cpu[size]} vCPU · ${cpu[size] * 2} GB`

interface Choices {
  picker: CloudPicker
  value?: CloudPlace
  onSelect?: (place: CloudPlace) => void
  parentId?: string | null
  adding?: boolean
  /** In a start menu the Cloud row opens the list of agents. */
  agents?: ReactNode
  expanded?: boolean
}

export const CloudChoices = observer(function CloudChoices({
  picker,
  value,
  onSelect,
  parentId,
  adding,
  agents,
  expanded,
}: Choices) {
  if (!picker.visible) return null
  if (!picker.enabled)
    return (
      <DropdownMenuItem disabled>
        <Cloud aria-hidden="true" />
        Cloud <span className="text-xs text-text-faint">{picker.reason}</span>
      </DropdownMenuItem>
    )
  const place = value ?? picker.place
  const select = (next: CloudPlace) => {
    picker.select(next)
    onSelect?.(next)
  }
  const options = (
    <SandboxOptions
      place={place}
      picker={picker}
      onSelect={select}
      parentId={parentId}
      adding={adding}
    />
  )
  if (expanded)
    return (
      <>
        {options}
        <DropdownMenuSeparator />
        {agents}
      </>
    )
  const label = (
    <>
      <Cloud aria-hidden="true" />
      <span className="flex-1">Cloud</span>
      {!adding && !parentId && <span className={MENU_HINT}>Own sandbox</span>}
      {value && !agents && <Check aria-hidden="true" />}
    </>
  )
  return (
    <>
      {agents ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{label}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-72 max-w-[calc(100vw-24px)]">
            {options}
            <DropdownMenuSeparator />
            {agents}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : (
        <>
          <DropdownMenuItem onClick={() => select(place)}>{label}</DropdownMenuItem>
          {options}
        </>
      )}
      <DropdownMenuSeparator />
    </>
  )
})

const SandboxOptions = observer(function SandboxOptions({
  place,
  picker,
  onSelect,
  parentId,
  adding,
}: Choices & { place: CloudPlace; onSelect: (place: CloudPlace) => void }) {
  const pool = picker.pool
  const choices =
    (adding || parentId) && picker.offers('named') && pool ? sandboxes(pool) : undefined
  const parent =
    parentId && picker.offers('parent') && pool ? here(pool.model('issue', parentId)) : undefined
  const options: { value: SandboxChoice; label: string }[] = [
    ...(picker.offers('task')
      ? [{ value: 'task' as const, label: adding ? 'This task’s sandbox' : 'Its own' }]
      : []),
    ...(adding && picker.offers('own') ? [{ value: 'own' as const, label: 'Its own' }] : []),
    ...(parent ? [{ value: 'parent' as const, label: `Shared with ${parent.title}` }] : []),
  ]
  const named = choices?.named ?? []
  const selected = options.find((option) => option.value === (place.sandbox ?? 'task'))
  const joined = named.find((machine) => machine.id === place.sandbox)
  const selectedLabel = joined ? `Join ${joined.name}` : (selected?.label ?? 'Choose sandbox')
  const size = place.size ?? picker.place.size
  const existing =
    (adding && selected?.value === 'task') || selected?.value === 'parent' || !!joined
  return (
    <>
      {size && !existing && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            aria-label={`Size, ${sizeLabel[size]}, ${resources(size)}`}
            className="pl-7"
          >
            {sizeLabel[size]}
            <span className={MENU_HINT}>{resources(size)}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">
            {CLOUD_MACHINE_SIZES.map((key) => (
              <DropdownMenuItem
                key={key}
                disabled={!picker.sizes.includes(key)}
                closeOnClick={false}
                onClick={() => onSelect({ ...place, size: key })}
              >
                {sizeLabel[key]}
                <span className={MENU_HINT}>{resources(key)}</span>
                {key === size && <Check aria-hidden="true" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {(options.length > 1 || named.length > 0) && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="pl-7" aria-label={`Sandbox, ${selectedLabel}`}>
            <span className="min-w-0 flex-1 truncate">{selectedLabel}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-60">
            {options.map((option) => (
              <DropdownMenuItem
                key={option.value}
                closeOnClick={false}
                onClick={() => onSelect({ ...place, sandbox: option.value })}
              >
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {option === selected && <Check aria-hidden="true" />}
              </DropdownMenuItem>
            ))}
            {named.length > 0 && (
              <DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Another sandbox</DropdownMenuLabel>
                {named.map((machine) => (
                  <DropdownMenuItem
                    key={machine.id}
                    closeOnClick={false}
                    onClick={() => onSelect({ ...place, sandbox: machine.id })}
                  >
                    <span className="min-w-0 flex-1 truncate">Join {machine.name}</span>
                    <span className={MENU_HINT}>{choices?.at(machine.id)?.state}</span>
                    {joined === machine && <Check aria-hidden="true" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
    </>
  )
})
