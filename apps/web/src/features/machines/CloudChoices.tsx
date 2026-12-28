import type { MachineModel, MobxPool } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import { lazy } from '@podium/mobx-helpers'
import {
  CLOUD_MACHINE_SIZES,
  type CloudMachineSize,
  type CloudPlace,
  type SandboxChoice,
} from '@podium/model/browser'
import { Check, Cloud } from 'lucide-react'
import { compareShallow } from 'mobx'
import { observer } from 'mobx-react-lite'
import { type ReactNode, useMemo } from 'react'

import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu'
import { MENU_HINT } from '@/lib/menu-surface'
import type { CloudPicker } from './cloud-place'

export const sizeLabel: Record<CloudMachineSize, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
}
const cpu: Record<CloudMachineSize, number> = { small: 2, medium: 4, large: 8 }
const resources = (size: CloudMachineSize) => `${cpu[size]} vCPU · ${cpu[size] * 2} GB`

class SandboxChoices {
  constructor(private readonly pool: MobxPool) {}
  @lazy({ equals: compareShallow }) get named(): MachineModel[] {
    return Array.from(this.pool.tables.machine.keys()).flatMap((id) => {
      const machine = here(this.pool.model('machine', id))
      return machine?.cloud?.purpose === 'sandbox' &&
        machine.owned &&
        machine.use === 'granted' &&
        machine.cloud.powerDesired !== 'deleted'
        ? [machine]
        : []
    })
  }
}

interface Choices {
  picker: CloudPicker
  value?: CloudPlace
  onSelect: (place: CloudPlace) => void
  parentId?: string | null
  adding?: boolean
  /** In a start menu the Cloud row opens the list of agents. */
  agents?: ReactNode
}

export const CloudChoices = observer(function CloudChoices({
  picker,
  value,
  onSelect,
  parentId,
  adding,
  agents,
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
    onSelect(next)
  }
  const label = (
    <>
      <Cloud aria-hidden="true" />
      <span className="flex-1">Cloud</span>
      <span className={MENU_HINT}>{adding ? 'Sandbox' : 'Own sandbox'}</span>
      {value && !agents && <Check aria-hidden="true" />}
    </>
  )
  return (
    <>
      {agents ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{label}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">
            <SandboxOptions
              place={place}
              picker={picker}
              onSelect={select}
              parentId={parentId}
              adding={adding}
            />
            <DropdownMenuSeparator />
            {agents}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : (
        <>
          <DropdownMenuItem onClick={() => select(place)}>{label}</DropdownMenuItem>
          <SandboxOptions
            place={place}
            picker={picker}
            onSelect={select}
            parentId={parentId}
            adding={adding}
          />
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
}: Choices & { place: CloudPlace }) {
  const pool = picker.pool
  const choices = useMemo(() => pool && new SandboxChoices(pool), [pool])
  const parent = parentId && pool ? here(pool.model('issue', parentId)) : undefined
  const options: { value: SandboxChoice; label: string }[] = [
    { value: 'task', label: adding ? 'This task’s sandbox' : 'Its own' },
    ...(adding ? [{ value: 'own' as const, label: 'Its own' }] : []),
    ...(parent ? [{ value: 'parent' as const, label: `Shared with ${parent.title}` }] : []),
    ...(choices?.named ?? []).map((machine) => ({ value: machine.id, label: machine.name })),
  ]
  const selected = options.find((option) => option.value === (place.sandbox ?? 'task'))
  const size = place.size ?? picker.place.size
  const existing =
    (adding && selected?.value === 'task') ||
    (selected && !['task', 'own'].includes(selected.value))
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
      {options.length > 1 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            className="pl-7"
            aria-label={`Sandbox, ${selected?.label ?? 'Choose sandbox'}`}
          >
            <span className="min-w-0 flex-1 truncate">{selected?.label ?? 'Choose sandbox'}</span>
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
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
    </>
  )
})
