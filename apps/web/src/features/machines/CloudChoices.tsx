import { providerOptions, resources, sizeLabel } from '@podium/client-core/cloud-place'
import { sandboxOptions } from '@podium/client-graph/sandbox-view'
import { CLOUD_MACHINE_SIZES, type CloudPlace } from '@podium/model/browser'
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

export { sizeLabel } from '@podium/client-core/cloud-place'

interface Choices {
  picker: CloudPicker
  value?: CloudPlace
  onSelect?: (place: CloudPlace) => void
  parentId?: string | null
  adding?: boolean
  taskMachineId?: string | null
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
  taskMachineId,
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
      taskMachineId={taskMachineId}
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
  taskMachineId,
}: Choices & { place: CloudPlace; onSelect: (place: CloudPlace) => void }) {
  const { choices, options, named, selected, joined, selectedLabel, size, existing } =
    sandboxOptions(picker, picker.pool, place, adding, parentId, taskMachineId)
  const providers = providerOptions(picker.providers, size)
  const selectedProvider =
    providers.find((option) => option.value === place.provider && !option.disabled) ?? providers[0]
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
                onClick={() => {
                  const keep = providerOptions(picker.providers, key).some(
                    (option) => option.value === place.provider && !option.disabled,
                  )
                  onSelect({ ...place, size: key, provider: keep ? place.provider : undefined })
                }}
              >
                {sizeLabel[key]}
                <span className={MENU_HINT}>{resources(key)}</span>
                {key === size && <Check aria-hidden="true" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {!existing && selectedProvider && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            className="pl-7"
            aria-label={['Provider', selectedProvider.label, selectedProvider.caption]
              .filter(Boolean)
              .join(', ')}
          >
            Provider
            <span className={`${MENU_HINT} truncate`}>{selectedProvider.label}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-64 max-w-[calc(100vw-24px)]">
            {providers.map((option) => (
              <DropdownMenuItem
                key={option.value}
                disabled={option.disabled}
                closeOnClick={false}
                onClick={() => onSelect({ ...place, provider: option.value || undefined })}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{option.label}</span>
                  {option.caption && (
                    <span className="block text-xs text-text-dim">{option.caption}</span>
                  )}
                </span>
                {option === selectedProvider && <Check aria-hidden="true" />}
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
